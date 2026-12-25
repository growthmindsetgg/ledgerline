/** A database written by an older version is brought up to date when it is opened, once, without losing an amount. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
const { openDb, now } = await import("./db.ts");
const { SEALED, decAmount, decChecks, decReading, decText, encrypt, of } = await import("./crypto.ts");
const { sealOldAmounts } = await import("./seal-amounts.ts");

test("an older database: amounts are sealed to their rows, tokens go, and old defaults and leavers are caught up", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledgerline-upgrade-"));
  const file = join(dir, "old.db");
  try {
    let db = openDb(file);
    // As the last version left it.
    for (const sql of ["DROP TABLE user_sessions", "CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL)", "ALTER TABLE memberships DROP COLUMN left_at", "ALTER TABLE memberships DROP COLUMN maybe_listed", "ALTER TABLE workspaces DROP COLUMN auto_month_max_enc"]) db.exec(sql);
    const [boss, ana, ben] = ["boss", "ana", "ben"].map((id) => ({ id, a: Keypair.random().publicKey() })) as [{ id: string; a: string }, { id: string; a: string }, { id: string; a: string }];
    for (const u of [boss, ana, ben]) db.prepare("INSERT INTO users (id, stellar_address, display_name, created_at) VALUES (?, ?, ?, ?)").run(u.id, u.a, u.id, now());
    db.prepare("INSERT INTO sessions VALUES ('plain-token', 'boss', '2999-01-01')").run();
    const k = encrypt("k");
    db.prepare("INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at) VALUES ('ws', 'Acme', 'boss', 'C', 'C', 1, 1, ?, ?, ?, ?)").run(k, k, k, now());
    const member = (u: string, role: string, status: string, chain: string) => db.prepare("INSERT INTO memberships (workspace_id, user_id, role, status, onchain_status, created_at) VALUES ('ws', ?, ?, ?, ?, ?)").run(u, role, status, chain, now());
    member("boss", "owner", "active", "registered");
    member("ana", "employee", "active", "pending"); // came back, still on the allowlist from before
    member("ben", "employee", "offboarded", "removed");
    db.prepare("INSERT INTO audit_events (workspace_id, seq, body_json, hash) VALUES ('ws', 1, ?, 'h')").run(JSON.stringify({ action: "member.allowlisted", subject: ana.a }));
    db.prepare("INSERT INTO audit_events (workspace_id, seq, body_json, hash) VALUES ('ws', 2, ?, 'h')").run(JSON.stringify({ action: "policy.updated", subject: "travel" }));
    db.prepare("INSERT INTO employees (id, workspace_id, user_id, title, salary_enc, pay_frequency, created_at) VALUES ('e1', 'ws', 'ana', 't', ?, 'monthly', ?)").run(encrypt("48000000000"), now());
    db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, created_by, created_at) VALUES ('r1', 'ws', 'Dec', 'draft', 'boss', ?)").run(now());
    db.prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, status) VALUES ('p1', 'r1', 'e1', ?, ?, 'pending')").run(ana.a, encrypt("48000000001"));
    const claim = (id: string, read: string | null) => db.prepare("INSERT INTO expenses (id, workspace_id, employee_user_id, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, created_at, read_amount_enc) VALUES (?, 'ws', 'ana', ?, 'meals', 'manual', 'auto_approve', 1, '[]', 'paid', ?, ?)").run(id, encrypt("5"), now(), read && encrypt(read));
    claim("x1", "6");
    claim("x2", null);
    // What was written about a claim used to be stored as it is, amounts included.
    const checks = [{ rule: "limit", pass: true, detail: '45.00 is within 150.00, as "detail":"v2:" says' }, { rule: "month", pass: false, severity: "soft", detail: "total 612.40 over 600.00" }];
    db.prepare("UPDATE expenses SET policy_json = ?, decision_reason = ? WHERE id = 'x1'").run(JSON.stringify(checks), "612.40 is over the month's 600.00");
    db.prepare("UPDATE expenses SET policy_json = ? WHERE id = 'x2'").run('{"detail":"cut off');
    // So was what had been read from a receipt.
    db.prepare("INSERT INTO uploads (id, workspace_id, user_id, extraction_json, created_at) VALUES ('up1', 'ws', 'ana', ?, ?)").run('{"amount":"612.40"}', now());
    db.prepare("INSERT INTO subscriptions (id, workspace_id, vendor, amount_enc, cycle, next_renewal, created_at) VALUES ('s1', 'ws', 'v', ?, 'monthly', '2027-01-01', ?)").run(encrypt("7"), now());
    for (const cat of ["meals", "travel"]) db.prepare("INSERT INTO expense_policies VALUES ('ws', ?, ?, ?, ?, ?, 0)").run(cat, encrypt("1"), encrypt("2"), encrypt("3"), encrypt("4"));
    db.prepare("INSERT INTO subscriptions (id, workspace_id, vendor, amount_enc, cycle, next_renewal, created_at) VALUES ('s2', 'ws', 'v', 'not an amount', 'monthly', '2027-01-01', ?)").run(now());

    db = openDb(file);
    const get = (sql: string) => db.prepare(sql).get() as Record<string, any>;
    assert.equal(decAmount(get("SELECT salary_enc v FROM employees").v, of.salary({ workspace_id: "ws", user_id: "ana", stellar_address: ana.a })), 48000000000n);
    assert.equal(decAmount(get("SELECT amount_enc v FROM payroll_items").v, of.payslip({ id: "p1", employee_id: "e1", recipient_address: ana.a })), 48000000001n);
    assert.equal(decAmount(get("SELECT amount_enc v FROM expenses WHERE id = 'x1'").v, of.claim({ id: "x1", employee_user_id: "ana" })), 5n);
    assert.equal(decAmount(get("SELECT read_amount_enc v FROM expenses WHERE id = 'x1'").v, of.reading({ id: "x1" })), 6n);
    assert.equal(get("SELECT read_amount_enc v FROM expenses WHERE id = 'x2'").v, null);
    const x1 = get("SELECT * FROM expenses WHERE id = 'x1'");
    const why = of.why({ id: "x1", employee_user_id: "ana" });
    assert.doesNotMatch(JSON.stringify(x1), /612\.40|150\.00/);
    assert.deepEqual(decChecks(x1.policy_json, why), checks);
    assert.equal(decText(x1.decision_reason, why), "612.40 is over the month's 600.00");
    assert.deepEqual({ ...get("SELECT policy_json, decision_reason FROM expenses WHERE id = 'x2'") }, { policy_json: '{"detail":"cut off', decision_reason: null }, "what can't be read stays as it was");
    const read = get("SELECT extraction_json v FROM uploads").v;
    assert.deepEqual([decReading(read, of.upload({ id: "up1", user_id: "ana" })), decReading(read, of.upload({ id: "up1", user_id: "ben" }))], ['{"amount":"612.40"}', null]);
    assert.equal(decAmount(get("SELECT amount_enc v FROM subscriptions WHERE id = 's1'").v, of.subscription({ id: "s1" })), 7n);
    const p = get("SELECT * FROM expense_policies WHERE category = 'travel'");
    const at = { workspace_id: "ws", category: "travel" };
    assert.deepEqual([decAmount(p.per_claim_max_enc, of.limit(at, "claim")), decAmount(p.monthly_max_enc, of.limit(at, "month")), decAmount(p.receipt_required_over_enc, of.limit(at, "receipt")), decAmount(p.auto_approve_under_enc, of.limit(at, "auto"))], [1n, 2n, 3n, 4n]);
    assert.throws(() => decAmount(p.per_claim_max_enc, of.limit(at, "month")), /changed outside Ledgerline/);
    // One nobody can read stays as it was, refused, and doesn't stop the rest.
    assert.throws(() => decAmount(get("SELECT amount_enc v FROM subscriptions WHERE id = 's2'").v, of.subscription({ id: "s2" })), /changed outside Ledgerline/);

    assert.equal(get("SELECT count(*) n FROM sqlite_master WHERE name = 'sessions'").n, 0, "the readable tokens are gone");
    assert.deepEqual((db.prepare("SELECT category, auto_default FROM expense_policies ORDER BY category").all() as any[]).map((r) => [r.category, r.auto_default]), [["meals", 1], ["travel", 0]], "a saved limit is the owner's; the others follow the default");
    assert.ok(get("SELECT left_at v FROM memberships WHERE user_id = 'ben'").v >= "2026");
    assert.equal(get("SELECT left_at v FROM memberships WHERE user_id = 'ana'").v, null);
    assert.deepEqual((db.prepare("SELECT user_id, maybe_listed FROM memberships ORDER BY user_id").all() as any[]).map((r) => r.maybe_listed), [1, 0, 0]);

    // Opening it again changes nothing.
    const salary = get("SELECT salary_enc v FROM employees").v;
    assert.ok(salary.startsWith(SEALED));
    sealOldAmounts(db);
    assert.equal(get("SELECT salary_enc v FROM employees").v, salary);
    assert.deepEqual({ ...get("SELECT policy_json, decision_reason FROM expenses WHERE id = 'x1'") }, { policy_json: x1.policy_json, decision_reason: x1.decision_reason });
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {} // Windows keeps the open file until the process ends
  }
});

test("an older database: payment errors no longer say any amount, and other errors stay as they were", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledgerline-upgrade-"));
  const file = join(dir, "old.db");
  try {
    let db = openDb(file);
    db.prepare("INSERT INTO users (id, stellar_address, display_name, created_at) VALUES ('boss', ?, 'boss', ?)").run(Keypair.random().publicKey(), now());
    const k = encrypt("k");
    db.prepare("INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at) VALUES ('ws', 'Acme', 'boss', 'C', 'C', 1, 1, ?, ?, ?, ?)").run(k, k, k, now());
    db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, created_by, created_at) VALUES ('r1', 'ws', 'Dec', 'partial', 'boss', ?)").run(now());
    // As older versions wrote them, and what a claim and a payslip should each read now (null: letter for letter as before).
    const both = (old: string, next: string) => [old, next, next] as const;
    const kept = (old: string | null) => [old, null, null] as const;
    const balance = (old: string) => [old, "the owner's payment didn't go through", "the company's private balance doesn't cover this payment"] as const;
    const errors = [
      both(
        "the expense operator's allowance has 12.34 tUSDC left; pay from the treasury or grant a larger allowance on the Treasury page",
        "the expense operator's allowance doesn't cover this payment; pay from the treasury or grant a larger allowance on the Treasury page",
      ),
      both(
        "the sealed claims operator's allowance has 0.00 left; grant a larger allowance on the Treasury page",
        "the sealed claims operator's allowance doesn't cover this payment; grant a larger allowance on the Treasury page",
      ),
      balance("Not enough in the private balance: this needs 40.00 tUSDC and 12.34 is available. Add funds on Treasury first."),
      balance("insufficient confidential balance: need 400000000, have 123400000"),
      kept("the expense operator's allowance has expired; replace it on the Treasury page"),
      kept("the sealed claims operator's allowance has expired; replace it on the Treasury page"),
      kept("the expense operator has no allowance; grant one on the Treasury page"),
      kept("simulate pay failed: 3 entries left; try again"),
      kept("You declined the request in your wallet."),
      kept(null),
    ];
    errors.forEach(([old], i) => {
      db.prepare("INSERT INTO expenses (id, workspace_id, employee_user_id, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, created_at, payment_error) VALUES (?, 'ws', 'boss', ?, 'meals', 'manual', 'auto_approve', 1, '[]', 'approved', ?, ?)").run(`x${i}`, encrypt("5"), now(), old);
      db.prepare("INSERT INTO users (id, stellar_address, display_name, created_at) VALUES (?, ?, 'u', ?)").run(`u${i}`, Keypair.random().publicKey(), now());
      db.prepare("INSERT INTO employees (id, workspace_id, user_id, title, salary_enc, pay_frequency, created_at) VALUES (?, 'ws', ?, 't', ?, 'monthly', ?)").run(`e${i}`, `u${i}`, encrypt("5"), now());
      db.prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, status, error) VALUES (?, 'r1', ?, 'G', ?, 'failed', ?)").run(`p${i}`, `e${i}`, encrypt("5"), old);
    });
    const read = () =>
      ["SELECT payment_error AS e FROM expenses ORDER BY id", "SELECT error AS e FROM payroll_items ORDER BY id"].map((sql) => (db.prepare(sql).all() as { e: string | null }[]).map((r) => r.e));
    const expected = [1, 2].map((column) => errors.map((row) => row[column] ?? row[0]));

    db = openDb(file);
    assert.deepEqual(read(), expected);
    db = openDb(file);
    assert.deepEqual(read(), expected, "opening it again changes nothing");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {} // Windows keeps the open file until the process ends
  }
});
