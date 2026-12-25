/** Who the company's fee account pays for, what it refuses, and its limits. The chain is stubbed; no network. */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Account, Asset, Contract, FeeBumpTransaction, Keypair, Networks, SorobanDataBuilder, StrKey, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { MAX_INCLUSION_FEE, assertSponsoredSetup } from "@ledgerline/core";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { openDb, now } = await import("./db.ts");
const { buildApp } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
const { sep53Digest } = await import("./auth.ts");
const { encrypt } = await import("./crypto.ts");
const { LIMITS } = await import("./ratelimit.ts");
const { COMPANY_DAILY, PERSON_DAILY, coveredBy, setSponsorChain } = await import("./sponsor.ts");

const db = openDb(":memory:");
const app = withWallets(buildApp(db));
const contractId = () => StrKey.encodeContract(Keypair.random().rawPublicKey());
const token = contractId();
const USD = `tUSDC:${Keypair.random().publicKey()}`;
const XLM = 10_000_000n;

let spare: bigint | null = 10_000n * XLM;
let sequence = "41";
let funded: string[] = [];
let needs = { account: true, assets: [USD] };
beforeEach(() => {
  spare = 10_000n * XLM;
  funded = [];
  needs = { account: true, assets: [USD] };
  db.exec("DELETE FROM rate_windows; DELETE FROM notifications");
  setSponsorChain({
    spare: async () => (spare === null ? null : { spare, sequence }),
    needs: async () => needs,
    fund: async (a) => {
      funded.push(a);
      spare = 10_000n * XLM;
    },
    covered: async () => ({ contracts: new Set([token]), assets: new Set([USD]) }),
  });
});

const call = async (path: string, token: string | null, body?: unknown) => {
  const res = await app.request(path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: (await res.json()) as { xdr?: string | null; error?: string; sponsor?: { address: string; spare: string; low: boolean } | null } };
};

interface Person { kp: Keypair; id: string; token: string }
async function person(name: string): Promise<Person> {
  const kp = Keypair.random();
  const post = async (path: string, body: unknown) => (await app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  const ch = (await post("/api/auth/challenge", { address: kp.publicKey() })) as { message: string };
  const r = (await post("/api/auth/verify", { address: kp.publicKey(), signature: kp.sign(sep53Digest(ch.message)).toString("base64"), displayName: name })) as { token: string; user: { id: string } };
  return { kp, id: r.user.id, token: r.token };
}
let n = 0;
async function company() {
  const owner = await person("Olivia");
  const ws = `ws_${++n}`;
  const k = encrypt(Keypair.random().secret());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at)
     VALUES (?, 'Acme', ?, ?, 'CPOLICY', 1, 1, ?, ?, ?, ?)`,
  ).run(ws, owner.id, token, k, k, k, now());
  join(ws, owner, "owner", "registered");
  return { ws, owner };
}
const join = (ws: string, p: Person, role: string, onchain: string, status = "active") =>
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, status, onchain_status, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(ws, p.id, role, status, onchain, now());

function signed(p: Person, contract = token, resourceFee = "1000000"): string {
  const t = new TransactionBuilder(new Account(p.kp.publicKey(), "1"), { fee: MAX_INCLUSION_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call("merge"))
    .setSorobanData(new SorobanDataBuilder().setResourceFee(resourceFee).build())
    .setTimeout(180)
    .build();
  t.sign(p.kp);
  return t.toXDR();
}

test("an employee's signed transaction comes back with the company paying, and nothing else changed", async () => {
  const { ws, owner } = await company();
  const ana = await person("Ana");
  join(ws, ana, "employee", "registered");
  spare = null; // a company from before this existed: its fee account is made on first use
  const x = signed(ana);
  const r = await call(`/api/workspaces/${ws}/sponsor/cover`, ana.token, { xdr: x });
  assert.equal(r.status, 200, r.data.error);
  const bump = TransactionBuilder.fromXDR(r.data.xdr!, Networks.TESTNET) as FeeBumpTransaction;
  assert.ok(bump instanceof FeeBumpTransaction);
  assert.equal(bump.innerTransaction.toXDR(), x);
  assert.deepEqual(funded, [bump.feeSource]);
  assert.ok(Keypair.fromPublicKey(bump.feeSource).verify(bump.hash(), bump.signatures[0]!.signature()));
  // The same account next time, funded once, and the one the owner sees.
  const again = await call(`/api/workspaces/${ws}/sponsor/cover`, ana.token, { xdr: x });
  assert.equal((TransactionBuilder.fromXDR(again.data.xdr!, Networks.TESTNET) as FeeBumpTransaction).feeSource, bump.feeSource);
  assert.equal(funded.length, 1);
  const seen = (await call(`/api/workspaces/${ws}/sponsor`, owner.token)).data.sponsor!;
  assert.deepEqual(seen, { address: bump.feeSource, spare: String(10_000n * XLM), low: false });
  // Its secret is encrypted at rest and belongs to no other role.
  const row = db.prepare("SELECT s.secret_enc, w.agent_secret_enc FROM fee_sponsors s JOIN workspaces w ON w.id = s.workspace_id WHERE w.id = ?").get(ws) as Record<string, string>;
  assert.ok(!/^S[A-Z2-7]{55}$/.test(row.secret_enc!) && row.secret_enc !== row.agent_secret_enc);
});

test("only this company's approved managers and employees are covered", async () => {
  const { ws, owner } = await company();
  const { ws: elsewhere } = await company();
  const [ana, mo, leaving, gone, unapproved, auditor, outsider] = await Promise.all(["Ana", "Mo", "Lee", "Gus", "Una", "Avery", "Zed"].map(person)) as [Person, Person, Person, Person, Person, Person, Person];
  join(ws, ana, "employee", "registered");
  join(ws, mo, "manager", "registered");
  join(ws, leaving, "employee", "registered", "offboarding");
  join(ws, gone, "employee", "removed", "offboarded");
  join(ws, unapproved, "employee", "pending");
  join(ws, auditor, "auditor", "pending");
  const cover = (p: Person, w = ws) => call(`/api/workspaces/${w}/sponsor/cover`, p.token, { xdr: signed(p) });
  const setup = (p: Person) => call(`/api/workspaces/${ws}/sponsor/setup`, p.token, { assets: [USD] });
  for (const p of [ana, mo, leaving]) assert.equal((await cover(p)).status, 200); // someone leaving can still cash out
  for (const p of [gone, unapproved, auditor, outsider, owner]) {
    assert.equal((await cover(p)).status, 403);
    assert.equal((await setup(p)).status, 403);
  }
  assert.match((await setup(unapproved)).data.error!, /approve your wallet/);
  assert.equal((await cover(ana, elsewhere)).status, 403);
  assert.equal((await call(`/api/workspaces/${ws}/sponsor/cover`, null, { xdr: signed(ana) })).status, 401);
  // Approved for one address: setup opens now. Approved for another: it doesn't.
  const approve = (address: string) => db.prepare("INSERT OR REPLACE INTO member_approvals (workspace_id, user_id, address, approved_by, approved_at) VALUES (?, ?, ?, ?, ?)").run(ws, unapproved.id, address, owner.id, now());
  approve(ana.kp.publicKey());
  assert.equal((await setup(unapproved)).status, 403);
  approve(unapproved.kp.publicKey());
  assert.equal((await setup(unapproved)).status, 200);
  // The balance is the owner's to see.
  for (const p of [ana, mo, auditor, outsider]) assert.equal((await call(`/api/workspaces/${ws}/sponsor`, p.token)).status, 403);
});

test("a transaction the company doesn't cover is refused, with the reason", async () => {
  const { ws } = await company();
  const [ana, bo] = [await person("Ana"), await person("Bo")];
  join(ws, ana, "employee", "registered");
  join(ws, bo, "employee", "registered");
  const cover = (xdr: string) => call(`/api/workspaces/${ws}/sponsor/cover`, ana.token, { xdr });
  assert.deepEqual([(await cover("nonsense")).status, (await cover(signed(bo))).status, (await cover(signed(ana, contractId()))).status], [400, 403, 403]);
  assert.equal((await cover("A".repeat(200_001))).status, 400);
  const dear = await cover(signed(ana, token, "19000000"));
  assert.deepEqual([dear.status, dear.data.error], [403, "its fee is above the 2 XLM limit"]);
  const left = db.prepare("SELECT count(*) AS n FROM rate_windows WHERE scope LIKE 'sponsor.person' OR scope LIKE 'sponsor.company'").get() as { n: number };
  assert.equal(left.n, 0, "refusals use up nobody's daily limit");
});

test("daily limits hold per person and per company, even asked all at once", async () => {
  const { ws } = await company();
  const [ana, bo] = [await person("Ana"), await person("Bo")];
  join(ws, ana, "employee", "registered");
  join(ws, bo, "employee", "registered");
  const cover = (p: Person) => call(`/api/workspaces/${ws}/sponsor/cover`, p.token, { xdr: signed(p, token, "17000000") });
  const each = 19_000_000; // 1.7 XLM of resources and twice the 0.1 XLM inclusion fee
  const fits = Math.floor(PERSON_DAILY.limit / each);
  const all = await Promise.all(Array.from({ length: fits + 5 }, () => cover(ana)));
  assert.equal(all.filter((r) => r.status === 200).length, fits);
  assert.match(all.find((r) => r.status === 429)!.data.error!, /you've reached today's limit/);
  assert.equal((await cover(bo)).status, 200, "one person's limit is not another's");
  db.prepare("UPDATE rate_windows SET calls = ? WHERE scope = ?").run(COMPANY_DAILY.limit - 1, COMPANY_DAILY.scope);
  const last = await cover(bo);
  assert.deepEqual([last.status, /your company has reached/.test(last.data.error!)], [429, true]);
  // A loop is stopped on calls alone.
  const loop = await Promise.all(Array.from({ length: LIMITS.sponsorCover.limit + 1 }, () => cover(ana)));
  assert.ok(loop.some((r) => /Too many requests/.test(r.data.error ?? "")));
});

test("the owner is told once when the account runs low, and an empty one says so", async () => {
  const { ws, owner } = await company();
  const ana = await person("Ana");
  join(ws, ana, "employee", "registered");
  const cover = () => call(`/api/workspaces/${ws}/sponsor/cover`, ana.token, { xdr: signed(ana) });
  spare = 49n * XLM;
  assert.deepEqual([(await cover()).status, (await cover()).status], [200, 200]);
  const notes = db.prepare("SELECT user_id, link FROM notifications WHERE workspace_id = ? AND kind = 'sponsor'").all(ws) as { user_id: string; link: string }[];
  assert.deepEqual(notes.map((x) => [x.user_id, x.link]), [[owner.id, "/treasury"]]);
  assert.equal((await call(`/api/workspaces/${ws}/sponsor`, owner.token)).data.sponsor!.low, true);
  spare = 1000n;
  for (const r of [await cover(), await call(`/api/workspaces/${ws}/sponsor/setup`, ana.token, { assets: [USD] })]) {
    assert.equal(r.status, 503);
    assert.match(r.data.error!, /out of XLM/);
  }
});

test("setup opens the person's own account and trustlines, and passes the check their device makes", async () => {
  const { ws } = await company();
  const ana = await person("Ana");
  join(ws, ana, "employee", "registered");
  const setup = (assets: string[]) => call(`/api/workspaces/${ws}/sponsor/setup`, ana.token, { assets });
  const r = await setup([USD]);
  assert.equal(r.status, 200, r.data.error);
  assertSponsoredSetup(r.data.xdr!, ana.kp.publicKey(), [USD]);
  const t = TransactionBuilder.fromXDR(r.data.xdr!, Networks.TESTNET) as Transaction;
  assert.deepEqual(t.operations.map((o) => o.type), ["beginSponsoringFutureReserves", "createAccount", "changeTrust", "endSponsoringFutureReserves"]);
  assert.ok(Keypair.fromPublicKey(t.source).verify(t.hash(), t.signatures[0]!.signature()));
  assert.ok(Number(t.timeBounds!.maxTime) <= Date.now() / 1000 + 121, "it can't be kept for later");
  needs = { account: false, assets: [] };
  assert.equal((await setup([USD])).data.xdr, null);
  assert.equal((await setup([`SCAM:${ana.kp.publicKey()}`])).status, 403);
  assert.equal((await setup([])).status, 400);
});

test("people joining at once take turns, and one who never signs doesn't hold up the rest", { timeout: 30_000 }, async () => {
  const { ws } = await company();
  const people = await Promise.all(["Ana", "Bo", "Cy"].map(person));
  for (const p of people) join(ws, p, "employee", "registered");
  const setup = async (p: Person) => {
    const r = await call(`/api/workspaces/${ws}/sponsor/setup`, p.token, { assets: [USD] });
    return (TransactionBuilder.fromXDR(r.data.xdr!, Networks.TESTNET) as Transaction).sequence;
  };
  sequence = "41";
  const first = await setup(people[0]!);
  assert.deepEqual([first, await setup(people[0]!)], ["42", "42"], "asking again is no wait for yourself");
  const second = setup(people[1]!);
  setTimeout(() => (sequence = "42"), 700); // the first one lands
  assert.equal(await second, "43");
  const t0 = Date.now();
  assert.equal(await setup(people[2]!), "43", "the second never landed");
  assert.ok(Date.now() - t0 > 5_000);
  sequence = "41";
});

test("what is covered: the company's token, sealed claims, tUSDC and the app's investing contracts", () => {
  const d = { underlying: { asset: USD, contractId: "CUSD" } };
  const bare = coveredBy({ token_contract: "CTOK" }, d, null, null);
  assert.deepEqual([[...bare.contracts], [...bare.assets]], [["CTOK", "CUSD"], [USD]]);
  const sip = { sip: "CSIP", venue: { router: "CROUTER" }, lend: { contractId: "CLEND" }, assets: [{ code: "tGOLD", issuer: "GI" }], attack: { sip: "CATTACK" } };
  const full = coveredBy({ token_contract: "CTOK" }, d, "CSEALED", sip as unknown as Parameters<typeof coveredBy>[3]);
  assert.deepEqual([...full.contracts], ["CTOK", "CUSD", "CSEALED", "CSIP", "CROUTER", "CLEND"]);
  assert.deepEqual([...full.assets], [USD, "tGOLD:GI"]);
});
