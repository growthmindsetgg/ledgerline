/**
 * Sealed claims (routes/sealed.ts) without a network: the chain is a fake that
 * keeps the contract's rules, so these tests are about what the API refuses.
 * The real contract and proofs run in `pnpm judge:sealed`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { newClaimId, opensTo, sealAmount, sealWith, type SealedClaim } from "@ledgerline/core";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { openDb, now } = await import("./db.ts");
const { buildApp } = await import("./app.ts");
const { sep53Digest } = await import("./auth.ts");
const { encrypt } = await import("./crypto.ts");
const { setSealedChain } = await import("./sealed-service.ts");

const db = openDb(":memory:");
const app = buildApp(db);
const chain = new Map<string, SealedClaim>();
const payments: { claimId: string; payee: string; amount: bigint }[] = [];
let failNextPay: "before" | "after" | null = null;
const LOST_TX = "9f".repeat(32);
setSealedChain({
  readClaim: async (_ws, _contract, id) => chain.get(id) ?? null,
  pay: async (_ws, _account, _owner, claimId, payee, amount, blinding) => {
    const c = chain.get(claimId)!;
    if (c.status !== "approved" || c.payee !== payee || !opensTo(c.commitment, amount, blinding)) throw new Error("simulate pay failed: Error(Contract, #4007)");
    const fail = failNextPay;
    failNextPay = null;
    if (fail === "before") throw new Error("network down");
    c.status = "paid";
    payments.push({ claimId, payee, amount });
    if (fail === "after") throw new Error(`pay confirmation timed out (tx ${LOST_TX})`);
    return "ab".repeat(32);
  },
  // The hash from the lost answer is the one that paid.
  paidTx: async (_ws, _contract, id, hint) => (chain.get(id)?.status === "paid" && hint === LOST_TX ? hint : null),
});

type Person = { kp: Keypair; token: string; id: string };
const call = async (who: Person | null, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};
async function person(name: string): Promise<Person> {
  const kp = Keypair.random();
  const ch = await call(null, "/auth/challenge", { address: kp.publicKey() });
  const signature = kp.sign(sep53Digest(ch.json.message)).toString("base64");
  const r = await call(null, "/auth/verify", { address: kp.publicKey(), signature, displayName: name });
  return { kp, token: r.json.token, id: r.json.user.id };
}

const [owner, manager, ana] = [await person("Olivia"), await person("Mina"), await person("Ana")];
const WS = "ws_sealed";
const k = encrypt(Keypair.random().secret());
db.prepare(
  `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, operators_status, created_at)
   VALUES (?, 'Acme', ?, 'CTOKEN', 'CPOLICY', 1, 1, ?, ?, ?, 'ready', ?)`,
).run(WS, owner.id, k, k, k, now());
for (const [p, role] of [[owner, "owner"], [manager, "manager"], [ana, "employee"]] as const)
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES (?, ?, ?, 'registered', ?)").run(WS, p.id, role, now());
const limits = { perClaimMax: "100", monthlyMax: "150", receiptRequiredOver: "100", autoApproveUnder: "0" };
for (const cat of ["meals", "office"]) assert.equal((await call(owner, `/workspaces/${WS}/expense-policies/${cat}`, limits, "PUT")).status, 200);
db.prepare("INSERT INTO sealed_accounts (workspace_id, contract, secret_enc, status, created_at) VALUES (?, 'CSEALED', ?, 'ready', ?)").run(WS, encrypt("1"), now());

let n = 0;
const submit = async (amount: string, category = "meals") =>
  (await call(ana, `/workspaces/${WS}/expenses`, { vendor: `Vendor ${++n}`, amount, date: now().slice(0, 10), category })).json as { id: string; sealed: boolean; status: string };
const at = (id: string, tail: string) => `/workspaces/${WS}/expenses/${id}/${tail}`;
/** What Ana's browser does: seal, sign on chain, report. */
async function file(id: string): Promise<string> {
  const s = (await call(ana, at(id, "seal"), { blinding: sealAmount(1n).blinding })).json;
  chain.set(s.claimId, { payee: ana.kp.publicKey(), commitment: s.commitment, status: "requested" });
  assert.equal((await call(ana, at(id, "filed"), { tx: "cd".repeat(32) })).status, 200);
  return s.claimId;
}
const row = (id: string) => db.prepare("SELECT status, tx_hash, paid_via, payment_error FROM expenses WHERE id = ?").get(id) as { status: string; tx_hash: string | null; paid_via: string | null; payment_error: string | null };
async function settled(id: string) {
  for (let i = 0; i < 100 && ["approved", "paying"].includes(row(id).status) && !row(id).payment_error; i++) await new Promise((r) => setTimeout(r, 10));
  return { ...row(id) }; // node:sqlite rows have no prototype
}
const notices = (p: Person) => (db.prepare("SELECT count(*) AS n FROM notifications WHERE user_id = ? AND message LIKE '%for review%'").get(p.id) as { n: number }).n;

test("a claim is paid only after the claimant and an approver both sign on chain", async () => {
  const e = await submit("42.50");
  assert.equal(e.status, "flagged");
  assert.equal(e.sealed, true);
  assert.equal(notices(manager), 0, "reviewers hear about it once it is signed");
  assert.equal((await call(manager, at(e.id, "approve"), {})).status, 409);

  const claimId = await file(e.id);
  assert.equal(notices(manager), 1);
  assert.equal(claimId.slice(0, 32), newClaimId(ana.kp.publicKey()).slice(0, 32), "an id only the claimant can file under");
  const open = (await call(manager, at(e.id, "sealed") + "?for=approve")).json;
  assert.ok(opensTo(chain.get(claimId)!.commitment, 425_000_000n, open.blinding));
  assert.equal(open.payee, ana.kp.publicKey());

  assert.equal((await call(manager, at(e.id, "approve"), {})).status, 409, "a click in the app is not an approval");
  assert.equal(payments.length, 0);
  chain.get(claimId)!.status = "approved";
  assert.equal((await call(manager, at(e.id, "approve"), {})).status, 200);
  assert.deepEqual(await settled(e.id), { status: "paid", tx_hash: "ab".repeat(32), paid_via: "sealed-pay", payment_error: null });
  assert.deepEqual(payments, [{ claimId, payee: ana.kp.publicKey(), amount: 425_000_000n }]);
});

test("the blinding factor is fixed by the first request and shown only to those who need it", async () => {
  const e = await submit("10", "office");
  const first = sealAmount(1n).blinding;
  const a = (await call(ana, at(e.id, "seal"), { blinding: first })).json;
  const b = (await call(ana, at(e.id, "seal"), { blinding: sealAmount(1n).blinding })).json;
  assert.equal(b.blinding, first);
  assert.equal(b.commitment, a.commitment);
  assert.equal(a.commitment, sealWith(100_000_000n, first));
  assert.equal((await call(manager, at(e.id, "seal"), { blinding: first })).status, 403);
  assert.equal((await call(ana, at(e.id, "sealed"))).status, 403);
  assert.equal((await call(ana, at(e.id, "seal"), { blinding: "ff".repeat(32) })).status, 400);
  const raw = db.prepare("SELECT blinding_enc FROM sealed_claims WHERE expense_id = ?").get(e.id) as { blinding_enc: string };
  assert.ok(!raw.blinding_enc.includes(first), "encrypted at rest");
});

test("a claim on chain for another amount or payee is not accepted", async () => {
  const e = await submit("11", "office");
  const s = (await call(ana, at(e.id, "seal"), { blinding: sealAmount(1n).blinding })).json;
  assert.equal((await call(ana, at(e.id, "filed"), { tx: null })).status, 409);
  chain.set(s.claimId, { payee: ana.kp.publicKey(), commitment: sealWith(999n, s.blinding), status: "requested" });
  assert.equal((await call(ana, at(e.id, "filed"), { tx: null })).status, 409);
  chain.set(s.claimId, { payee: manager.kp.publicKey(), commitment: s.commitment, status: "requested" });
  assert.equal((await call(ana, at(e.id, "filed"), { tx: null })).status, 409);
});

test("limits are checked before the approver signs, and again after", async () => {
  const a = await submit("60"); // 42.50 of 150 already spent on meals
  const b = await submit("60");
  await file(a.id);
  const idB = await file(b.id);
  await call(owner, `/workspaces/${WS}/expense-policies/meals`, { ...limits, perClaimMax: "80", monthlyMax: "80" }, "PUT");
  assert.equal((await call(manager, at(b.id, "sealed") + "?for=approve")).status, 409);
  chain.get(idB)!.status = "approved";
  assert.equal((await call(manager, at(b.id, "approve"), {})).status, 409);
  assert.equal(row(b.id).status, "flagged");
  // Approved on chain means payable: the app will not call it rejected until that is withdrawn.
  assert.equal((await call(manager, at(b.id, "reject"), { reason: "over budget" })).status, 409);
  chain.get(idB)!.status = "rejected";
  assert.equal((await call(manager, at(b.id, "reject"), { reason: "over budget" })).status, 200);
});

test("an interrupted payment is settled from the chain and never paid twice", async () => {
  for (const when of ["before", "after"] as const) {
    const e = await submit("12", "office");
    const id = await file(e.id);
    chain.get(id)!.status = "approved";
    failNextPay = when;
    await call(manager, at(e.id, "approve"), {});
    assert.equal((await settled(e.id)).status, "failed");
    assert.equal((await call(owner, at(e.id, "paid"), { tx: "ef".repeat(32) })).status, 409, "no second payment from the treasury");
    await call(manager, at(e.id, "pay"), {});
    const after = await settled(e.id);
    assert.equal(after.status, "paid");
    // Paid on the retry, or found paid on chain: either way the paying transaction is recorded.
    assert.equal(after.tx_hash, when === "after" ? LOST_TX : "ab".repeat(32));
    assert.equal(payments.filter((p) => p.claimId === id).length, 1);
  }
});

test("removing the approver before the payment sends the claim back for approval", async () => {
  const e = await submit("9", "office");
  const id = await file(e.id);
  chain.get(id)!.status = "approved";
  failNextPay = "before";
  await call(manager, at(e.id, "approve"), {});
  assert.equal((await settled(e.id)).status, "failed");

  // The owner removes the manager on chain: the contract reports the claim as waiting again.
  chain.get(id)!.status = "requested";
  await call(owner, at(e.id, "pay"), {});
  for (let i = 0; i < 100 && row(e.id).status !== "flagged"; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual({ ...row(e.id) }, { status: "flagged", tx_hash: null, paid_via: null, payment_error: null });
  assert.equal(payments.filter((p) => p.claimId === id).length, 0);
  assert.equal((await call(owner, at(e.id, "approve"), {})).status, 409, "the old approval is not reused");

  // Another approver signs, and it is paid once.
  chain.get(id)!.status = "approved";
  assert.equal((await call(owner, at(e.id, "approve"), {})).status, 200);
  assert.equal((await settled(e.id)).status, "paid");
  assert.equal(payments.filter((p) => p.claimId === id).length, 1);
});

test("only the owner can turn sealed claims on", async () => {
  assert.equal((await call(manager, `/workspaces/${WS}/sealed`, {})).status, 403);
  assert.equal((await call(ana, `/workspaces/${WS}/sealed/ready`, {})).status, 403);
});

test("only active owners and managers with an owner-approved wallet are offered as approvers", async () => {
  const offers = async () => (await call(owner, `/workspaces/${WS}/sealed/approvers`)).json as unknown as { user_id: string; address: string; approver: boolean }[];
  const offered = (list: { user_id: string; address: string; approver: boolean }[], p: Person, address = p.kp.publicKey()) =>
    list.find((o) => o.user_id === p.id && o.address === address)?.approver;
  assert.equal((await call(manager, `/workspaces/${WS}/sealed/approvers`)).status, 403, "the list is the owner's to sign");

  let list = await offers();
  assert.equal(offered(list, owner), true, "the owner's own wallet is approved by setting it up");
  assert.equal(offered(list, manager), false, "a manager whose wallet the owner never approved is not offered");
  assert.equal(offered(list, ana), false, "employees never approve");

  assert.equal((await call(owner, `/workspaces/${WS}/members/${manager.id}/approve`, { address: manager.kp.publicKey() })).status, 200);
  list = await offers();
  assert.equal(offered(list, manager), true);
  assert.equal((await call(owner, `/workspaces/${WS}/members/${ana.id}/approve`, { address: ana.kp.publicKey() })).status, 200);
  assert.equal(offered(await offers(), ana), false, "an approved wallet does not make an employee an approver");

  // The manager's wallet changes: the new address is not offered, and the old one is listed for removal.
  const before = manager.kp.publicKey();
  const swapped = Keypair.random().publicKey();
  db.prepare("UPDATE users SET stellar_address = ? WHERE id = ?").run(swapped, manager.id);
  list = await offers();
  assert.equal(offered(list, manager, swapped), false);
  assert.equal(offered(list, manager, before), false);
  db.prepare("UPDATE users SET stellar_address = ? WHERE id = ?").run(before, manager.id);
  assert.equal(offered(await offers(), manager), true);

  // Offboarded: no longer offered.
  db.prepare("UPDATE memberships SET status = 'offboarding' WHERE workspace_id = ? AND user_id = ?").run(WS, manager.id);
  assert.equal(offered(await offers(), manager), false);
  db.prepare("UPDATE memberships SET status = 'active' WHERE workspace_id = ? AND user_id = ?").run(WS, manager.id);
});
