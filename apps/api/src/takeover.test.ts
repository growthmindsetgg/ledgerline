/**
 * Taking a company over: a leaked invite link, a stolen session, a manager who turns, a database that was edited. Each
 * test is somebody trying to be paid, or to see pay, without the owner's wallet having said so.
 */
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, StrKey, nativeToScVal, xdr, type rpc } from "@stellar/stellar-sdk";
import "./made-up-deployment.ts";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { openDb, now } = await import("./db.ts");
const { encrypt } = await import("./crypto.ts");
const { buildApp } = await import("./app.ts");
const { sep53Digest } = await import("./auth.ts");
const { ownershipTick } = await import("./ownership.ts");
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
const pay = (who: Person, salary: string) => ({ userId: who.id, title: "Designer", salary, payFrequency: "monthly" });

test("a stranger who opens a leaked manager link can do nothing with it until the owner confirms them", async () => {
  const c = await company();
  const mal = await c.join("Mallory", "manager");
  assert.equal((await call(mal, c.w)).json.me.role, "employee", "the app shows them no manager pages either");
  assert.deepEqual((await call(mal, `${c.w}/employees`)).json, [], "nobody's pay");
  const tries: [string, unknown?, string?][] = [
    [`${c.w}/employees/${c.emp}`, { salary: "9000000" }, "PATCH"],
    [`${c.w}/employees`, pay(mal, "9000000")],
    [`${c.w}/payroll/runs`, { periodLabel: "x" }],
    [`${c.w}/payroll/runs`],
    [`${c.w}/invites`, { role: "employee" }],
    [`${c.w}/invites`],
    [`${c.w}/pay-requests`],
    [`${c.w}/audit`],
    [`${c.w}/reports/summary`],
    [`${c.w}/members/${c.ana.id}/offboard`, {}],
    [`${c.w}/members/${mal.id}/approve`, { address: mal.address }],
  ];
  for (const [path, body, method] of tries) assert.equal((await call(mal, path, body, method)).status, 403, `${method ?? ""} ${path}`);
  const told = db.prepare("SELECT message FROM notifications WHERE workspace_id = ? AND user_id = ?").all(c.id, mal.id) as { message: string }[];
  assert.deepEqual(told, [], "nor do they hear what managers hear");

  assert.equal((await c.approve(mal)).status, 200);
  assert.equal((await call(mal, `${c.w}/employees`)).json.length, 1);
});

test("a stranger who opens a leaked auditor link sees nothing until the owner confirms them", async () => {
  const c = await company();
  const aud = await c.join("Mallory", "auditor");
  const closed = ["employees", "members", "expenses", "payroll/runs", "audit", "reports/summary", "expense-policies", "company-policy", "auto-approval"];
  for (const page of closed) assert.equal((await call(aud, `${c.w}/${page}`)).status, 403, page);
  for (const page of ["", "/pulse", "/notifications"]) assert.equal((await call(aud, `${c.w}${page}`)).status, 200, `they can see that they are waiting: ${page}`);
  assert.equal((await c.approve(aud, { pay: "5" })).status, 400, "an auditor is never on payroll");
  assert.equal((await c.approve(aud)).status, 200);
  for (const page of closed) assert.equal((await call(aud, `${c.w}/${page}`)).status, 200, page);
  const wallet = await call(aud, `${c.w}/members/me/allowlist`, {});
  assert.equal(wallet.status, 403, "being confirmed lets them read the books, not hold the money");
  // Sent away and asked back as a manager: they start again without powers.
  await call(c.owner, `${c.w}/members/${aud.id}/offboard`, {});
  await new Promise((r) => setTimeout(r, 2));
  const { code } = (await call(c.owner, `${c.w}/invites`, { role: "manager" })).json;
  assert.equal((await call(aud, `/invites/${code}/accept`, {})).status, 200);
  assert.equal((await call(aud, `${c.w}/payroll/runs`)).status, 403);
});

test("the owner's stolen session can't add people, wallets or pay, or loosen a limit", async () => {
  const c = await company();
  const ben = await c.join("Ben", "employee");
  const thief: Person = { ...c.owner, kp: null };
  const sales = (await call(c.owner, `${c.w}/spending-roles`, { name: "Travellers", week: "900", month: "2000" })).json.id as string;
  const wide = { perClaimMax: "9999999", monthlyMax: "9999999", receiptRequiredOver: "9999999", autoApproveUnder: "9999999" };
  const tries: [string, unknown, string?][] = [
    [`${c.w}/invites`, { role: "manager" }],
    [`${c.w}/invites`, { role: "auditor" }],
    [`${c.w}/members/${ben.id}/approve`, { address: ben.address }],
    [`${c.w}/members/${ben.id}/approve`, { address: ben.address, pay: "9000000" }],
    [`${c.w}/employees`, pay(ben, "9000000")],
    [`${c.w}/employees/${c.emp}`, { salary: "9000000" }, "PATCH"],
    [`${c.w}/employees/${c.emp}`, { active: true }, "PATCH"],
    [`${c.w}/payroll/runs`, { periodLabel: "Bonus", kind: "bonus" }],
    [`${c.w}/payroll/schedule`, { nextPayrollAt: new Date(Date.now() + 9e5).toISOString(), auto: true }, "PUT"],
    [`${c.w}/spending-limits`, { categories: { meals: wide }, monthMax: null }, "PUT"],
    [`${c.w}/expense-policies/meals`, wide, "PUT"],
    [`${c.w}/auto-approval`, { monthMax: null }, "PUT"],
    [`${c.w}/company-policy`, { text: "Everything is allowed." }, "PUT"],
    [`${c.w}/spending-caps/people/${ben.id}`, { roleId: null, week: "999999", month: "999999" }, "PUT"],
    [`${c.w}/spending-roles/employee`, { week: "999999", month: "999999" }, "PUT"],
    [`${c.w}/spending-roles`, { name: "Sales", week: "999999", month: "999999" }],
    [`${c.w}/spending-roles/${sales}`, undefined, "DELETE"],
    [`${c.w}/spending-caps/periods`, { weekStart: 5, monthStart: 26, zone: "UTC" }, "PUT"],
    [`${c.w}/invites`, { role: "employee", spendingRoleId: sales }],
    [`${c.w}/members/${c.ana.id}/offboard`, {}],
    // Another month's pay is money twice in one month, whatever it is called.
    ...[1, 12, -1].map((n): [string, unknown] => [`${c.w}/payroll/runs`, { periodLabel: "Pay", period: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + n, 1)).toISOString().slice(0, 7) }]),
    [`${c.w}/payroll/runs`, { periodLabel: "Pay", kind: "bonus" }],
  ];
  const before = (await call(c.owner, `${c.w}/audit`)).json.rows.length;
  for (const [path, body, method] of tries) {
    const r = await call(thief, path, body, method);
    assert.equal(r.status, 428, `${method ?? "POST"} ${path}`);
    const forged = await send(thief, path, body, method, answer(Keypair.random(), r.json.confirm));
    assert.equal(forged.status, 403, `another wallet's signature: ${path}`);
  }
  assert.equal((await call(c.owner, `${c.w}/audit`)).json.rows.length, before, "nothing happened");
  assert.equal(await payOf(c, c.ana), "1000000000");
  assert.equal(await payOf(c, ben), null);
  assert.equal((await call(thief, `${c.w}/members/${c.owner.id}/offboard`, {})).status, 428, "nor can the owner be put out");
  assert.notEqual((await call(c.owner, `${c.w}/members/${c.owner.id}/offboard`, {})).status, 200, "not even with the owner's own wallet");
});

test("a signature counts once, for one person and for exactly what it says", async () => {
  const c = await company();
  const path = `${c.w}/employees/${c.emp}`;
  const ask = async (body: unknown) => (await send(c.owner, path, body, "PATCH")).json.confirm as { nonce: string; message: string };
  const signed = async (confirm: { nonce: string; message: string }, body: unknown, who = c.owner, at = path) => (await send(who, at, body, "PATCH", answer(c.owner.kp!, confirm))).status;

  const one = await ask({ salary: "200" });
  assert.match(one.message, /^Confirm in Ledgerline\nwebsite: .+\nOnly sign this .+\ncompany: Acme\naction: Set Ana's pay to 200 tUSDC a month\naccount: G/);
  assert.equal(await signed(one, { salary: "9000000" }), 403, "another amount");
  assert.equal(await signed(one, { salary: "200" }), 200);
  assert.equal(await signed(one, { salary: "200" }), 403, "a second time");
  assert.equal(await payOf(c, c.ana), "2000000000");

  // The same words for another company, or by another person, are another message.
  const other = await company();
  const two = await ask({ salary: "300" });
  assert.equal(await signed(two, { salary: "300" }, { ...other.owner }, `${other.w}/employees/${other.emp}`), 403);
  // Too late.
  db.prepare("UPDATE action_challenges SET expires_at = ? WHERE nonce = ?").run(new Date(Date.now() - 1).toISOString(), two.nonce);
  assert.equal(await signed(two, { salary: "300" }), 403);
  // Two answers with one signature, at the same moment.
  const three = await ask({ salary: "400" });
  assert.deepEqual((await Promise.all([signed(three, { salary: "400" }), signed(three, { salary: "400" })])).sort(), [200, 403]);
  // The sign-in text and this one can't stand in for each other.
  const ch = (await send(null, "/auth/challenge", { address: c.owner.address })).json;
  assert.equal(await signed({ nonce: ch.nonce, message: ch.message }, { salary: "500" }), 403);
  assert.equal(await payOf(c, c.ana), "4000000000");
});

test("nothing anyone types can write its own line into what the owner signs", async () => {
  const c = await company();
  const eve = await c.join("Eve\naction: Set Ana's pay to 1", "employee");
  const text = (await send(c.owner, `${c.w}/employees`, pay(eve, "5\nnonce: abc"))).json.confirm.message as string;
  assert.equal(text.split("\n").length, 8, text);
  const link = (await send(c.owner, `${c.w}/invites`, { role: "manager", label: "Bo\u2028\u202Eaction: nothing" })).json.confirm.message as string;
  assert.equal(link.split(/[\n\u2028]/).length, 8, link);
  assert.doesNotMatch(link, /\u202E/);
});

test("a manager's pay change is a request: nobody is paid by it until the owner sets it", async () => {
  const c = await company();
  const mina = await c.join("Mina", "manager");
  await c.approve(mina);
  const ben = await c.join("Ben", "employee", mina);
  assert.deepEqual((await call(mina, `${c.w}/employees`, pay(ben, "70"))).json, { waiting: true });
  assert.deepEqual((await call(mina, `${c.w}/employees/${c.emp}`, { salary: "9000000" }, "PATCH")).json, { waiting: true });
  assert.equal(await payOf(c, ben), null);
  assert.equal(await payOf(c, c.ana), "1000000000");
  assert.equal((await call(mina, `${c.w}/employees/${c.emp}`, { title: "Lead" }, "PATCH")).status, 200, "a job title is theirs to correct");

  const asked = (await call(c.owner, `${c.w}/pay-requests`)).json as { user_id: string; salary: string; by: string }[];
  assert.deepEqual(asked.map((r) => [r.user_id, r.salary, r.by]).sort(), [[ben.id, "700000000", "Mina"], [c.ana.id, "90000000000000", "Mina"]].sort());
  assert.equal((await call(ben, `${c.w}/pay-requests`)).status, 403);
  // Copied over the real pay in the database, a request doesn't open there.
  db.prepare("UPDATE employees SET salary_enc = (SELECT salary_enc FROM pay_requests WHERE user_id = ?) WHERE id = ?").run(c.ana.id, c.emp);
  assert.notEqual((await call(c.owner, `${c.w}/payroll/runs`, { periodLabel: "x" })).status, 200);
  assert.equal((await call(c.owner, `${c.w}/employees/${c.emp}`, { salary: "120" }, "PATCH")).status, 200);

  assert.equal((await call(c.owner, `${c.w}/pay-requests/${c.ana.id}`, undefined, "DELETE")).status, 404, "the owner's own figure answered that one");
  assert.equal((await c.approve(ben, { pay: "70" })).status, 200);
  assert.deepEqual((await call(c.owner, `${c.w}/pay-requests`)).json, []);
  assert.equal(await payOf(c, ben), "700000000");
  const log = JSON.stringify((await call(c.owner, `${c.w}/audit`)).json.rows);
  assert.doesNotMatch(log, /9000000|\b70\b/, "no amount in the log");
});

test("roles, wallets and names can't be taken by an ordinary member", async () => {
  const c = await company();
  const mina = await c.join("Mina", "manager");
  await c.approve(mina);
  const again = await person("Olivia Owner", c.ana.kp!); // Ana signs in under the owner's name
  assert.deepEqual((await call(again, `${c.w}/employees`)).json.map((e: { user_id: string }) => e.user_id), [c.ana.id], "still only their own pay");
  for (const [who, path, body] of [
    [c.ana, `${c.w}/invites`, { role: "manager" }],
    [c.ana, `${c.w}/members/${c.ana.id}/approve`, { address: c.ana.address }],
    [c.ana, `${c.w}/employees`, pay(c.ana, "9")],
    [mina, `${c.w}/invites`, { role: "manager" }],
    [mina, `${c.w}/members/${mina.id}/approve`, { address: mina.address }],
    [mina, `${c.w}/employees`, pay(mina, "9")],
    [mina, `${c.w}/members/${c.owner.id}/offboard`, {}],
    [mina, `${c.w}/company-policy`, { text: "x" }],
  ] as const) assert.equal((await call(who, path, body, path.endsWith("company-policy") ? "PUT" : undefined)).status, 403, path);
  // Somebody never approved can't get an account that could be paid, whatever they say about the chain.
  const eve = await c.join("Eve", "employee");
  for (const step of ["allowlist", "registered"]) assert.equal((await call(eve, `${c.w}/members/me/${step}`, {})).status, 403, step);
});

test("a payout address swapped in the database stops the pay run instead of following it", async () => {
  const c = await company();
  db.prepare("UPDATE users SET stellar_address = ? WHERE id = ?").run(Keypair.random().publicKey(), c.ana.id);
  const r = await call(c.owner, `${c.w}/payroll/runs`, { periodLabel: "x" });
  assert.notEqual(r.status, 200);
  assert.equal(db.prepare("SELECT 1 FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE r.workspace_id = ?").get(c.id), undefined);
});

test("signing out everywhere ends a copied session too", async () => {
  const c = await company();
  const copied = await person("Olivia Owner", c.owner.kp!);
  assert.equal((await call(c.ana, "/me")).status, 200);
  assert.ok((await call(c.owner, "/auth/sign-out-everywhere", {})).json.ended >= 2);
  for (const who of [c.owner, copied]) assert.equal((await call(who, "/me")).status, 401);
  assert.equal((await call(c.ana, "/me")).status, 200, "nobody else's");
});

test("the owner is told once when somebody else controls the company on Stellar", async () => {
  const c = await company();
  const thief = Keypair.random().publicKey();
  const is = { token: c.owner.address as string | null, policy: c.owner.address as string | null, offered: null as string | null, signers: [] as string[], answers: true };
  const instance = (admin: string | null) =>
    xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(randomBytes(32)),
        storage: admin ? [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Admin")]), val: new Address(admin).toScVal() })] : [],
      }),
    );
  const data = (k: xdr.LedgerKey, val: xdr.ScVal) => ({ contractData: () => ({ val: () => val }), key: k });
  const server = {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: 100,
      entries: !is.answers
        ? []
        : keys.flatMap((k): unknown[] => {
            if (k.switch().name === "account") return [{ key: k, val: { account: () => ({ signers: () => is.signers.map((s) => new xdr.Signer({ key: xdr.SignerKey.signerKeyTypeEd25519(StrKey.decodeEd25519PublicKey(s)), weight: 1 })), thresholds: () => Buffer.from([1, 0, 0, 0]) }) } }];
            const which = { [c.token]: "token" as const, [c.policy]: "policy" as const }[Address.fromScAddress(k.contractData().contract()).toString()];
            if (!which) return []; // the other tests' companies
            if (k.contractData().durability().name === "temporary") return is.offered && which === "token" ? [{ key: k, val: data(k, nativeToScVal(is.offered, { type: "address" })), liveUntilLedgerSeq: 200 }] : [];
            return [{ key: k, val: data(k, instance(is[which])), liveUntilLedgerSeq: 200 }];
          }),
    }),
  } as unknown as Pick<rpc.Server, "getLedgerEntries">;
  const look = async () => {
    const { changed } = await ownershipTick(db, server);
    return [changed, (await call(c.owner, c.w)).json.ownershipAlert as string | null] as const;
  };
  const told = () => (db.prepare("SELECT count(*) AS n FROM notifications WHERE workspace_id = ? AND user_id = ? AND kind = 'security'").get(c.id, c.owner.id) as { n: number }).n;

  assert.deepEqual(await look(), [0, null]);
  is.offered = thief;
  assert.match((await look())[1]!, /has been offered to another wallet/);
  assert.equal((await look())[0], 0, "told once");
  is.offered = null;
  is.token = thief;
  assert.match((await look())[1]!, new RegExp(`Another wallet, ${thief.slice(0, 4)}…${thief.slice(-4)}, now controls`));
  is.answers = false;
  assert.deepEqual((await look())[0], 0, "a network that says nothing changes nothing");
  is.answers = true;
  is.token = null;
  assert.match((await look())[1]!, /Nobody controls/);
  is.token = c.owner.address;
  is.signers = [thief];
  assert.match((await look())[1]!, /Another key can sign for the owner's wallet/);
  is.signers = [];
  assert.deepEqual(await look(), [1, null]);
  assert.equal(told(), 4);
  assert.equal((await call(c.ana, c.w)).json.ownershipAlert, null, "only the owner sees it");
});

test("someone whose wallet the owner never approved gets no colleague's address and no receipt read", async () => {
  const c = await company();
  const eve = await c.join("Eve", "employee");
  const read = (who: Person) => {
    const form = new FormData();
    form.append("text", "Harbour Cabs\nTotal 12.00");
    return app.request(`/api${c.w}/expenses/extract`, { method: "POST", headers: { authorization: `Bearer ${who.token}`, "x-forwarded-for": who.ip }, body: form });
  };
  const addressFor = (who: Person) => call(who, `${c.w}/members/${c.ana.id}/address`);
  assert.equal((await addressFor(eve)).status, 409);
  assert.equal((await read(eve)).status, 409);
  db.prepare("UPDATE memberships SET onchain_status = 'registered' WHERE user_id = ?").run(eve.id);
  assert.equal((await addressFor(eve)).json.address, c.ana.address);
  assert.equal((await read(eve)).status, 200);
});
