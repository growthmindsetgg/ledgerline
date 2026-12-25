/**
 * What payroll does with leavers, two people paying one run at once, pay changed after a run was prepared, and payments
 * that turn out to have been made on an earlier day. Above all: nobody is paid twice.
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

const { addColumn, openDb, now } = await import("./db.ts");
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
  /** Reading the allowance waits for this: a payday can be stopped here, before anyone's payslip is claimed. */
  reading?: Promise<void>;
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
  await a.reading;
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

const itemPath = (c: Company, run: { id: string }, item: { id: string }, tail: string) => runPath(c, run, `items/${item.id}/${tail}`);
const change = (id: string, set: string, ...values: (string | null)[]) => db.prepare(`UPDATE payroll_items SET ${set} WHERE id = ?`).run(...values, id);
const seconds = () => Math.floor(Date.now() / 1000);
/** The owner pays one person from the treasury, as their browser does. The payment lands unless `lost` says nothing was sent. */
async function signedTx(c: Company, run: { id: string }, item: Item) {
  const hash = randomBytes(32).toString("hex");
  const sent = await call(c.owner, itemPath(c, run, item, "sent"), { hash, at: seconds(), until: seconds() + 180 });
  if (sent.status === 200) allowanceOf(c.owner.kp.publicKey()).sent.push({ to: item.wallet, amount: $("123.45"), tx: hash });
  return { hash, status: sent.status };
}
const finished = (run: { id: string }) => until("nobody is being paid any more", () => !statuses(run).some((s) => s === "paying" || s === "pending"));

// ---- gap-1: the last pay of somebody who is leaving ----

test("a leaver's payslip is paid only when a person presses Pay, and not once their account is closed", async () => {
  const c = await company(3);
  const [ana, bea, cleo] = c.staff as [Person, Person, Person];
  const run = await newRun(c);
  assert.equal((await call(c.owner, `/workspaces/${c.id}/members/${ana.id}/offboard`, {})).status, 200);
  assert.equal((await call(c.owner, `/workspaces/${c.id}/members/${bea.id}/offboard`, {})).status, 200);
  db.prepare("UPDATE memberships SET status = 'offboarded', onchain_status = 'removed' WHERE workspace_id = ? AND user_id = ?").run(c.id, bea.id); // closed
  await executeRunWithOperator(db, c.id, run.id, "payroll-scheduler");
  assert.deepEqual(timesPaid(c), [0, 0, 1], "a run nobody pressed Pay for skips both");

  await pressPay(c, run, c.manager);
  await until("the leaver is paid", () => timesPaid(c)[0] === 1);
  await finished(run);
  const [first, closed] = [ana, bea].map((p) => items(run).find((i) => i.user === p.id)) as [Item, Item]; // payslips come in no fixed order
  assert.equal(first.status, "paid");
  assert.deepEqual([closed.status, closed.error], ["failed", "no longer on payroll, so not paid"]);
  assert.equal((await call(c.owner, itemPath(c, run, closed, "start"), {})).status, 409);
  assert.deepEqual(timesPaid(c), [1, 0, 1]);

  // Taken off payroll but not leaving: their unpaid payslip stays unpaid. Nobody new gets a payslip while leaving.
  const later = await newRun(c, "January", "2027-01");
  assert.deepEqual(items(later).map((i) => i.user), [cleo.id]);
  db.prepare("UPDATE employees SET active = 0 WHERE workspace_id = ? AND user_id = ?").run(c.id, cleo.id);
  assert.equal((await call(c.owner, itemPath(c, later, items(later)[0]!, "start"), {})).status, 409);
});

test("the owner can pay a leaver from the treasury", async () => {
  const c = await company(1);
  const run = await newRun(c);
  await call(c.owner, `/workspaces/${c.id}/members/${c.staff[0]!.id}/offboard`, {});
  const [i] = items(run) as [Item];
  assert.equal((await call(c.owner, itemPath(c, run, i, "start"), {})).status, 200);
  const { hash, status } = await signedTx(c, run, i);
  assert.equal(status, 200);
  assert.equal((await call(c.owner, itemPath(c, run, i, "result"), { tx: hash })).status, 200);
  assert.deepEqual(statuses(run), ["paid"]);
  eachOnce(c);
});

// ---- gap-2: two people pay the same run ----

test("a manager who pays the run doesn't break the payment the owner is signing", async () => {
  const c = await company(3);
  const run = await newRun(c);
  const [i] = items(run) as [Item];
  assert.equal((await call(c.owner, itemPath(c, run, i, "start"), {})).status, 200);
  await pressPay(c, run, c.manager);
  await until("the others are paid", () => statuses(run).filter((s) => s === "paid").length === 2);
  const { hash, status } = await signedTx(c, run, i);
  assert.equal(status, 200);
  assert.equal((await call(c.owner, itemPath(c, run, i, "result"), { tx: hash })).status, 200);
  assert.equal(runOf(c).status, "completed");
  eachOnce(c);
});

test("the owner's browser can neither send nor give up a payment the server is making", async () => {
  const c = await company(1);
  const run = await newRun(c);
  const [i] = items(run) as [Item];
  assert.equal((await call(c.owner, itemPath(c, run, i, "start"), {})).status, 200);
  change(i.id, "status = 'failed'"); // given up on, and then paid by the operator
  const g = gate();
  c.payroll.hold = g.closed;
  await pressPay(c, run, c.manager);
  await until("the operator is paying", () => statuses(run)[0] === "paying");
  assert.equal((await signedTx(c, run, i)).status, 409);
  assert.equal((await call(c.owner, itemPath(c, run, i, "result"), { error: "declined" })).status, 409);
  assert.deepEqual(statuses(run), ["paying"]);
  g.open();
  await finished(run);
  assert.deepEqual(statuses(run), ["paid"]);
  eachOnce(c);
});

// ---- gap-6: pay changed after the run was prepared ----

test("changing pay names the prepared run that still has the old pay, and says if this month was paid already", async () => {
  const c = await company(1);
  const { id: emp } = db.prepare("SELECT id FROM employees WHERE workspace_id = ?").get(c.id) as { id: string };
  const set = async (body: Record<string, unknown>, who = c.owner) => call(who, `/workspaces/${c.id}/employees/${emp}`, body, "PATCH");
  assert.equal((await set({ salary: "130.00" })).json.stale, null); // no run yet
  const run = await newRun(c);
  assert.equal((await set({ salary: "130.00" })).json.stale, null); // the run has this pay
  assert.equal((await set({ title: "Lead" })).json.stale, null);
  const period = now().slice(0, 7);
  assert.deepEqual((await set({ salary: "140.00" }, c.manager)).json, { waiting: true }, "a manager only asks");
  assert.equal((await set({ salary: "130.00" })).json.stale, null, "and the pay is still what the owner set");
  const changed = await set({ salary: "140.00" });
  assert.deepEqual(changed.json, { ok: true, stale: { runId: run.id, period, paid: false } });
  assert.doesNotMatch(JSON.stringify(changed.json).replace(run.id, ""), /130|140/); // a random id may hold these digits
  assert.equal((await set({ salary: "150.00" }, c.staff[0]!)).status, 403);

  change(items(run)[0]!.id, "status = 'paid'");
  assert.deepEqual((await set({ salary: "150.00" })).json.stale, { runId: run.id, period, paid: true });
  assert.equal((await set({ salary: "130.00" })).json.stale, null); // what was paid
  // A month that is over and paid isn't this month's business.
  db.prepare("UPDATE payroll_runs SET period = '2026-01' WHERE id = ?").run(run.id);
  assert.equal((await set({ salary: "160.00" })).json.stale, null);
});

// ---- the day somebody was paid ----

test("a person's own payslip says the day it was paid, not the day the run was made", async () => {
  const c = await company(1);
  const run = await newRun(c, "November 2026", "2026-11");
  db.prepare("UPDATE payroll_runs SET created_at = '2026-11-30T09:00:00.000Z', status = 'partial' WHERE id = ?").run(run.id);
  const mine = async () => {
    const r = (await call(c.staff[0]!, `/workspaces/${c.id}/payroll/mine`)).json as unknown as { paid_at: string | null }[];
    assert.equal(r.length, 1);
    return r[0]!.paid_at;
  };
  assert.equal(await mine(), null);
  change(items(run)[0]!.id, "status = 'failed', paying_since = '2026-12-01T09:00:00.000Z'");
  assert.equal(await mine(), null);
  change(items(run)[0]!.id, "status = 'paid', paying_since = '2026-12-02T09:00:00.000Z'");
  assert.equal(await mine(), "2026-12-02T09:00:00.000Z");
});

test("a retry that finds the earlier payment keeps the day of that payment", async () => {
  const day = "2026-11-30T09:00:00.000Z";
  const c = await company(1);
  const run = await newRun(c);
  c.payroll.faults.push("after");
  await executeRunWithOperator(db, c.id, run.id, "payroll-scheduler");
  assert.deepEqual(statuses(run), ["failed"]);
  change(items(run)[0]!.id, "paying_since = ?", day);
  await pressPay(c, run, c.owner);
  await finished(run);
  assert.deepEqual([items(run)[0]!.status, items(run)[0]!.since], ["paid", day]);
  eachOnce(c);

  // The same when the contract had paid it.
  const s = await approvingCompany(1);
  const signed = await newRun(s);
  await approve(s, signed);
  contractFaults.push("after");
  await executeRunWithOperator(db, s.id, signed.id, "payroll-scheduler");
  assert.deepEqual(statuses(signed), ["failed"]);
  change(items(signed)[0]!.id, "paying_since = ?", day);
  await pressPay(s, signed, s.owner);
  await finished(signed);
  assert.deepEqual([items(signed)[0]!.status, items(signed)[0]!.since], ["paid", day]);
  eachOnce(s);

  // One that really is paid now counts today.
  const n = await company(1);
  const fresh = await newRun(n);
  change(items(fresh)[0]!.id, "status = 'failed', paying_since = ?", day);
  await pressPay(n, fresh, n.owner);
  await finished(fresh);
  assert.equal(items(fresh)[0]!.since!.slice(0, 10), now().slice(0, 10));
});

// ---- web1-3: a payday after somebody was already put on a run ----

const someoneNew = async (c: Company, name: string) => {
  const p = await person(name);
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES (?, ?, 'employee', 'registered', ?)").run(c.id, p.id, now());
  assert.equal((await call(c.owner, `/workspaces/${c.id}/employees`, { userId: p.id, title: "Designer", salary: "123.45", payFrequency: "monthly" })).status, 200);
  c.staff.push(p);
};

test("payday also pays what was prepared before it, once, and puts only the newcomers on a new run", async () => {
  const c = await company(3);
  const early = await newRun(c, "May", "2026-05");
  assert.equal((await call(c.owner, `/workspaces/${c.id}/members/${c.staff[2]!.id}/offboard`, {})).status, 200);
  await someoneNew(c, "Newcomer");
  due(c, "2026-05-31T09:00:00.000Z");
  await Promise.all([round(), round()]);
  await round();
  assert.deepEqual(timesPaid(c), [1, 1, 0, 1], "the leaver is left for a person to pay");
  assert.notEqual(runOf(c).id, early.id);
  assert.equal(items(runOf(c)).length, 1);
  assert.deepEqual(notes(c, c.owner, /could not start/), []);
});

test("payday pays nobody twice from runs made before one regular payslip a month was the rule", async () => {
  const copy = async (c: Company, paidFirst: boolean) => {
    const [first, second] = [await newRun(c, "May", "2026-05"), await newRun(c, "May again", "2026-04")];
    if (paidFirst) {
      await pressPay(c, first, c.owner);
      await finished(first);
      assert.deepEqual(statuses(first), ["paid", "paid"]);
    }
    db.prepare("UPDATE payroll_runs SET period = NULL, kind = NULL, created_at = '2026-05-02T09:00:00.000Z' WHERE id IN (?, ?)").run(first.id, second.id);
    due(c, "2026-05-31T09:00:00.000Z");
    await round();
    await round();
    eachOnce(c);
    assert.deepEqual(statuses(second), ["pending", "pending"], "left to a person");
    assert.equal(notes(c, c.owner, /already had another payslip/).length, 1);
  };
  await copy(await company(2), true);
  await copy(await company(2), false);
});

test("the owner hears on payday that somebody leaving still waits for their final pay", async () => {
  const c = await company(2);
  await newRun(c, "May", "2026-05");
  assert.equal((await call(c.owner, `/workspaces/${c.id}/members/${c.staff[1]!.id}/offboard`, {})).status, 200);
  due(c, "2026-05-31T09:00:00.000Z");
  await round();
  assert.deepEqual(timesPaid(c), [1, 0]);
  assert.equal(notes(c, c.owner, /Final pay for Ana 2/).length, 1);
});

test("payday pays a run prepared for everybody instead of saying nothing", async () => {
  const c = await company(2);
  const early = await newRun(c, "June", "2026-06");
  due(c, "2026-06-30T09:00:00.000Z");
  await round();
  assert.equal(runOf(c).id, early.id);
  assert.deepEqual(statuses(early), ["paid", "paid"]);
  due(c, "2026-06-30T09:00:00.000Z"); // everybody has their pay: nothing more to do, or to say
  const before = notes(c, c.owner).length;
  await round();
  assert.equal(notes(c, c.owner).length, before);
  eachOnce(c);

  // Without automatic payment, the run that waits is announced, once.
  const m = await company(1);
  await newRun(m, "June", "2026-06");
  due(m, "2026-06-30T09:00:00.000Z", { auto: false });
  await round();
  assert.equal(notes(m, m.owner, /ready to pay/).length, 1);
  assert.deepEqual(timesPaid(m), [0]);
});

test("payday never pays from the allowance what the owner has to approve", async () => {
  const c = await approvingCompany(2);
  c.payroll.left = null; // nothing set aside
  const early = await newRun(c, "July", "2026-07");
  await someoneNew(c, "Newcomer");
  due(c, "2026-07-31T09:00:00.000Z");
  await round();
  assert.deepEqual(timesPaid(c), [0, 0, 0]);
  assert.equal(notes(c, c.owner, /is ready\. Approve it/).length, 1);

  // Approved on chain: the contract pays those, and extra pay waits for a person.
  await approve(c, early);
  for (const i of items(early)) noted(i.id);
  const bonus = await call(c.owner, `/workspaces/${c.id}/payroll/runs`, { periodLabel: "Extra", period: "2026-07", kind: "bonus" });
  due(c, "2026-07-31T09:00:00.000Z");
  await round();
  assert.deepEqual(timesPaid(c), [1, 1, 0]);
  if (bonus.status === 200) assert.ok(statuses({ id: bonus.json.id }).every((s) => s === "pending"));
});

// ---- web1-51: the owner closed the tab ----

test("a payslip the owner was signing frees up after five minutes, and the late tab can't send any more", async () => {
  const c = await company(2);
  const run = await newRun(c);
  const [i] = items(run) as [Item];
  assert.equal((await call(c.owner, itemPath(c, run, i, "start"), {})).status, 200);
  change(i.id, "paying_since = ?", minutesAgo(4));
  await round();
  assert.equal(items(run)[0]!.status, "paying");
  change(i.id, "paying_since = ?", minutesAgo(6));
  for (let n = 0; n < 3; n++) await round();
  assert.deepEqual([statuses(run), runOf(c).status], [["failed", "pending"], "failed"]);
  assert.equal(notes(c, c.owner, NOT_PAID).length, 1);
  assert.equal((await signedTx(c, run, i)).status, 409);
  await pressPay(c, run, c.owner);
  await finished(run);
  assert.equal((await signedTx(c, run, i)).status, 409);
  eachOnce(c);
});

test("what the closed tab did send is found, and isn't sent again", async () => {
  const c = await company(1);
  const run = await newRun(c);
  const [i] = items(run) as [Item];
  await call(c.owner, itemPath(c, run, i, "start"), {});
  const { hash } = await signedTx(c, run, i);
  const since = minutesAgo(6);
  change(i.id, "paying_since = ?", since);
  await round();
  assert.deepEqual([items(run)[0]!.status, items(run)[0]!.tx, items(run)[0]!.since], ["paid", hash, since]);
  assert.deepEqual(notes(c, c.owner, NOT_PAID), []);
  eachOnce(c);
});

test("a payment this server is making isn't given up after five minutes", async () => {
  const c = await company(1);
  const run = await newRun(c);
  change(items(run)[0]!.id, "status = 'paying', paying_by = 'operator', paying_since = ?", minutesAgo(6));
  await round();
  assert.deepEqual(statuses(run), ["paying"]);
});

// ---- web1-33: the owner said no in their wallet ----

const offered = (run: { id: string }) => (db.prepare("SELECT offered_at AS o FROM sealed_payslips s JOIN payroll_items i ON i.id = s.item_id WHERE i.run_id = ? LIMIT 1").get(run.id) as { o: string }).o;
const decline = (c: Company, run: { id: string }, offer: unknown, who = c.owner) => call(who, runPath(c, run, "approval/declined"), { offer });
/** Turn the clock on by moving what is written down back. */
const later = (run: { id: string }, minutes: number) => {
  const shift = (at: string | null) => (at ? new Date(Date.parse(at) - minutes * 60_000).toISOString() : at);
  for (const s of db.prepare("SELECT item_id, offered_at, offered_before FROM sealed_payslips WHERE item_id IN (SELECT id FROM payroll_items WHERE run_id = ?)").all(run.id) as { item_id: string; offered_at: string; offered_before: string | null }[])
    db.prepare("UPDATE sealed_payslips SET offered_at = ?, offered_before = ? WHERE item_id = ?").run(shift(s.offered_at)!, shift(s.offered_before), s.item_id);
};

test("saying no to approving a run shortens the wait, but never below what a signature could still need", async () => {
  const c = await approvingCompany(1);
  const run = await newRun(c);
  const [i] = items(run) as [Item];
  const start = () => call(c.owner, itemPath(c, run, i, "start"), {});
  const { json } = await call(c.owner, runPath(c, run, "approval"), { signing: true });
  assert.equal((await decline(c, run, json.offer, c.manager)).status, 403);
  const said = await decline(c, run, json.offer);
  const wait = (Date.parse(said.json.heldUntil) - Date.now()) / 60_000;
  assert.ok(wait > 4.9 && wait <= 5, `held for ${wait} minutes`);
  assert.equal((await start()).status, 409);
  later(run, 4);
  assert.equal((await decline(c, run, json.offer)).status, 200); // told again: not longer
  assert.equal((await start()).status, 409);
  later(run, 1.1);
  assert.equal((await start()).status, 200);
});

test("saying no in one tab leaves the wait for another tab's signature as it was", async () => {
  const c = await approvingCompany(1);
  const run = await newRun(c);
  const first = await call(c.owner, runPath(c, run, "approval"), { signing: true });
  later(run, 1);
  const at = offered(run);
  const second = await call(c.owner, runPath(c, run, "approval"), { signing: true });
  const now2 = offered(run);
  await decline(c, run, first.json.offer); // not the latest offer: nothing changes
  assert.equal(offered(run), now2);
  await decline(c, run, second.json.offer); // the first tab may still be signing
  assert.equal(offered(run), at);
  assert.equal((await call(c.owner, runPath(c, run, "approval"), { signing: false })).json.offer, null);
});

test("a browser that wrongly says the owner declined can't get anybody paid twice", async () => {
  const c = await approvingCompany(1);
  const run = await newRun(c);
  const { json } = await call(c.owner, runPath(c, run, "approval"), { signing: true });
  await decline(c, run, json.offer);
  onChain.set(json.slips[0].claimId, { payee: json.slips[0].payee, commitment: json.slips[0].commitment, status: "approved" }); // it was signed after all
  later(run, 6);
  assert.equal((await call(c.owner, itemPath(c, run, items(run)[0]!, "start"), {})).status, 409);
  await pressPay(c, run, c.owner);
  await finished(run);
  assert.deepEqual(c.payroll.sent, []);
  eachOnce(c);
});

// ---- gap-9: looking up lost payments ----

test("a payment that can't be looked up is noted in the log, without amounts, and doesn't stop the others", async (t) => {
  const c = await company(2);
  const run = await newRun(c);
  c.payroll.faults.push("after", "after");
  await executeRunWithOperator(db, c.id, run.id, "payroll-scheduler");
  const [bad, good] = items(run) as [Item, Item];
  const error = t.mock.method(console, "error", () => {});
  const landed = new Set(c.payroll.sent.map((s) => s.tx));
  const badTx = c.payroll.sent.find((s) => s.to === bad.wallet)!.tx;
  setTxFate(async (x) => {
    if (x.hash === badTx) throw new Error("the network said 123.45 USDC is odd");
    return landed.has(x.hash) ? "landed" : "never";
  }, async () => {});
  await settleLostPayments(db);
  setTxFate(async (x) => ([...chain.values()].some((a) => a.sent.some((s) => s.tx === x.hash)) ? "landed" : "never"), async () => {});
  assert.deepEqual([items(run)[0]!.status, items(run)[1]!.status], ["failed", "paid"]);
  assert.ok(good);
  const said = error.mock.calls.map((x) => x.arguments.join(" ")).filter((x) => x.includes("[payment-check]"));
  assert.equal(said.length, 1);
  assert.match(said[0]!, /couldn't be looked up/);
  assert.doesNotMatch(said[0]!, /123/);
  await settleLostPayments(db);
  eachOnce(c);
});

// ---- a payday stopped before it got to the first payslip ----

const markOf = (run: { id: string }) => (db.prepare("SELECT due_at FROM payroll_runs WHERE id = ?").get(run.id) as { due_at: string | null } | undefined)?.due_at;
/** A payday whose function is stopped while it reads the allowance: it never comes back. `early`: runs prepared by hand before it. */
async function stoppedPayday(c: Company, month: string): Promise<ReturnType<typeof runOf>> {
  c.payroll.reading = new Promise(() => {});
  due(c, `${month}-28T09:00:00.000Z`);
  void payrollTick(db);
  await pause(30);
  c.payroll.reading = undefined;
  assert.ok((db.prepare("SELECT next_payroll_at AS at FROM workspaces WHERE id = ?").get(c.id) as { at: string }).at > now(), "the date has moved on");
  return runOf(c);
}
/** The clock goes on: what the payday noted is `minutes` older. */
const pass = (c: Company, minutes: number) => {
  for (const r of db.prepare("SELECT id, created_at, due_at FROM payroll_runs WHERE workspace_id = ?").all(c.id) as { id: string; created_at: string; due_at: string | null }[]) {
    const back = (at: string | null) => (at ? new Date(Date.parse(at) - minutes * 60_000).toISOString() : null);
    db.prepare("UPDATE payroll_runs SET created_at = ?, due_at = ? WHERE id = ?").run(back(r.created_at), back(r.due_at), r.id);
  }
};

test("a payday stopped before the first payslip is carried on with after 20 minutes, once, however many rounds meet", async () => {
  const c = await approvingCompany(3);
  const run = await stoppedPayday(c, "2026-03");
  assert.equal(run.status, "draft");
  pass(c, 15);
  await round();
  assert.deepEqual(timesPaid(c), [0, 0, 0], "it may still be at work");
  pass(c, 10);
  await Promise.all([round(), round(), round()]);
  await round();
  assert.deepEqual([runOf(c).id, runOf(c).status, markOf(run)], [run.id, "completed", null]);
  eachOnce(c);
  assert.deepEqual(notes(c, c.owner, NOT_PAID), []);
});

test("carrying on with a payday while the owner presses Pay pays everyone once", async () => {
  const c = await approvingCompany(3);
  const run = await stoppedPayday(c, "2026-03");
  pass(c, 25);
  otherAccount(c); // the lock on one account must not be what saves it
  await Promise.all([payrollTick(db), pressPay(c, run, c.owner), payrollTick(db)]);
  await finished(run);
  await round();
  assert.deepEqual([...timesPaid(c)].length, 3);
  assert.deepEqual(statuses(run), ["paid", "paid", "paid"]);
  const all = [...chain.values()].flatMap((a) => a.sent).filter((s) => c.staff.some((p) => p.kp.publicKey() === s.to));
  assert.equal(all.length, 3);
});

test("a payday carried on with and stopped again is told to the owner, not tried for ever", async () => {
  const c = await approvingCompany(2);
  const run = await stoppedPayday(c, "2026-03");
  pass(c, 25);
  c.payroll.reading = new Promise(() => {});
  void payrollTick(db);
  await pause(30);
  c.payroll.reading = undefined;
  assert.deepEqual(timesPaid(c), [0, 0]);
  pass(c, 25);
  for (let n = 0; n < 3; n++) await round();
  assert.deepEqual([timesPaid(c), markOf(run)], [[0, 0], null]);
  assert.equal(notes(c, c.owner, NOT_PAID).length, 1);
  await pressPay(c, run, c.owner);
  await finished(run);
  eachOnce(c);
});

test("a run prepared by hand is never paid by the job: untouched before a payday, told about after one that was stopped", async () => {
  const c = await approvingCompany(2);
  const run = await newRun(c, "March", "2026-03");
  pass(c, 3 * 1440);
  const before = notes(c, c.owner).length;
  for (let n = 0; n < 2; n++) await round();
  assert.deepEqual([timesPaid(c), runOf(c).status, notes(c, c.owner).length], [[0, 0], "draft", before]);

  await stoppedPayday(c, "2026-03");
  pass(c, 25);
  for (let n = 0; n < 2; n++) await round();
  assert.deepEqual([timesPaid(c), statuses(run)], [[0, 0], ["pending", "pending"]]);
  assert.equal(notes(c, c.owner, NOT_PAID).length, 1);
  assert.deepEqual(notes(c, c.staff[0]!), []);
});

test("what a person did with a stopped payday's run stands: discarded, started, being approved, or automatic pay turned off", async () => {
  const gone = await approvingCompany(1);
  const g = await stoppedPayday(gone, "2026-03");
  assert.equal((await call(gone.owner, runPath(gone, g, "close"), {})).status, 200);
  const started = await approvingCompany(2);
  const s = await stoppedPayday(started, "2026-03");
  assert.equal((await call(started.owner, itemPath(started, s, items(s)[0]!, "start"), {})).status, 200);
  assert.equal((await call(started.owner, itemPath(started, s, items(s)[0]!, "result"), { error: "declined" })).status, 200);
  change(items(s)[0]!.id, "paying_since = ?", minutesAgo(60));
  const signing = await approvingCompany(1);
  const a = await stoppedPayday(signing, "2026-03");
  assert.equal((await call(signing.owner, runPath(signing, a, "approval"), { signing: true })).status, 200);
  const off = await approvingCompany(1);
  await stoppedPayday(off, "2026-03");
  db.prepare("UPDATE workspaces SET payroll_auto = 0 WHERE id = ?").run(off.id);
  for (const c of [gone, started, signing, off]) pass(c, 25);
  await round();
  await round();
  for (const c of [gone, started, signing, off]) assert.equal(c.payroll.sent.length, 0);
  assert.equal(notes(off, off.owner, NOT_PAID).length, 1);
  assert.deepEqual(notes(signing, signing.owner, NOT_PAID), []);
});

test("a payday that can't be written down is whole again for the next round", async (t) => {
  const c = await company(2);
  due(c, "2026-03-28T09:00:00.000Z");
  const real = db.prepare.bind(db);
  const broken = t.mock.method(db, "prepare", (sql: string) => {
    if (sql.startsWith("INSERT INTO payroll_items")) throw new Error("the database went away");
    return real(sql);
  });
  await assert.rejects(payrollTick(db), /went away/);
  broken.mock.restore();
  assert.equal((db.prepare("SELECT next_payroll_at AS at FROM workspaces WHERE id = ?").get(c.id) as { at: string }).at, "2026-03-28T09:00:00.000Z");
  assert.equal(db.prepare("SELECT 1 FROM payroll_runs WHERE workspace_id = ?").get(c.id), undefined);
  await round();
  eachOnce(c);
});

// ---- somebody else's signature under way ----

test("people aren't told their pay is late while the owner is approving it", async () => {
  const c = await approvingCompany(1);
  const run = await newRun(c);
  await call(c.owner, runPath(c, run, "approval"), { signing: true });
  await executeRunWithOperator(db, c.id, run.id, "payroll-scheduler");
  assert.deepEqual(statuses(run), ["failed"]);
  assert.deepEqual(notes(c, c.staff[0]!), []);
  assert.deepEqual(c.payroll.sent, []);
});

// ---- the columns a start adds ----

test("a column that is there already is fine, one that couldn't be added stops the start", () => {
  const fake = (message: string, there: boolean) => ({
    exec: () => {
      throw new Error(message);
    },
    prepare: () => {
      if (!there) throw new Error("no such column");
      return { get: () => undefined } as never;
    },
  });
  const ddl = "ALTER TABLE payroll_runs ADD COLUMN due_at TEXT";
  assert.equal(addColumn(db, ddl), false);
  assert.equal(addColumn(fake("SQLite error: duplicate column name: due_at", false), ddl), false);
  assert.equal(addColumn(fake("said in other words", true), ddl), false);
  assert.throws(() => addColumn(fake("fetch failed", false), ddl), /fetch failed/);
});
