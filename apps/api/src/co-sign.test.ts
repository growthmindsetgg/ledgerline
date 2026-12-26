/**
 * Two-person signing: with a co-signer, a stolen owner's key alone moves nothing and changes nothing. The network is a
 * stand-in here; the real one was tried with throwaway accounts (docs/two-person-signing.md).
 */
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Keypair, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import type { SigningRules } from "@ledgerline/core";
import "./made-up-deployment.ts";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { openDb, now } = await import("./db.ts");
const { encrypt } = await import("./crypto.ts");
const { buildApp } = await import("./app.ts");
const { sep53Digest } = await import("./auth.ts");
const db = openDb();
const app = buildApp(db);

/** `kp`: the wallet that signs what this person is asked to confirm. Null is a stolen session: the token and no wallet. */
interface Person { id: string; token: string; address: string; kp: Keypair | null; ip: string }
interface Reply { status: number; json: any }
let people = 0;

async function send(who: Person | null, path: string, body?: unknown, method = body === undefined ? "GET" : "POST", extra: Record<string, string> = {}): Promise<Reply> {
  const r = await app.request(`/api${path}`, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": who?.ip ?? `198.51.100.${++people % 250}`, ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  return { status: r.status, json: t ? JSON.parse(t) : null };
}
const answer = (kp: Keypair, confirm: { nonce: string; message: string }) => ({ "x-confirm-nonce": confirm.nonce, "x-confirm-signature": kp.sign(sep53Digest(confirm.message)).toString("base64") });
/** As the app does it: what has to be confirmed is signed and sent again. */
async function call(who: Person | null, path: string, body?: unknown, method?: string): Promise<Reply> {
  const r = await send(who, path, body, method);
  return r.status === 428 && who?.kp ? send(who, path, body, method, answer(who.kp, r.json.confirm)) : r;
}
async function person(name: string, kp = Keypair.random()): Promise<Person> {
  const ch = (await send(null, "/auth/challenge", { address: kp.publicKey() })).json;
  const v = (await send(null, "/auth/verify", { address: kp.publicKey(), signature: kp.sign(sep53Digest(ch.message)).toString("base64"), nonce: ch.nonce, displayName: name })).json;
  return { id: v.user.id, token: v.token, address: kp.publicKey(), kp, ip: `203.0.113.${++people % 250}` };
}

async function company() {
  const owner = await person("Olivia Owner");
  const id = `ws_${randomBytes(6).toString("hex")}`;
  const [key, contract] = [() => encrypt(Keypair.random().secret()), () => StrKey.encodeContract(randomBytes(32))];
  const [token, policy] = [contract(), contract()];
  db.prepare(
    "INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at) VALUES (?, 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, ?)",
  ).run(id, owner.id, token, policy, key(), key(), key(), now());
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, joined_name, created_at) VALUES (?, ?, 'owner', 'Olivia Owner', ?)").run(id, owner.id, now());
  const w = `/workspaces/${id}`;
  const join = async (name: string, role: string, by = owner) => {
    const p = await person(name);
    const { json } = await call(by, `${w}/invites`, { role });
    assert.equal((await call(p, `/invites/${json.code}/accept`, {})).status, 200);
    return p;
  };
  const approve = (p: Person, more: object = {}) => call(owner, `${w}/members/${p.id}/approve`, { address: p.address, ...more });
  const ana = await join("Ana", "employee");
  assert.equal((await approve(ana, { pay: "100" })).status, 200);
  db.prepare("UPDATE memberships SET onchain_status = 'registered' WHERE user_id = ?").run(ana.id);
  const [emp] = (await call(owner, `${w}/employees`)).json as { id: string; salary: string }[];
  assert.equal(emp!.salary, "1000000000", "approved and on payroll with one signature");
  return { id, w, owner, ana, emp: emp!.id, join, approve, token, policy };
}
type Company = Awaited<ReturnType<typeof company>>;
const payOf = async (c: Company, who: Person) => (await call(c.owner, `${c.w}/employees`)).json.find((e: { user_id: string }) => e.user_id === who.id)?.salary ?? null;
const { controlProblem } = await import("./ownership.ts");
const { network } = await import("./routes/co-sign.ts");
const { TESTNET } = await import("@ledgerline/core");

const alone: SigningRules = { master: 1, low: 0, medium: 0, high: 0, signers: [] };
const two = (...keys: string[]): SigningRules => ({ master: 1, low: 2, medium: 2, high: 2, signers: keys.map((key) => ({ key, weight: 1 })) });
const chain = (rules: SigningRules | null) => { network.signing = async () => rules; };

/** A company whose owner signs with Ben. */
async function pair() {
  const c = await company();
  const ben = await c.join("Ben", "manager");
  assert.equal((await c.approve(ben)).status, 200);
  chain(two(ben.address));
  const on = await call(c.owner, `${c.w}/co-sign/refresh`, {});
  assert.deepEqual([on.status, on.json?.signers], [200, [ben.address]], JSON.stringify(on.json));
  return { ...c, ben };
}
/** A transaction the owner has signed. */
function signed(kp: Keypair, seconds = 1800): string {
  const t = new TransactionBuilder(new Account(kp.publicKey(), "1"), { fee: "100", networkPassphrase: TESTNET.passphrase }).addOperation(Operation.bumpSequence({ bumpTo: "5" })).setTimeout(seconds).build();
  t.sign(kp);
  return t.toXDR();
}
const hashSigned = (kp: Keypair, x: string) => kp.sign(TransactionBuilder.fromXDR(x, TESTNET.passphrase).hash()).toString("base64");

test("the app follows the account: on, off, and never for a key the owner didn't approve", async () => {
  const c = await company();
  const ben = await c.join("Ben", "manager");
  const list = async () => (await call(c.owner, `${c.w}/co-sign`)).json;
  assert.ok(!(await list()).people.some((p: { address: string }) => p.address === ben.address), "not before the owner approved the wallet");
  await c.approve(ben);
  assert.ok((await list()).people.some((p: { address: string }) => p.address === ben.address));

  chain(null);
  assert.equal((await call(c.owner, `${c.w}/co-sign/refresh`, {})).status, 503);
  chain(two(Keypair.random().publicKey()));
  assert.equal((await call(c.owner, `${c.w}/co-sign/refresh`, {})).status, 409, "a stranger's key is never a co-signer");
  chain({ ...two(ben.address), high: 1 });
  assert.equal((await call(c.owner, `${c.w}/co-sign/refresh`, {})).status, 409, "one signature could still change the signers");
  assert.deepEqual((await list()).signers, []);

  chain(two(ben.address));
  assert.equal((await call(ben, `${c.w}/co-sign/refresh`, {})).status, 403, "only the owner");
  assert.equal((await call(c.owner, `${c.w}/co-sign/refresh`, {})).status, 200);
  assert.equal((await call(ben, c.w)).json.coSigns, true);
  assert.equal((await call(c.ana, c.w)).json.coSigns, false);
  chain(alone);
  assert.deepEqual((await call(c.owner, `${c.w}/co-sign/refresh`, {})).json.signers, []);
  assert.equal((await call(ben, c.w)).json.coSigns, false);
});

test("a transaction goes to the co-signer and the signature comes back", async () => {
  const c = await pair();
  const [mine, req] = [signed(c.owner.kp!), `${c.w}/co-sign/requests`];
  assert.equal((await call(c.owner, req, { kind: "transaction", payload: signed(Keypair.random()) })).status, 400, "somebody else's transaction");
  assert.equal((await call(c.ben, req, { kind: "transaction", payload: mine })).status, 403, "only the owner asks");
  const made = await call(c.owner, req, { kind: "transaction", payload: mine });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.deepEqual(made.json.people, ["Ben"]);
  const one = `${req}/${made.json.id}`;

  assert.deepEqual((await call(c.ana, req)).json.requests, [], "nobody else sees it");
  assert.equal((await call(c.ana, `${one}/sign`, { signature: hashSigned(c.ana.kp!, mine) })).status, 403);
  assert.equal((await call(c.ana, `${one}/stop`, {})).status, 403);
  const seen = (await call(c.ben, req)).json;
  assert.deepEqual([seen.owner, seen.requests[0].payload], [c.owner.address, mine]);
  assert.equal((await call(c.ben, `${one}/sign`, { signature: hashSigned(c.owner.kp!, mine) })).status, 403, "the owner's own signature isn't a second one");
  assert.equal((await call(c.ben, `${one}/sign`, { signature: hashSigned(c.ben.kp!, signed(c.owner.kp!, 900)) })).status, 403, "signed something else");
  assert.equal((await call(c.owner, one)).json.status, "open");
  const signature = hashSigned(c.ben.kp!, mine);
  assert.equal((await call(c.ben, `${one}/sign`, { signature })).status, 200);
  assert.deepEqual((await call(c.owner, one)).json, { status: "signed", address: c.ben.address, signature });
  assert.equal((await call(c.ben, `${one}/sign`, { signature })).status, 409, "once");
  const kept = db.prepare("SELECT payload_enc FROM co_sign_requests WHERE id = ?").get(made.json.id) as { payload_enc: string };
  assert.ok(!kept.payload_enc.includes(mine.slice(0, 40)), "encrypted at rest");
});

test("a request can be declined, cancelled, or run out", async () => {
  const c = await pair();
  const req = `${c.w}/co-sign/requests`;
  const ask = async () => { const payload = signed(c.owner.kp!); return { payload, at: `${req}/${(await call(c.owner, req, { kind: "transaction", payload })).json.id}` }; };
  for (const [who, status] of [[c.ben, "declined"], [c.owner, "cancelled"]] as const) {
    const { payload, at } = await ask();
    await call(who, `${at}/stop`, {});
    assert.equal((await call(c.owner, at)).json.status, status);
    assert.equal((await call(c.ben, `${at}/sign`, { signature: hashSigned(c.ben.kp!, payload) })).status, 409);
  }
  const { payload, at } = await ask();
  db.prepare("UPDATE co_sign_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(at.split("/").pop()!);
  assert.equal((await call(c.owner, at)).json.status, "expired");
  assert.deepEqual((await call(c.ben, req)).json.requests, []);
  assert.equal((await call(c.ben, `${at}/sign`, { signature: hashSigned(c.ben.kp!, payload) })).status, 409);
  const other = await pair();
  assert.equal((await call(other.owner, `${other.w}/co-sign/requests/${at.split("/").pop()}`)).status, 404, "another company's owner");
});

test("what the owner confirms in the app needs the second signature too", async () => {
  const c = await pair();
  const [path, change] = [`${c.w}/employees/${c.emp}`, { salary: "250" }];
  const first = await send(c.owner, path, change, "PATCH");
  assert.deepEqual([first.status, first.json.confirm?.cosign], [428, true], JSON.stringify(first.json));
  const { message } = first.json.confirm;
  const own = answer(c.owner.kp!, first.json.confirm);
  const second = (kp: Keypair) => ({ ...own, "x-confirm-cosignature": kp.sign(sep53Digest(message)).toString("base64") });
  assert.equal((await send(c.owner, path, change, "PATCH", own)).status, 403, "a stolen key alone");
  assert.equal((await send(c.owner, path, change, "PATCH", second(c.owner.kp!))).status, 403, "the same key twice");
  assert.equal((await send(c.owner, path, change, "PATCH", second(c.ana.kp!))).status, 403, "a member who isn't the co-signer");
  assert.equal(await payOf(c, c.ana), "1000000000");

  const asked = await call(c.owner, `${c.w}/co-sign/requests`, { kind: "message", payload: message, signature: own["x-confirm-signature"] });
  assert.equal(asked.status, 201, JSON.stringify(asked.json));
  const bens = c.ben.kp!.sign(sep53Digest(message)).toString("base64");
  assert.equal((await call(c.ben, `${c.w}/co-sign/requests/${asked.json.id}/sign`, { signature: bens })).status, 200);
  assert.equal((await send(c.owner, path, change, "PATCH", { ...own, "x-confirm-cosignature": bens })).status, 200);
  assert.equal(await payOf(c, c.ana), "2500000000");
  assert.notEqual((await send(c.owner, path, { salary: "900" }, "PATCH", { ...own, "x-confirm-cosignature": bens })).status, 200, "both signatures work once, for that one change");
});

test("only a confirmation the owner signed is passed on", async () => {
  const c = await pair();
  const req = `${c.w}/co-sign/requests`;
  const say = (payload: string, kp: Keypair) => call(c.owner, req, { kind: "message", payload, signature: kp.sign(sep53Digest(payload)).toString("base64") });
  assert.equal((await say("Sign in to another website", c.owner.kp!)).status, 400);
  const { message } = (await send(c.owner, `${c.w}/employees/${c.emp}`, { salary: "250" }, "PATCH")).json.confirm;
  assert.equal((await say(message, c.ana.kp!)).status, 400);
});

test("a co-signer can't be taken off the team while the owner's account needs them", async () => {
  const c = await pair();
  const r = await send(c.owner, `${c.w}/members/${c.ben.id}/offboard`, {}, "POST");
  const done = r.status === 428 ? await send(c.owner, `${c.w}/members/${c.ben.id}/offboard`, {}, "POST", { ...answer(c.owner.kp!, r.json.confirm), "x-confirm-cosignature": c.ben.kp!.sign(sep53Digest(r.json.confirm.message)).toString("base64") }) : r;
  assert.equal(done.status, 409, JSON.stringify(done.json));
});

test("the hourly look knows the chosen co-signer and still raises the alarm about any other key", () => {
  const [owner, ben, thief] = [0, 1, 2].map(() => Keypair.random().publicKey()) as [string, string, string];
  const say = (rules: SigningRules, chosen: string[]) =>
    controlProblem(owner, { tokenAdmin: { known: true, admin: owner }, policyAdmin: { known: true, admin: owner }, pending: [], otherSigners: rules.signers.map((s) => s.key), signing: rules } as never, chosen);
  assert.match(say(two(ben), [])!, /can sign for the owner's wallet/);
  assert.match(say(two(ben, thief), [ben])!, new RegExp(thief.slice(-4)));
  assert.match(say({ ...two(ben), medium: 1 }, [ben])!, /no longer needs two signatures/);
});
