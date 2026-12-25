/**
 * The month figures and the ledger file: a payment counts on the day it was paid, on the reader's clock, in every
 * figure alike; people are counted as people; what is owed is not lost; no decimal of an amount is.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import "./made-up-deployment.ts";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { openDb, now } = await import("./db.ts");
const { buildApp } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
const { sep53Digest } = await import("./auth.ts");
const { encAmount, encrypt, of } = await import("./crypto.ts");

const db = openDb(":memory:");
const app = withWallets(buildApp(db));
const call = (path: string, init: { body?: unknown; token?: string } = {}) =>
  app.request(path, {
    method: init.body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });

async function signIn(name: string) {
  const kp = Keypair.random();
  const ch = (await (await call("/api/auth/challenge", { body: { address: kp.publicKey() } })).json()) as { message: string };
  const signature = kp.sign(sep53Digest(ch.message)).toString("base64");
  const res = await call("/api/auth/verify", { body: { address: kp.publicKey(), signature, displayName: name } });
  assert.equal(res.status, 200);
  const j = (await res.json()) as { token: string; user: { id: string } };
  return { token: j.token, id: j.user.id, address: kp.publicKey() };
}

const owner = await signIn("Olivia");
// Two different people with one name.
const sams = [await signIn("Sam Lee"), await signIn("Sam Lee")] as const;

let n = 0;
function company() {
  const ws = `ws_${++n}`;
  const k = encrypt(Keypair.random().secret());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at)
     VALUES (?, 'Acme', ?, 'CTOKEN', 'CPOLICY', 1, 1, ?, ?, ?, ?)`,
  ).run(ws, owner.id, k, k, k, now());
  const join = db.prepare("INSERT INTO memberships (workspace_id, user_id, role, joined_name, created_at) VALUES (?, ?, ?, ?, ?)");
  join.run(ws, owner.id, "owner", "Olivia", now());
  for (const s of sams) {
    join.run(ws, s.id, "employee", "Sam Lee", now());
    db.prepare("INSERT INTO employees (id, workspace_id, user_id, title, salary_enc, pay_frequency, created_at) VALUES (?, ?, ?, 'Designer', ?, 'monthly', ?)").run(`emp_${ws}_${s.id}`, ws, s.id, encrypt("0"), now());
  }
  return ws;
}

function run(ws: string, created: string, items: { to: (typeof sams)[number]; amount: bigint; status?: string; paid?: string }[], completed: string | null = null) {
  const id = `run_${++n}`;
  db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, created_by, created_at, completed_at) VALUES (?, ?, 'A month', 'partial', ?, ?, ?)").run(id, ws, owner.id, created, completed);
  for (const i of items) {
    const p = { id: `pi_${++n}`, employee_id: `emp_${ws}_${i.to.id}`, recipient_address: i.to.address };
    db.prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, status, paying_since) VALUES (?, ?, ?, ?, ?, ?, ?)").run(p.id, id, p.employee_id, p.recipient_address, encAmount(i.amount, of.payslip(p)), i.status ?? "paid", i.paid ?? null);
  }
}

function claim(ws: string, o: { date: string | null; amount: bigint; status: string; paid?: string; created?: string; category?: string }) {
  const c = { id: `exp_${++n}`, employee_user_id: sams[0].id };
  db.prepare(
    `INSERT INTO expenses (id, workspace_id, employee_user_id, vendor, expense_date, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, paying_since, created_at)
     VALUES (?, ?, ?, 'Shop', ?, ?, ?, 'manual', 'needs_approval', 1, '[]', ?, ?, ?)`,
  ).run(c.id, ws, c.employee_user_id, o.date, encAmount(o.amount, of.claim(c)), o.category ?? "meals", o.status, o.paid ?? null, o.created ?? "2026-10-01T12:00:00.000Z");
}

interface Summary {
  month: string; zone: string; payrollPaid: string; payrollPeople: number; expensesPaid: string;
  expensesPending: string; expensesPendingCount: number; expensesToPay: string; expensesToPayCount: number;
  expensesByCategory: Record<string, string>; trend: { month: string; payroll: string; expenses: string }[];
}
async function summary(ws: string, query: string): Promise<Summary> {
  const res = await call(`/api/workspaces/${ws}/reports/summary?${query}`, { token: owner.token });
  assert.equal(res.status, 200);
  return (await res.json()) as Summary;
}
/** The ledger file as rows of cells, without its header. */
async function csv(ws: string, query = "") {
  const res = await call(`/api/workspaces/${ws}/reports/ledger.csv${query}`, { token: owner.token });
  assert.equal(res.status, 200);
  return (await res.text()).trim().split(/\r?\n/).slice(1).map((l) => l.split(","));
}
const usd = (x: number) => BigInt(x) * 10_000_000n;

test("a payment counts in the month it was paid, in every figure and in the ledger file", async () => {
  const ws = company();
  // Prepared in October, one person paid then and the other in November. A September receipt paid in November.
  run(ws, "2026-10-30T09:00:00.000Z", [
    { to: sams[0], amount: usd(100), paid: "2026-10-30T10:00:00.000Z" },
    { to: sams[1], amount: usd(200), paid: "2026-11-02T10:00:00.000Z" },
  ]);
  claim(ws, { date: "2026-09-12", amount: usd(30), status: "paid", paid: "2026-11-03T10:00:00.000Z", category: "travel" });

  const oct = await summary(ws, "month=2026-10");
  const nov = await summary(ws, "month=2026-11");
  assert.deepEqual([oct.payrollPaid, oct.expensesPaid, oct.expensesByCategory], [String(usd(100)), "0", {}]);
  assert.deepEqual([nov.payrollPaid, nov.expensesPaid, nov.expensesByCategory], [String(usd(200)), String(usd(30)), { travel: String(usd(30)) }]);
  const last = Object.fromEntries(nov.trend.map((t) => [t.month, [t.payroll, t.expenses]]));
  assert.deepEqual(last["2026-11"], [String(usd(200)), String(usd(30))]);
  assert.deepEqual(last["2026-10"], [String(usd(100)), "0"]);
  assert.deepEqual(last["2026-09"], ["0", "0"]);
  assert.deepEqual((await csv(ws)).map((r) => [r[0], r[1], r[4]]), [
    ["2026-11-03", "expense", "30.00"],
    ["2026-11-02", "payroll", "200.00"],
    ["2026-10-30", "payroll", "100.00"],
  ]);
});

test("the ledger file can hold one month, by the reader's clock", async () => {
  const ws = company();
  run(ws, "2026-10-31T19:00:00.000Z", [
    { to: sams[0], amount: usd(100), paid: "2026-10-30T10:00:00.000Z" },
    { to: sams[1], amount: usd(200), paid: "2026-10-31T20:00:00.000Z" }, // 1 November in India
  ]);
  const amounts = async (query: string) => (await csv(ws, query)).filter((r) => r.length > 1).map((r) => r[4]);
  assert.deepEqual(await amounts("?month=2026-10"), ["200.00", "100.00"]);
  assert.deepEqual(await amounts("?month=2026-10&zone=Asia%2FKolkata"), ["100.00"]);
  assert.deepEqual(await amounts("?month=2026-12"), []);
  assert.equal((await csv(ws)).length, 2);
  const file = (query: string) => call(`/api/workspaces/${ws}/reports/ledger.csv${query}`, { token: owner.token });
  assert.match((await file("?month=2026-10")).headers.get("content-disposition")!, /-2026-10\.csv"$/);
  for (const bad of ["?month=2026-13", "?month=", "?month=october"]) assert.equal((await file(bad)).status, 400);
});

test("the day is the one on the reader's clock, and the answer names the zone it used", async () => {
  const ws = company();
  run(ws, "2026-10-31T19:00:00.000Z", [{ to: sams[0], amount: usd(100), paid: "2026-10-31T20:00:00.000Z" }]); // 1 November in India
  const india = await summary(ws, "month=2026-11&zone=Asia%2FKolkata");
  assert.deepEqual([india.zone, india.payrollPaid, india.trend.at(-1)!.payroll], ["Asia/Kolkata", String(usd(100)), String(usd(100))]);
  assert.equal((await csv(ws, "?zone=Asia%2FKolkata"))[0]![0], "2026-11-01");
  // No zone, or one nobody knows: UTC, and it says so.
  for (const q of ["month=2026-10", "month=2026-10&zone=Mars%2FBase"]) {
    const utc = await summary(ws, q);
    assert.deepEqual([utc.zone, utc.payrollPaid], ["UTC", String(usd(100))]);
  }
  assert.equal((await csv(ws))[0]![0], "2026-10-31");
});

test("payments from before the payment time was kept use the day their run finished, or the claim was sent in", async () => {
  const ws = company();
  run(ws, "2026-08-31T09:00:00.000Z", [{ to: sams[0], amount: usd(100) }], "2026-09-01T09:00:00.000Z");
  claim(ws, { date: "2026-07-01", amount: usd(30), status: "paid", created: "2026-09-05T09:00:00.000Z" });
  const sep = await summary(ws, "month=2026-09");
  assert.deepEqual([sep.payrollPaid, sep.expensesPaid], [String(usd(100)), String(usd(30))]);
});

test("two people with the same name are two people, and one person paid twice is one", async () => {
  const ws = company();
  run(ws, "2026-10-01T09:00:00.000Z", [
    { to: sams[0], amount: usd(100), paid: "2026-10-01T10:00:00.000Z" },
    { to: sams[1], amount: usd(100), paid: "2026-10-01T10:00:00.000Z" },
  ]);
  run(ws, "2026-10-15T09:00:00.000Z", [{ to: sams[0], amount: usd(5), paid: "2026-10-15T10:00:00.000Z" }]);
  assert.equal((await summary(ws, "month=2026-10")).payrollPeople, 2);
});

test("claims to review and claims still to be paid are separate, and a failed payment is still owed", async () => {
  const ws = company();
  claim(ws, { date: "2026-10-02", amount: usd(1), status: "flagged" });
  claim(ws, { date: "2026-10-03", amount: usd(20), status: "approved" });
  claim(ws, { date: "2026-10-04", amount: usd(300), status: "failed", paid: "2026-11-09T10:00:00.000Z" });
  claim(ws, { date: "2026-10-05", amount: usd(4000), status: "paying", paid: "2026-11-09T10:00:00.000Z" });
  claim(ws, { date: "2026-10-06", amount: usd(50000), status: "rejected" });
  claim(ws, { date: null, amount: usd(2), status: "flagged", created: "2026-10-07T10:00:00.000Z" }); // no receipt date
  const s = await summary(ws, "month=2026-10");
  assert.deepEqual([s.expensesPending, s.expensesPendingCount], [String(usd(3)), 2]);
  assert.deepEqual([s.expensesToPay, s.expensesToPayCount], [String(usd(4320)), 3]);
  assert.equal(s.expensesPaid, "0");
});

test("the ledger file keeps every decimal of an amount", async () => {
  const ws = company();
  const amounts = [10_005_678_901n, 200_000_000n, 1_000_000n, 1n, 12_345_000_000n, 1_050_000n];
  amounts.forEach((amount, i) => claim(ws, { date: `2026-10-0${i + 1}`, amount, status: "approved" }));
  assert.deepEqual((await csv(ws)).map((r) => r[4]).reverse(), ["1000.5678901", "20.00", "0.10", "0.0000001", "1234.50", "0.105"]);
});

test("a half-typed or impossible month is a plain 400, never a server error", async () => {
  const ws = company();
  for (const month of ["", "2026", "2026-", "2026-1", "2026-13", "2026-00", "0", "abcd-ef"]) {
    const res = await call(`/api/workspaces/${ws}/reports/summary?month=${month}`, { token: owner.token });
    assert.equal(res.status, 400, month);
    assert.match(((await res.json()) as { error: string }).error, /choose a month, for example 2027-01/);
  }
  assert.match((await summary(ws, "")).month, /^\d{4}-\d\d$/);
});
