/**
 * What the database keeps in readable form, through the real routes and with no network.
 *
 * Amounts, salaries, limits and what is left of an allowance are encrypted, and so must be every text that quotes
 * them: what was read on a receipt, a claim's checks, description and decision, payment errors, notifications, the log.
 * Also here: rows from an older version are converted, receipt names are kept short, and one payment counts once.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import "./made-up-deployment.ts";
import { ConfidentialWallet, InsufficientBalanceError, formatAmount, parseAmount, type SentTx } from "@ledgerline/core";
import type { DB } from "./db.ts";

globalThis.fetch = (async () => {
  throw new Error("no network in this test");
}) as typeof fetch;
Object.assign(process.env, { LEDGERLINE_DB: ":memory:", LEDGERLINE_DATA_KEY: Buffer.alloc(32, 7).toString("base64"), LEDGERLINE_AI: "off" });
const { openDb, now, sealOldTexts } = await import("./db.ts");
const { buildApp } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
const { sep53Digest } = await import("./auth.ts");
const { decText, encAmount, encrypt, of } = await import("./crypto.ts");
const { textPdf } = await import("./pdf.ts");
const { appendAudit, verifyAudit } = await import("./audit.ts");
const { notify } = await import("./util.ts");
const { executeRunWithOperator } = await import("./routes/payroll.ts");
const { setTxFate } = await import("./sent-payments.ts");

const $ = parseAmount;
const today = now().slice(0, 10);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024;

// ----- the fake chain ---------------------------------------------------------------------------------

/** What each operator may still send. */
const allowances = new Map<string, bigint>();
const soon = () => ({ at: Math.floor(Date.now() / 1000), until: Math.floor(Date.now() / 1000) + 180 });
ConfidentialWallet.prototype.payFromAllowance = async function (_owner: string, _to: string, amount: bigint, onSigned?: (tx: SentTx) => void | Promise<void>) {
  const left = allowances.get(this.address) ?? 0n;
  if (left < amount) throw new InsufficientBalanceError(amount, left);
  const hash = randomBytes(32).toString("hex");
  await onSigned?.({ hash, ...soon() });
  allowances.set(this.address, left - amount);
  return hash;
};
/** Payments the owner's own wallet made: the transaction, and who it paid. */
const ownerPaid = new Map<string, string>();
setTxFate(
  async (t) => (ownerPaid.has(t.hash) ? "landed" : "never"),
  async (hash, _source, _contract, payee) => {
    if (ownerPaid.get(hash) !== payee) throw new Error("not a payment from the treasury to this person");
  },
);

// ----- a company and its claims --------------------------------------------------------------------------

type Reply = { status: number; json: any };
type Person = { id: string; address: string; token: string; ip: string };
const caller =
  (app: ReturnType<typeof buildApp>) =>
  async (who: Person | null, path: string, body?: unknown, method = body === undefined ? "GET" : "POST", ip = who?.ip ?? ""): Promise<Reply> => {
    const headers = { "x-forwarded-for": ip, ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...(body instanceof FormData ? {} : { "content-type": "application/json" }) };
    const res = await app.request(`/api${path}`, { method, headers, body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };

const EXPENSES = "/workspaces/ws/expenses";
const RUNS = "/workspaces/ws/payroll/runs";
let people = 0;
/** One company per database, with its operators ready and the owner's own limits for meals. */
async function company(db: DB) {
  const app = withWallets(buildApp(db));
  const call = caller(app);
  const person = async (name: string): Promise<Person> => {
    const [kp, ip] = [Keypair.random(), `198.51.100.${++people % 250}`];
    const { message } = (await call(null, "/auth/challenge", { address: kp.publicKey() }, "POST", ip)).json;
    const r = await call(null, "/auth/verify", { address: kp.publicKey(), signature: kp.sign(sep53Digest(message)).toString("base64"), displayName: name }, "POST", ip);
    return { id: r.json.user.id, address: kp.publicKey(), token: r.json.token, ip };
  };
  const [owner, manager, ana, ben] = [await person("Olivia"), await person("Mina"), await person("Ana"), await person("Ben")];
  const [expense, payroll] = [Keypair.random(), Keypair.random()];
  const contract = () => StrKey.encodeContract(randomBytes(32));
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, operators_status, created_at)
     VALUES ('ws', 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, 'ready', ?)`,
  ).run(owner.id, contract(), contract(), encrypt(Keypair.random().secret()), encrypt(payroll.secret()), encrypt(expense.secret()), now());
  for (const [p, role] of [[owner, "owner"], [manager, "manager"], [ana, "employee"], [ben, "employee"]] as const)
    db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES ('ws', ?, ?, 'registered', ?)").run(p.id, role, now());
  const limits = await call(owner, "/workspaces/ws/expense-policies/meals", { perClaimMax: "187.31", monthlyMax: "463.17", receiptRequiredOver: "187.31", autoApproveUnder: "66.13" }, "PUT");
  assert.equal(limits.status, 200, limits.json.error);
  return { db, app, call, owner, manager, ana, ben, expense: expense.publicKey(), payroll: payroll.publicKey() };
}
type Company = Awaited<ReturnType<typeof company>>;

const receipt = (printed: string, name = "receipt.pdf") => {
  const form = new FormData();
  const lines = [`Hollybrook Kitchen ${++shops}`, `Date: ${today}`, `Lunch ${printed}`, `Total ${printed}`];
  form.append("file", new File([new Uint8Array(textPdf(lines))], name, { type: "application/pdf" }));
  return form;
};
let shops = 0;
async function upload(c: Company, who: Person, printed: string, name?: string): Promise<{ uploadId: string; vendor: string; amount: string; date: string; category: string }> {
  const up = await c.call(who, `${EXPENSES}/extract`, receipt(printed, name));
  assert.equal(up.json.extraction?.amount, printed, up.json.error);
  const { vendor, amount, date, category } = up.json.extraction;
  return { uploadId: up.json.uploadId, vendor, amount, date, category };
}
/** Claims a receipt that reads `printed`, with `edit` over what was read. */
async function claim(c: Company, who: Person, printed: string, edit: Record<string, unknown> = {}) {
  const r = await c.call(who, EXPENSES, { ...(await upload(c, who, printed)), ...edit });
  assert.equal(r.status, 200, r.json.error);
  return r.json as { id: string; status: string; summary: string; checks: unknown[] };
}
const list = async (c: Company, who = c.owner) => (await c.call(who, EXPENSES)).json as Record<string, any>[];
const listed = async (c: Company, who: Person, id: string) => (await list(c, who)).find((e) => e.id === id)!;
const step = async (c: Company, path: string, body: unknown = {}, who = c.owner) => {
  const r = await c.call(who, path, body);
  assert.ok(r.status < 300, `${path}: ${r.json.error}`);
  return r.json;
};
/** Waits until the operator is done with a claim, paid or not. */
async function settled(db: DB, id: string): Promise<void> {
  const busy = () => db.prepare("SELECT 1 FROM expenses WHERE id = ? AND (status = 'paying' OR (status = 'approved' AND payment_error IS NULL))").get(id);
  for (let i = 0; i < 2000 && busy(); i++) await pause(5);
}
/** A run with Ana's salary in it. */
async function payrollRun(c: Company): Promise<{ id: string; item: string }> {
  await step(c, "/workspaces/ws/employees", { userId: c.ana.id, title: "Designer", salary: "4321.98", payFrequency: "monthly" });
  const run = await step(c, RUNS, { periodLabel: "December" });
  return { id: run.id, item: run.items[0].id };
}

// ----- looking for figures ---------------------------------------------------------------------------------

/** Every amount, limit, salary and balance in these tests. All above 60, so no time of day looks like one. */
const FIGURES = ["61.50", "71.50", "63.20", "188.42", "84.25", "64.80", "187.31", "463.17", "66.13", "65.43", "4321.98", "765.43", "1234.56"];
/** As people type them, as the app prints them, and in the token's smallest unit. */
const PRINTED = FIGURES.flatMap((f) => [f, formatAmount($(f)), String($(f))]);
const quotesOne = (text: string) => PRINTED.some((p) => text.includes(p));

/**
 * Every value in every table that shows one of the figures. One is there on purpose: the log says which limits
 * applied from when, for the auditor.
 */
function readableFigures(db: DB): { where: string; text: string }[] {
  const found: { where: string; text: string }[] = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[])
      for (const [column, v] of Object.entries(row)) {
        const text = v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : String(v);
        if (quotesOne(text) && !(name === "audit_events" && text.includes('"policy.updated"'))) found.push({ where: `${name}.${column}`, text });
      }
  return found;
}

// ===== what is written now ===================================================================================

test("no claim, decision, payslip or failed payment leaves an amount readable in the database", async () => {
  const db = openDb(":memory:");
  const c = await company(db);
  allowances.set(c.expense, $("65.43"));
  allowances.set(c.payroll, $("765.43"));

  // More than the receipt says, so a person decides. Then the allowance is too small to pay it.
  const raised = await claim(c, c.ana, "61.50", { amount: "71.50", description: "Lunch with a client, 71.50 with the tip" });
  assert.equal(raised.status, "flagged");
  await step(c, `${EXPENSES}/${raised.id}/approve`, { note: "71.50 is fine this once" }, c.manager);
  await settled(db, raised.id);
  const waits = (await listed(c, c.owner, raised.id)).payment_error;
  // The owner tries it from the browser, whose errors quote the balance.
  assert.equal((await step(c, `${EXPENSES}/${raised.id}/direct`)).status, "paying");
  await step(c, `${EXPENSES}/${raised.id}/direct/failed`, { error: "insufficient confidential balance: need 715000000, have 654300000" });

  const small = await claim(c, c.ana, "63.20");
  assert.equal(small.status, "approved", small.summary);
  await settled(db, small.id);
  const over = await claim(c, c.ana, "188.42");
  assert.equal(over.status, "flagged");
  const dinner = await claim(c, c.ben, "84.25", { description: "Dinner, 84.25" });
  await step(c, `${EXPENSES}/${dinner.id}/reject`, { reason: "84.25 is too much for dinner; 64.80 at most" }, c.manager);

  const run = await payrollRun(c);
  await executeRunWithOperator(db, "ws", run.id, "test");
  const item = async () => (await c.call(c.owner, `${RUNS}/${run.id}`)).json.items[0].error;
  const stopped = await item();
  await step(c, `${RUNS}/${run.id}/items/${run.item}/start`);
  await step(c, `${RUNS}/${run.id}/items/${run.item}/result`, { error: "Not enough in the private balance: this needs 4,321.98 tUSDC and 1,234.56 is available" });

  assert.deepEqual(readableFigures(db), []);
  // What went wrong, and what to do, is still there.
  assert.equal(waits, "the expense operator's allowance is too small for this payment; pay from the treasury or grant a larger allowance on the Treasury page");
  assert.match(stopped, /^the payroll operator's allowance is too small for this payment; .*Treasury page$/);
  assert.equal(await item(), "Not enough in the private balance: this needs [amount hidden] and [amount hidden] is available");

  // Who may see the amounts still does, in full.
  const rows = new Map((await list(c)).map((r) => [r.id, r]));
  const shown = (id: string) => rows.get(id)!;
  for (const r of [raised, small, over, dinner]) assert.deepEqual(shown(r.id).checks, r.checks);
  assert.match(JSON.stringify(shown(raised.id).checks), /The claim is for 71\.50, but the receipt's total reads 61\.50/);
  assert.deepEqual([shown(raised.id).description, shown(raised.id).decision_reason], ["Lunch with a client, 71.50 with the tip", "71.50 is fine this once"]);
  assert.match(shown(over.id).decision_reason, /Over the 187\.31 limit for one claim/);
  assert.deepEqual([shown(dinner.id).description, shown(dinner.id).decision_reason], ["Dinner, 84.25", "84.25 is too much for dinner; 64.80 at most"]);
  assert.deepEqual([shown(small.id).description, shown(small.id).status, shown(small.id).payment_error], [null, "paid", null]);
  assert.deepEqual(Object.keys(shown(raised.id)).filter((k) => /^(amount|policy|description|decision_reason)_enc$|^policy_json$/.test(k)), []);

  // The log keeps the words, without the figures, and still adds up.
  const log = (action: string) => (db.prepare("SELECT body_json FROM audit_events WHERE body_json LIKE ?").get(`%"${action}"%`) as { body_json: string }).body_json;
  assert.match(log("expense.approved"), /\[amount hidden\] is fine this once/);
  assert.match(log("expense.rejected"), /\[amount hidden\] is too much for dinner; \[amount hidden\] at most/);
  assert.equal(verifyAudit(db, "ws").ok, true);
});

test("a whole number typed as a reason or a note stays out of the log, which can't be changed later", async () => {
  const c = await company(openDb(":memory:"));
  const [no, yes] = [await claim(c, c.ana, "71.50"), await claim(c, c.ben, "84.25")];
  await step(c, `${EXPENSES}/${no.id}/reject`, { reason: "You claimed 500, dinner is 71.5 at most" }, c.manager);
  await step(c, `${EXPENSES}/${yes.id}/approve`, { note: "1250 dollars is fine, Rs 90k too" }, c.manager);
  await settled(c.db, yes.id);
  const data = (action: string) => JSON.parse((c.db.prepare("SELECT body_json FROM audit_events WHERE body_json LIKE ?").get(`%"${action}"%`) as { body_json: string }).body_json).data;
  assert.equal(data("expense.rejected").reason, "You claimed [number hidden], dinner is [number hidden] at most");
  assert.equal(data("expense.approved").note, "[number hidden] dollars is fine, Rs [number hidden]k too");
  // The claim itself still says it in full.
  assert.equal((await listed(c, c.ana, no.id)).decision_reason, "You claimed 500, dinner is 71.5 at most");
  // A payment error keeps its other numbers: a transaction is found by its hash.
  const tx = "4".repeat(64);
  appendAudit(c.db, "ws", "test", "test.failed", no.id, { error: `transaction ${tx} not found, 71.50 unpaid` });
  assert.equal(data("test.failed").error, `transaction ${tx} not found, [amount hidden] unpaid`);
});

test("who claimed it learns that a payment waits, not what the company has left", async () => {
  const c = await company(openDb(":memory:"));
  const { id } = await claim(c, c.ana, "71.50");
  await step(c, `${EXPENSES}/${id}/approve`, {}, c.manager);
  await settled(c.db, id);
  // As the version before this one stored it.
  c.db.prepare("UPDATE expenses SET payment_error = ? WHERE id = ?").run("the expense operator's allowance has 65.43 left; pay from the treasury or grant a larger allowance on the Treasury page", id);
  assert.equal((await listed(c, c.ana, id)).payment_error, "The owner will pay it.");
  for (const who of [c.owner, c.manager]) assert.match((await listed(c, who, id)).payment_error, /^the expense operator's allowance/);
  c.db.prepare("UPDATE expenses SET payment_error = NULL WHERE id = ?").run(id);
  assert.equal((await listed(c, c.ana, id)).payment_error, null);
});

// ===== what an older version left =================================================================================

const SHORT = "the expense operator's allowance has 65.43 left; pay from the treasury or grant a larger allowance on the Treasury page";
/** Claims, a payslip and notifications as the version before this one stored them, with figures in every text that could quote one. */
async function oldRows(c: Company, claims: number): Promise<{ run: string }> {
  const { db, ana, ben, owner } = c;
  for (let i = 0; i < claims; i++) {
    const [id, upl] = [`exp_old_${String(i).padStart(3, "0")}`, `upl_old_${String(i).padStart(3, "0")}`];
    db.prepare("INSERT INTO uploads (id, workspace_id, user_id, file_name, mime, sha256, extraction_json, created_at) VALUES (?, 'ws', ?, 'receipt.pdf', 'application/pdf', ?, ?, ?)").run(
      upl, ana.id, randomBytes(32).toString("hex"), JSON.stringify({ vendor: "Hollybrook Kitchen", amount: "61.50", date: today, category: "meals", source: "rules" }), now(),
    );
    db.prepare(
      `INSERT INTO expenses (id, workspace_id, employee_user_id, file_name, vendor, expense_date, amount_enc, category, description, ai_source, policy_decision, ai_confidence, policy_json, status, decision_reason, payment_error, created_at, upload_id)
       VALUES (?, 'ws', ?, 'receipt.pdf', 'Hollybrook Kitchen', ?, ?, 'meals', ?, 'rules', 'needs_approval', 1, ?, 'approved', ?, ?, ?, ?)`,
    ).run(
      id, ana.id, today, encAmount($("71.50"), of.claim({ id, employee_user_id: ana.id })), i % 3 ? `Taxi "airport" #${i}\n71.50 with the tip, Zürich \u{1F695}` : null,
      JSON.stringify([{ rule: "monthly_max", pass: true, severity: "hard", detail: `month total 188.42 within 463.17 (#${i})` }]),
      i % 4 ? `Needs approval: the claim is for 71.50, but the receipt's total reads 61.50 (#${i})` : null, i % 2 ? SHORT : null, `2026-12-01T10:00:00.${String(i).padStart(3, "0")}Z`, upl,
    );
  }
  const run = await payrollRun(c);
  db.prepare("UPDATE payroll_items SET status = 'failed', error = 'insufficient confidential balance: need 43219800000, have 12345600000' WHERE id = ?").run(run.item);
  notify(db, "ws", [owner.id], "expense", `Expense reimbursement waiting: ${SHORT}`, "/expenses");
  notify(db, "ws", [owner.id], "payroll", "Payroll stopped: the payroll operator's allowance has 765.43 left; grant a larger allowance on the Treasury page", "/treasury");
  notify(db, "ws", [ben.id], "expense", "Your expense was rejected: 84.25 is too much", "/expenses");
  notify(db, "ws", [ana.id], "payroll", "Your pay arrived (confidential). Open your wallet to see it.", "/wallet");
  return { run: run.id };
}
const TABLES = ["uploads", "expenses", "payroll_items", "notifications"];
const contents = (db: DB) => TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all());
/** The same database, with a say before each change. */
const watched = (db: DB, before: (sql: string) => void): DB => ({
  ...db,
  prepare: (sql) => {
    const st = db.prepare(sql);
    return { get: (...p) => st.get(...p), all: (...p) => st.all(...p), run: (...p) => (before(sql), st.run(...p)) };
  },
});
const nothingLeftToDo = (db: DB) => sealOldTexts(watched(db, (sql) => assert.fail(`still changing rows: ${sql}`)));
/** What the owner sees of the claims, whether or not the reasons in payment errors have lost their figures. */
const claims = (rows: Record<string, any>[]): Record<string, any>[] => rows.map((r) => ({ ...r, payment_error: r.payment_error?.replace("65.43", "[amount hidden]") ?? null }));

test("an older version's texts are sealed when the database is opened, and read the same afterwards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledgerline-texts-"));
  const file = join(dir, "old.db");
  const bytes = () => [file, `${file}-wal`].filter((f) => existsSync(f)).map((f) => readFileSync(f).toString("latin1")).join("");
  try {
    const old = openDb(file);
    const c = await company(old);
    // Before these columns existed.
    for (const column of ["uploads DROP COLUMN extraction_enc", "expenses DROP COLUMN policy_enc", "expenses DROP COLUMN description_enc", "expenses DROP COLUMN decision_reason_enc"]) old.exec(`ALTER TABLE ${column}`);
    const { run } = await oldRows(c, 130); // a hundred go in one statement
    old.exec("DELETE FROM audit_events"); // the limits set above, which stay readable on purpose
    // Deleted, but still in the free space of the file.
    for (const t of ["expenses", "uploads"]) old.exec(`DELETE FROM ${t} WHERE id LIKE '%_old_00_'`);
    old.exec("UPDATE expenses SET payment_error = 'the network was not reachable at 2026-12-01T10:20:12.345Z' WHERE id = 'exp_old_012'");
    old.exec(`UPDATE expenses SET file_name = '${"n".repeat(2 * MB)}' WHERE id = 'exp_old_014'`);
    old.prepare("INSERT INTO audit_events (workspace_id, seq, body_json, hash) VALUES ('ws', 1, ?, 'h')").run(JSON.stringify({ action: "expense.approved", data: { note: "99.95 is fine" } }));
    const log = old.prepare("SELECT * FROM audit_events").all();
    const before = await list(c);
    assert.equal(before.length, 120);
    assert.ok(quotesOne(bytes()));

    const db = openDb(file);
    assert.deepEqual(readableFigures(db), []);
    assert.ok(!quotesOne(bytes()), "nothing is left in the file either");
    const again = { ...c, db, call: caller(withWallets(buildApp(db))) };
    const after = await list(again);
    assert.deepEqual(claims(after), claims(before).map((r) => ({ ...r, file_name: r.file_name.slice(0, 120), payment_error: r.payment_error?.replace("12.345Z", "[amount hidden]Z") ?? null })));
    assert.ok(after.some((r) => /71\.50 with the tip, Zürich \u{1F695}$/u.test(r.description)));
    assert.equal(after.find((r) => r.id === "exp_old_013")!.payment_error, SHORT.replace("65.43", "[amount hidden]"));
    assert.equal((await again.call(c.owner, `${RUNS}/${run}`)).json.items[0].error, "insufficient confidential balance: need [amount hidden], have [amount hidden]");
    assert.deepEqual(
      (db.prepare("SELECT message FROM notifications ORDER BY message").all() as { message: string }[]).map((n) => n.message),
      [
        `Expense reimbursement waiting: ${SHORT.replace("65.43", "[amount hidden]")}`,
        "Payroll stopped: the payroll operator's allowance has [amount hidden] left; grant a larger allowance on the Treasury page",
        "Your expense was rejected. Open it to see why.",
        "Your pay arrived (confidential). Open your wallet to see it.",
      ],
    );
    assert.deepEqual(db.prepare("SELECT * FROM audit_events").all(), log, "the log is hashed and stamped on chain: it never changes");

    // Opening it again changes nothing.
    const rows = contents(db);
    nothingLeftToDo(db);
    assert.deepEqual(contents(openDb(file)), rows);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {} // Windows keeps the open file until the process ends
  }
});

test("sealing old texts may be stopped anywhere, and two servers may do it at once", async () => {
  // Nine kinds of text, each one change here.
  for (let at = 0; at < 9; at++) {
    const c = await company(openDb(":memory:"));
    await oldRows(c, 5);
    const before = claims(await list(c));
    let n = 0;
    assert.throws(() => sealOldTexts(watched(c.db, () => { if (n++ === at) throw new Error("the server was stopped"); })), /the server was stopped/);
    assert.deepEqual(claims(await list(c)), before, `stopped at change ${at}`);
    // The next start: another server does all of it after this one has read the first rows, and before it changes them.
    n = 0;
    sealOldTexts(watched(c.db, () => { if (n++ === 0) sealOldTexts(c.db); }));
    assert.deepEqual(claims(await list(c)), before, `both after change ${at}`);
    assert.deepEqual(readableFigures(c.db), []);
    nothingLeftToDo(c.db);
  }
});

test("an older version may go on answering while texts are sealed, and after", async () => {
  const c = await company(openDb(":memory:"));
  await oldRows(c, 3);
  const reject = (id: string, reason: string) => c.db.prepare("UPDATE expenses SET status = 'rejected', decision_reason = ? WHERE id = ?").run(reason, id);
  const reason = async (id: string) => (await listed(c, c.owner, id)).decision_reason;
  // Its decision comes between reading the old one and sealing that.
  sealOldTexts(watched(c.db, (sql) => { if (sql.includes("decision_reason_enc")) reject("exp_old_001", "84.25 is too much"); }));
  assert.equal(await reason("exp_old_001"), "84.25 is too much");
  // And after an earlier one was sealed.
  assert.match(await reason("exp_old_002"), /^Needs approval: the claim is for 71\.50/);
  reject("exp_old_002", "64.80 at most");
  assert.equal(await reason("exp_old_002"), "64.80 at most");
  sealOldTexts(c.db);
  assert.deepEqual([await reason("exp_old_001"), await reason("exp_old_002")], ["84.25 is too much", "64.80 at most"]);
  nothingLeftToDo(c.db);
  // What it finds in the sealed rows is something it can read: a claim without checks, a receipt nobody read.
  for (const r of c.db.prepare("SELECT policy_json, extraction_json FROM expenses e JOIN uploads u ON u.id = e.upload_id").all() as { policy_json: string; extraction_json: string }[])
    assert.deepEqual([JSON.parse(r.policy_json), JSON.parse(r.extraction_json)], [[], { source: "none" }]);
});

test("a pay run's name that looks like an amount stays in the notice that the run stopped", async () => {
  const c = await company(openDb(":memory:"));
  await step(c, "/workspaces/ws/employees", { userId: c.ana.id, title: "Designer", salary: "4321.98", payFrequency: "monthly" });
  const run = await step(c, RUNS, { periodLabel: "12.2026 bonus" });
  await executeRunWithOperator(c.db, "ws", run.id, "test"); // nothing is set aside
  const notices = () => (c.db.prepare("SELECT message FROM notifications WHERE message LIKE 'Payroll stopped%'").all() as { message: string }[]).map((n) => n.message);
  const before = notices();
  assert.match(before.join(), /^Payroll stopped: .* 12\.2026 bonus: 1 of 1 person is not paid yet/);
  nothingLeftToDo(c.db);
  assert.deepEqual(notices(), before);
});

test("a receipt uploaded to an older version is claimed as it was read, sealed since or not", async () => {
  const c = await company(openDb(":memory:"));
  allowances.set(c.expense, $("1000"));
  for (const sealed of [false, true]) {
    const up = await upload(c, c.ana, "61.50");
    const { extraction_enc } = c.db.prepare("SELECT extraction_enc FROM uploads WHERE id = ?").get(up.uploadId) as { extraction_enc: string };
    c.db.prepare("UPDATE uploads SET extraction_json = ?, extraction_enc = NULL WHERE id = ?").run(decText(extraction_enc, of.upload({ id: up.uploadId })), up.uploadId);
    if (sealed) sealOldTexts(c.db);
    const r = await c.call(c.ana, EXPENSES, up);
    assert.equal(r.json.status, "approved", r.json.summary ?? r.json.error);
  }
});

test("a server with another key seals nothing: those texts could never be read again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledgerline-texts-"));
  const file = join(dir, "other-key.db");
  try {
    const db = openDb(file);
    const c = await company(db);
    await oldRows(c, 3);
    db.exec(`UPDATE workspaces SET agent_secret_enc = '${randomBytes(84).toString("base64")}'`); // encrypted with a key this server doesn't have
    const rows = contents(db);
    assert.throws(() => sealOldTexts(db), /unable to authenticate/);
    assert.deepEqual(contents(openDb(file)), rows, "and the database still opens");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ===== receipt files ================================================================================================

test("a receipt's file name is kept short: every claim in everybody's list carries it", async () => {
  const c = await company(openDb(":memory:"));
  const r = await c.call(c.ana, EXPENSES, await upload(c, c.ana, "71.50", `${"n".repeat(2 * MB)}.pdf`));
  assert.equal(r.status, 200, r.json.error);
  const rows = await list(c);
  assert.equal(rows[0]!.file_name, "n".repeat(120));
  assert.ok(JSON.stringify(rows).length < 10_000);
});

test("a request far bigger than a receipt may be is refused without reading it", async () => {
  const c = await company(openDb(":memory:"));
  const send = async (declared: boolean) => {
    let read = 0;
    const chunk = new Uint8Array(MB / 4);
    const body = new ReadableStream<Uint8Array>({ pull: (s) => (read >= 40 * MB ? s.close() : (read += chunk.length, s.enqueue(chunk))) });
    const headers = { authorization: `Bearer ${c.ana.token}`, "content-type": "multipart/form-data; boundary=x", ...(declared ? { "content-length": String(40 * MB) } : {}) };
    const res = await c.app.request(`/api${EXPENSES}/extract`, { method: "POST", headers, body, duplex: "half" } as RequestInit);
    return { status: res.status, error: ((await res.json()) as { error: string }).error, read };
  };
  const refused = { status: 413, error: "receipt files are limited to 4 MB" };
  const [{ read: some, ...unknown }, { read: none, ...known }] = [await send(false), await send(true)];
  assert.deepEqual([unknown, known], [refused, refused]);
  assert.ok(some <= 6 * MB && none <= MB, `read ${some} and ${none} bytes`);
  // The biggest file that is allowed still gets through, form and all.
  const form = new FormData();
  form.append("file", new File([new Uint8Array(4 * MB)], "scan.pdf", { type: "application/pdf" }));
  const most = await c.call(c.ana, `${EXPENSES}/extract`, form);
  assert.notEqual(most.status, 413, most.json.error);
});

// ===== a payment counts once ==========================================================================================

test("a transaction that paid one claim or payslip is not taken for the payment of another", async () => {
  const c = await company(openDb(":memory:"));
  const approved = async () => {
    const { id } = await claim(c, c.ana, "71.50");
    await step(c, `${EXPENSES}/${id}/approve`, {}, c.manager);
    await settled(c.db, id); // no allowance: it waits for the owner
    return id;
  };
  const payment = (hash = randomBytes(32).toString("hex")) => (ownerPaid.set(hash, c.ana.address), hash);
  const [first, second] = [await approved(), await approved()];
  const hash = payment();
  await step(c, `${EXPENSES}/${first}/direct`);
  await step(c, `${EXPENSES}/${first}/paid`, { tx: hash });

  // Reported again for the second claim, whose own payment then fails.
  await step(c, `${EXPENSES}/${second}/direct`);
  await step(c, `${EXPENSES}/${second}/direct/sent`, { hash, ...soon() });
  await step(c, `${EXPENSES}/${second}/direct/failed`, { error: "declined" });
  assert.equal((await step(c, `${EXPENSES}/${second}/direct`)).status, "paying", "still to be paid");
  assert.equal((await listed(c, c.owner, second)).tx_hash, null);
  const other = payment();
  await step(c, `${EXPENSES}/${second}/paid`, { tx: other });
  assert.deepEqual([(await listed(c, c.owner, first)).tx_hash, (await listed(c, c.owner, second)).tx_hash], [hash, other]);

  // The same for a payslip of the same person: the operator pays it.
  const run = await payrollRun(c);
  await step(c, `${RUNS}/${run.id}/items/${run.item}/start`);
  await step(c, `${RUNS}/${run.id}/items/${run.item}/sent`, { hash, ...soon() });
  await step(c, `${RUNS}/${run.id}/items/${run.item}/result`, { error: "declined" });
  allowances.set(c.payroll, $("5000"));
  await executeRunWithOperator(c.db, "ws", run.id, "test");
  const paid = (await c.call(c.owner, `${RUNS}/${run.id}`)).json.items[0];
  assert.equal(paid.status, "paid");
  assert.notEqual(paid.tx_hash, hash);
  assert.equal(allowances.get(c.payroll), $("5000") - $("4321.98"));
});

test("a pay run prepared twice with one key is one run, a bonus included", async () => {
  const c = await company(openDb(":memory:"));
  await step(c, "/workspaces/ws/employees", { userId: c.ana.id, title: "Designer", salary: "4321.98", payFrequency: "monthly" });
  const bonus = { periodLabel: "Winter bonus", kind: "bonus", key: randomUUID() };
  const first = await step(c, RUNS, bonus);
  assert.equal((await step(c, RUNS, bonus)).id, first.id, "the answer was lost and the button pressed again");
  assert.notEqual((await step(c, RUNS, { ...bonus, key: randomUUID() })).id, first.id, "asked for a second one");
  assert.equal((await c.call(c.owner, RUNS)).json.length, 2);
});
