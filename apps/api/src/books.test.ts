/** GET /workspaces/:ws/books: every payment on record, for exactly the people who may read amounts. No network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import "./made-up-deployment.ts";

process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";

const { openDb, now } = await import("./db.ts");
const { encAmount, encrypt, of } = await import("./crypto.ts");
const { buildApp } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
const { sep53Digest } = await import("./auth.ts");

const db = openDb();
const app = withWallets(buildApp(db));

interface Person {
  id: string;
  token: string;
  address: string;
}

async function call(who: Person | null, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function signIn(displayName: string): Promise<Person> {
  const kp = Keypair.random();
  const { json: ch } = await call(null, "/auth/challenge", { address: kp.publicKey() });
  const signature = kp.sign(sep53Digest(ch.message)).toString("base64");
  const { json } = await call(null, "/auth/verify", { address: kp.publicKey(), signature, displayName, nonce: ch.nonce });
  return { id: json.user.id, token: json.token, address: kp.publicKey() };
}

function member(ws: string, p: Person, role: string, name: string): Person {
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, joined_name, created_at) VALUES (?, ?, ?, ?, ?)").run(ws, p.id, role, name, now());
  return p;
}

async function company(): Promise<{ id: string; owner: Person }> {
  const owner = await signIn("Olivia Owner");
  const id = `ws_${randomBytes(6).toString("hex")}`;
  const contract = () => StrKey.encodeContract(randomBytes(32));
  const key = () => encrypt(Keypair.random().secret());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger,
       agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at) VALUES (?, 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, ?)`,
  ).run(id, owner.id, contract(), contract(), key(), key(), key(), now());
  member(id, owner, "owner", "Olivia Owner");
  return { id, owner };
}

const day = (n: number) => new Date(Date.UTC(2020, 0, 1 + n)).toISOString();

/** One pay run with one payslip for `p`; `tx` null = not sent. */
function payslip(ws: string, owner: Person, p: Person, n: number, amount: bigint, tx: string | null, kind = "regular") {
  const emp = `emp_${ws}_${p.id}`;
  db.prepare("INSERT OR IGNORE INTO employees (id, workspace_id, user_id, title, salary_enc, pay_frequency, created_at) VALUES (?, ?, ?, 'Work', 'x', 'monthly', ?)").run(emp, ws, p.id, now());
  const run = `run_${ws}_${n}`;
  db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, period, kind, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?)").run(run, ws, `Month ${n}`, `m${n}`, kind, owner.id, day(n));
  const item = { id: `item_${ws}_${n}`, employee_id: emp, recipient_address: p.address };
  db.prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, status, tx_hash, paying_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    item.id, run, emp, p.address, encAmount(amount, of.payslip(item)), tx ? "paid" : "pending", tx, tx ? day(n + 1) : null,
  );
}

function claim(ws: string, p: Person, n: number, amount: bigint, tx: string | null) {
  const e = { id: `exp_${ws}_${n}`, employee_user_id: p.id };
  db.prepare(
    `INSERT INTO expenses (id, workspace_id, employee_user_id, vendor, expense_date, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, tx_hash, created_at)
     VALUES (?, ?, ?, ?, '2020-01-01', ?, 'meals', 'none', 'approve', 1, '[]', ?, ?, ?)`,
  ).run(e.id, ws, p.id, `Cafe ${n}`, encAmount(amount, of.claim(e)), tx ? "paid" : "flagged", tx, day(n));
}

test("books: every payment ever sent, also past the newest 50 pay runs and 200 claims", async () => {
  const c = await company();
  // The company approved this person as Ana; the name they sign in with doesn't matter.
  const ana = member(c.id, await signIn("Someone Else"), "employee", "Ana");
  for (let n = 0; n < 60; n++) payslip(c.id, c.owner, ana, n, 1000n + BigInt(n), `pay${n}`, n === 7 ? "bonus" : "regular");
  for (let n = 0; n < 210; n++) claim(c.id, ana, n, 5000n + BigInt(n), `claim${n}`);
  payslip(c.id, c.owner, ana, 60, 1n, null);
  claim(c.id, ana, 210, 1n, null);
  // Another company's payments stay out.
  const other = await company();
  claim(other.id, other.owner, 0, 9n, "theirs");

  const { status, json } = await call(c.owner, `/workspaces/${c.id}/books`);
  assert.equal(status, 200);
  assert.equal(json.length, 270);
  const by = new Map<string, Record<string, unknown>>(json.map((r: { hash: string }) => [r.hash, r]));
  assert.equal(by.size, 270);
  assert.deepEqual(by.get("pay0"), { hash: "pay0", kind: "payroll", label: "Month 0", name: "Ana", amount: "1000", date: day(1), address: ana.address, period: "m0", run_kind: "regular" });
  assert.equal(by.get("pay7")!.run_kind, "bonus");
  assert.deepEqual(by.get("claim0"), { hash: "claim0", kind: "expense", label: "Cafe 0", name: "Ana", amount: "5000", date: day(0), address: null, period: null, run_kind: null });
  const dates = json.map((r: { date: string }) => r.date);
  assert.deepEqual(dates, [...dates].sort().reverse());
});

test("books: for the owner, managers and auditors of this company, and nobody else", async () => {
  const c = await company();
  const path = `/workspaces/${c.id}/books`;
  claim(c.id, c.owner, 0, 5n, "one");
  for (const role of ["manager", "auditor"]) {
    const { status, json } = await call(member(c.id, await signIn(role), role, role), path);
    assert.deepEqual([status, json.length], [200, 1], role);
  }
  assert.equal((await call(member(c.id, await signIn("Emil"), "employee", "Emil"), path)).status, 403);
  assert.equal((await call((await company()).owner, path)).status, 403);
  assert.equal((await call(null, path)).status, 401);
});
