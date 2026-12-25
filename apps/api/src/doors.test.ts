/**
 * The doors of the API: who a caller is (signature, name, address), how often they may knock, what they can leave
 * behind in a company's log, and what is kept of them afterwards. Through the real routes, with no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import "./made-up-deployment.ts";
import { NetworkClient, SEALED_PAY_WASM_SHA256, codeKey, instanceKey } from "@ledgerline/core";

process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";

const { openDb, now } = await import("./db.ts");
const { encAmount, encrypt, of } = await import("./crypto.ts");
const { buildApp, listenOn } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
const { sep53Digest } = await import("./auth.ts");
const { LIMITS, clientIp, limitKey, takeSlot } = await import("./ratelimit.ts");
const { contractKeys, keepAliveTick } = await import("./keepalive.ts");

const db = openDb();
const app = withWallets(buildApp(db, (a) => {
  a.get("/api/test/broken", () => {
    throw new Error("made to fail");
  });
  a.get("/api/test/own-header", (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json({});
  });
}));

interface Person {
  id: string;
  token: string;
  address: string;
  kp: Keypair;
}

async function call(who: Person | null, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : null };
}

async function signIn(kp: Keypair, displayName: string): Promise<Person> {
  const { json: ch } = await call(null, "/auth/challenge", { address: kp.publicKey() });
  const signature = kp.sign(sep53Digest(ch.message)).toString("base64");
  const r = await call(null, "/auth/verify", { address: kp.publicKey(), signature, displayName, nonce: ch.nonce });
  assert.equal(r.status, 200, r.json.error);
  return { id: r.json.user.id, token: r.json.token, address: kp.publicKey(), kp };
}

/** A company in the database only: nothing is deployed. */
async function company(): Promise<{ id: string; owner: Person }> {
  const owner = await signIn(Keypair.random(), "Olivia Owner");
  const id = `ws_${randomBytes(6).toString("hex")}`;
  const contract = () => StrKey.encodeContract(randomBytes(32));
  const key = () => encrypt(Keypair.random().secret());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger,
       agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at) VALUES (?, 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, ?)`,
  ).run(id, owner.id, contract(), contract(), key(), key(), key(), now());
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, joined_name, created_at) VALUES (?, ?, 'owner', 'Olivia Owner', ?)").run(id, owner.id, now());
  return { id, owner };
}

async function join(c: { id: string; owner: Person }, name: string, role: "manager" | "employee"): Promise<Person> {
  const p = await signIn(Keypair.random(), name);
  const { json } = await call(c.owner, `/workspaces/${c.id}/invites`, { role });
  assert.equal((await call(p, `/invites/${json.code}/accept`, {})).status, 200);
  if (role === "manager") assert.equal((await call(c.owner, `/workspaces/${c.id}/members/${p.id}/approve`, { address: p.address })).status, 200);
  return p;
}

const log = async (c: { id: string; owner: Person }, action: string): Promise<{ actor: string; data: Record<string, unknown> }[]> =>
  (await call(c.owner, `/workspaces/${c.id}/audit`)).json.rows.map((r: { body: { action: string } }) => r.body).filter((b: { action: string }) => b.action === action);

/** Run `fn` with these environment variables, then put the old ones back. */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (all: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(all)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  set(vars);
  try {
    return fn();
  } finally {
    set(before);
  }
}

const subscription = (more: object = {}) => ({ vendor: "Paper", amount: "10", cycle: "monthly", nextRenewal: "2030-01-31", ...more });
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

test("names: the log calls people what the company approved, whatever name they sign in with later", async () => {
  const c = await company();
  const mina = await join(c, "Mina Manager", "manager");
  // The same wallet, first under the name of the automatic helper, then under the owner's.
  const helper = await signIn(mina.kp, "expense-agent (policy auto-approval)");
  const { json: sub } = await call(helper, `/workspaces/${c.id}/subscriptions`, subscription());
  const boss = await signIn(mina.kp, "Olivia Owner");
  assert.equal((await call(boss, `/workspaces/${c.id}/subscriptions/${sub.id}/cancel`, {})).status, 200);
  for (const action of ["subscription.added", "subscription.cancelled"]) {
    assert.deepEqual((await log(c, action)).map((b) => b.actor), [`Mina Manager <${mina.address}>`], action);
  }
  // A membership from before names were kept has none of its own.
  db.prepare("UPDATE memberships SET joined_name = NULL WHERE workspace_id = ? AND user_id = ?").run(c.id, mina.id);
  await call(boss, `/workspaces/${c.id}/subscriptions`, subscription());
  assert.equal((await log(c, "subscription.added"))[0]!.actor, `Olivia Owner <${mina.address}>`);
});

test("log: a finished wallet setup is written once, with a transaction hash or none", async () => {
  const c = await company();
  const ana = await join(c, "Ana", "employee");
  assert.equal((await call(c.owner, `/workspaces/${c.id}/members/${ana.id}/approve`, { address: ana.address })).status, 200);
  const registered = (tx?: unknown) => call(ana, `/workspaces/${c.id}/members/me/registered`, { tx });
  const hash = "ab".repeat(32);
  // The chain says that Ana's account is set up, under this company's auditor.
  const client = NetworkClient.prototype as unknown as { confidentialBalance?: unknown };
  client.confidentialBalance = async () => ({ auditorId: 1 });
  try {
    for (const text of ["https://pay.example/ana", "x".repeat(2_000_000), hash.slice(1), `${hash}0`, `${hash}\n`, "", 7]) {
      assert.equal((await registered(text)).status, 400, String(text).slice(0, 80));
    }
    assert.deepEqual(await log(c, "member.registered"), []);
    assert.equal((await registered(hash)).status, 200);
    // Saying it again is fine, and adds nothing to the log.
    for (const again of [hash, "cd".repeat(32), null, undefined]) assert.deepEqual((await registered(again)).json, { ok: true });
    assert.deepEqual((await log(c, "member.registered")).map((b) => [b.actor, b.data.tx]), [[`Ana <${ana.address}>`, hash]]);
    // Someone who was on the token already has no transaction to name.
    const ben = await join(c, "Ben", "employee");
    await call(c.owner, `/workspaces/${c.id}/members/${ben.id}/approve`, { address: ben.address });
    assert.equal((await call(ben, `/workspaces/${c.id}/members/me/registered`, { tx: null })).status, 200);
    assert.deepEqual((await log(c, "member.registered")).map((b) => b.data.tx), [null, hash]);
  } finally {
    delete client.confidentialBalance; // back to the inherited one
  }
});

test("sign-in: a signature of the wrong length is refused like any wrong one, not an error on the server", async () => {
  const kp = Keypair.random();
  const { json: ch } = await call(null, "/auth/challenge", { address: kp.publicKey() });
  const verify = async (signature: Uint8Array) =>
    (await call(null, "/auth/verify", { address: kp.publicKey(), signature: Buffer.from(signature).toString("base64"), nonce: ch.nonce })).status;
  for (const bytes of [60, 63, 65, 66]) assert.equal(await verify(Buffer.alloc(bytes, 1)), 401, `${bytes} bytes`);
  for (const other of [Buffer.alloc(64), Buffer.alloc(64, 0xff), Keypair.random().sign(sep53Digest(ch.message))]) assert.equal(await verify(other), 401);
  for (const bytes of [128, 3_000_000]) assert.equal(await verify(Buffer.alloc(bytes, 1)), 400, `${bytes} bytes are not even decoded`);
  assert.equal(await verify(kp.sign(sep53Digest(ch.message))), 200, "none of that used up the challenge");
});

test("subscriptions: only someone who works here can be responsible for one", async () => {
  const c = await company();
  const ana = await join(c, "Ana", "employee");
  const ben = await join(c, "Ben", "employee");
  const stranger = await signIn(Keypair.random(), "Sam Stranger");
  assert.equal((await call(c.owner, `/workspaces/${c.id}/members/${ben.id}/offboard`, {})).status, 200);
  const add = (ownerUserId?: string | null) => call(c.owner, `/workspaces/${c.id}/subscriptions`, subscription({ ownerUserId }));
  for (const id of [stranger.id, ben.id, "usr_nobody", ""]) {
    const r = await add(id);
    assert.deepEqual([r.status, /active member/.test(r.json.error)], [400, true], `${id}: ${r.json.error}`);
  }
  for (const id of [ana.id, null, undefined]) assert.equal((await add(id)).status, 200);
  const { json: list } = await call(c.owner, `/workspaces/${c.id}/subscriptions`);
  assert.deepEqual(list.map((s: { owner_name: string | null }) => s.owner_name).sort(), ["Ana", null, null]);
});

test("answers: nothing from the API is kept by a browser or a proxy", async () => {
  const c = await company();
  const quiet = console.error;
  console.error = () => {}; // the broken route below is reported there
  try {
    for (const [who, path, status] of [
      [null, "/health", 200],
      [c.owner, "/me", 200],
      [c.owner, `/workspaces/${c.id}/audit`, 200],
      [c.owner, `/workspaces/${c.id}/reports/ledger.csv`, 200],
      [null, "/me", 401],
      [null, "/no-such-thing", 404],
      [null, "/test/broken", 500],
    ] as const) {
      const r = await call(who, path);
      assert.deepEqual([r.status, r.headers.get("cache-control")], [status, "no-store"], path);
    }
  } finally {
    console.error = quiet;
  }
  assert.equal((await call(null, "/test/own-header")).headers.get("cache-control"), "private, no-store", "a route's own words stay");
});

/** Use up a limit, in the window that is open now and in the next, in case that one opens during the test. */
const useUp = (l: (typeof LIMITS)[keyof typeof LIMITS], key: string) => {
  for (const at of [Date.now(), Date.now() + l.windowMs]) assert.ok(takeSlot(db, l, key, at, l.limit).ok);
};

test("limits: the invoice check counts toward the limit on reading receipts", async () => {
  const c = await company();
  const mina = await join(c, "Mina", "manager");
  const check = (who: Person) => call(who, `/workspaces/${c.id}/admin/invoice-check`, {});
  useUp(LIMITS.extract, limitKey("user", c.owner.id));
  const refused = await check(c.owner);
  assert.equal(refused.status, 429);
  assert.match(refused.json.error, /Too many requests/);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  // Counted per person: the owner's reading doesn't stop anyone else. (That the check runs is in api.test.ts.)
  assert.equal((await check(mina)).status, 403);
});

test("clean-up: sessions that have ended go when someone signs in, and running ones stay", async () => {
  const ana = await signIn(Keypair.random(), "Ana");
  const session = (hash: string, expires: string) => db.prepare("INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(hash, ana.id, expires);
  for (let i = 0; i < 5; i++) session(`old-${i}`, daysAgo(i + 0.001));
  session("almost-over", daysAgo(-0.01));
  await signIn(Keypair.random(), "Ben");
  const left = (db.prepare("SELECT token_hash FROM user_sessions WHERE user_id = ?").all(ana.id) as { token_hash: string }[]).map((s) => s.token_hash);
  assert.equal(left.length, 2);
  assert.ok(left.includes("almost-over"));
  assert.equal((await call(ana, "/me")).status, 200);
});

test("clean-up: the keys of a setup nobody finished go after a week, once nothing can use them", async () => {
  const owner = await signIn(Keypair.random(), "Olivia");
  const draft = (id: string, created: string) => {
    const key = () => encrypt(Keypair.random().secret());
    db.prepare(
      "INSERT INTO workspace_drafts (id, owner_user_id, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, owner.id, key(), key(), key(), created);
  };
  draft("drf_old", daysAgo(7.01));
  draft("drf_recent", daysAgo(6.99));
  draft("drf_new", now());
  const contract = () => StrKey.encodeContract(randomBytes(32));
  const create = (draftId: string) => call(owner, "/workspaces", { draftId, name: "Acme", token: contract(), policy: contract(), auditorId: 1, fromLedger: 1 });
  // Too old to be used, even before the clean-up has run: so what it deletes is never missed.
  const refused = await create("drf_old");
  assert.equal(refused.status, 404);
  assert.match(refused.json.error, /start over/);
  // The hourly job deletes it before it asks the network for anything. There is no network here.
  await keepAliveTick(db).catch(() => {});
  assert.deepEqual((db.prepare("SELECT id FROM workspace_drafts ORDER BY id").all() as { id: string }[]).map((d) => d.id), ["drf_new", "drf_recent"]);
  // A recent one still gets as far as the check of its contracts.
  assert.notEqual((await create("drf_recent")).status, 404);
});

test("keep-alive: a company's sealed claims contract and its code are renewed with the rest", async () => {
  const c = await company();
  const id = () => StrKey.encodeContract(randomBytes(32));
  const d = { wasmHashes: {}, underlying: { contractId: id() }, verifier: id(), auditorRegistry: id(), factory: id(), auditAnchor: id() } as unknown as Parameters<typeof contractKeys>[1];
  const keys = () => contractKeys(db, d).map((k) => k.toXDR("base64"));
  const before = keys();
  const sealed = id();
  db.prepare("INSERT INTO sealed_accounts (workspace_id, contract, secret_enc, status, created_at) VALUES (?, ?, ?, 'ready', ?)").run(c.id, sealed, encrypt("1"), now());
  const added = keys().filter((k) => !before.includes(k));
  for (const k of [instanceKey(sealed), codeKey(SEALED_PAY_WASM_SHA256)]) assert.ok(added.includes(k.toXDR("base64")));
});

test("leaving: the owner sees what someone is still owed before they go, and nobody else does", async () => {
  const c = await company();
  const [ben, max] = [await join(c, "Ben", "employee"), await join(c, "Max", "manager")];
  const pay = (id: string, amount: bigint, status: string) => {
    const p = { id, employee_id: "emp_ben", recipient_address: ben.address };
    db.prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, status) VALUES (?, ?, ?, ?, ?, ?)").run(id, `run_${id}`, p.employee_id, p.recipient_address, encAmount(amount, of.payslip(p)), status);
  };
  db.prepare("DELETE FROM employees WHERE user_id = ?").run(ben.id);
  db.prepare("INSERT INTO employees (id, workspace_id, user_id, title, salary_enc, pay_frequency, created_at) VALUES ('emp_ben', ?, ?, 'Baker', 'x', 'monthly', ?)").run(c.id, ben.id, now());
  for (const [id, status] of [["dec", "pending"], ["nov", "paid"]] as const) {
    db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, created_by, created_at) VALUES (?, ?, ?, 'draft', ?, ?)").run(`run_${id}`, c.id, id, c.owner.id, now());
    pay(id, 5n, status);
  }
  for (const status of ["flagged", "approved", "paid", "rejected"]) {
    const e = { id: `exp_leave_${status}`, employee_user_id: ben.id };
    db.prepare(
      `INSERT INTO expenses (id, workspace_id, employee_user_id, vendor, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, created_at)
       VALUES (?, ?, ?, 'Shop', ?, 'meals', 'manual', 'needs_approval', 1, '[]', ?, ?)`,
    ).run(e.id, c.id, ben.id, encAmount(7n, of.claim(e)), status, now());
  }
  const { status, json } = await call(c.owner, `/workspaces/${c.id}/members/${ben.id}/unpaid`);
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual(json.payslips, [{ id: "dec", runId: "run_dec", period: "dec", status: "pending", amount: "5" }]);
  assert.deepEqual(json.claims.map((e: { status: string; amount: string }) => [e.status, e.amount]).sort(), [["approved", "7"], ["flagged", "7"]]);
  for (const who of [ben, max]) assert.equal((await call(who, `/workspaces/${c.id}/members/${ben.id}/unpaid`)).status, 403);
});

test("company: asking again after a lost answer gives the company that was made, to its owner only", async () => {
  const [owner, other] = [await signIn(Keypair.random(), "Olivia"), await signIn(Keypair.random(), "Otto")];
  const [token, policy] = [StrKey.encodeContract(randomBytes(32)), StrKey.encodeContract(randomBytes(32))];
  const key = () => encrypt(Keypair.random().secret());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger,
      agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, anchor_writer_secret_enc, created_at)
     VALUES ('ws_lost', 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, ?, ?)`,
  ).run(owner.id, token, policy, key(), key(), key(), key(), now());
  // The draft went when the company was saved, and the name may have been changed since.
  const again = { draftId: "drf_gone", name: "Acme Studio", token, policy, auditorId: 1, fromLedger: 1 };
  const same = await call(owner, "/workspaces", again);
  assert.equal(same.status, 200);
  assert.deepEqual(same.json, { id: "ws_lost" });
  assert.equal((await call(other, "/workspaces", again)).status, 404);
  assert.equal((await call(owner, "/workspaces", { ...again, policy: StrKey.encodeContract(randomBytes(32)) })).status, 404);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE token_contract = ?").get(token) as { n: number }).n, 1);
});

test("addresses: a caller can't choose the address that counts, unless a proxy of ours stands in front", () => {
  const from = (headers: Record<string, string>, socket?: string | null) =>
    clientIp({ req: { header: (n: string) => headers[n] }, env: socket === undefined ? {} : { incoming: { socket: { remoteAddress: socket ?? undefined } } } } as never);
  const made = { "x-forwarded-for": "198.51.100.1, 198.51.100.2", "x-real-ip": "198.51.100.3" };
  withEnv({ VERCEL: undefined, LEDGERLINE_TRUST_PROXY: undefined }, () => {
    assert.equal(from(made, "203.0.113.7"), "203.0.113.7");
    assert.equal(from(made, null), "unknown", "never the header, even when the socket is gone");
    // In this process (tests, scripts) there is no socket, and nobody outside can call.
    assert.equal(from(made), "198.51.100.1");
    assert.equal(from({ "x-real-ip": "198.51.100.3" }), "198.51.100.3");
    assert.equal(from({}), "unknown");
  });
  // A proxy adds the address it saw to the end of whatever the caller sent.
  withEnv({ VERCEL: undefined, LEDGERLINE_TRUST_PROXY: "1" }, () => {
    assert.equal(from(made, "127.0.0.1"), "198.51.100.2");
    assert.equal(from({ "x-real-ip": "198.51.100.3" }, "127.0.0.1"), "127.0.0.1");
  });
  // Vercel writes the header itself.
  withEnv({ VERCEL: "1", LEDGERLINE_TRUST_PROXY: undefined }, () => {
    assert.equal(from({ "x-forwarded-for": "198.51.100.1" }, "127.0.0.1"), "198.51.100.1");
    assert.equal(from({ "x-real-ip": "198.51.100.3" }, "127.0.0.1"), "198.51.100.3");
  });
});

test("addresses: the plain server listens on this computer only, and counts by the real address", async () => {
  assert.deepEqual(listenOn({}), { port: 8787, hostname: "127.0.0.1" });
  assert.deepEqual(listenOn({ PORT: "9000", LEDGERLINE_HOST: "0.0.0.0" }), { port: 9000, hostname: "0.0.0.0" });
  let server!: ReturnType<typeof serve>;
  const at = await new Promise<AddressInfo>((ready) => (server = serve({ fetch: app.fetch, ...listenOn({ PORT: "0" }) }, ready)));
  try {
    assert.equal(at.address, "127.0.0.1");
    const challenge = (ip: string) =>
      fetch(`http://127.0.0.1:${at.port}/api/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip, "x-real-ip": ip },
        body: JSON.stringify({ address: Keypair.random().publicKey() }),
      });
    assert.equal((await challenge("198.51.100.1")).status, 200);
    db.exec("DELETE FROM rate_windows");
    useUp(LIMITS.challenge, limitKey("ip", "127.0.0.1"));
    for (const ip of ["198.51.100.2", "198.51.100.3"]) assert.equal((await challenge(ip)).status, 429, "another made-up address is still the same caller");
  } finally {
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise((closed) => server.close(closed));
  }
});
