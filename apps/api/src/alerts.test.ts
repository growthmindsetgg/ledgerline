/**
 * Email/Telegram alerts (alerts.ts) with a fake transport: nothing here calls
 * Resend or Telegram. Recipients below are placeholders on reserved domains.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { openDb, now } = await import("./db.ts");
const { appendAudit } = await import("./audit.ts");
const { encrypt, sessionKey } = await import("./crypto.ts");
const { buildApp } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
const alerts = await import("./alerts.ts");

const ENV_KEYS = ["RESEND_API_KEY", "ALERT_EMAIL_FROM", "ALERT_EMAILS", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_IDS", "ALERT_WORKSPACES", "ALERTS_DISABLED", "APP_URL"];
const BOT_TOKEN = "123456:TEST-token-not-real";
function configure(on: boolean) {
  for (const k of ENV_KEYS) delete process.env[k];
  if (!on) return;
  Object.assign(process.env, {
    RESEND_API_KEY: "re_test_not_real",
    ALERT_EMAIL_FROM: "Ledgerline <alerts@example.com>",
    ALERT_EMAILS: "owner@example.com, contributor@example.org",
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_CHAT_IDS: "-1001234567890",
  });
}

interface Sent {
  url: string;
  body: Record<string, unknown>;
}
let sent: Sent[] = [];
let failTelegram = false;
let throwAll = false;
alerts.setAlertTransport({
  autoFlush: false,
  fetch: async (url, init) => {
    if (throwAll) throw new TypeError(`fetch failed for ${url}`);
    sent.push({ url, body: JSON.parse(init.body) });
    if (failTelegram && new URL(url).hostname === "api.telegram.org")
      return { ok: false, status: 429, text: async () => JSON.stringify({ ok: false, description: "Too Many Requests: retry after 5" }) };
    return { ok: true, status: 200, text: async () => "{}" };
  },
});

const db = openDb(":memory:");
const owner = { id: "usr_owner", address: Keypair.random().publicKey() };
const emp = { id: "usr_emp", address: Keypair.random().publicKey() };
db.prepare("INSERT INTO users (id, stellar_address, display_name, created_at) VALUES (?, ?, 'Olivia', ?)").run(owner.id, owner.address, now());
db.prepare("INSERT INTO users (id, stellar_address, display_name, created_at) VALUES (?, ?, 'Eli', ?)").run(emp.id, emp.address, now());
const k = encrypt(Keypair.random().secret());
db.prepare(
  `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at)
   VALUES ('ws_a', 'Acme Studio', ?, 'CTOKEN', 'CPOLICY', 1, 1, ?, ?, ?, ?)`,
).run(owner.id, k, k, k, now());
db.prepare("INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES ('ws_a', ?, 'owner', ?)").run(owner.id, now());
db.prepare("INSERT INTO employees (id, workspace_id, user_id, title, salary_enc, pay_frequency, created_at) VALUES ('emp_1', 'ws_a', ?, 'Designer', ?, 'monthly', ?)").run(
  emp.id,
  encrypt("4200000000"),
  now(),
);
const actor = `Olivia <${owner.address}>`;
const outbox = () => db.prepare("SELECT * FROM alert_outbox ORDER BY created_at, channel, target").all() as Record<string, unknown>[];

beforeEach(() => {
  db.exec("DELETE FROM alert_outbox");
  sent = [];
  failTelegram = false;
  throwAll = false;
  configure(true);
});

test("nothing is queued or sent when no channel is configured", async () => {
  configure(false);
  appendAudit(db, "ws_a", actor, "policy.updated", "travel", { perClaimMax: "500" });
  assert.equal(outbox().length, 0);
  const r = await alerts.flushAlerts(db);
  assert.deepEqual(r, { sent: 0, failed: 0 });
  assert.equal(sent.length, 0);
  const s = alerts.alertStatus(db, "ws_a");
  assert.equal(s.email.configured, false);
  assert.equal(s.telegram.configured, false);
});

test("an audit event queues one row per recipient; flush sends to email and Telegram", async () => {
  appendAudit(db, "ws_a", actor, "invite.accepted", "inv_1", { role: "employee" });
  const rows = outbox();
  assert.equal(rows.length, 3); // two emails + one chat
  assert.deepEqual(rows.map((r) => r.channel).sort(), ["email", "email", "telegram"]);

  const r = await alerts.flushAlerts(db);
  assert.deepEqual(r, { sent: 3, failed: 0 });
  const emails = sent.filter((s) => s.url === "https://api.resend.com/emails");
  const tg = sent.filter((s) => s.url.startsWith("https://api.telegram.org/bot"));
  assert.equal(emails.length, 2);
  assert.deepEqual(emails.map((e) => (e.body.to as string[])[0]).sort(), ["contributor@example.org", "owner@example.com"]);
  assert.match(String(emails[0]!.body.subject), /Acme Studio: Member joined/);
  assert.match(String(emails[0]!.body.text), /https:\/\/ledgerline-stellar\.vercel\.app\/people/);
  assert.equal(tg.length, 1);
  assert.equal(tg[0]!.body.chat_id, "-1001234567890");
  assert.equal(tg[0]!.body.parse_mode, undefined);
  assert.ok(outbox().every((row) => row.sent_at));

  // Already sent: a second flush sends nothing.
  assert.deepEqual(await alerts.flushAlerts(db), { sent: 0, failed: 0 });
});

test("kinds that do not alert queue nothing", () => {
  appendAudit(db, "ws_a", actor, "test.event", "s1", { i: 1 });
  appendAudit(db, "ws_a", actor, "member.allowlisted", owner.address, { tx: "abc" });
  assert.equal(outbox().length, 0);
});

test("payroll: one 'paid' alert when the whole run is paid, counting people, never amounts", async () => {
  db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, created_by, created_at) VALUES ('run_1', 'ws_a', 'December 2026', 'draft', ?, ?)").run(owner.id, now());
  db.prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, status) VALUES ('pi_1', 'run_1', 'emp_1', ?, ?, 'paid')").run(emp.address, encrypt("4200000000"));
  appendAudit(db, "ws_a", actor, "payroll.item_paid", "pi_1", { run: "run_1", to: emp.address, tx: "txhash", method: "operator" });
  appendAudit(db, "ws_a", actor, "payroll.item_paid", "pi_1", { run: "run_1", to: emp.address, tx: "txhash", method: "operator" }); // replay: deduped
  const rows = outbox();
  assert.equal(rows.length, 3);
  assert.match(String(rows[0]!.body), /Payroll for December 2026 was paid to 1 person/);
});

test("a failed payroll payment sends the owner to Treasury only when too little money is set aside", () => {
  const body = (run: string, error: string) => {
    db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, created_by, created_at) VALUES (?, 'ws_a', 'March 2027', 'draft', ?, ?)").run(run, owner.id, now());
    appendAudit(db, "ws_a", "payroll-agent", "payroll.item_failed", `pi_${run}`, { run, error, method: "operator" });
    const row = outbox().find((r) => String(r.dedupe_key).includes(run) || String(r.body).includes(run === "run_short" ? "not enough money" : "fetch failed"))!;
    return `${row.body} ${row.link}`;
  };
  const short = body("run_short", "the payroll operator's allowance is too small for this payment");
  assert.match(short, /Set more money aside on the Treasury page/);
  assert.match(short, /\/treasury/);
  const lost = body("run_lost", "fetch failed");
  assert.match(lost, /Retry from the Payroll page/);
  assert.match(lost, /\/payroll/);
  assert.doesNotMatch(lost, /treasury/i);
  db.prepare("DELETE FROM payroll_runs WHERE id IN ('run_short','run_lost')").run();
});

test("no amounts in any alert body, even when the event data carries them", async () => {
  // Policy limits, an allowance figure in an operator error, and a free-text reason with money in it.
  appendAudit(db, "ws_a", actor, "policy.updated", "travel", { perClaimMax: "500.00", monthlyMax: "2,000.00" });
  db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, created_by, created_at) VALUES ('run_2', 'ws_a', 'January 2027', 'draft', ?, ?)").run(owner.id, now());
  appendAudit(db, "ws_a", "payroll-agent", "payroll.item_failed", "pi_x", {
    run: "run_2",
    error: "the payroll operator's allowance has 1,234.56 USDC left; pay from the treasury",
    method: "operator",
  });
  db.prepare(
    `INSERT INTO expenses (id, workspace_id, employee_user_id, vendor, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, created_at)
     VALUES ('exp_1', 'ws_a', ?, 'Hotel $480.00 Lisbon', ?, 'travel', 'manual', 'needs_approval', 0.9, '[]', 'flagged', ?)`,
  ).run(emp.id, encrypt("4800000000"), now());
  appendAudit(db, "ws_a", `Eli <${emp.address}>`, "expense.submitted", "exp_1", { category: "travel", decision: "needs_approval", failedChecks: ["per_claim_max", "receipt_present"] });
  appendAudit(db, "ws_a", actor, "expense.rejected", "exp_1", { reason: "too much: 480 USDC" });
  appendAudit(db, "ws_a", actor, "employee.updated", "emp_1", { fields: ["salary"], salary: "4200.00" });

  const rows = outbox();
  assert.ok(rows.length >= 15);
  const text = rows.map((r) => `${r.subject}\n${r.body}`).join("\n");
  for (const figure of ["500", "2,000", "1,234", "1234", "480", "4200", "4,200", "USDC left"]) assert.ok(!text.includes(figure), `alert text leaked "${figure}":\n${text}`);
  assert.match(text, /Over-budget expense claim needs review/);
  assert.match(text, /over the per-claim limit, receipt missing/);
  assert.match(text, /not enough money is set aside for automatic payments/);
  assert.match(text, /changed Eli's payroll details \(pay amount\)/);

  await alerts.flushAlerts(db);
  const wire = JSON.stringify(sent.map((s) => s.body));
  for (const figure of ["500.00", "1,234.56", "480", "4200"]) assert.ok(!wire.includes(figure), `transport payload leaked "${figure}"`);
});

test("a transport failure is recorded, never throws, and is retried later without re-sending the others", async () => {
  failTelegram = true;
  appendAudit(db, "ws_a", actor, "report.exported", "ledger.csv", { rows: 3 });
  const r = await alerts.flushAlerts(db);
  assert.deepEqual(r, { sent: 2, failed: 1 });
  const tg = outbox().find((row) => row.channel === "telegram")!;
  assert.equal(tg.sent_at, null);
  assert.equal(tg.attempts, 1);
  assert.match(String(tg.last_error), /HTTP 429/);
  assert.ok(tg.next_attempt_at, "backs off before retrying");
  assert.deepEqual(await alerts.flushAlerts(db), { sent: 0, failed: 0 }, "not retried before the backoff");

  // Retry once the backoff has passed: only the failed Telegram row goes out again.
  failTelegram = false;
  db.exec("UPDATE alert_outbox SET next_attempt_at = NULL");
  sent = [];
  assert.deepEqual(await alerts.flushAlerts(db), { sent: 1, failed: 0 });
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.url.startsWith("https://api.telegram.org/"));

  // Network-level failure: recorded without the URL (which holds the bot token).
  db.exec("DELETE FROM alert_outbox");
  throwAll = true;
  appendAudit(db, "ws_a", actor, "report.exported", "ledger.csv", { rows: 3 });
  await assert.doesNotReject(alerts.flushAlerts(db));
  for (const row of outbox()) {
    assert.equal(row.last_error, "network error");
    assert.ok(!String(row.last_error).includes(BOT_TOKEN));
  }

  // Gives up after the attempts cap.
  for (let i = 0; i < 6; i++) {
    db.exec("UPDATE alert_outbox SET next_attempt_at = NULL");
    await alerts.flushAlerts(db);
  }
  assert.ok(outbox().every((row) => row.attempts === 5 && row.sent_at === null));
  assert.equal(alerts.alertStatus(db, "ws_a").recent[0]!.status, "gave_up");
});

test("ALERT_WORKSPACES limits which workspaces alert", () => {
  process.env.ALERT_WORKSPACES = "ws_other";
  appendAudit(db, "ws_a", actor, "report.exported", "ledger.csv", { rows: 1 });
  assert.equal(outbox().length, 0);
});

test("status endpoint: owner only, masked recipients, no secrets", async () => {
  const app = withWallets(buildApp(db));
  const session = (token: string, userId: string) => db.prepare("INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(sessionKey(token), userId, new Date(Date.now() + 3600_000).toISOString());
  const [tokOwner, tokEmp] = [`${owner.id}.x`, `${emp.id}.y`];
  session(tokOwner, owner.id);
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES ('ws_a', ?, 'employee', ?)").run(emp.id, now());
  session(tokEmp, emp.id);
  appendAudit(db, "ws_a", actor, "report.exported", "ledger.csv", { rows: 1 });

  const denied = await app.request("/api/workspaces/ws_a/alerts/status", { headers: { authorization: `Bearer ${tokEmp}` } });
  assert.equal(denied.status, 403);
  const res = await app.request("/api/workspaces/ws_a/alerts/status", { headers: { authorization: `Bearer ${tokOwner}` } });
  assert.equal(res.status, 200);
  const raw = await res.text();
  const j = JSON.parse(raw) as ReturnType<typeof alerts.alertStatus>;
  assert.equal(j.email.configured, true);
  assert.equal(j.telegram.configured, true);
  assert.deepEqual(j.email.recipients, ["o***@example.com", "c***@example.org"]);
  assert.equal(j.recent.length, 3);
  assert.equal(j.recent[0]!.status, "queued");
  for (const secret of ["owner@example.com", "contributor@example.org", "-1001234567890", BOT_TOKEN, "re_test_not_real"]) assert.ok(!raw.includes(secret), `status leaked ${secret}`);
});

test("address and wallet changes alert as security events", () => {
  appendAudit(db, "ws_a", actor, "member.address_change_requested", emp.address, {});
  appendAudit(db, "ws_a", actor, "employee.wallet_changed", "emp_1", {});
  const subjects = [...new Set(outbox().map((r) => String(r.subject)))];
  assert.deepEqual(subjects.sort(), ["Acme Studio: Security: payout address change requested", "Acme Studio: Security: payout address changed"]);
  assert.match(String(outbox()[0]!.body), /Eli \(G/);
});

test("production path: alerts flush on their own after the event, and the middleware picks up leftovers", async () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));
  alerts.setAlertTransport({ autoFlush: true });
  try {
    appendAudit(db, "ws_a", actor, "report.exported", "ledger.csv", { rows: 1 });
    await tick();
    assert.equal(sent.length, 3);
    assert.ok(outbox().every((r) => r.sent_at));

    // A row queued while auto-flush was off (e.g. by another instance) goes out on the next request.
    alerts.setAlertTransport({ autoFlush: false });
    appendAudit(db, "ws_a", actor, "report.exported", "ledger.csv", { rows: 2 });
    alerts.setAlertTransport({ autoFlush: true });
    sent = [];
    const res = await buildApp(db).request("/api/health");
    assert.equal(res.status, 200);
    await tick();
    assert.equal(sent.length, 3);
    assert.ok(outbox().every((r) => r.sent_at));
  } finally {
    alerts.setAlertTransport({ autoFlush: false });
  }
});

test("a number somebody typed into a name never leaves in an alert, but dates do", () => {
  for (const [from, to] of [
    ["December 2026", "December 2026"],
    ["Dec 16, 2026", "Dec 16, 2026"],
    ["2026-12-16 to 2026-12-31", "2026-12-16 to 2026-12-31"],
    ["Week 52", "Week 52"],
    ["7-Eleven", "7-Eleven"],
    ["Q4 bonus", "Q4 bonus"],
    ["bonus 5000", "bonus [number hidden]"],
    ["USD 480", "USD [number hidden]"],
    ["Engineer 5k a month", "Engineer [number hidden] a month"],
    ["raise to 5 000,50", "raise to [number hidden]"],
    ["December 5000", "December [number hidden]"],
  ] as const)
    assert.equal(alerts.typed(from), to);
});

test("a provider's error is kept without the address or chat it was for", () => {
  assert.equal(alerts.withoutPeople('HTTP 403: only send to your own address (ops@example.com) or chat -1001234567'), "HTTP 403: only send to your own address ([address hidden]) or chat [number hidden]");
});
