/**
 * What payroll says and does when something goes wrong: whoever isn't paid is named once, a run that was cut off goes on,
 * what the contract has paid is recorded, and a payday is a date where the owner lives.
 * Above all: however many jobs, servers and people act at once, nobody is paid twice.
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

// ---- money-2: who isn't paid ----

test("a payment that fails on payday is told once: to the owner by name, and to the person who is waiting", async () => {
  const c = await company(3);
  c.payroll.faults.push(null, "before", null);
  due(c, "2026-05-31T09:00:00.000Z");
  for (let i = 0; i < 4; i++) await round();
  const run = runOf(c);
  const missed = items(run).filter((i) => i.status === "failed");
  assert.deepEqual([run.status, missed.length], ["partial", 1]);
  const told = { message: `May 2026: 1 of 3 people is not paid yet (${missed[0]!.name}). Open Payroll to see why and pay again.`, link: "/payroll" };
  assert.deepEqual(notes(c, c.owner), [told]);
  const waiting = () => c.staff.map((p) => notes(c, p, WAITING).length);
  const onlyThem = c.staff.map((p) => (p.id === missed[0]!.user ? 1 : 0));
  assert.deepEqual(waiting(), onlyThem);

  // The manager tries again and it fails again. That is news to the owner and the manager, not to the person waiting.
  c.payroll.faults.push("before");
  await pressPay(c, run, c.manager);
  await until("both have heard of the second try", () => notes(c, c.owner, NOT_PAID).length === 2 && notes(c, c.manager, NOT_PAID).length === 1);
  assert.deepEqual([...notes(c, c.owner, NOT_PAID), ...notes(c, c.manager, NOT_PAID)], [told, told, told]);
  await pause(50);
  assert.deepEqual(waiting(), onlyThem);

  await pressPay(c, run, c.owner);
  await until("everybody is paid", () => runOf(c).status === "completed");
  eachOnce(c);
  assert.equal(notes(c, c.owner, NOT_PAID).length, 2);
  for (const who of [c.owner, c.manager, ...c.staff]) for (const n of notes(c, who)) assert.doesNotMatch(n.message, /123/);
});

test("an allowance that runs out is told once, with how many people are still waiting", async () => {
  const c = await company(3, $("150"));
  due(c, "2026-06-30T09:00:00.000Z");
  for (let i = 0; i < 3; i++) await round();
  const run = runOf(c);
  assert.deepEqual(statuses(run).sort(), ["failed", "paid", "pending"]);
  const told = notes(c, c.owner);
  assert.equal(told.length, 1);
  assert.match(told[0]!.message, /^Payroll stopped: the payroll operator's allowance is too small .* on the Treasury page\. June 2026: 2 of 3 people are not paid yet \(Ana \d and Ana \d\)\.$/);
  assert.equal(told[0]!.link, "/treasury");
  // Treasury is the owner's page: a manager who presses Pay is sent back to Payroll.
  await pressPay(c, run, c.manager);
  await until("the manager is told", () => notes(c, c.manager).length === 1);
  assert.deepEqual([notes(c, c.manager)[0]!.link, notes(c, c.owner).at(-1)!.link], ["/payroll", "/treasury"]);
  assert.match(notes(c, c.manager)[0]!.message, NOT_PAID);
});

// ---- money-5: a Pay that never started ----

/** What waiting two minutes for the operator's account ends in (chain.ts). */
const busy = () => new HTTPException(503, { message: "this account is busy with another payment; try again in a minute" });

test("a Pay that can't start puts the reason on every payslip and tells the owner and whoever pressed it", async () => {
  const c = await company(2);
  const run = await newRun(c);
  useLeases({ acquire: () => { throw busy(); }, release: () => {} });
  try {
    await pressPay(c, run, c.manager);
    await until("the run has failed", () => runOf(c).status === "failed");
  } finally {
    useLeases(null);
  }
  for (const i of items(run)) {
    assert.equal(i.status, "failed");
    assert.match(i.error ?? "", /^this account is busy with another payment; try again in a minute$/);
    assert.ok(i.since, "the page counts a payslip as tried only when this has changed");
  }
  for (const who of [c.owner, c.manager])
    assert.deepEqual(notes(c, who, NOT_PAID), [{
      message: "Payroll stopped: this account is busy with another payment; try again in a minute. December: 2 of 2 people are not paid yet (Ana 1 and Ana 2). Open Payroll to see why and pay again.",
      link: "/payroll",
    }]);
  for (const p of c.staff) assert.deepEqual(notes(c, p, WAITING), []); // nobody's payment was tried
  await pressPay(c, run, c.manager);
  await until("everybody is paid", () => runOf(c).status === "completed");
  eachOnce(c);
});

test("a payday whose operator can't be opened is told once, in plain words", async () => {
  const c = await company(2);
  db.prepare("UPDATE workspaces SET payroll_operator_secret_enc = ? WHERE id = ?").run(encrypt("not a key"), c.id);
  due(c, "2026-07-31T09:00:00.000Z");
  for (let i = 0; i < 3; i++) await round();
  const run = runOf(c);
  assert.equal(run.status, "failed");
  for (const i of items(run)) assert.match(i.error ?? "", /couldn't get the payroll operator ready; try again in a minute, or pay from the treasury/);
  const told = notes(c, c.owner);
  assert.equal(told.length, 1);
  assert.match(told[0]!.message, /^Payroll stopped: the server couldn't get the payroll operator ready.* July 2026: 2 of 2 people are not paid yet/);
});

test("a Pay that finds somebody else paying the run leaves it to them", async () => {
  for (const theirs of ["paying", "paid"]) {
    const c = await company(2);
    const run = await newRun(c);
    const first = items(run)[0]!;
    // While this one waits for the account, another server gets to the first payslip.
    useLeases({
      acquire: () => {
        db.prepare("UPDATE payroll_items SET status = ?, paying_since = ? WHERE id = ?").run(theirs, now(), first.id);
        throw busy();
      },
      release: () => {},
    });
    try {
      await executeRunWithOperator(db, c.id, run.id, "test").catch(() => {});
    } finally {
      useLeases(null);
    }
    assert.deepEqual(statuses(run), [theirs, "pending"]);
    assert.deepEqual(notes(c, c.owner), []);
    db.prepare("DELETE FROM payroll_items WHERE run_id = ?").run(run.id);
  }
});

// ---- money-3: a run that was cut off ----

test("a run that was cut off goes on by itself and pays everybody once", async () => {
  const c = await company(5);
  const run = await cutOff(c);
  await round();
  assert.deepEqual(statuses(run), ["paid", "paid", "paid", "paid", "paid"]);
  assert.equal(runOf(c).status, "completed");
  eachOnce(c);
  assert.deepEqual(notes(c, c.owner), []); // all is well: nothing to do for the owner
  for (let i = 0; i < 3; i++) await round();
  eachOnce(c);
});

test("two jobs, another server and the owner carrying on with the same run at once pay everybody once", async () => {
  const c = await company(8);
  const run = await cutOff(c);
  const { closed, open } = gate();
  c.payroll.hold = closed;
  const jobs = [round(), round()];
  await until("a job has carried on", () => statuses(run).includes("paying"));
  const second = otherAccount(c);
  second.hold = closed;
  jobs.push(executeRunWithOperator(db, c.id, run.id, "another server"), round());
  await pressPay(c, run, c.owner);
  await until("two payments are on their way at the same moment", () => statuses(run).filter((s) => s === "paying").length === 2);
  open();
  await Promise.all(jobs);
  await until("everybody is paid", () => runOf(c).status === "completed");
  await pause(50);
  eachOnce(c);
  assert.ok(c.payroll.sent.length > 2 && second.sent.length > 0, "both accounts paid somebody");
  assert.deepEqual([...new Set(audits(c, "payroll.item_paid"))].length, audits(c, "payroll.item_paid").length);
  assert.deepEqual(audits(c, "payroll.item_failed"), []);
});

/** A job that claimed its first payslip half an hour ago and has been frozen since, just before signing. */
async function frozenJob(t: TestContext, c: Company, run: { id: string }): Promise<{ item: string; wake: () => Promise<void> }> {
  const { closed, open } = gate();
  c.payroll.hold = closed;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 30 * 60_000 });
  const job = executeRunWithOperator(db, c.id, run.id, "frozen job");
  try {
    await until("it has claimed a payslip", () => statuses(run).includes("paying"));
    await pause(50); // it is now waiting at the gate
  } finally {
    t.mock.timers.reset();
  }
  return { item: items(run).find((i) => i.status === "paying")!.id, wake: async () => (open(), await job) };
}

test("a job that was given up on and wakes up later neither pays anybody again nor undoes what was recorded", async (t) => {
  // It wakes up after another job has paid everybody.
  const c = await company(3);
  const run = await newRun(c);
  const job = await frozenJob(t, c, run);
  otherAccount(c);
  await round();
  assert.deepEqual(statuses(run), ["paid", "paid", "paid"]);
  await job.wake();
  eachOnce(c);
  assert.deepEqual(statuses(run), ["paid", "paid", "paid"]);
  assert.deepEqual(audits(c, "payroll.item_failed"), []);

  // It wakes up while the other job is paying the very same person.
  const d = await company(3);
  const run2 = await newRun(d);
  const job2 = await frozenJob(t, d, run2);
  const { closed, open } = gate();
  otherAccount(d).hold = closed;
  const other = round();
  await until("the other job has it", () => items(run2).some((i) => i.status === "paying" && i.since! > minutesAgo(5)));
  await job2.wake();
  open();
  await other;
  await until("everybody is paid", () => runOf(d).status === "completed");
  eachOnce(d);
  assert.deepEqual(audits(d, "payroll.item_failed").filter((i) => i === job2.item), []);
});

test("a job that was given up on can't pay somebody the contract has paid since", async (t) => {
  const c = await approvingCompany(1);
  const run = await newRun(c);
  const job = await frozenJob(t, c, run);
  recoverInterruptedPayments(db, STALE_PAYMENT_MS);
  await approve(c, run);
  noted(job.item);
  otherAccount(c);
  await executeRunWithOperator(db, c.id, run.id, "test", true);
  assert.deepEqual(statuses(run), ["paid"]);
  await job.wake();
  eachOnce(c);
  assert.deepEqual(statuses(run), ["paid"]);
});

test("a payment that got out before the job was killed is recorded, and the others are still paid", async () => {
  const c = await company(4);
  const run = await cutOff(c);
  const lost = items(run)[2]!;
  const at = Math.floor(Date.now() / 1000) - 1800;
  const tx = randomBytes(32).toString("hex");
  noteSent(db, "payroll_items", lost.id)({ hash: tx, at, until: at + 180 });
  c.payroll.sent.push({ to: lost.wallet, amount: $("123.45"), tx });
  for (let i = 0; i < 2; i++) await round();
  assert.equal(items(run)[2]!.tx, tx);
  assert.equal(runOf(c).status, "completed");
  eachOnce(c);
});

test("the Node server records a payment that landed before it tells the owner who isn't paid", async (t) => {
  const c = await company(3); // nobody is left to try, so the round only looks and tells
  const run = await cutOff(c);
  const lost = items(run)[2]!;
  const at = Math.floor(Date.now() / 1000) - 1800;
  const tx = randomBytes(32).toString("hex");
  noteSent(db, "payroll_items", lost.id)({ hash: tx, at, until: at + 180 });
  c.payroll.sent.push({ to: lost.wallet, amount: $("123.45"), tx });
  await schedulerRound(t);
  assert.deepEqual([items(run)[2]!.status, items(run)[2]!.tx, runOf(c).status], ["paid", tx, "completed"]);
  assert.deepEqual(notes(c, c.owner), []);
  eachOnce(c);
});

test("on the Node server a payday still comes when looking up lost payments fails", async (t) => {
  const c = await company(1);
  due(c, "2026-08-31T09:00:00.000Z");
  const prepare = db.prepare;
  db.prepare = ((sql: string) => {
    if (sql.startsWith("SELECT id, workspace_id FROM expenses WHERE sent_json")) throw new Error("made-up database error");
    return prepare.call(db, sql);
  }) as typeof db.prepare;
  let problems: number;
  try {
    problems = await schedulerRound(t);
  } finally {
    db.prepare = prepare;
  }
  assert.ok(problems >= 1, "the failure is counted on the owner's Admin page");
  assert.equal(runOf(c).status, "completed");
  eachOnce(c);
});

test("a run cut off days ago, or one the owner was signing, is not paid by itself: the owner is told how many are left", async () => {
  for (const [minutes, method] of [[2 * 24 * 60, "operator"], [30, "owner_signed"]] as const) {
    const c = await company(4);
    const run = await cutOff(c, minutes, method);
    for (let i = 0; i < 3; i++) await round();
    assert.deepEqual(timesPaid(c).sort(), [0, 0, 1, 1]);
    assert.equal(runOf(c).status, "partial"); // no longer in the way of the next run
    const left = items(run).filter((i) => i.status !== "paid");
    assert.equal(left.length, 2);
    const told = notes(c, c.owner);
    assert.equal(told.length, 1);
    assert.match(told[0]!.message, /^Payroll stopped: it was cut off before everyone was paid\. December: 2 of 4 people are not paid yet \(Ana \d and Ana \d\)\. Open Payroll to see why and pay again\.$/);
    assert.equal(told[0]!.link, "/payroll");
    assert.deepEqual(left.map((i) => notes(c, { id: i.user }, WAITING).length), [1, 0]); // only the first one's payment was tried
    await pressPay(c, run, c.owner);
    await until("everybody is paid", () => runOf(c).status === "completed");
    eachOnce(c);
  }
});

test("a run somebody may still be paying is left alone", async () => {
  const c = await company(4);
  const run = await cutOff(c, 5);
  const before = items(run);
  await round();
  assert.deepEqual(items(run), before);
  assert.equal(runOf(c).status, "in_progress");
  assert.deepEqual(notes(c, c.owner), []);
  db.prepare("DELETE FROM payroll_items WHERE run_id = ?").run(run.id);
});

test("a cut-off run the owner approved on chain goes on through the contract only", async () => {
  const c = await approvingCompany(4);
  const run = await newRun(c);
  const slips = await approve(c, run);
  // The job died while paying the first. The third payslip's approval isn't known to have reached the chain.
  const [first, , third] = items(run);
  for (const s of slips) if (s.item !== third!.id) noted(s.item);
  onChain.delete(slips.find((s) => s.item === third!.id)!.claimId);
  db.prepare("UPDATE payroll_items SET status = 'paying', paying_since = ? WHERE id = ?").run(minutesAgo(30), first!.id);
  db.prepare("UPDATE payroll_runs SET status = 'in_progress', method = 'operator' WHERE id = ?").run(run.id);
  for (let i = 0; i < 3; i++) await round();
  assert.deepEqual(statuses(run), ["paid", "paid", "pending", "paid"]);
  assert.deepEqual(c.payroll.sent, []); // nothing from the allowance: the owner signed for the contract
  assert.deepEqual(timesPaid(c).sort(), [0, 1, 1, 1]);
  assert.equal(notes(c, c.owner, NOT_PAID).length, 1);
  assert.match(notes(c, c.owner, NOT_PAID)[0]!.message, new RegExp(`December: 1 of 4 people is not paid yet \\(${third!.name}\\)`));
});

// ---- money-4: paid by the contract, answer lost ----

test("a payslip the contract has paid is recorded by the next round, and one it hasn't stays payable", async () => {
  const c = await approvingCompany(3);
  const run = await newRun(c);
  for (const s of await approve(c, run)) noted(s.item);
  contractFaults.push("after", "before");
  await executeRunWithOperator(db, c.id, run.id, "test", true);
  assert.deepEqual(statuses(run).sort(), ["failed", "failed", "paid"]);
  const failed = items(run).filter((i) => i.status === "failed");
  const lost = failed.find((i) => i.error?.includes(LOST_TX))!; // paid, but the answer never came
  const unsent = failed.find((i) => i !== lost)!;
  const paid = contractPaid.length;
  await Promise.all([settleLostPayments(db), settleLostPayments(db)]); // two servers in the same minute
  await settleLostPayments(db);
  const later = (i: Item) => items(run).find((x) => x.id === i.id)!;
  assert.deepEqual([later(lost).status, later(unsent).status], ["paid", "failed"]);
  assert.equal(contractPaid.length, paid, "looking up sends nothing");
  assert.deepEqual([later(lost).tx, later(lost).error, later(unsent).error], [LOST_TX, null, "fetch failed"]);
  assert.equal(audits(c, "payroll.item_paid").filter((i) => i === lost.id).length, 1);
  assert.equal(notes(c, { id: lost.user }).filter((n) => !WAITING.test(n.message)).length, 1);
  assert.equal(verifyAudit(db, c.id).ok, true);
  await pressPay(c, run, c.owner);
  await until("everybody is paid", () => runOf(c).status === "completed");
  eachOnce(c);
});

test("an expense the contract has reimbursed is recorded by the next round", async () => {
  const c = await approvingCompany(1);
  const who = c.staff[0]!;
  const failedClaim = (id: string, onChainNow: SealedClaim["status"]) => {
    db.prepare(
      `INSERT INTO expenses (id, workspace_id, employee_user_id, vendor, expense_date, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, paying_since, payment_error, created_at)
       VALUES (?, ?, ?, 'Cafe', '2026-12-01', ?, 'meals', 'manual', 'approved', 1, '[]', 'failed', ?, ?, ?)`,
    ).run(id, c.id, who.id, encAmount($("40"), of.claim({ id, employee_user_id: who.id })), minutesAgo(3), `pay confirmation timed out (tx ${LOST_TX})`, now());
    const claimId = randomBytes(32).toString("hex");
    db.prepare("INSERT INTO sealed_claims (expense_id, claim_id, blinding_enc, commitment, status) VALUES (?, ?, ?, ?, 'filed')").run(id, claimId, encrypt("1"), "00");
    onChain.set(claimId, { payee: who.kp.publicKey(), commitment: "00", status: onChainNow } as SealedClaim);
  };
  failedClaim("exp_truth_paid", "paid");
  failedClaim("exp_truth_open", "approved");
  const paid = contractPaid.length;
  await Promise.all([settleLostPayments(db), settleLostPayments(db)]);
  const row = (id: string) => ({ ...(db.prepare("SELECT status, tx_hash, paid_via, payment_error FROM expenses WHERE id = ?").get(id) as Record<string, unknown>) });
  assert.deepEqual(row("exp_truth_paid"), { status: "paid", tx_hash: LOST_TX, paid_via: "sealed-pay", payment_error: null });
  assert.equal(row("exp_truth_open").status, "failed");
  assert.equal(contractPaid.length, paid, "looking up sends nothing");
  assert.deepEqual(audits(c, "expense.paid"), ["exp_truth_paid"]);
  const told = db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE workspace_id = ? AND user_id = ? AND kind = 'expense'").get(c.id, who.id) as { n: number };
  assert.equal(told.n, 1);
});

// ---- money-6: left out of payday ----

test("a payday names whoever it leaves out because their wallet isn't set up", async () => {
  const c = await company(3);
  const wallet = (status: string) => db.prepare("UPDATE memberships SET onchain_status = ? WHERE workspace_id = ? AND user_id = ?").run(status, c.id, c.staff[2]!.id);
  wallet("allowlisted");
  due(c, "2026-08-31T09:00:00.000Z");
  for (let i = 0; i < 3; i++) await round();
  assert.deepEqual(timesPaid(c), [1, 1, 0]);
  assert.deepEqual(notes(c, c.owner), [{
    message: "1 person was left out of pay for August 2026 (Ana 3), because their wallet isn't set up yet. Once it is, prepare August 2026 again on Payroll: only they will be in it.",
    link: "/payroll",
  }]);
  // What the notice says to do works.
  wallet("registered");
  const again = await newRun(c, "August 2026", "2026-08");
  assert.deepEqual(items(again).map((i) => i.name), ["Ana 3"]);

  const full = await company(2);
  due(full, "2026-08-31T09:00:00.000Z");
  await round();
  assert.deepEqual([timesPaid(full), notes(full, full.owner)], [[1, 1], []]);
});

// ---- money-8: a payday is a date where the owner lives ----

test("a payday counts for the month it is in where the owner lives", async () => {
  const cases = [
    ["Australia/Sydney", "2026-04-30T23:00:00.000Z", 1, "May 2026"],
    ["America/New_York", "2026-05-01T01:00:00.000Z", 30, "April 2026"],
    ["America/Los_Angeles", "2026-02-01T01:00:00.000Z", 31, "January 2026"],
    ["Asia/Kolkata", "2026-01-31T18:30:00.000Z", 1, "February 2026"],
    [null, "2026-04-30T23:00:00.000Z", 30, "April 2026"], // saved before zones were kept: UTC, as it was
    ["Mars/Olympus_Mons", "2026-04-30T23:00:00.000Z", 30, "April 2026"], // a zone this server doesn't know stops nobody's pay
  ] as const;
  const made: Company[] = [];
  for (const [zone, at, day] of cases) {
    made.push(await company(1));
    due(made.at(-1)!, at, { zone, day });
  }
  await round();
  assert.deepEqual(made.map((c) => runOf(c)?.label), cases.map((x) => x[3]));
  for (const c of made) eachOnce(c);

  // 1 May in Sydney, with April already paid: it used to look for April, and find everybody paid.
  const c = await company(2);
  await executeRunWithOperator(db, c.id, (await newRun(c, "April", "2026-04")).id, "test");
  due(c, "2026-04-30T23:00:00.000Z", { zone: "Australia/Sydney", day: 1 });
  await round();
  assert.deepEqual([runOf(c).label, runOf(c).status, timesPaid(c)], ["May 2026", "completed", [2, 2]]);
  assert.deepEqual(notes(c, c.owner), []);
});

test("paydays keep their day and hour where the owner lives, through short months and clock changes", () => {
  const after = (from: string, day: number, zone: string, n: number) => {
    const all: string[] = [];
    for (let at = from; all.length < n; all.push(at.slice(0, 16))) at = nextPayday(at, day, Date.parse(at), zone);
    return all;
  };
  // The 1st at 09:00 in Sydney: 23:00 UTC the day before, 22:00 once summer time starts in October.
  assert.deepEqual(after("2027-04-30T23:00:00.000Z", 1, "Australia/Sydney", 7),
    ["2027-05-31T23:00", "2027-06-30T23:00", "2027-07-31T23:00", "2027-08-31T23:00", "2027-09-30T23:00", "2027-10-31T22:00", "2027-11-30T22:00"]);
  // The 31st at 17:00 in Los Angeles: the last day of February, then the 31st again, an hour earlier in UTC after the clock change.
  assert.deepEqual(after("2027-02-01T01:00:00.000Z", 31, "America/Los_Angeles", 3), ["2027-03-01T01:00", "2027-04-01T00:00", "2027-05-01T00:00"]);
  // The 1st at midnight in Kolkata, which has no clock changes.
  assert.deepEqual(after("2027-01-31T18:30:00.000Z", 1, "Asia/Kolkata", 2), ["2027-02-28T18:30", "2027-03-31T18:30"]);
  // 02:30 in New York doesn't exist on 14 March 2027, and 01:30 comes twice on 7 November: one payday either way, on that date.
  assert.deepEqual(after("2027-02-14T07:30:00.000Z", 14, "America/New_York", 1), ["2027-03-14T07:30"]);
  assert.deepEqual(after("2027-10-07T05:30:00.000Z", 7, "America/New_York", 1), ["2027-11-07T05:30"]);
});

test("saving a payday keeps the owner's time zone and the day of the month they chose", async () => {
  const c = await company(1);
  const save = (nextPayrollAt: string | null, timeZone?: string) => call(c.owner, `/workspaces/${c.id}/payroll/schedule`, { nextPayrollAt, auto: true, ...(timeZone ? { timeZone } : {}) }, "PUT");
  const saved = () => ({ ...(db.prepare("SELECT next_payroll_at AS at, payday_day AS day, payday_zone AS zone FROM workspaces WHERE id = ?").get(c.id) as Record<string, unknown>) });
  const today = new Date();
  const at = (monthsAhead: number, day: number, hour: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + monthsAhead, day, hour)).toISOString();

  // The 1st at 09:00 (or 10:00 in summer) in Sydney is still the last day of the month before in UTC.
  const first = at(2, 1, -1);
  assert.equal((await save(first, "Australia/Sydney")).status, 200);
  assert.deepEqual(saved(), { at: first, day: 1, zone: "Australia/Sydney" });
  // A zone that isn't one is refused, and nothing changes.
  assert.equal((await save(at(3, 10, 9), "Mars/Olympus_Mons")).status, 400);
  assert.deepEqual(saved(), { at: first, day: 1, zone: "Australia/Sydney" });
  // Somebody travelling who only changes another setting doesn't move the payday to where they are.
  assert.equal((await save(first, "Europe/London")).status, 200);
  assert.deepEqual(saved(), { at: first, day: 1, zone: "Australia/Sydney" });
  // A page that doesn't send a zone keeps the saved one; a new time takes the zone it was picked in.
  assert.equal((await save(at(3, 10, 9))).status, 200);
  assert.deepEqual(saved(), { at: at(3, 10, 9), day: 10, zone: "Australia/Sydney" });
  assert.equal((await save(at(3, 11, 9), "Europe/London")).status, 200);
  assert.deepEqual(saved(), { at: at(3, 11, 9), day: 11, zone: "Europe/London" });

  // The 31st, waiting on the last day of a shorter month: saving that date again doesn't turn it into the 28th or 30th.
  let ahead = 2;
  while (new Date(at(ahead + 1, 0, 9)).getUTCDate() === 31) ahead++;
  const last = at(ahead + 1, 0, 9);
  due(c, last, { zone: "Europe/London", day: 31 });
  assert.equal((await save(last, "Europe/London")).status, 200);
  assert.deepEqual(saved(), { at: last, day: 31, zone: "Europe/London" });
  const later = at(ahead + 1, 0, 11); // another hour on the same date
  assert.equal((await save(later, "Europe/London")).status, 200);
  assert.deepEqual(saved(), { at: later, day: 31, zone: "Europe/London" });
  assert.equal((await save(at(ahead, 5, 9), "Europe/London")).status, 200);
  assert.deepEqual(saved(), { at: at(ahead, 5, 9), day: 5, zone: "Europe/London" });

  // A payday saved before zones were kept: the owner in Sydney saves it again, and it is the 1st from then on.
  due(c, first, { zone: null });
  assert.equal((await save(first, "Australia/Sydney")).status, 200);
  assert.deepEqual(saved(), { at: first, day: 1, zone: "Australia/Sydney" });
  assert.equal((await save(null, "Australia/Sydney")).status, 200);
  assert.deepEqual(saved(), { at: null, day: null, zone: "Australia/Sydney" });
});
