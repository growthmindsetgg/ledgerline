/**
 * Employees, payroll runs and the payroll scheduler.
 *
 * A run is a fixed list of items (one per active, registered employee). Each
 * item moves pending → paying → paid | failed exactly once per attempt; a
 * paid item is never paid again, so retrying a run only touches what failed.
 *
 * Three ways to pay a run:
 * - owner_signed: the owner's browser proves one confidential transfer per
 *   item and reports each tx hash, which the server checks on chain.
 * - operator: the server's payroll operator pays from the owner's on-chain
 *   allowance (set_spender). The chain refuses anything past that allowance
 *   or after its expiry, whatever the server does.
 * - approved: the owner signs the whole run on chain once (pay-approval.ts), and the SealedPay contract
 *   pays exactly those people those amounts. A payslip approved there is never paid another way.
 */
import { createHash } from "node:crypto";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { formatAmount, parseAmount, type SentTx } from "@ledgerline/core";
import { appendAudit } from "../audit.ts";
import { actorOf, memberName, requireMember, requireUser, type AppEnv } from "../auth.ts";
import { withLock } from "../chain.ts";
import { checkApprovedWallet } from "../approvals.ts";
import { oneLine, personIn, signed } from "../confirm.ts";
import { decAmount, decText, encAmount, encText, of, scrubAmounts } from "../crypto.ts";
import { now, tx, type DB } from "../db.ts";
import { recordJob } from "../jobs.ts";
import { dateIn, knownZone, nextPayday, zoneOf } from "../payday.ts";
import { approvedName, background, body, errMsg, membersWithRole, newId, notify, operatorPaymentError } from "../util.ts";
import { checkOwnerPayment, landedAttempt, noteSent, sentTx } from "../sent-payments.ts";
import { getWorkspace, operatorWallet, ownerAddress, type WorkspaceRow } from "../workspace-service.ts";
import { OFFER_MS, paySealed, payrollAccount, sealedPaid, sealedPayslip, type SealedPayslipRow } from "../sealed-service.ts";
import { payWaitingClaims, recordIfLanded, recoverInterruptedClaims } from "./expenses.ts";

export { nextPayday };

export const payrollRoutes = new Hono<AppEnv>();

/** A run is only reachable through the workspace that owns it: run ids never cross tenants. */
const runBelongsToWorkspace: MiddlewareHandler<AppEnv> = async (c, next) => {
  const owns = c.get("db").prepare("SELECT 1 FROM payroll_runs WHERE id = ? AND workspace_id = ?").get(c.req.param("run") ?? "", c.req.param("ws") ?? "");
  if (!owns) throw new HTTPException(404, { message: "run not found" });
  await next();
};
payrollRoutes.use("/workspaces/:ws/payroll/runs/:run", runBelongsToWorkspace);
payrollRoutes.use("/workspaces/:ws/payroll/runs/:run/*", runBelongsToWorkspace);

/** Far above any real monthly pay: an amount past this is a slip of the keyboard. */
const MAX_PAY = 10_000_000;
const amount = z
  .string()
  .max(20) // all of it fits in the text the owner signs
  .regex(/^\d+(\.\d{1,7})?$/, "amount like 1234.56")
  .refine((v) => Number(v) <= MAX_PAY, "pay can be at most 10,000,000 a month");
const title = z.string().trim().min(1).max(60);
/** Payroll pays once a month, so that is the only frequency there is. Older records may still say otherwise. */
const payFrequency = z.literal("monthly", { error: "pay is monthly: enter the amount for one month" });

// ----- employees -------------------------------------------------------------

payrollRoutes.get("/workspaces/:ws/employees", requireUser, requireMember(), (c) => {
  const db = c.get("db");
  const m = c.get("member");
  const rows = db
    .prepare(
      `SELECT e.id, e.workspace_id, e.user_id, e.title, e.salary_enc, e.pay_frequency, e.active, COALESCE(mb.joined_name, u.display_name) AS display_name, u.stellar_address, mb.onchain_status
       FROM employees e JOIN users u ON u.id = e.user_id
       JOIN memberships mb ON mb.workspace_id = e.workspace_id AND mb.user_id = e.user_id
       WHERE e.workspace_id = ? ${m.role === "employee" ? "AND e.user_id = ?" : ""} ORDER BY display_name`,
    )
    .all(...[c.req.param("ws"), ...(m.role === "employee" ? [m.user_id] : [])]) as ({ salary_enc: string; workspace_id: string; user_id: string; stellar_address: string } & Record<string, unknown>)[];
  return c.json(rows.map(({ salary_enc, workspace_id, ...r }) => ({ ...r, salary: decAmount(salary_enc, of.salary({ workspace_id, ...r })).toString() })));
});

/** Whoever can start payroll must not set their own pay: the owner sets it for managers. */
function payIsTheirsToSet(c: Context<AppEnv>, role: string): void {
  if (c.get("member").role === "manager" && role !== "employee") throw new HTTPException(403, { message: "only the owner can set a manager's pay" });
}

/** A manager's payroll actions reach the owner. Never the amounts. */
function tellOwner(c: Context<AppEnv>, text: string, link: string): void {
  if (c.get("member").role === "manager") notify(c.get("db"), c.req.param("ws")!, membersWithRole(c.get("db"), c.req.param("ws")!, "owner"), "payroll", `${memberName(c)} ${text}`, link);
}
const nameOf = (db: DB, wsId: string, userId: string) => (db.prepare(`SELECT ${approvedName("?")} AS name FROM users u WHERE u.id = ?`).get(wsId, userId) as { name: string }).name;

type Paid = { role: string; workspace_id: string; user_id: string; stellar_address: string };

/**
 * A manager's pay change is a request. Nobody is paid by it until the owner has set that pay themselves, with their
 * wallet: otherwise one manager, and one friend on the payroll, could empty what is set aside for pay.
 */
function requestPay(c: Context<AppEnv>, who: Paid, jobTitle: string, salary: bigint) {
  const db = c.get("db");
  tx(db, () => {
    db.prepare(
      `INSERT INTO pay_requests (workspace_id, user_id, title, salary_enc, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET title = excluded.title, salary_enc = excluded.salary_enc, requested_by = excluded.requested_by, created_at = excluded.created_at`,
    ).run(who.workspace_id, who.user_id, jobTitle, encAmount(salary, of.payRequest(who)), c.get("user").id, now());
    appendAudit(db, who.workspace_id, actorOf(c), "pay.requested", who.user_id, { userId: who.user_id });
    tellOwner(c, `asked to set pay for ${nameOf(db, who.workspace_id, who.user_id)}. Check it on Team`, "/people");
  });
  return c.json({ waiting: true });
}
const requestDone = (db: DB, wsId: string, userId: string) => Number(db.prepare("DELETE FROM pay_requests WHERE workspace_id = ? AND user_id = ?").run(wsId, userId).changes) > 0;

/** What managers asked for and the owner hasn't answered yet. */
payrollRoutes.get("/workspaces/:ws/pay-requests", requireUser, requireMember("owner", "manager"), (c) => {
  const db = c.get("db");
  const rows = db
    .prepare(
      `SELECT r.workspace_id, r.user_id, r.title, r.salary_enc, r.created_at, u.stellar_address, r.requested_by FROM pay_requests r JOIN users u ON u.id = r.user_id
       JOIN memberships m ON m.workspace_id = r.workspace_id AND m.user_id = r.user_id AND m.status = 'active' WHERE r.workspace_id = ? ORDER BY r.created_at`,
    )
    .all(c.req.param("ws")) as { workspace_id: string; user_id: string; title: string; salary_enc: string; created_at: string; stellar_address: string; requested_by: string }[];
  return c.json(rows.map((r) => ({ user_id: r.user_id, title: r.title, salary: decAmount(r.salary_enc, of.payRequest(r)).toString(), by: nameOf(db, r.workspace_id, r.requested_by), created_at: r.created_at })));
});

/** The owner says no, or a manager takes it back. */
payrollRoutes.delete("/workspaces/:ws/pay-requests/:userId", requireUser, requireMember("owner", "manager"), (c) => {
  const db = c.get("db");
  const [wsId, userId] = [c.req.param("ws"), c.req.param("userId")];
  if (!requestDone(db, wsId, userId)) throw new HTTPException(404, { message: "There is no pay change waiting for this person." });
  appendAudit(db, wsId, actorOf(c), "pay.request_declined", userId, { userId });
  return c.json({ ok: true });
});

const payWords = (salary: unknown) => `${oneLine(salary, 20)} tUSDC a month`;

/** Puts an active member on payroll. Called by the owner only, after their signature. */
export function setFirstPay(c: Context<AppEnv>, member: Paid, jobTitle: string, salary: bigint, frequency: "monthly" = "monthly"): string {
  const db = c.get("db");
  const id = newId("emp");
  try {
    db.prepare("INSERT INTO employees (id, workspace_id, user_id, title, salary_enc, pay_frequency, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id,
      member.workspace_id,
      member.user_id,
      jobTitle,
      encAmount(salary, of.salary(member)),
      frequency,
      now(),
    );
  } catch {
    throw new HTTPException(409, { message: "this member already has an employee record" });
  }
  requestDone(db, member.workspace_id, member.user_id);
  // Audit records that compensation changed, never the amount.
  appendAudit(db, member.workspace_id, actorOf(c), "employee.created", id, { userId: member.user_id, title: jobTitle, payFrequency: frequency });
  return id;
}

/** The pay typed next to a wallet approval. Checked like any other. */
export const payAmount = amount;

const signedPay = signed((c, b) => {
  if (c.get("member").role !== "owner") return null;
  const id = c.req.param("id");
  if (!id) return `Set ${personIn(c, b.userId)?.name ?? "a member"}'s pay to ${payWords(b.salary)}`;
  const e = c.get("db").prepare("SELECT user_id FROM employees WHERE id = ? AND workspace_id = ?").get(id, c.req.param("ws")!) as { user_id: string } | undefined;
  const name = personIn(c, e?.user_id)?.name ?? "a member";
  if (b.salary !== undefined) return `Set ${name}'s pay to ${payWords(b.salary)}`;
  return b.active === true ? `Put ${name} back on payroll` : null;
});

payrollRoutes.post("/workspaces/:ws/employees", requireUser, requireMember("owner", "manager"), signedPay, async (c) => {
  const db = c.get("db");
  const b = await body(c, z.object({ userId: z.string(), title, salary: amount, payFrequency }));
  const member = db
    .prepare("SELECT m.role, m.workspace_id, m.user_id, u.stellar_address FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'active'")
    .get(c.req.param("ws"), b.userId) as Paid | undefined;
  if (!member) throw new HTTPException(404, { message: "not an active member of this workspace" });
  payIsTheirsToSet(c, member.role);
  const salary = parseAmount(b.salary);
  if (salary <= 0n) throw new HTTPException(400, { message: "salary must be positive" });
  if (c.get("member").role === "manager") {
    if (db.prepare("SELECT 1 FROM employees WHERE workspace_id = ? AND user_id = ?").get(member.workspace_id, member.user_id)) throw new HTTPException(409, { message: "this member already has an employee record" });
    return requestPay(c, member, b.title, salary);
  }
  return c.json({ id: setFirstPay(c, member, b.title, salary, b.payFrequency) });
});

payrollRoutes.patch("/workspaces/:ws/employees/:id", requireUser, requireMember("owner", "manager"), signedPay, async (c) => {
  const db = c.get("db");
  const b = await body(c, z.object({ title: title.optional(), salary: amount.optional(), active: z.boolean().optional() }));
  const row = db
    .prepare(
      `SELECT e.id, e.workspace_id, e.user_id, e.title, e.salary_enc, u.stellar_address, mb.role, mb.status AS member_status FROM employees e JOIN users u ON u.id = e.user_id
       JOIN memberships mb ON mb.workspace_id = e.workspace_id AND mb.user_id = e.user_id WHERE e.id = ? AND e.workspace_id = ?`,
    )
    .get(c.req.param("id"), c.req.param("ws")) as (Paid & { id: string; title: string; salary_enc: string; member_status: string }) | undefined;
  if (!row) throw new HTTPException(404, { message: "employee not found" });
  // Offboarded people stay off payroll: their account may already be off the allowlist.
  if (row.member_status !== "active") throw new HTTPException(409, { message: "this person was offboarded; their pay record is closed" });
  payIsTheirsToSet(c, row.role);
  if (b.salary && parseAmount(b.salary) <= 0n) throw new HTTPException(400, { message: "salary must be positive" });
  // More pay, or pay again, is the owner's to give. A manager can still correct a job title or take someone off payroll.
  if (c.get("member").role === "manager" && (b.salary || b.active)) return requestPay(c, row, b.title ?? row.title, b.salary ? parseAmount(b.salary) : decAmount(row.salary_enc, of.salary(row)));
  if (b.salary || b.active !== undefined) requestDone(db, c.req.param("ws"), row.user_id);
  if (b.title) db.prepare("UPDATE employees SET title = ? WHERE id = ?").run(b.title, c.req.param("id"));
  if (b.salary) db.prepare("UPDATE employees SET salary_enc = ? WHERE id = ?").run(encAmount(parseAmount(b.salary), of.salary(row)), c.req.param("id"));
  if (b.active !== undefined) db.prepare("UPDATE employees SET active = ? WHERE id = ?").run(b.active ? 1 : 0, c.req.param("id"));
  appendAudit(db, c.req.param("ws"), actorOf(c), "employee.updated", c.req.param("id"), {
    fields: Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined),
  });
  const stale = b.salary ? oldPay(db, row, parseAmount(b.salary)) : null;
  // Payday pays a run prepared earlier as it is, so the owner hears that it still holds the old pay.
  const old = stale && !stale.paid ? `. The ${monthName(stale.period)} pay run prepared earlier still has the old pay` : "";
  if (b.salary || b.active !== undefined) tellOwner(c, `changed pay for ${nameOf(db, c.req.param("ws"), row.user_id)}${old}`, "/people");
  return c.json({ ok: true, stale });
});

/**
 * A payslip keeps the pay it was prepared with. After a change: the newest unpaid one that still holds another amount
 * (`paid: false`), or else this month's, if that was already paid with another amount (`paid: true`). Regular pay only; no amounts.
 */
function oldPay(db: DB, e: { id: string; workspace_id: string }, salary: bigint): { runId: string; period: string; paid: boolean } | null {
  const slips = db
    .prepare(
      `SELECT i.*, COALESCE(r.period, substr(r.created_at, 1, 7)) AS period FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id
       WHERE r.workspace_id = ? AND i.employee_id = ? AND COALESCE(r.kind, 'regular') = 'regular' ORDER BY i.status = 'paid', period DESC`,
    )
    .all(e.workspace_id, e.id) as unknown as (ItemRow & { period: string })[];
  const old = slips.find((i) => (i.status !== "paid" || i.period === now().slice(0, 7)) && decAmount(i.amount_enc, of.payslip(i)) + sumOf(deductionsOn(db, i.id)) !== salary);
  return old ? { runId: old.run_id, period: old.period, paid: old.status === "paid" } : null;
}

// ----- runs ------------------------------------------------------------------------

export interface ItemRow {
  id: string;
  run_id: string;
  employee_id: string;
  recipient_address: string;
  amount_enc: string;
  status: "pending" | "paying" | "paid" | "failed";
  tx_hash: string | null;
  error: string | null;
  paying_since: string | null;
  paying_by: "owner" | "operator" | null;
  display_name?: string;
}

/** The month a run pays, and whether it is that month's pay or something on top of it. */
interface Period {
  month: string; // YYYY-MM
  kind: "regular" | "bonus";
}
/** Nobody is left to put on this month's pay. */
class NobodyNew extends HTTPException {}
const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleString("en", { month: "long", year: "numeric", timeZone: "UTC" });
/** For a notice, in the page's order: "Ana", "Ana and Ben", "Ana, Ben and 3 others". */
function nameList(people: string[]): string {
  const names = [...people].sort();
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} others`] : names;
  return shown.length < 2 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}
/** Everyone with a payslip in this month's regular pay already, paid or not. */
const hasPayslip = (db: DB, wsId: string, month: string) =>
  new Set(
    (
      db
        .prepare(
          `SELECT i.employee_id FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id
           WHERE r.workspace_id = ? AND COALESCE(r.period, substr(r.created_at, 1, 7)) = ? AND COALESCE(r.kind, 'regular') = 'regular'`,
        )
        .all(wsId, month) as { employee_id: string }[]
    ).map((r) => r.employee_id),
  );

/**
 * A regular run holds each person once a month: only those without a payslip for it yet, so someone who joined late
 * can still be paid and nobody is paid twice by accident. Paying everyone again takes a bonus run.
 */
const createRun = (db: DB, wsId: string, periodLabel: string, period: Period, actorUserId: string, actor: string, key?: string): string =>
  tx(db, () => {
    // Sent again with the same key because the answer was lost: that is the run already prepared, not a second one.
    const id = key ? `run_${createHash("sha256").update(`${wsId}:${actorUserId}:${key}`).digest("hex").slice(0, 16)}` : newId("run");
    if (key && db.prepare("SELECT 1 FROM payroll_runs WHERE id = ? AND workspace_id = ?").get(id, wsId)) return id;
    return insertRun(db, wsId, newPayslips(db, wsId, period), periodLabel, period, actorUserId, actor, id);
  });

/** `takes`: the deductions its amount is already lower by. */
type NewPayslip = { id: string; employee_id: string; recipient_address: string; amount_enc: string; reason_enc?: string; takes?: string[] };
/** Who goes on the run, and with what. Writes nothing. Called inside the transaction that then writes it (insertRun). */
function newPayslips(db: DB, wsId: string, { month, kind }: Period): NewPayslip[] {
  const everyone = db
    .prepare(
      `SELECT e.id, e.workspace_id, e.user_id, e.salary_enc, u.stellar_address, ${approvedName("e.workspace_id")} AS name FROM employees e
       JOIN users u ON u.id = e.user_id
       JOIN memberships m ON m.workspace_id = e.workspace_id AND m.user_id = e.user_id
       WHERE e.workspace_id = ? AND e.active = 1 AND m.status = 'active' AND m.onchain_status = 'registered'`,
    )
    .all(wsId) as { id: string; workspace_id: string; user_id: string; salary_enc: string; stellar_address: string; name: string }[];
  if (!everyone.length) throw new HTTPException(400, { message: "no active employees registered on the workspace token yet" });
  const done = kind === "regular" ? hasPayslip(db, wsId, month) : new Set<string>();
  const emps = everyone.filter((e) => !done.has(e.id));
  if (!emps.length) throw new NobodyNew(409, { message: `Everyone already has a payslip for ${monthName(month)}. Pay or close that run, or prepare a bonus run to pay people again.` });
  return emps.map((e) => {
    try {
      checkApprovedWallet(db, wsId, e.user_id, e.stellar_address);
    } catch {
      throw new HTTPException(409, { message: `${e.name}'s wallet isn't the one the owner approved, so nobody was put on a pay run. Check it on Team.` });
    }
    const slip = { id: newId("pi"), employee_id: e.id, recipient_address: e.stellar_address };
    let pay = decAmount(e.salary_enc, of.salary(e));
    const takes: string[] = [];
    // Extra pay is on top, so nothing comes off it. What doesn't fit, because the pay was lowered since, goes on waiting.
    for (const d of kind === "regular" ? waitingDeductions(db, e.id) : []) {
      if (d.amount >= pay) continue;
      pay -= d.amount;
      takes.push(d.id);
    }
    return { ...slip, amount_enc: encAmount(pay, of.payslip(slip)), takes };
  });
}

interface Deduction { id: string; employee_id: string; item_id: string | null; amount: bigint; reason: string }
type DeductionRow = { id: string; employee_id: string; item_id: string | null; amount_enc: string; reason_enc: string };
const deduction = (d: DeductionRow): Deduction => ({
  id: d.id,
  employee_id: d.employee_id,
  item_id: d.item_id,
  amount: decAmount(d.amount_enc, of.deduction(d, "amount")),
  reason: decText(d.reason_enc, of.deduction(d, "reason")),
});
const waitingDeductions = (db: DB, employeeId: string) =>
  (db.prepare("SELECT * FROM pay_deductions WHERE employee_id = ? AND item_id IS NULL ORDER BY rowid").all(employeeId) as unknown as DeductionRow[]).map(deduction);
const deductionsOn = (db: DB, itemId: string) => (db.prepare("SELECT * FROM pay_deductions WHERE item_id = ? ORDER BY rowid").all(itemId) as unknown as DeductionRow[]).map(deduction);
const sumOf = (ds: Deduction[]) => ds.reduce((s, d) => s + d.amount, 0n);
/** What a payslip says besides its amount: why it is extra, and what was taken off it. */
export const wordsOn = (db: DB, i: { id: string; reason_enc: string | null }) => ({
  reason: i.reason_enc ? decText(i.reason_enc, of.payReason(i)) : null,
  deductions: deductionsOn(db, i.id).map((d) => ({ id: d.id, amount: d.amount.toString(), reason: d.reason })),
});

function insertRun(db: DB, wsId: string, slips: NewPayslip[], periodLabel: string, { month, kind }: Period, actorUserId: string, actor: string, id = newId("run")): string {
  db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, period, kind, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)").run(
    id,
    wsId,
    periodLabel,
    month,
    kind,
    actorUserId,
    now(),
  );
  const stmt = db.prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, reason_enc, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')");
  const take = db.prepare("UPDATE pay_deductions SET item_id = ? WHERE id = ? AND item_id IS NULL");
  for (const s of slips) {
    stmt.run(s.id, id, s.employee_id, s.recipient_address, s.amount_enc, s.reason_enc ?? null);
    for (const d of s.takes ?? []) take.run(s.id, d);
  }
  appendAudit(db, wsId, actor, "payroll.run_created", id, { periodLabel, period: month, kind, items: slips.length });
  return id;
}

/** The payday that took this run on has paid it or told the owner, or a person sees to it now: carryOnCutOffPaydays leaves it alone. */
export const paydayIsDone = (db: DB, runId: string) => void db.prepare("UPDATE payroll_runs SET due_at = NULL WHERE id = ? AND due_at IS NOT NULL").run(runId);

function refreshRunStatus(db: DB, runId: string): string {
  const counts = db.prepare("SELECT status, COUNT(*) AS n FROM payroll_items WHERE run_id = ? GROUP BY status").all(runId) as { status: string; n: number }[];
  const by = Object.fromEntries(counts.map((r) => [r.status, r.n])) as Record<string, number>;
  const total = counts.reduce((s, r) => s + r.n, 0);
  const status =
    (by.paid ?? 0) === total ? "completed" : (by.paying ?? 0) > 0 ? "in_progress" : (by.paid ?? 0) > 0 ? "partial" : (by.failed ?? 0) > 0 ? "failed" : "draft";
  db.prepare(`UPDATE payroll_runs SET status = ?, completed_at = ${status === "completed" ? "?" : "NULL"} WHERE id = ?`).run(
    ...(status === "completed" ? [status, now(), runId] : [status, runId]),
  );
  return status;
}

function runView(db: DB, runId: string) {
  const run = db.prepare("SELECT * FROM payroll_runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined;
  if (!run) throw new HTTPException(404, { message: "run not found" });
  const items = db
    .prepare(
      `SELECT pi.*, ${approvedName("e.workspace_id")} AS display_name, s.status AS approval, s.claim_id FROM payroll_items pi JOIN employees e ON e.id = pi.employee_id
       JOIN users u ON u.id = e.user_id LEFT JOIN sealed_payslips s ON s.item_id = pi.id
       WHERE pi.run_id = ? ORDER BY display_name`,
    )
    .all(runId) as unknown as (ItemRow & { reason_enc: string | null })[];
  const view = items.map(({ amount_enc, reason_enc, ...i }) => ({ ...i, ...wordsOn(db, { id: i.id, reason_enc }), amount: decAmount(amount_enc, of.payslip(i)).toString() }));
  return { ...run, items: view, total: view.reduce((s, i) => s + BigInt(i.amount), 0n).toString() };
}

payrollRoutes.get("/workspaces/:ws/payroll/runs", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const db = c.get("db");
  const runs = db.prepare("SELECT id FROM payroll_runs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50").all(c.req.param("ws")) as { id: string }[];
  return c.json(runs.map((r) => runView(db, r.id)));
});

/**
 * A manager's own pay is in the runs they prepare, so they get the one that can't pay anyone twice or early: this month's
 * regular pay. Extra runs and other months are the owner's to prepare. Once one is, a manager may still pay it.
 */
const MANAGERS_RUN = "Managers can prepare this month's pay. Ask the owner for extra pay or another month.";
/** A run only an owner could have prepared, but didn't: from before that rule, or by someone who isn't an owner any more. */
function needsOwner(db: DB, wsId: string, runId: string): boolean {
  const r = db
    .prepare(
      `SELECT COALESCE(r.kind, 'regular') AS kind, COALESCE(r.period, substr(r.created_at, 1, 7)) AS period, substr(r.created_at, 1, 7) AS made, m.role
       FROM payroll_runs r LEFT JOIN memberships m ON m.workspace_id = r.workspace_id AND m.user_id = r.created_by WHERE r.id = ? AND r.workspace_id = ?`,
    )
    .get(runId, wsId) as { kind: string; period: string; made: string; role: string | null };
  return r.role !== "owner" && (r.kind !== "regular" || r.period !== r.made);
}

/** The month `n` months from now, as YYYY-MM. */
const monthAhead = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + n, 1)).toISOString().slice(0, 7);

/**
 * Runs that pay people more than once this month: extra pay, and another month's salary. Without a signature, a copied
 * session could prepare and pay a year of them.
 */
const signedExtra = signed((_c, b) => {
  if (b.kind === "bonus") return `Prepare extra pay for everyone on payroll: ${oneLine(b.periodLabel, 40)}`;
  if (b.period === undefined || b.period === monthAhead(0)) return null;
  return `Prepare pay for everyone on payroll for ${oneLine(b.period, 7)}, which is not this month: ${oneLine(b.periodLabel, 40)}`;
});

payrollRoutes.post("/workspaces/:ws/payroll/runs", requireUser, requireMember("owner", "manager"), signedExtra, async (c) => {
  const b = await body(
    c,
    z.object({
      periodLabel: z.string().trim().min(1).max(40),
      period: z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/, "a month like 2027-01").optional(),
      kind: z.enum(["regular", "bonus"]).default("regular"),
      /** The browser's own number for this press of the button: the same press sent twice is one run. */
      key: z.string().regex(/^[0-9a-f-]{36}$/).optional(),
    }),
  );
  const month = b.period ?? now().slice(0, 7);
  if (c.get("member").role === "manager" && (b.kind !== "regular" || month !== monthAhead(0))) throw new HTTPException(403, { message: MANAGERS_RUN });
  if (month > monthAhead(12)) throw new HTTPException(400, { message: "Choose a month within the next year." });
  const id = createRun(c.get("db"), c.req.param("ws"), b.periodLabel, { month, kind: b.kind }, c.get("user").id, actorOf(c), b.key);
  return c.json(runView(c.get("db"), id));
});

payrollRoutes.get("/workspaces/:ws/payroll/runs/:run", requireUser, requireMember("owner", "manager", "auditor"), (c) =>
  c.json(runView(c.get("db"), c.req.param("run"))),
);

/**
 * Give up on what a run hasn't paid: nothing is sent for those payslips, and a new run can be prepared. A run
 * nobody was paid from disappears; the audit log keeps the record.
 */
payrollRoutes.post("/workspaces/:ws/payroll/runs/:run/close", requireUser, requireMember("owner", "manager"), async (c) => {
  const db = c.get("db");
  const [wsId, runId] = [c.req.param("ws"), c.req.param("run")];
  const run = db.prepare("SELECT period_label FROM payroll_runs WHERE id = ? AND workspace_id = ?").get(runId, wsId) as { period_label: string } | undefined;
  if (!run) throw new HTTPException(404, { message: "run not found" });
  // A payment whose answer was lost may have gone through: that one is paid, not given up.
  for (const i of db.prepare("SELECT * FROM payroll_items WHERE run_id = ? AND status = 'failed' AND sent_json IS NOT NULL").all(runId) as unknown as ItemRow[]) await settleItem(db, wsId, i, actorOf(c));
  // Approved on chain means payable there: giving up on it takes the owner's signature first.
  for (const i of db.prepare("SELECT i.* FROM payroll_items i JOIN sealed_payslips s ON s.item_id = i.id WHERE i.run_id = ? AND i.status IN ('pending','failed')").all(runId) as unknown as ItemRow[]) {
    const approval = await chainApproval(db, wsId, i).catch((e: unknown) => {
      throw new HTTPException(409, { message: errMsg(e) });
    });
    if (approval?.paid) itemPaid(db, wsId, i, approval.tx, actorOf(c), { method: "approved", found: "after a lost answer" });
    else if (approval) throw new HTTPException(409, { message: "this pay run is approved on chain; the owner has to cancel that before it can be closed" });
  }
  const left = tx(db, () => {
    if (db.prepare("SELECT 1 FROM payroll_items WHERE run_id = ? AND status = 'paying'").get(runId)) throw new HTTPException(409, { message: "a payment in this run is under way; wait for it to finish" });
    if (db.prepare(`SELECT 1 FROM payroll_items WHERE run_id = ? AND status != 'paid' AND ${BEING_SIGNED}`).get(runId, offeredSince())) throw new HTTPException(409, { message: "A signature for this pay run was asked for a few minutes ago. If nobody signed it, you can close the run in up to 10 minutes." });
    db.prepare("DELETE FROM sealed_payslips WHERE item_id IN (SELECT id FROM payroll_items WHERE run_id = ? AND status IN ('pending','failed') AND sent_json IS NULL)").run(runId);
    // What was to come off these payslips comes off the next ones instead.
    db.prepare("UPDATE pay_deductions SET item_id = NULL WHERE item_id IN (SELECT id FROM payroll_items WHERE run_id = ? AND status IN ('pending','failed') AND sent_json IS NULL)").run(runId);
    const dropped = Number(db.prepare("DELETE FROM payroll_items WHERE run_id = ? AND status IN ('pending','failed') AND sent_json IS NULL").run(runId).changes);
    if (dropped === 0) throw new HTTPException(409, { message: "everyone in this run has been paid" });
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM payroll_items WHERE run_id = ?").get(runId) as { n: number };
    if (n === 0) db.prepare("DELETE FROM payroll_runs WHERE id = ?").run(runId);
    else refreshRunStatus(db, runId);
    appendAudit(db, wsId, actorOf(c), "payroll.run_closed", runId, { periodLabel: run.period_label, unpaid: dropped, paid: n });
    return n;
  });
  tellOwner(c, `closed the pay run "${run.period_label}"`, "/payroll");
  return c.json({ removed: left === 0 });
});

/** Still on payroll? A run prepared earlier must not pay someone who has left or was taken off since. */
export const onPayroll = (db: DB, employeeId: string) =>
  !!db
    .prepare("SELECT 1 FROM employees e JOIN memberships m ON m.workspace_id = e.workspace_id AND m.user_id = e.user_id WHERE e.id = ? AND e.active = 1 AND m.status = 'active'")
    .get(employeeId);
/**
 * May a person who presses Pay still pay this payslip? Also for someone who is leaving: their final pay. Until their
 * account is closed their wallet stays on the token's allowed list (workspaces.ts). Nothing pays them by itself.
 */
const payableByHand = (db: DB, employeeId: string) =>
  onPayroll(db, employeeId) ||
  !!db
    .prepare(
      `SELECT 1 FROM employees e JOIN memberships m ON m.workspace_id = e.workspace_id AND m.user_id = e.user_id
       WHERE e.id = ? AND m.status = 'offboarding' AND m.onchain_status = 'registered'`,
    )
    .get(employeeId);
const LEFT_PAYROLL = "no longer on payroll, so not paid";
const CANCELLED = "the owner cancelled this payslip";
/** The payslip's wallet must still be the one the owner approved for that person. Its amount opens only for that wallet too. */
export function checkPayslip(db: DB, wsId: string, item: ItemRow): bigint {
  const { user_id } = db.prepare("SELECT user_id FROM employees WHERE id = ?").get(item.employee_id) as { user_id: string };
  checkApprovedWallet(db, wsId, user_id, item.recipient_address);
  return decAmount(item.amount_enc, of.payslip(item));
}

const SIGNING = "the owner is approving this pay run right now; try again in a few minutes";
/** Why a payslip wasn't paid when that is the owner's own doing: they know, so the person isn't told their pay is late. */
const OWNERS_DOING: (string | null)[] = [CANCELLED, SIGNING];
/** SQL: a payslip the owner may still be signing for. Takes one parameter, `offeredSince()`. */
const BEING_SIGNED = "EXISTS (SELECT 1 FROM sealed_payslips s WHERE s.item_id = payroll_items.id AND s.status = 'offered' AND s.offered_at > ?)";
const offeredSince = () => new Date(Date.now() - OFFER_MS).toISOString();

/**
 * Did the owner approve this payslip on chain? Then only the contract may pay it, and it may have done so already (`tx`
 * is that payment, null if it can't be found). An approval whose answer was lost counts. Null: pay it another way.
 */
async function chainApproval(db: DB, wsId: string, item: ItemRow): Promise<{ slip: SealedPayslipRow; paid: boolean; tx: string | null } | null> {
  const slip = sealedPayslip(db, item.id);
  if (!slip) return null;
  const { status, tx: hash } = await sealedPaid(db, getWorkspace(db, wsId), slip.claim_id, item.error);
  if (status === "approved" || status === "paid") {
    db.prepare("UPDATE sealed_payslips SET status = 'approved' WHERE item_id = ?").run(item.id);
    return { slip, paid: status === "paid", tx: hash };
  }
  if (status === null) {
    if (slip.status === "approved") throw new Error("the network has not caught up with the owner's approval; try again in a minute");
    if (slip.offered_at > offeredSince()) throw new Error(SIGNING);
    return null;
  }
  // Cancelled by the owner, for good.
  db.prepare("DELETE FROM sealed_payslips WHERE item_id = ?").run(item.id);
  return null;
}

/** Owner-signed path, step 1: claim an item before proving, so two tabs cannot pay it twice. */
payrollRoutes.post("/workspaces/:ws/payroll/runs/:run/items/:item/start", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  // What this browser is about to pay. One that doesn't say is a page opened before pay could change after it was prepared.
  const { amount: shown } = z.object({ amount: z.string().optional() }).catch({}).parse(await c.req.json().catch(() => ({})));
  // An earlier attempt may have paid it already, with the answer lost: then this is the record, not a second payment.
  const own = db
    .prepare("SELECT i.* FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE i.id = ? AND i.run_id = ? AND r.workspace_id = ? AND i.status IN ('pending','failed')")
    .get(c.req.param("item"), c.req.param("run"), c.req.param("ws")) as ItemRow | undefined;
  if (own && (await settleItem(db, c.req.param("ws"), own, actorOf(c)))) {
    throw new HTTPException(409, { message: "an earlier payment to this person did go through; it is marked paid now" });
  }
  if (own && !payableByHand(db, own.employee_id)) throw new HTTPException(409, { message: LEFT_PAYROLL });
  if (own) {
    const due = checkPayslip(db, c.req.param("ws"), own);
    if (shown === undefined ? deductionsOn(db, own.id).length : shown !== due.toString()) throw new HTTPException(409, { message: "this payslip changed after this page was opened; reload the page and pay again" });
    const approval = await chainApproval(db, c.req.param("ws"), own).catch((e: unknown) => {
      throw new HTTPException(409, { message: errMsg(e) });
    });
    if (approval) throw new HTTPException(409, { message: "this payslip is approved on chain and paid from there; paying it from the treasury too would pay it twice" });
  }
  const r = db
    .prepare(`UPDATE payroll_items SET status = 'paying', paying_since = ?, paying_by = 'owner', error = NULL WHERE id = ? AND run_id = ? AND amount_enc = ? AND status IN ('pending','failed') AND NOT ${BEING_SIGNED}`)
    .run(now(), own?.id ?? "", c.req.param("run"), own?.amount_enc ?? "", offeredSince());
  if (r.changes === 0) throw new HTTPException(409, { message: "item is already paid or being paid" });
  db.prepare("UPDATE payroll_runs SET method = 'owner_signed', due_at = NULL WHERE id = ?").run(c.req.param("run"));
  refreshRunStatus(db, c.req.param("run"));
  return c.json({ ok: true });
});

/** Owner-signed path, between signing and sending: the transaction, so it can be looked up if the browser never comes back. */
payrollRoutes.post("/workspaces/:ws/payroll/runs/:run/items/:item/sent", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const sent = await body(c, sentTx);
  // Asked of the payslip, not the run: somebody else may have started paying the rest of the run another way.
  const item = db
    .prepare(
      `SELECT i.id FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE i.id = ? AND i.run_id = ? AND r.workspace_id = ? AND i.status = 'paying'
       AND COALESCE(i.paying_by, CASE r.method WHEN 'owner_signed' THEN 'owner' END) = 'owner'`,
    )
    .get(c.req.param("item"), c.req.param("run"), c.req.param("ws")) as { id: string } | undefined;
  if (!item) throw new HTTPException(409, { message: "this payment isn't under way" });
  noteSent(db, "payroll_items", item.id, "owner")(sent);
  return c.json({ ok: true });
});

/** Owner-signed path, step 2: report the outcome. A tx hash is checked on chain before the item is marked paid. */
payrollRoutes.post("/workspaces/:ws/payroll/runs/:run/items/:item/result", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const b = await body(c, z.object({ tx: z.string().optional(), error: z.string().max(300).optional() }));
  const item = db.prepare("SELECT * FROM payroll_items WHERE id = ? AND run_id = ?").get(c.req.param("item"), c.req.param("run")) as ItemRow | undefined;
  if (!item) throw new HTTPException(404, { message: "item not found" });
  // A restart marks a payment under way as failed. If it did go through, its transaction still counts; the payslip is
  // held while that is checked, so nobody pays it again meanwhile.
  const held = !!b.tx && db.prepare("UPDATE payroll_items SET status = 'paying', paying_since = ?, paying_by = 'owner' WHERE id = ? AND status = 'failed'").run(now(), item.id).changes > 0;
  if (item.status !== "paying" && !held) throw new HTTPException(409, { message: `item is ${item.status}` });
  // A browser that gave up can only speak for its own payment, not for one the server is making.
  if (!b.tx && item.paying_by === "operator") throw new HTTPException(409, { message: "this payment isn't under way" });
  if (b.tx) {
    try {
      await checkOwnerPayment(db, ws.id, b.tx, "payroll_items", item.id);
    } catch (e) {
      if (held) db.prepare("UPDATE payroll_items SET status = 'failed', paying_since = ? WHERE id = ? AND status = 'paying'").run(item.paying_since, item.id);
      throw e;
    }
    // Reports count it on the day it was paid, not on the day it was found.
    db.prepare("UPDATE payroll_items SET status = 'paid', tx_hash = ?, error = NULL, paying_since = COALESCE(?, paying_since) WHERE id = ?").run(b.tx, item.paying_since, item.id);
    appendAudit(db, ws.id, actorOf(c), "payroll.item_paid", item.id, { run: item.run_id, to: item.recipient_address, tx: b.tx, method: "owner_signed" });
    notifyPaid(db, ws.id, item);
  } else {
    // The browser's words can quote the salary and the company's balance.
    db.prepare("UPDATE payroll_items SET status = 'failed', error = ? WHERE id = ?").run(scrubAmounts(b.error ?? "failed in browser"), item.id);
    appendAudit(db, ws.id, actorOf(c), "payroll.item_failed", item.id, { run: item.run_id, error: b.error ?? null });
  }
  return c.json({ status: refreshRunStatus(db, item.run_id) });
});

payrollRoutes.post("/workspaces/:ws/payroll/runs/:run/execute-operator", requireUser, requireMember("owner", "manager"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  if (ws.operators_status !== "ready") throw new HTTPException(409, { message: `payroll operator not ready (${ws.operators_status})` });
  const run = runView(db, c.req.param("run")); // 404s if missing
  if (c.get("member").role === "manager" && needsOwner(db, ws.id, c.req.param("run"))) throw new HTTPException(403, { message: "The owner has to pay this run: it is extra pay, or for another month." });
  paydayIsDone(db, c.req.param("run"));
  tellOwner(c, `started payroll "${String((run as { period_label?: unknown }).period_label)}"`, "/payroll");
  background(executeRunWithOperator(db, ws.id, c.req.param("run"), actorOf(c), false, c.get("user").id));
  return c.json({ started: true }, 202);
});

/** Why nobody else in a run is being paid right now, and the page where that is put right. */
interface Stopped {
  why: string;
  link: "/payroll" | "/treasury";
}

/**
 * Pay every unpaid item: the ones the owner approved on chain through the contract, the others from the payroll
 * operator's on-chain allowance (left alone with `approvedOnly`). Stops at the first allowance shortfall.
 * Nobody waits for the answer, so whatever went wrong is kept on the payslips, and told once: to the owner, and to
 * whoever pressed Pay (`pressedBy`; on a payday nobody did). Someone who is leaving is only paid when a person pressed Pay.
 */
export async function executeRunWithOperator(db: DB, wsId: string, runId: string, actor: string, approvedOnly = false, pressedBy?: string): Promise<void> {
  const began = now();
  const failed = new Set<string>(); // the payslips tried here that weren't paid
  let tried = false;
  let stopped = null as Stopped | null;
  const payable = pressedBy ? payableByHand : onPayroll;
  try {
    db.prepare("UPDATE payroll_runs SET method = 'operator' WHERE id = ?").run(runId);
    const ws = getWorkspace(db, wsId);
    const operator = await operatorWallet(ws, "payroll", db).catch((e: unknown) => {
      console.error("[payroll]", e);
      throw new Error("the server couldn't get the payroll operator ready; try again in a minute, or pay from the treasury");
    });
    const owner = ownerAddress(db, ws);
    await withLock(operator.address, async () => {
      // Those never tried come first, so a run that is cut off again and again still gets to everybody.
      const items = db
        .prepare(
          `SELECT i.* FROM payroll_items i LEFT JOIN sealed_payslips s ON s.item_id = i.id
           WHERE i.run_id = ? AND i.status IN ('pending','failed') AND (? = 0 OR s.status = 'approved') ORDER BY i.status = 'failed', i.rowid`,
        )
        .all(runId, approvedOnly ? 1 : 0) as unknown as ItemRow[];
      for (const item of items) {
        const since = now();
        const before = (db.prepare("SELECT paying_since FROM payroll_items WHERE id = ?").get(item.id) as { paying_since: string | null } | undefined)?.paying_since ?? null;
        const claimed = db.prepare("UPDATE payroll_items SET status = 'paying', paying_since = ?, paying_by = 'operator', error = NULL WHERE id = ? AND status IN ('pending','failed')").run(since, item.id);
        if (claimed.changes === 0) continue;
        // Its amount may have changed since the list was read, which can be minutes ago. From here on it can't.
        item.amount_enc = (db.prepare("SELECT amount_enc FROM payroll_items WHERE id = ?").get(item.id) as { amount_enc: string }).amount_enc;
        refreshRunStatus(db, runId);
        if (!tried) paydayIsDone(db, runId); // from here on carryOnCutOffRuns finds it
        tried = true;
        // Is the payslip still ours? A server that hung for longer than STALE_PAYMENT_MS was given up on, and somebody
        // else, or the contract, may have paid this person since: then nothing may be sent any more.
        const OURS = "id = ? AND status = 'paying' AND paying_since = ?";
        const note = (sent: SentTx) =>
          tx(db, () => {
            if (!db.prepare(`SELECT 1 FROM payroll_items WHERE ${OURS}`).get(item.id, since)) throw new Error("this payment took too long and was given up on. Nothing was sent.");
            noteSent(db, "payroll_items", item.id)(sent);
          });
        let approved = false;
        try {
          const landed = await landedAttempt(db, wsId, "payroll_items", item.id);
          const approval = landed ? null : await chainApproval(db, wsId, item);
          approved = !!approval;
          if (!landed && !approval?.paid && !payable(db, item.employee_id)) throw new Error(LEFT_PAYROLL);
          if (approval) {
            const hash = approval.paid ? approval.tx : await paySealed(db, ws, approval.slip, item.recipient_address, checkPayslip(db, wsId, item));
            itemPaid(db, wsId, item, hash, actor, { method: "approved" }, approval.paid ? before : null);
            continue;
          }
          if (approvedOnly) throw new Error(CANCELLED);
          const hash = landed?.hash ?? (await operator.payFromAllowance(owner, item.recipient_address, checkPayslip(db, wsId, item), note));
          itemPaid(db, wsId, item, hash, actor, { method: "operator", operator: operator.address }, landed ? before : null);
        } catch (e) {
          const { msg, stop } = operatorPaymentError(e, approved ? "sealed claims" : "payroll");
          if (!db.prepare(`UPDATE payroll_items SET status = 'failed', error = ? WHERE ${OURS}`).run(msg, item.id, since).changes) continue;
          appendAudit(db, wsId, actor, "payroll.item_failed", item.id, { run: runId, error: msg, method: approved ? "approved" : "operator" });
          if (!OWNERS_DOING.includes(msg)) failed.add(item.id);
          if (stop) {
            stopped = { why: msg, link: "/treasury" };
            break;
          }
        }
      }
    });
  } catch (e) {
    // Cut off part-way, e.g. by the database: the run stays 'in_progress', and payrollTick carries on with it.
    if (tried) return console.error("[payroll]", e);
    // Somebody else is paying this run: they pay these people too, or say why not.
    if (db.prepare("SELECT 1 FROM payroll_items WHERE run_id = ? AND (status = 'paying' OR paying_since >= ?)").get(runId, began)) return;
    // The operator couldn't be opened, or its account was busy for too long. Kept like a payment that failed, so the page
    // stops waiting and shows why. An earlier reason that names a transaction stays: a lost payment is found by it.
    stopped = { why: scrubAmounts(errMsg(e)), link: "/payroll" };
    db.prepare(
      `UPDATE payroll_items SET status = 'failed', paying_since = ?, error = CASE WHEN error LIKE '%(tx %' THEN error ELSE ? END
       WHERE run_id = ? AND status IN ('pending','failed') AND (? = 0 OR id IN (SELECT item_id FROM sealed_payslips WHERE status = 'approved'))`,
    ).run(now(), stopped.why, runId, approvedOnly ? 1 : 0);
  }
  refreshRunStatus(db, runId);
  if (tried || stopped) tellUnpaid(db, wsId, runId, stopped, failed, pressedBy);
}

/**
 * One notice for the whole run: how many people are still waiting, who, and what to do. The people in `failed` hear that
 * theirs is late, once. Someone who has left isn't waiting for pay. No amounts.
 */
function tellUnpaid(db: DB, wsId: string, runId: string, stopped: Stopped | null, failed: Set<string>, pressedBy?: string): void {
  const left = (
    db
      .prepare("SELECT i.id, i.employee_id, e.user_id FROM payroll_items i JOIN employees e ON e.id = i.employee_id WHERE i.run_id = ? AND i.status IN ('pending','failed') ORDER BY i.rowid")
      .all(runId) as { id: string; employee_id: string; user_id: string }[]
  ).filter((i) => (pressedBy ? payableByHand : onPayroll)(db, i.employee_id));
  if (!left.length) return;
  const run = db.prepare("SELECT period_label, created_at, (SELECT COUNT(*) FROM payroll_items WHERE run_id = payroll_runs.id) AS total FROM payroll_runs WHERE id = ?").get(runId) as {
    period_label: string;
    created_at: string;
    total: number;
  };
  const why = stopped ? `Payroll stopped: ${stopped.why.replace(/\.$/, "")}. ` : "";
  const who = `${left.length} of ${run.total} ${run.total === 1 ? "person" : "people"} ${left.length === 1 ? "is" : "are"} not paid yet (${nameList(left.map((i) => nameOf(db, wsId, i.user_id)))}).`;
  // The reason for a stop on Treasury already says what to do there.
  const text = `${why}${run.period_label}: ${who}${stopped?.link === "/treasury" ? "" : " Open Payroll to see why and pay again."}`;
  const owners = membersWithRole(db, wsId, "owner");
  notify(db, wsId, owners, "payroll", text, stopped?.link ?? "/payroll");
  // Only the owner has a Treasury page.
  if (pressedBy && !owners.includes(pressedBy)) notify(db, wsId, [pressedBy], "payroll", text, "/payroll");

  const late = `Your pay for ${run.period_label} isn't confirmed yet. The owner has been told, and you don't need to do anything.`;
  const told = db.prepare("SELECT 1 FROM notifications WHERE workspace_id = ? AND user_id = ? AND message = ? AND created_at >= ?");
  for (const i of left) if (failed.has(i.id) && !told.get(wsId, i.user_id, late, run.created_at)) notify(db, wsId, [i.user_id], "payroll", late, "/wallet");
}

/**
 * Two servers may find the same payment at once: it is recorded, and told, once. `since`: when the earlier attempt that
 * turned out to have paid it was made. Reports count it on that day, not on the day of this retry.
 */
function itemPaid(db: DB, wsId: string, item: ItemRow, hash: string | null, actor: string, how: Record<string, unknown>, since: string | null = null) {
  if (!db.prepare("UPDATE payroll_items SET status = 'paid', tx_hash = ?, error = NULL, paying_since = COALESCE(?, paying_since) WHERE id = ? AND status != 'paid'").run(hash, since, item.id).changes) return;
  appendAudit(db, wsId, actor, "payroll.item_paid", item.id, { run: item.run_id, to: item.recipient_address, tx: hash, ...how });
  notifyPaid(db, wsId, item);
}

/** An unpaid payslip whose last payment did land: mark it paid with that transaction. True if it was. */
export async function settleItem(db: DB, wsId: string, item: ItemRow, actor: string): Promise<boolean> {
  const landed = await landedAttempt(db, wsId, "payroll_items", item.id);
  if (!landed) return false;
  itemPaid(db, wsId, item, landed.hash, actor, { method: landed.by === "owner" ? "owner_signed" : "operator", found: "after a lost answer" });
  refreshFound(db, item.run_id);
  return true;
}

/** The run's state after a payment was found. One that was cut off stays 'in_progress' while somebody in it is unpaid: that is how payrollTick finds it. */
function refreshFound(db: DB, runId: string): void {
  const cutOff = db.prepare("SELECT 1 FROM payroll_runs r WHERE r.id = ? AND r.status = 'in_progress' AND EXISTS (SELECT 1 FROM payroll_items WHERE run_id = r.id AND status != 'paid')").get(runId);
  if (!cutOff) refreshRunStatus(db, runId);
}

/**
 * Every minute: look up payments whose answer never came back. One that landed is recorded, one that can no
 * longer land becomes payable again, without anyone having to press Retry. A few at a time, in no fixed order, so ones
 * that can't be looked up never keep the others from their turn.
 */
export async function settleLostPayments(db: DB): Promise<void> {
  const claims = db.prepare("SELECT id, workspace_id FROM expenses WHERE sent_json IS NOT NULL AND status IN ('approved','failed') ORDER BY random() LIMIT 50").all() as { id: string; workspace_id: string }[];
  const items = db
    .prepare("SELECT i.*, r.workspace_id FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE i.sent_json IS NOT NULL AND i.status = 'failed' ORDER BY random() LIMIT 50")
    .all() as unknown as (ItemRow & { workspace_id: string })[];
  // Still waiting, or the network didn't answer: the next round asks again.
  const unanswered: string[] = [];
  const missed = (e: unknown) => {
    const why = scrubAmounts(errMsg(e));
    if (!why.includes("may still go through")) unanswered.push(why);
    return null;
  };
  for (const e of claims) await recordIfLanded(db, e.workspace_id, e.id, "payment-check").catch(missed);
  for (const i of items) await settleItem(db, i.workspace_id, i, "payment-check").catch(missed);
  await settleSealedPayments(db, missed);
  if (unanswered.length) console.error(`[payment-check] ${unanswered.length} payments couldn't be looked up: ${[...new Set(unanswered)].slice(0, 3).join("; ")}`);
}

/**
 * The same for what the SealedPay contract pays. The server keeps no note of those: the contract itself says whether it
 * has paid. Only what was tried in the last day is asked about, a few at a time, in no fixed order. Nothing is sent.
 */
async function settleSealedPayments(db: DB, missed: (e: unknown) => null): Promise<void> {
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const items = db
    .prepare(
      `SELECT i.*, r.workspace_id, s.claim_id FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id JOIN sealed_payslips s ON s.item_id = i.id
       WHERE i.status = 'failed' AND s.status = 'approved' AND i.paying_since > ? ORDER BY random() LIMIT 20`,
    )
    .all(since) as unknown as (ItemRow & { workspace_id: string; claim_id: string })[];
  const claims = db
    .prepare(
      `SELECT e.id, e.workspace_id, e.employee_user_id, e.payment_error, s.claim_id FROM expenses e JOIN sealed_claims s ON s.expense_id = e.id
       WHERE e.status = 'failed' AND s.status = 'filed' AND e.paying_since > ? ORDER BY random() LIMIT 20`,
    )
    .all(since) as { id: string; workspace_id: string; employee_user_id: string; payment_error: string | null; claim_id: string }[];
  const found = { found: "after a lost answer" };
  /** The transaction that paid it (null if that can't be found), or false: not paid, or the network didn't answer. */
  const paid = async (wsId: string, claimId: string, error: string | null) => {
    const r = await (async () => sealedPaid(db, getWorkspace(db, wsId), claimId, error))().catch(missed);
    return r?.status === "paid" ? { tx: r.tx } : false;
  };
  for (const i of items) {
    const hit = await paid(i.workspace_id, i.claim_id, i.error);
    if (!hit) continue;
    itemPaid(db, i.workspace_id, i, hit.tx, "payment-check", { method: "approved", ...found });
    refreshFound(db, i.run_id);
  }
  for (const e of claims) {
    const hit = await paid(e.workspace_id, e.claim_id, e.payment_error);
    if (!hit || !db.prepare("UPDATE expenses SET status = 'paid', tx_hash = ?, paid_via = 'sealed-pay', payment_error = NULL WHERE id = ? AND status = 'failed'").run(hit.tx, e.id).changes) continue;
    appendAudit(db, e.workspace_id, "payment-check", "expense.paid", e.id, { tx: hit.tx, via: "sealed-pay", ...found });
    notify(db, e.workspace_id, [e.employee_user_id], "expense", "Your expense was reimbursed (confidential)", "/wallet");
  }
}

function notifyPaid(db: DB, wsId: string, item: ItemRow) {
  const emp = db.prepare("SELECT user_id FROM employees WHERE id = ?").get(item.employee_id) as { user_id: string };
  notify(db, wsId, [emp.user_id], "payroll", "Your pay arrived (confidential). Open your wallet to see it.", "/wallet");
}

/** A run still being prepared is not pay yet: its payslips appear once paying starts. */
payrollRoutes.get("/workspaces/:ws/payroll/mine", requireUser, requireMember(), (c) => {
  const rows = c
    .get("db")
    .prepare(
      `SELECT pi.id, pi.employee_id, pi.recipient_address, pi.amount_enc, pi.reason_enc, pi.status, pi.tx_hash, r.period_label, r.created_at,
         CASE pi.status WHEN 'paid' THEN COALESCE(pi.paying_since, r.completed_at, r.created_at) END AS paid_at FROM payroll_items pi
       JOIN payroll_runs r ON r.id = pi.run_id JOIN employees e ON e.id = pi.employee_id
       WHERE r.workspace_id = ? AND e.user_id = ? AND r.status != 'draft' ORDER BY r.created_at DESC`,
    )
    .all(c.req.param("ws"), c.get("user").id) as ({ amount_enc: string; reason_enc: string | null; id: string; employee_id: string; recipient_address: string } & Record<string, unknown>)[];
  return c.json(rows.map(({ amount_enc, reason_enc, employee_id, recipient_address, ...r }) => ({ ...r, ...wordsOn(c.get("db"), { id: r.id, reason_enc }), amount: decAmount(amount_enc, of.payslip({ ...r, employee_id, recipient_address })).toString() })));
});

// ----- one person's pay ----------------------------------------------------------

/*
 * Extra pay for one person is a run with one payslip, on top of the month's pay, so it is paid, approved and shown like
 * any other. Taking something off lowers their next payslip: the one prepared already, or else the next one prepared.
 * Only the owner does either, with their wallet. The reason is for the person paid and whoever sees the amounts.
 */
const oneReason = z.string().trim().min(1, "say why").max(80);
const onePerson = (c: Context<AppEnv>, employeeId: unknown) =>
  c
    .get("db")
    .prepare(
      `SELECT e.id, e.workspace_id, e.user_id, e.salary_enc, u.stellar_address, m.onchain_status, ${approvedName("e.workspace_id")} AS name FROM employees e JOIN users u ON u.id = e.user_id
       JOIN memberships m ON m.workspace_id = e.workspace_id AND m.user_id = e.user_id WHERE e.id = ? AND e.workspace_id = ?`,
    )
    .get(typeof employeeId === "string" ? employeeId : "", c.req.param("ws")!) as
    | { id: string; workspace_id: string; user_id: string; salary_enc: string; stellar_address: string; onchain_status: string; name: string }
    | undefined;

const signedOnePerson = signed((c, b) => {
  const name = oneLine(onePerson(c, b.employeeId)?.name ?? "a member", 60);
  const [sum, why] = [`${oneLine(b.amount, 20)} tUSDC`, oneLine(b.reason)];
  return b.change === "deduct" ? `Take ${sum} off ${name}'s next payslip: ${why}` : `Prepare ${sum} extra pay for ${name}: ${why}`;
});

payrollRoutes.post("/workspaces/:ws/payroll/one-person", requireUser, requireMember("owner"), signedOnePerson, async (c) => {
  const db = c.get("db");
  const b = await body(
    c,
    z.object({
      employeeId: z.string(),
      change: z.enum(["extra", "deduct"]),
      amount,
      reason: oneReason,
      /** The browser's own number for this press of the button, as for a run: the same press sent twice counts once. */
      key: z.string().regex(/^[0-9a-f-]{36}$/),
    }),
  );
  const e = onePerson(c, b.employeeId);
  if (!e) throw new HTTPException(404, { message: "employee not found" });
  const sum = parseAmount(b.amount);
  if (sum <= 0n) throw new HTTPException(400, { message: "enter an amount above zero" });
  const [wsId, userId] = [e.workspace_id, c.get("user").id];
  const press = createHash("sha256").update(`${wsId}:${userId}:${b.key}`).digest("hex").slice(0, 16);

  if (b.change === "extra") {
    const runId = `run_${press}`;
    tx(db, () => {
      if (db.prepare("SELECT 1 FROM payroll_runs WHERE id = ? AND workspace_id = ?").get(runId, wsId)) return;
      if (!payableByHand(db, e.id)) throw new HTTPException(409, { message: `${e.name} is not on payroll` });
      if (e.onchain_status !== "registered") throw new HTTPException(409, { message: `${e.name}'s wallet isn't set up yet` });
      try {
        checkApprovedWallet(db, wsId, e.user_id, e.stellar_address);
      } catch {
        throw new HTTPException(409, { message: `${e.name}'s wallet isn't the one the owner approved. Check it on Team.` });
      }
      const slip = { id: newId("pi"), employee_id: e.id, recipient_address: e.stellar_address };
      const month = now().slice(0, 7);
      insertRun(
        db,
        wsId,
        [{ ...slip, amount_enc: encAmount(sum, of.payslip(slip)), reason_enc: encText(b.reason, of.payReason(slip)) }],
        `${monthName(month)} extra pay`,
        { month, kind: "bonus" },
        userId,
        actorOf(c),
        runId,
      );
    });
    return c.json({ run: runView(db, runId) });
  }

  const id = `ded_${press}`;
  const slip = await nextPayslip(db, wsId, e.id, actorOf(c));
  const itemId = tx(db, () => {
    const had = db.prepare("SELECT item_id FROM pay_deductions WHERE id = ?").get(id) as { item_id: string | null } | undefined;
    if (had) return had.item_id;
    // Prepared, paid or closed while the network was asked about it.
    if (firstUnpaid(db, e.id)?.id !== slip?.id) throw new HTTPException(409, { message: JUST_CHANGED });
    if (!(slip ? payableByHand : onPayroll)(db, e.id)) throw new HTTPException(409, { message: `${e.name} has no next payslip to take this off` });
    const pay = slip ? decAmount(slip.amount_enc, of.payslip(slip)) : decAmount(e.salary_enc, of.salary(e)) - sumOf(waitingDeductions(db, e.id));
    if (sum >= pay) throw new HTTPException(400, { message: `That is all of ${e.name}'s next pay or more. Take off less.` });
    if (slip) changePayslip(db, slip, pay - sum);
    const row = { id, employee_id: e.id };
    db.prepare("INSERT INTO pay_deductions (id, workspace_id, employee_id, item_id, amount_enc, reason_enc, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id,
      wsId,
      e.id,
      slip?.id ?? null,
      encAmount(sum, of.deduction(row, "amount")),
      encText(b.reason, of.deduction(row, "reason")),
      now(),
    );
    appendAudit(db, wsId, actorOf(c), "payroll.deduction_added", id, { userId: e.user_id });
    return slip?.id ?? null;
  });
  return c.json({ deduction: id, period: periodOf(db, itemId) });
});

const JUST_CHANGED = "this payslip changed just now; try again";
const periodOf = (db: DB, itemId: string | null) =>
  itemId ? ((db.prepare("SELECT r.period_label AS label FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE i.id = ?").get(itemId) as { label: string } | undefined)?.label ?? null) : null;

type OpenSlip = ItemRow & { sent_json: string | null };
/** The payslip this person is paid next: of their regular ones not paid yet, the one for the earliest month. */
const firstUnpaid = (db: DB, employeeId: string) =>
  db
    .prepare(
      `SELECT i.* FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE i.employee_id = ? AND i.status != 'paid' AND COALESCE(r.kind, 'regular') = 'regular'
       ORDER BY COALESCE(r.period, substr(r.created_at, 1, 7)), r.created_at, i.rowid LIMIT 1`,
    )
    .get(employeeId) as OpenSlip | undefined;

/** The same, once it is sure that nobody has paid it, is paying it or has approved it on chain. None: undefined. */
async function nextPayslip(db: DB, wsId: string, employeeId: string, actor: string): Promise<OpenSlip | undefined> {
  const slip = firstUnpaid(db, employeeId);
  if (!slip || (await stillOpen(db, wsId, slip, actor))) return slip;
  return firstUnpaid(db, employeeId); // it had been paid, with the answer lost; if the next one isn't free, changePayslip refuses
}

/** May this payslip's amount still change? False: it turns out to be paid. */
async function stillOpen(db: DB, wsId: string, slip: OpenSlip, actor: string): Promise<boolean> {
  if (slip.status === "paying") throw new HTTPException(409, { message: "their payslip is being paid right now; try again once that is done" });
  try {
    if (await settleItem(db, wsId, slip, actor)) return false;
    const approval = await chainApproval(db, wsId, slip);
    if (!approval) return true;
    if (approval.paid) {
      itemPaid(db, wsId, slip, approval.tx, actor, { method: "approved", found: "after a lost answer" });
      refreshFound(db, slip.run_id);
      return false;
    }
  } catch (e) {
    throw new HTTPException(409, { message: errMsg(e) });
  }
  throw new HTTPException(409, { message: "you approved their payslip on chain already; pay it, or discard that pay run first" });
}

/** Only while nobody pays it or signs for it. An offer nobody signed was for the old amount, so it goes. */
function changePayslip(db: DB, slip: OpenSlip, pay: bigint): void {
  const changed = db
    .prepare(
      `UPDATE payroll_items SET amount_enc = ? WHERE id = ? AND amount_enc = ? AND status IN ('pending','failed') AND sent_json IS NULL
       AND NOT EXISTS (SELECT 1 FROM sealed_payslips s WHERE s.item_id = payroll_items.id AND (s.status = 'approved' OR s.offered_at > ?))`,
    )
    .run(encAmount(pay, of.payslip(slip)), slip.id, slip.amount_enc, offeredSince());
  if (!changed.changes) throw new HTTPException(409, { message: JUST_CHANGED });
  db.prepare("DELETE FROM sealed_payslips WHERE item_id = ?").run(slip.id);
}

/** What still has to come off somebody's pay: `period` once it is on a payslip, null while it waits for one. */
payrollRoutes.get("/workspaces/:ws/payroll/deductions", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const rows = c
    .get("db")
    .prepare(
      `SELECT d.*, r.period_label, ${approvedName("d.workspace_id")} AS name FROM pay_deductions d JOIN employees e ON e.id = d.employee_id JOIN users u ON u.id = e.user_id
       LEFT JOIN payroll_items i ON i.id = d.item_id LEFT JOIN payroll_runs r ON r.id = i.run_id
       WHERE d.workspace_id = ? AND (i.id IS NULL OR i.status != 'paid') ORDER BY d.rowid`,
    )
    .all(c.req.param("ws")) as unknown as (DeductionRow & { period_label: string | null; name: string })[];
  return c.json(rows.map((r) => ({ ...deduction(r), amount: deduction(r).amount.toString(), name: r.name, period: r.period_label })));
});

const deductionIn = (c: Context<AppEnv>) =>
  c.get("db").prepare("SELECT * FROM pay_deductions WHERE id = ? AND workspace_id = ?").get(c.req.param("id") ?? "", c.req.param("ws")!) as DeductionRow | undefined;
const signedKeep = signed((c) => {
  const d = deductionIn(c);
  return `Pay ${d ? `${formatAmount(deduction(d).amount)} tUSDC` : "an amount"} after all that was to come off ${oneLine(onePerson(c, d?.employee_id)?.name ?? "a member", 60)}'s pay`;
});
payrollRoutes.post("/workspaces/:ws/payroll/deductions/:id/remove", requireUser, requireMember("owner"), signedKeep, async (c) => {
  const db = c.get("db");
  const row = deductionIn(c);
  if (!row) return c.json({ ok: true }); // removed already
  const slip = row.item_id ? (db.prepare("SELECT * FROM payroll_items WHERE id = ?").get(row.item_id) as unknown as OpenSlip) : null;
  if (slip && (slip.status === "paid" || !(await stillOpen(db, c.req.param("ws"), slip, actorOf(c))))) throw new HTTPException(409, { message: "that payslip was already paid without it; give them extra pay instead" });
  tx(db, () => {
    // Put on a payslip, or taken off one, since it was looked at above.
    if (!db.prepare("DELETE FROM pay_deductions WHERE id = ? AND item_id IS ?").run(row.id, row.item_id).changes) throw new HTTPException(409, { message: JUST_CHANGED });
    if (slip) changePayslip(db, slip, decAmount(slip.amount_enc, of.payslip(slip)) + deduction(row).amount);
    appendAudit(db, c.req.param("ws"), actorOf(c), "payroll.deduction_removed", row.id, { userId: onePerson(c, row.employee_id)?.user_id });
  });
  return c.json({ ok: true });
});

// ----- schedule ----------------------------------------------------------------

const signedSchedule = signed((_c, b) => (b.auto === true && b.nextPayrollAt ? `Pay everyone automatically each month, first on ${oneLine(b.nextPayrollAt, 10)}` : null));

payrollRoutes.put("/workspaces/:ws/payroll/schedule", requireUser, requireMember("owner"), signedSchedule, async (c) => {
  // `timeZone`: where the owner is, by their browser, so a payday is a date there and not in UTC.
  const b = await body(c, z.object({ nextPayrollAt: z.string().datetime().nullable(), auto: z.boolean(), timeZone: z.string().max(64).optional() }));
  if (b.timeZone && !knownZone(b.timeZone)) throw new HTTPException(400, { message: "This server doesn't know that time zone." });
  // A past payday would be due at once. An old form saved again after payday would pay everyone twice.
  if (b.nextPayrollAt && Date.parse(b.nextPayrollAt) <= Date.now()) throw new HTTPException(400, { message: "Choose a payday in the future." });
  if (b.nextPayrollAt && Date.parse(b.nextPayrollAt) > Date.now() + 366 * 86_400_000) throw new HTTPException(400, { message: "Choose a payday within the next year." });
  const db = c.get("db");
  const was = db.prepare("SELECT next_payroll_at AS at, payday_day AS day, payday_zone AS zone FROM workspaces WHERE id = ?").get(c.req.param("ws")) as {
    at: string | null;
    day: number | null;
    zone: string | null;
  };
  // Saved again from another place without a new time: the payday stays where it was picked.
  const same = !!b.nextPayrollAt && !!was.at && Date.parse(b.nextPayrollAt) === Date.parse(was.at);
  const zone = (same && was.zone) || b.timeZone || was.zone;
  const date = b.nextPayrollAt && dateIn(b.nextPayrollAt, zoneOf(zone));
  // The 31st waits on the last day of a shorter month. Saving that date again must not turn it into the 30th.
  const kept = date && was.at && dateIn(was.at, zoneOf(was.zone)) === date ? was.day : null;
  const day = date ? (kept ?? Number(date.slice(8))) : null;
  db.prepare("UPDATE workspaces SET next_payroll_at = ?, payday_day = ?, payday_zone = ?, payroll_auto = ? WHERE id = ?").run(b.nextPayrollAt, day, zone, b.auto ? 1 : 0, c.req.param("ws"));
  appendAudit(db, c.req.param("ws"), actorOf(c), "payroll.schedule_set", c.req.param("ws"), { ...b, timeZone: zone });
  return c.json({ ok: true });
});

/** Has the owner set money aside for payroll without approval? If that can't be read, paying is tried and says what is wrong. */
async function operatorCanPay(db: DB, wsId: string): Promise<boolean> {
  const ws = getWorkspace(db, wsId);
  try {
    const a = await (await operatorWallet(ws, "payroll", db)).allowanceFrom(ownerAddress(db, ws));
    return !!a && a.v > 0n && a.status !== "expired";
  } catch {
    return true;
  }
}

/** An automatic run holds only people whose wallet is set up, and nobody looks at it first: say who isn't in it. */
function tellLeftOut(db: DB, wsId: string, month: string): void {
  const done = hasPayslip(db, wsId, month);
  const out = (
    db
      .prepare(
        `SELECT e.id, e.user_id FROM employees e JOIN memberships m ON m.workspace_id = e.workspace_id AND m.user_id = e.user_id
         WHERE e.workspace_id = ? AND e.active = 1 AND m.status = 'active' AND m.onchain_status != 'registered' ORDER BY e.rowid`,
      )
      .all(wsId) as { id: string; user_id: string }[]
  ).filter((e) => !done.has(e.id));
  if (!out.length) return;
  const names = nameList(out.map((e) => nameOf(db, wsId, e.user_id)));
  const [were, wallets, ready] = out.length === 1 ? ["person was", "their wallet isn't", "it is"] : ["people were", "their wallets aren't", "they are"];
  const label = monthName(month);
  notify(
    db,
    wsId,
    membersWithRole(db, wsId, "owner"),
    "payroll",
    `${out.length} ${were} left out of pay for ${label} (${names}), because ${wallets} set up yet. Once ${ready}, prepare ${label} again on Payroll: only they will be in it.`,
    "/payroll",
  );
}

/** SQL: a run that was being paid, but by nobody now, nor since the two moments that are its parameters: for the owner's browser, and for this server. */
const CUT_OFF =
  "status = 'in_progress' AND NOT EXISTS (SELECT 1 FROM payroll_items i WHERE i.run_id = payroll_runs.id AND (i.status = 'paying' OR i.paying_since > CASE i.paying_by WHEN 'owner' THEN ? ELSE ? END))";

/**
 * A server stops a job that takes too long, which leaves a run half paid. Carry on with it: from the same place the
 * money came from, on the same day, while there are people nobody has tried to pay. Otherwise the owner is told who is left.
 * Nobody can be paid twice: each payslip is claimed before it is paid, the payment that was cut off is looked up
 * first, and a job that was given up on can't send any more.
 */
async function carryOnCutOffRuns(db: DB): Promise<void> {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const quiet = [ago(OWNER_GAVE_UP_MS), ago(STALE_PAYMENT_MS)] as const;
  const runs = db.prepare(`SELECT id, workspace_id, method FROM payroll_runs WHERE ${CUT_OFF} ORDER BY random() LIMIT 20`).all(...quiet) as { id: string; workspace_id: string; method: string | null }[];
  for (const r of runs) {
    try {
      // Taking it out of 'in_progress' claims it, so it is carried on with, or told, by one round only.
      if (!db.prepare(`UPDATE payroll_runs SET status = 'partial', due_at = NULL WHERE id = ? AND ${CUT_OFF}`).run(r.id, ...quiet).changes) continue;
      refreshRunStatus(db, r.id);
      const items = db
        .prepare("SELECT i.id, i.status, i.error, i.paying_since, s.status AS approval FROM payroll_items i LEFT JOIN sealed_payslips s ON s.item_id = i.id WHERE i.run_id = ?")
        .all(r.id) as { id: string; status: string; error: string | null; paying_since: string | null; approval: string | null }[];
      // Once the owner has approved a run on chain, only the contract pays it: nothing is taken from the allowance.
      const approvedOnly = items.some((i) => i.approval === "approved");
      const untried = items.some((i) => i.status === "pending" && (!approvedOnly || i.approval === "approved"));
      const today = items.some((i) => i.paying_since && i.paying_since > ago(86_400_000));
      if (r.method === "operator" && untried && today) await executeRunWithOperator(db, r.workspace_id, r.id, "payroll-scheduler", approvedOnly);
      else {
        const failed = new Set(items.filter((i) => i.status === "failed" && !OWNERS_DOING.includes(i.error)).map((i) => i.id));
        tellUnpaid(db, r.workspace_id, r.id, { why: "it was cut off before everyone was paid", link: "/payroll" }, failed);
      }
    } catch (e) {
      console.error("[payroll]", e); // this run must not hold up the others, or a payday
    }
  }
}

const couldNotStart = (db: DB, wsId: string, e: unknown) =>
  notify(db, wsId, membersWithRole(db, wsId, "owner"), "payroll", `Scheduled payroll could not start: ${errMsg(e)}`, "/payroll");

/**
 * This month's regular runs with people still to be paid, oldest first; someone who has left isn't one of them, and the
 * owner is told about somebody leaving. `signed`: the owner approved it on chain, so only the contract pays it.
 *
 * A run with somebody who has another payslip for the month is left to a person, and said so: runs made before one
 * regular payslip a month was the rule (24 December 2026) can hold the same people twice.
 */
function unpaidRuns(db: DB, wsId: string, month: string): { id: string; signed: boolean }[] {
  const rows = db
    .prepare(
      `SELECT r.id, i.employee_id, s.status AS approval FROM payroll_runs r JOIN payroll_items i ON i.run_id = r.id LEFT JOIN sealed_payslips s ON s.item_id = i.id
       WHERE r.workspace_id = ? AND COALESCE(r.period, substr(r.created_at, 1, 7)) = ? AND COALESCE(r.kind, 'regular') = 'regular' AND i.status IN ('pending','failed')
       ORDER BY r.created_at, r.rowid`,
    )
    .all(wsId, month) as { id: string; employee_id: string; approval: string | null }[];
  const names = (employees: string[]) =>
    nameList([...new Set(employees)].map((id) => nameOf(db, wsId, (db.prepare("SELECT user_id FROM employees WHERE id = ?").get(id) as { user_id: string }).user_id)));
  const tell = (text: string) => notify(db, wsId, membersWithRole(db, wsId, "owner"), "payroll", text, "/payroll");
  const taken = new Set(
    (
      db
        .prepare(
          `SELECT i.employee_id FROM payroll_runs r JOIN payroll_items i ON i.run_id = r.id
           WHERE r.workspace_id = ? AND COALESCE(r.period, substr(r.created_at, 1, 7)) = ? AND COALESCE(r.kind, 'regular') = 'regular' AND i.status IN ('paying','paid')`,
        )
        .all(wsId, month) as { employee_id: string }[]
    ).map((r) => r.employee_id),
  );
  const waiting = rows.filter((r) => onPayroll(db, r.employee_id));
  const runs: { id: string; signed: boolean }[] = [];
  const twice: string[] = [];
  for (const id of new Set(waiting.map((r) => r.id))) {
    const people = waiting.filter((r) => r.id === id).map((r) => r.employee_id);
    const again = people.filter((e) => taken.has(e));
    for (const e of people) taken.add(e);
    if (again.length) twice.push(...again);
    else runs.push({ id, signed: rows.some((r) => r.id === id && r.approval === "approved") });
  }
  if (twice.length) tell(`A pay run for ${monthName(month)} wasn't paid: ${names(twice)} already had another payslip for that month. Pay it or close it on Payroll.`);
  const leaving = rows.filter((r) => !onPayroll(db, r.employee_id) && payableByHand(db, r.employee_id)).map((r) => r.employee_id);
  if (leaving.length) tell(`Final pay for ${names(leaving)} is still waiting. It isn't paid automatically: pay it on Payroll.`);
  return runs;
}

/** Pay a payday's runs from the money set aside or, once approved on chain, from the contract. What needs the owner first is said once. */
async function payDueRuns(db: DB, wsId: string, month: string, runs: { id: string; signed: boolean }[]): Promise<void> {
  const setAside = !payrollAccount(db, wsId) || (await operatorCanPay(db, wsId));
  // Meanwhile a run may have been closed, or paid.
  const waiting = runs.filter((r) => db.prepare("SELECT 1 FROM payroll_items WHERE run_id = ? AND status IN ('pending','failed')").get(r.id));
  const mayPay = (r: { id: string; signed: boolean }) => !needsOwner(db, wsId, r.id) && (r.signed || setAside);
  const [pay, ask] = [waiting.filter(mayPay), waiting.filter((r) => !mayPay(r))];
  if (ask.length) notify(db, wsId, membersWithRole(db, wsId, "owner"), "payroll", `Pay for ${monthName(month)} is ready. Approve it and everyone is paid.`, "/payroll");
  for (const r of ask) paydayIsDone(db, r.id);
  for (const r of pay) {
    await executeRunWithOperator(db, wsId, r.id, "payroll-scheduler", r.signed);
    paydayIsDone(db, r.id);
  }
}

/** SQL: a payday took this run on before the moment that is both parameters, never got to it, and pays nobody else in the company now. */
const PAYDAY_CUT_OFF = `due_at <= ? AND status != 'in_progress' AND NOT EXISTS (
  SELECT 1 FROM payroll_items i JOIN payroll_runs o ON o.id = i.run_id WHERE o.workspace_id = payroll_runs.workspace_id AND (i.status = 'paying' OR i.paying_since > ?))`;

/**
 * A payday stopped before it claimed the first payslip of a run leaves nothing 'paying' and has moved its date on
 * already. Its own run is paid now, once more: if that is cut off too, the owner is told. So are they about a run
 * somebody had prepared by hand: only the payday itself, or a person, pays that one. A run a person has started since is
 * theirs (paydayIsDone). Two rounds, or a round and a person, can't pay anyone twice: each payslip is claimed before it is paid.
 */
async function carryOnCutOffPaydays(db: DB): Promise<void> {
  const quiet = new Date(Date.now() - STALE_PAYMENT_MS).toISOString();
  const runs = db
    .prepare(
      `SELECT id, workspace_id, created_at, due_at, COALESCE(period, substr(created_at, 1, 7)) AS month,
         (SELECT payroll_auto FROM workspaces w WHERE w.id = payroll_runs.workspace_id) AS auto,
         EXISTS (SELECT 1 FROM payroll_items i JOIN sealed_payslips s ON s.item_id = i.id WHERE i.run_id = payroll_runs.id AND s.status = 'approved') AS signed
       FROM payroll_runs WHERE ${PAYDAY_CUT_OFF} ORDER BY created_at LIMIT 20`,
    )
    .all(quiet, quiet) as { id: string; workspace_id: string; created_at: string; due_at: string; month: string; auto: number; signed: number }[];
  for (const r of runs) {
    try {
      // Taking it on anew claims it for this round. The run is then older than its due_at, like one prepared by hand.
      if (!db.prepare(`UPDATE payroll_runs SET due_at = ? WHERE id = ? AND due_at = ? AND ${PAYDAY_CUT_OFF}`).run(now(), r.id, r.due_at, quiet, quiet).changes) continue;
      if (r.created_at >= r.due_at && r.auto) await payDueRuns(db, r.workspace_id, r.month, [{ id: r.id, signed: !!r.signed }]);
      else {
        tellUnpaid(db, r.workspace_id, r.id, { why: "it was cut off before everyone was paid", link: "/payroll" }, new Set());
        paydayIsDone(db, r.id);
      }
    } catch (e) {
      console.error("[payroll]", e); // as below
    }
  }
}

/** Workspaces whose payroll is due get one run, however late it is; with auto on, the operator pays it. */
export async function payrollTick(db: DB): Promise<void> {
  await carryOnCutOffPaydays(db);
  await carryOnCutOffRuns(db);
  {
    let broken: unknown = null;
    const due = db
      .prepare("SELECT id, owner_user_id, next_payroll_at, payday_day, payday_zone, payroll_auto FROM workspaces WHERE next_payroll_at IS NOT NULL AND next_payroll_at <= ?")
      .all(now()) as { id: string; owner_user_id: string; next_payroll_at: string; payday_day: number | null; payday_zone: string | null; payroll_auto: number }[];
    for (const w of due) {
      const zone = zoneOf(w.payday_zone);
      const date = dateIn(w.next_payroll_at, zone);
      // Moving the date claims this payday: while one round is still paying, the next one must not start it again.
      const next = nextPayday(w.next_payroll_at, w.payday_day ?? Number(date.slice(8)), Date.now(), zone);
      const month = date.slice(0, 7);
      const period: Period = { month, kind: "regular" };
      // All or nothing: were this server stopped with the date moved and nothing else done, nobody would be paid or told.
      const start = () =>
        tx(db, () => {
          const at = now();
          if (!db.prepare("UPDATE workspaces SET next_payroll_at = ? WHERE id = ? AND next_payroll_at = ?").run(next, w.id, w.next_payroll_at).changes) return null;
          // What was prepared for this month before payday is paid too. Everybody paid already: nothing to do or to say.
          const runs = unpaidRuns(db, w.id, month);
          let slips: NewPayslip[] = [];
          try {
            slips = newPayslips(db, w.id, period);
          } catch (e) {
            if (!(e instanceof NobodyNew)) couldNotStart(db, w.id, e); // the others still get their pay
          }
          if (slips.length) runs.push({ id: insertRun(db, w.id, slips, monthName(month), period, w.owner_user_id, "payroll-scheduler"), signed: false });
          if (w.payroll_auto) for (const r of runs) db.prepare("UPDATE payroll_runs SET due_at = ? WHERE id = ?").run(at, r.id);
          else if (runs.length) notify(db, w.id, membersWithRole(db, w.id, "owner", "manager"), "payroll", "A scheduled payroll run is ready to pay", "/payroll");
          return runs;
        });
      let runs: ReturnType<typeof start>;
      try {
        runs = start();
      } catch (e) {
        broken ??= e; // nothing was kept of it, so the next round starts this payday again
        continue;
      }
      if (!runs) continue;
      try {
        tellLeftOut(db, w.id, month);
        if (runs.length && w.payroll_auto) await payDueRuns(db, w.id, month, runs);
      } catch (e) {
        couldNotStart(db, w.id, e);
        for (const r of runs) paydayIsDone(db, r.id);
      }
    }
    if (broken) throw broken;
  }
}

/** Longer than any payment takes, and than any function on Vercel may run (maxDuration 800 s): a row still 'paying' after this is abandoned. */
export const STALE_PAYMENT_MS = 20 * 60_000;

/** Every minute, in the long-running Node server. (On Vercel a cron does the same.) */
export function startPayrollScheduler(db: DB, everyMs = 60_000): () => void {
  const h = setInterval(() => {
    const round = async () => {
      recoverInterruptedPayments(db, STALE_PAYMENT_MS);
      // One after the other: a payment that landed must be recorded before the owner is told who isn't paid. If the first fails, payday still comes.
      const r = [...(await Promise.allSettled([settleLostPayments(db)])), ...(await Promise.allSettled([payrollTick(db)]))];
      r.push(...(await Promise.allSettled([payWaitingClaims(db)]))); // last, so claims never hold up a payday
      for (const x of r) if (x.status === "rejected") console.error("[scheduler]", x.reason);
      return r.filter((x) => x.status === "rejected").length;
    };
    void recordJob(db, "payroll", round, (failed) => failed).catch((e) => console.error("[scheduler]", e));
  }, everyMs);
  return () => clearInterval(h);
}

/**
 * Items left 'paying' by a crash may or may not have landed. Mark them failed; nothing is sent from here. Paying them
 * again, by hand or when payrollTick or payWaitingClaims carries on, looks up the transaction noted before it was sent
 * (sent-payments.ts), so it can't pay twice.
 * The Node server runs this at start-up, when nothing else can be paying. On Vercel other instances may be
 * mid-payment, so the cron passes `olderThanMs` and only rows claimed longer ago than any function can run are touched.
 * What the owner was paying from their browser, a payslip or a claim, frees up after 5 minutes (they closed the tab): the
 * late tab, if there is one, is refused before it can send, and what it did send is found like any other payment.
 */
const OWNER_GAVE_UP_MS = 5 * 60_000;
export function recoverInterruptedPayments(db: DB, olderThanMs = 0): void {
  const before = (ms: number) => new Date(Date.now() - ms).toISOString();
  const cutoff = before(olderThanMs);
  const ownerCutoff = before(Math.min(olderThanMs, OWNER_GAVE_UP_MS));
  const r = db
    .prepare("UPDATE payroll_items SET status = 'failed', error = 'The payment was interrupted. Paying again first checks whether it went through.' WHERE status = 'paying' AND tx_hash IS NULL AND (paying_since IS NULL OR paying_since <= CASE paying_by WHEN 'owner' THEN ? ELSE ? END)")
    .run(ownerCutoff, cutoff);
  const claims = recoverInterruptedClaims(db, cutoff, ownerCutoff);
  if (r.changes || claims) console.warn(`[recover] ${r.changes} payroll items and ${claims} expenses marked for review`);
}
