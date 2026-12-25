/**
 * Claims whose answer got lost, whose claimant has left, or that were paid on an earlier day than they were found.
 * Above all: nobody is paid twice.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import "./made-up-deployment.ts";
import { ConfidentialWallet, InsufficientBalanceError, SEALED_PAY_WASM_SHA256, opensTo, parseAmount, type SealedClaim, type SentTx } from "@ledgerline/core";

// ---- the chain, replaced (as in agent-limits.test.ts): nothing here may reach a network ----

globalThis.fetch = (async () => {
  throw new Error("no network in this test");
}) as typeof fetch;
net.Socket.prototype.connect = function (this: net.Socket) {
  this.destroy(new Error("no network in this test"));
  return this;
} as typeof net.Socket.prototype.connect;

const contract = () => StrKey.encodeContract(randomBytes(32));
Object.assign(process.env, { LEDGERLINE_DB: ":memory:", LEDGERLINE_DATA_KEY: Buffer.alloc(32, 7).toString("base64"), LEDGERLINE_AI: "off" });

const { openDb, now } = await import("./db.ts");
const { buildApp } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
const { sep53Digest } = await import("./auth.ts");
const { useLeases } = await import("./chain.ts");
const { encAmount, encrypt, of } = await import("./crypto.ts");
const { listAudit, verifyAudit } = await import("./audit.ts");
const { STALE_PAYMENT_MS, executeRunWithOperator, nextPayday, payrollTick, recoverInterruptedPayments, settleLostPayments, startPayrollScheduler } = await import("./routes/payroll.ts");
const { noteSent, setTxFate } = await import("./sent-payments.ts");
const { setSealedChain } = await import("./sealed-service.ts");

const db = openDb(":memory:");
const app = withWallets(buildApp(db));
const $ = parseAmount;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What an operator may still pay out of the treasury, and what it paid. The allowance is only looked at when a payment goes out. */
interface Allowance {
  left: bigint | null;
  sent: { to: string; amount: bigint; tx: string }[];
  /** For the next payments, in order: "before" = it never got out, "after" = it went out but the answer was lost. */
  faults: ("before" | "after" | null)[];
  /** Payments wait for this just before they are signed. */
  hold?: Promise<void>;
}
const chain = new Map<string, Allowance>();
const allowanceOf = (operator: string): Allowance => {
  let a = chain.get(operator);
  if (!a) chain.set(operator, (a = { left: null, sent: [], faults: [] }));
  return a;
};
ConfidentialWallet.prototype.payFromAllowance = async function (_owner: string, to: string, amount: bigint, onSigned?: (tx: SentTx) => void | Promise<void>) {
  const a = allowanceOf(this.address);
  await pause(2);
  if (a.left === null) throw Object.assign(new Error("no delegation (never set, or revoked)"), { name: "DelegationNotFoundError" });
  if (a.left < amount) throw new InsufficientBalanceError(amount, a.left);
  await a.hold;
  await pause(5); // two payments decided at once would both have seen the old allowance
  const fault = a.faults.shift() ?? null;
  const tx = randomBytes(32).toString("hex");
  await onSigned?.({ hash: tx, at: Math.floor(Date.now() / 1000), until: Math.floor(Date.now() / 1000) + 180 });
  if (fault === "before") throw new Error("fetch failed");
  a.left -= amount;
  a.sent.push({ to, amount, tx });
  if (fault === "after") throw new Error(`confidential_transfer_from confirmation timed out (tx ${tx})`);
  return tx;
};
ConfidentialWallet.prototype.allowanceFrom = async function () {
  const a = allowanceOf(this.address);
  return (a.left === null ? null : { v: a.left, status: "active" }) as Awaited<ReturnType<ConfidentialWallet["allowanceFrom"]>>;
};
setTxFate(async (t) => ([...chain.values()].some((a) => a.sent.some((s) => s.tx === t.hash)) ? "landed" : "never"), async () => {});

/** The approval contract: it pays a claim once, and only one the owner approved, to the approved person, for the approved amount. */
const onChain = new Map<string, SealedClaim>();
const contractPaid: { claimId: string; to: string; amount: bigint }[] = [];
const contractFaults: ("before" | "after")[] = [];
const LOST_TX = "9f".repeat(32);
setSealedChain({
  readClaim: async (_ws, _contract, id) => onChain.get(id) ?? null,
  pay: async (_ws, _account, _owner, claimId, payee, amount, blinding) => {
    const claim = onChain.get(claimId);
    if (claim?.status !== "approved" || claim.payee !== payee || !opensTo(claim.commitment, amount, blinding)) throw new Error("the contract refused it");
    const fault = contractFaults.shift();
    if (fault === "before") throw new Error("fetch failed");
    onChain.set(claimId, { ...claim, status: "paid" });
    contractPaid.push({ claimId, to: payee, amount });
    if (fault === "after") throw new Error(`pay confirmation timed out (tx ${LOST_TX})`);
    return "ab".repeat(32);
  },
  paidTx: async (_ws, _contract, _id, hint) => hint,
});

// ---- people, companies and runs ----

type Person = { kp: Keypair; ip: string; token: string; id: string };
let people = 0;
const call = async (who: Person | null, path: string, body?: unknown, method = body === undefined ? "GET" : "POST", ip = who?.ip) => {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { "content-type": "application/json", ...(ip ? { "x-forwarded-for": ip } : {}), ...(who ? { authorization: `Bearer ${who.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};
async function person(name: string): Promise<Person> {
  const kp = Keypair.random();
  const ip = `10.7.${++people >> 8}.${people & 255}`; // one address each: sign-ins from one address are limited
  const { message } = (await call(null, "/auth/challenge", { address: kp.publicKey() }, "POST", ip)).json;
  const signature = kp.sign(sep53Digest(message)).toString("base64");
  const r = await call(null, "/auth/verify", { address: kp.publicKey(), signature, displayName: name }, "POST", ip);
  return { kp, ip, token: r.json.token, id: r.json.user.id };
}

interface Company { id: string; owner: Person; manager: Person; staff: Person[]; payroll: Allowance }
let companies = 0;
/** An owner Olivia, a manager Mina and `staff` people "Ana 1", "Ana 2"…, each on 123.45 a month, with money set aside for payroll. */
async function company(staff: number, setAside = $("100000")): Promise<Company> {
  const id = `ws_truth_${++companies}`;
  const owner = await person("Olivia");
  const manager = await person("Mina");
  const members: Person[] = [];
  for (let i = 1; i <= staff; i++) members.push(await person(`Ana ${i}`));
  const payroll = Keypair.random();
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc,
       expense_operator_secret_enc, operators_status, created_at) VALUES (?, 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, 'ready', ?)`,
  ).run(id, owner.id, contract(), contract(), encrypt(Keypair.random().secret()), encrypt(payroll.secret()), encrypt(Keypair.random().secret()), now());
  const join = db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES (?, ?, ?, 'registered', ?)");
  join.run(id, owner.id, "owner", now());
  join.run(id, manager.id, "manager", now());
  for (const p of members) {
    join.run(id, p.id, "employee", now());
    const r = await call(owner, `/workspaces/${id}/employees`, { userId: p.id, title: "Designer", salary: "123.45", payFrequency: "monthly" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
  const account = allowanceOf(payroll.publicKey());
  account.left = setAside;
  return { id, owner, manager, staff: members, payroll: account };
}
/** The same, with the contract that lets the owner approve each payment. */
async function approvingCompany(staff: number): Promise<Company> {
  const c = await company(staff);
  db.prepare("INSERT INTO sealed_accounts (workspace_id, contract, secret_enc, status, created_at, code) VALUES (?, ?, ?, 'ready', ?, ?)")
    .run(c.id, contract(), encrypt("1"), now(), SEALED_PAY_WASM_SHA256);
  return c;
}

const newRun = async (c: Company, label = "December", period?: string) => {
  const r = await call(c.owner, `/workspaces/${c.id}/payroll/runs`, { periodLabel: label, ...(period ? { period } : {}) });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return { id: r.json.id as string };
};
const runPath = (c: Company, run: { id: string }, tail: string) => `/workspaces/${c.id}/payroll/runs/${run.id}/${tail}`;
const pressPay = async (c: Company, run: { id: string }, who: Person) => assert.equal((await call(who, runPath(c, run, "execute-operator"), {})).status, 202);
const runOf = (c: Company) =>
  db.prepare("SELECT id, period_label AS label, status, method FROM payroll_runs WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1").get(c.id) as { id: string; label: string; status: string; method: string | null };
interface Item { id: string; status: string; error: string | null; tx: string | null; since: string | null; wallet: string; name: string; user: string }
const items = (run: { id: string }) =>
  db.prepare(
    `SELECT i.id, i.status, i.error, i.tx_hash AS tx, i.paying_since AS since, i.recipient_address AS wallet, u.display_name AS name, u.id AS user
     FROM payroll_items i JOIN employees e ON e.id = i.employee_id JOIN users u ON u.id = e.user_id WHERE i.run_id = ? ORDER BY i.rowid`,
  ).all(run.id) as unknown as Item[];
const statuses = (run: { id: string }) => items(run).map((i) => i.status);
/** The owner's browser asks for the figures, and the owner signs. The contract's answer isn't passed on to the server here. */
async function approve(c: Company, run: { id: string }): Promise<{ item: string; claimId: string }[]> {
  const r = await call(c.owner, runPath(c, run, "approval"), { signing: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  for (const s of r.json.slips) onChain.set(s.claimId, { payee: s.payee, commitment: s.commitment, status: "approved" });
  return r.json.slips;
}
const noted = (itemId: string) => db.prepare("UPDATE sealed_payslips SET status = 'approved' WHERE item_id = ?").run(itemId);

/** What one person was told about payroll in the app, oldest first. */
const notes = (c: Company, who: { id: string }, about = /./) =>
  (db.prepare("SELECT message, link FROM notifications WHERE workspace_id = ? AND user_id = ? AND kind = 'payroll' ORDER BY rowid").all(c.id, who.id) as { message: string; link: string }[])
    .map((n) => ({ message: n.message, link: n.link }))
    .filter((n) => about.test(n.message));
const NOT_PAID = /not paid yet/;
const WAITING = /isn't confirmed yet/;
/** What the audit log says this happened to, once per entry. */
const audits = (c: Company, action: string) => listAudit(db, c.id).filter((r) => r.body.action === action).map((r) => r.body.subject);

/** Every payment out of any account, and by the contract, to each of the staff. */
const timesPaid = (c: Company) =>
  c.staff.map((p) => [...[...chain.values()].flatMap((a) => a.sent), ...contractPaid].filter((s) => s.to === p.kp.publicKey()).length);
const eachOnce = (c: Company) => assert.deepEqual(timesPaid(c), c.staff.map(() => 1), "everybody is paid exactly once");

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const due = (c: Company, when: string, { auto = true, zone = null, day = new Date(when).getUTCDate() }: { auto?: boolean; zone?: string | null; day?: number } = {}) =>
  db.prepare("UPDATE workspaces SET next_payroll_at = ?, payday_day = ?, payday_zone = ?, payroll_auto = ? WHERE id = ?").run(when, day, zone, auto ? 1 : 0, c.id);
/** What the server does every minute. */
async function round(): Promise<void> {
  recoverInterruptedPayments(db, STALE_PAYMENT_MS);
  await settleLostPayments(db);
  await payrollTick(db);
}
/** One round as the Node server starts it, to its end. Returns how many problems it noted. */
async function schedulerRound(t: TestContext): Promise<number> {
  const noted = () => db.prepare("SELECT problems FROM job_runs WHERE name = 'payroll'").get() as { problems: number } | undefined;
  db.prepare("DELETE FROM job_runs WHERE name = 'payroll'").run();
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = startPayrollScheduler(db);
  t.mock.timers.tick(60_000);
  stop();
  t.mock.timers.reset();
  await until("the round has ended", () => !!noted());
  return noted()!.problems;
}
/** Wait for work the server does on its own. Counts tries, not time: one test turns the clock back. */
async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !done(); i++) await pause(5);
  assert.ok(done(), `waited for this: ${what}`);
}
/** From now on the company's payroll goes out of another account, so the lock on the first one holds nobody back: only the claims do. */
function otherAccount(c: Company): Allowance {
  const kp = Keypair.random();
  db.prepare("UPDATE workspaces SET payroll_operator_secret_enc = ? WHERE id = ?").run(encrypt(kp.secret()), c.id);
  const a = allowanceOf(kp.publicKey());
  a.left = $("100000");
  return a;
}
function gate(): { closed: Promise<void>; open: () => void } {
  let open!: () => void;
  const closed = new Promise<void>((r) => (open = r));
  return { closed, open };
}

/** A run whose job was killed: the first two are paid, the third was being paid `minutes` ago, the rest were never tried. */
async function cutOff(c: Company, minutes = 30, method = "operator"): Promise<{ id: string }> {
  const run = await newRun(c);
  const all = items(run);
  for (const i of all.slice(0, 2)) {
    const tx = randomBytes(32).toString("hex");
    c.payroll.sent.push({ to: i.wallet, amount: $("123.45"), tx });
    db.prepare("UPDATE payroll_items SET status = 'paid', tx_hash = ?, paying_since = ? WHERE id = ?").run(tx, minutesAgo(minutes), i.id);
  }
  db.prepare("UPDATE payroll_items SET status = 'paying', paying_since = ? WHERE id = ?").run(minutesAgo(minutes), all[2]!.id);
  db.prepare("UPDATE payroll_runs SET status = 'in_progress', method = ? WHERE id = ?").run(method, run.id);
  return run;
}

const today = now().slice(0, 10);
/** Meals up to 100 a claim, automatic under 50, no receipt needed, paid out of its own allowance. */
async function claimsCompany(staff: number): Promise<Company & { expense: Allowance }> {
  const c = await approvingCompany(staff);
  db.prepare("DELETE FROM sealed_accounts WHERE workspace_id = ?").run(c.id);
  const operator = Keypair.random();
  db.prepare("UPDATE workspaces SET expense_operator_secret_enc = ? WHERE id = ?").run(encrypt(operator.secret()), c.id);
  const r = await call(c.owner, `/workspaces/${c.id}/expense-policies/meals`, { perClaimMax: "100", monthlyMax: "5000", receiptRequiredOver: "100", autoApproveUnder: "50" }, "PUT");
  assert.equal(r.status, 200, r.json.error);
  const expense = allowanceOf(operator.publicKey());
  expense.left = $("100000");
  return { ...c, expense };
}
const claim = (c: Company, who: Person, body: Record<string, unknown> = {}) => call(who, `/workspaces/${c.id}/expenses`, { vendor: "Corner Cafe", date: today, category: "meals", amount: "12.50", ...body });
const at = (c: Company, id: string, tail: string) => `/workspaces/${c.id}/expenses/${id}/${tail}`;
const rowOf = (id: string) => db.prepare("SELECT status, tx_hash AS tx, paying_since AS since, paid_via AS via FROM expenses WHERE id = ?").get(id) as { status: string; tx: string | null; since: string | null; via: string | null };
const inStatus = (id: string, status: string) => until(`the claim is ${status}`, () => rowOf(id).status === status);
const claimNotes = (c: Company, who: Person) => (db.prepare("SELECT message FROM notifications WHERE workspace_id = ? AND user_id = ? AND kind = 'expense' ORDER BY rowid").all(c.id, who.id) as { message: string }[]).map((n) => n.message);
let seeded = 0;
/** A claim as an earlier time left it. */
function seed(c: Company, who: Person, status: string, created = now()): string {
  const id = `exp_seed_${++seeded}`;
  db.prepare(
    `INSERT INTO expenses (id, workspace_id, employee_user_id, vendor, expense_date, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'meals', 'manual', 'needs_approval', 1, '[]', ?, ?)`,
  ).run(id, c.id, who.id, `Seeded Shop ${seeded}`, today, encAmount($("20.00"), of.claim({ id, employee_user_id: who.id })), status, created);
  return id;
}

test("the same claim sent again is the same claim: one row, one payment, one message", async () => {
  const c = await claimsCompany(2);
  const [ana, bea] = c.staff as [Person, Person];
  const key = "7d9f0c3e-1b2a-4c5d-8e6f-0123456789ab";
  const both = await Promise.all([claim(c, ana, { key }), claim(c, ana, { key })]);
  const id = both[0].json.id as string;
  assert.deepEqual(both.map((r) => [r.status, r.json.id, r.json.decision]), [[200, id, "auto_approve"], [200, id, "auto_approve"]]);
  assert.deepEqual(both[1].json.checks, both[0].json.checks);
  assert.equal(both[1].json.summary, both[0].json.summary);
  await inStatus(id, "paid");
  const again = await claim(c, ana, { key });
  assert.deepEqual([again.status, again.json.id, again.json.status], [200, id, "paid"]);
  await pause(50);
  assert.equal(c.expense.sent.length, 1);
  assert.equal(audits(c, "expense.submitted").length, 1);
  assert.equal(claimNotes(c, c.owner).length, 1);

  // Somebody else's key is their own, a new key is a new claim, and one that isn't a key is refused.
  const other = await claim(c, bea, { key, vendor: "Tea House" });
  assert.notEqual(other.json.id, id);
  const fresh = await claim(c, ana, { key: "7d9f0c3e-1b2a-4c5d-8e6f-0123456789ac" });
  assert.notEqual(fresh.json.id, id);
  assert.equal(fresh.json.status, "flagged"); // a near-copy, for a person to look at
  assert.equal((await claim(c, ana, { key: "again" })).status, 400);
});

test("a claim that waits for a person is told to the reviewers once, however often it is sent", async () => {
  const c = await claimsCompany(1);
  const key = "11111111-2222-3333-4444-555555555555";
  const first = await claim(c, c.staff[0]!, { key, amount: "75.00" });
  const second = await claim(c, c.staff[0]!, { key, amount: "75.00" });
  assert.deepEqual(second.json, first.json);
  assert.equal(first.json.status, "flagged");
  assert.equal(claimNotes(c, c.manager).length, 1);
});

test("every open claim is listed however old it is, and the newest 200 finished ones", async () => {
  const c = await claimsCompany(2);
  const [ana, bea] = c.staff as [Person, Person];
  const old = [seed(c, ana, "flagged", "2025-01-01T00:00:00.000Z"), seed(c, ana, "failed", "2025-01-02T00:00:00.000Z"), seed(c, bea, "approved", "2025-01-03T00:00:00.000Z")];
  const gone = seed(c, ana, "paid", "2025-01-04T00:00:00.000Z");
  for (let i = 0; i < 200; i++) seed(c, i % 2 ? ana : bea, i % 3 ? "paid" : "rejected", new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString());
  const list = async (who: Person) => ((await call(who, `/workspaces/${c.id}/expenses`)).json as unknown as { id: string; created_at: string; employee_user_id: string }[]);
  const all = await list(c.manager);
  assert.equal(all.length, 203);
  assert.ok(old.every((id) => all.some((e) => e.id === id)));
  assert.ok(!all.some((e) => e.id === gone));
  assert.deepEqual(all.map((e) => e.created_at), all.map((e) => e.created_at).sort().reverse());
  // Somebody's own list counts only their own claims.
  const own = await list(ana);
  assert.equal(own.length, 103);
  assert.ok(own.some((e) => e.id === gone) && own.every((e) => e.employee_user_id === ana.id));
});

test("a claim of somebody whose account is closed can't be approved until it is reopened", async () => {
  const c = await claimsCompany(1);
  const [ana] = c.staff as [Person];
  const id = seed(c, ana, "flagged");
  const member = (status: string) => db.prepare("UPDATE memberships SET status = ? WHERE workspace_id = ? AND user_id = ?").run(status, c.id, ana.id);
  member("offboarded");
  const r = await call(c.manager, at(c, id, "approve"), {});
  assert.deepEqual([r.status, r.json.error], [409, "Reopen their account to pay this."]);
  assert.equal(rowOf(id).status, "flagged");
  assert.deepEqual(audits(c, "expense.approved"), []);
  member("offboarding");
  assert.equal((await call(c.manager, at(c, id, "approve"), {})).status, 200);
  await inStatus(id, "paid");
  assert.equal(c.expense.sent.length, 1);
});

test("an approver isn't asked to sign for a claim of somebody whose account is closed", async () => {
  const c = await claimsCompany(1);
  const [ana] = c.staff as [Person];
  db.prepare("INSERT INTO sealed_accounts (workspace_id, contract, secret_enc, status, created_at) VALUES (?, ?, ?, 'ready', ?)").run(c.id, contract(), encrypt("1"), now());
  const id = seed(c, ana, "flagged");
  db.prepare("INSERT INTO sealed_claims (expense_id, claim_id, blinding_enc, commitment, status) VALUES (?, ?, ?, ?, 'filed')").run(id, "aa".repeat(32), encrypt("1"), "00");
  assert.equal((await call(c.manager, at(c, id, "sealed?for=approve"))).status, 200);
  db.prepare("UPDATE memberships SET status = 'offboarded' WHERE workspace_id = ? AND user_id = ?").run(c.id, ana.id);
  const r = await call(c.manager, at(c, id, "sealed?for=approve"));
  assert.deepEqual([r.status, r.json.error], [409, "Reopen their account to pay this."]);
});

test("a payment found later is told to the person who claimed it, once, and keeps its day", async () => {
  const day = "2026-11-30T09:00:00.000Z";
  const c = await claimsCompany(1);
  const [ana] = c.staff as [Person];
  const told = () => claimNotes(c, ana).filter((m) => m === "Your expense was reimbursed (confidential)").length;
  const lose = async () => {
    c.expense.faults.push("after");
    const id = seed(c, ana, "approved");
    assert.equal((await call(c.manager, at(c, id, "pay"), {})).status, 202);
    await inStatus(id, "failed");
    db.prepare("UPDATE expenses SET paying_since = ? WHERE id = ?").run(day, id);
    return id;
  };
  const found = await lose();
  await Promise.all([settleLostPayments(db), settleLostPayments(db)]);
  assert.deepEqual([rowOf(found).status, rowOf(found).since, told()], ["paid", day, 1]);

  // By the owner, who was about to pay it from the treasury.
  const pressed = await lose();
  assert.deepEqual((await call(c.owner, at(c, pressed, "direct"), {})).json, { status: "paid" });
  assert.deepEqual([rowOf(pressed).since, told()], [day, 2]);

  // By a retry.
  const retried = await lose();
  await call(c.manager, at(c, retried, "pay"), {});
  await inStatus(retried, "paid");
  assert.deepEqual([rowOf(retried).since, told()], [day, 3]);
  assert.equal(c.expense.sent.length, 3);
});

test("a sealed claim the contract had already paid keeps its day too", async () => {
  const day = "2026-11-30T09:00:00.000Z";
  const c = await claimsCompany(1);
  const [ana] = c.staff as [Person];
  db.prepare("INSERT INTO sealed_accounts (workspace_id, contract, secret_enc, status, created_at) VALUES (?, ?, ?, 'ready', ?)").run(c.id, contract(), encrypt("1"), now());
  const id = seed(c, ana, "failed");
  db.prepare("UPDATE expenses SET paying_since = ? WHERE id = ?").run(day, id);
  db.prepare("INSERT INTO sealed_claims (expense_id, claim_id, blinding_enc, commitment, status) VALUES (?, ?, ?, ?, 'filed')").run(id, "bb".repeat(32), encrypt("1"), "00");
  onChain.set("bb".repeat(32), { payee: ana.kp.publicKey(), commitment: "00", status: "paid" });
  await call(c.manager, at(c, id, "pay"), {});
  await inStatus(id, "paid");
  assert.equal(rowOf(id).since, day);
  assert.deepEqual(contractPaid, []);
});

test("what the owner paid is checked against the address fixed when the claim was sent, not today's", async () => {
  const c = await claimsCompany(1);
  const [ana] = c.staff as [Person];
  const asked: string[] = [];
  setTxFate(async () => "landed", (async (_hash: string, _from: string, _token: string, to: string) => void asked.push(to)) as never);
  const id = (await claim(c, ana, { amount: "75.00" })).json.id as string;
  db.prepare("UPDATE expenses SET status = 'approved' WHERE id = ?").run(id);
  const pinned = ana.kp.publicKey();
  db.prepare("UPDATE users SET stellar_address = ? WHERE id = ?").run(Keypair.random().publicKey(), ana.id);
  assert.deepEqual((await call(c.owner, at(c, id, "direct"), {})).json, { status: "paying" });
  const hash = "5a".repeat(32);
  const seconds = Math.floor(Date.now() / 1000);
  assert.equal((await call(c.owner, at(c, id, "direct/sent"), { hash, at: seconds, until: seconds + 180 })).status, 200);
  assert.equal((await call(c.owner, at(c, id, "paid"), { tx: hash })).status, 200);
  assert.deepEqual(asked, [pinned]);

  // The same when the browser never came back and the payment is looked up.
  db.prepare("UPDATE expenses SET status = 'failed', tx_hash = NULL WHERE id = ?").run(id);
  await settleLostPayments(db);
  assert.equal(rowOf(id).status, "paid");
  assert.deepEqual(asked, [pinned, pinned]);
});

test("only somebody who can claim may have a receipt read", async () => {
  const c = await claimsCompany(1);
  const auditor = await person("Audrey");
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES (?, ?, 'auditor', 'registered', ?)").run(c.id, auditor.id, now());
  const send = (who: Person) => {
    const form = new FormData();
    form.append("text", `Corner Cafe\nDate: ${today}\nTotal 12.50`);
    return app.request(`/api/workspaces/${c.id}/expenses/extract`, { method: "POST", headers: { authorization: `Bearer ${who.token}`, "x-forwarded-for": who.ip }, body: form });
  };
  assert.equal((await send(auditor)).status, 403);
  assert.equal((await send(c.staff[0]!)).status, 200);
});
