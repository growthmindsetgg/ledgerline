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
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { parseAmount } from "@ledgerline/core";
import { appendAudit } from "../audit.ts";
import { actorOf, requireMember, requireUser, type AppEnv } from "../auth.ts";
import { withLock } from "../chain.ts";
import { checkApprovedWallet } from "../approvals.ts";
import { decAmount, encAmount, of } from "../crypto.ts";
import { now, tx, type DB } from "../db.ts";
import { recordJob } from "../jobs.ts";
import { approvedName, background, body, errMsg, membersWithRole, newId, notify, operatorPaymentError } from "../util.ts";
import { checkOwnerPayment, landedAttempt, noteSent, sentTx } from "../sent-payments.ts";
import { getWorkspace, operatorWallet, ownerAddress, type WorkspaceRow } from "../workspace-service.ts";
import { OFFER_MS, paySealed, payrollAccount, sealedPaid, sealedPayslip, type SealedPayslipRow } from "../sealed-service.ts";
import { payWaitingClaims, recordIfLanded } from "./expenses.ts";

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
  if (c.get("member").role === "manager") notify(c.get("db"), c.req.param("ws")!, membersWithRole(c.get("db"), c.req.param("ws")!, "owner"), "payroll", `${c.get("user").display_name} ${text}`, link);
}
const nameOf = (db: DB, wsId: string, userId: string) => (db.prepare(`SELECT ${approvedName("?")} AS name FROM users u WHERE u.id = ?`).get(wsId, userId) as { name: string }).name;

payrollRoutes.post("/workspaces/:ws/employees", requireUser, requireMember("owner", "manager"), async (c) => {
  const db = c.get("db");
  const b = await body(c, z.object({ userId: z.string(), title, salary: amount, payFrequency }));
  const member = db
    .prepare("SELECT m.role, m.workspace_id, m.user_id, u.stellar_address FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'active'")
    .get(c.req.param("ws"), b.userId) as { role: string; workspace_id: string; user_id: string; stellar_address: string } | undefined;
  if (!member) throw new HTTPException(404, { message: "not an active member of this workspace" });
  payIsTheirsToSet(c, member.role);
  const salary = parseAmount(b.salary);
  if (salary <= 0n) throw new HTTPException(400, { message: "salary must be positive" });
  const id = newId("emp");
  try {
    db.prepare("INSERT INTO employees (id, workspace_id, user_id, title, salary_enc, pay_frequency, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id,
      c.req.param("ws"),
      b.userId,
      b.title,
      encAmount(salary, of.salary(member)),
      b.payFrequency,
      now(),
    );
  } catch {
    throw new HTTPException(409, { message: "this member already has an employee record" });
  }
  // Audit records that compensation changed, never the amount.
  appendAudit(db, c.req.param("ws"), actorOf(c), "employee.created", id, { userId: b.userId, title: b.title, payFrequency: b.payFrequency });
  tellOwner(c, `set pay for ${nameOf(db, c.req.param("ws"), b.userId)}`, "/people");
  return c.json({ id });
});

payrollRoutes.patch("/workspaces/:ws/employees/:id", requireUser, requireMember("owner", "manager"), async (c) => {
  const db = c.get("db");
  const b = await body(c, z.object({ title: title.optional(), salary: amount.optional(), active: z.boolean().optional() }));
  const row = db
    .prepare(
      `SELECT e.id, e.workspace_id, e.user_id, u.stellar_address, mb.role, mb.status AS member_status FROM employees e JOIN users u ON u.id = e.user_id
       JOIN memberships mb ON mb.workspace_id = e.workspace_id AND mb.user_id = e.user_id WHERE e.id = ? AND e.workspace_id = ?`,
    )
    .get(c.req.param("id"), c.req.param("ws")) as { id: string; workspace_id: string; user_id: string; stellar_address: string; role: string; member_status: string } | undefined;
  if (!row) throw new HTTPException(404, { message: "employee not found" });
  // Offboarded people stay off payroll: their account may already be off the allowlist.
  if (row.member_status !== "active") throw new HTTPException(409, { message: "this person was offboarded; their pay record is closed" });
  payIsTheirsToSet(c, row.role);
  if (b.salary && parseAmount(b.salary) <= 0n) throw new HTTPException(400, { message: "salary must be positive" });
  if (b.title) db.prepare("UPDATE employees SET title = ? WHERE id = ?").run(b.title, c.req.param("id"));
  if (b.salary) db.prepare("UPDATE employees SET salary_enc = ? WHERE id = ?").run(encAmount(parseAmount(b.salary), of.salary(row)), c.req.param("id"));
  if (b.active !== undefined) db.prepare("UPDATE employees SET active = ? WHERE id = ?").run(b.active ? 1 : 0, c.req.param("id"));
  appendAudit(db, c.req.param("ws"), actorOf(c), "employee.updated", c.req.param("id"), {
    fields: Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined),
  });
  if (b.salary || b.active !== undefined) tellOwner(c, `changed pay for ${nameOf(db, c.req.param("ws"), row.user_id)}`, "/people");
  return c.json({ ok: true });
});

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
  display_name?: string;
}

/** The month a run pays, and whether it is that month's pay or something on top of it. */
interface Period {
  month: string; // YYYY-MM
  kind: "regular" | "bonus";
}
const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleString("en", { month: "long", year: "numeric", timeZone: "UTC" });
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
function createRun(db: DB, wsId: string, periodLabel: string, { month, kind }: Period, actorUserId: string, actor: string): string {
  const everyone = db
    .prepare(
      `SELECT e.id, e.workspace_id, e.user_id, e.salary_enc, u.stellar_address, ${approvedName("e.workspace_id")} AS name FROM employees e
       JOIN users u ON u.id = e.user_id
       JOIN memberships m ON m.workspace_id = e.workspace_id AND m.user_id = e.user_id
       WHERE e.workspace_id = ? AND e.active = 1 AND m.status = 'active' AND m.onchain_status = 'registered'`,
    )
    .all(wsId) as { id: string; workspace_id: string; user_id: string; salary_enc: string; stellar_address: string; name: string }[];
  if (!everyone.length) throw new HTTPException(400, { message: "no active employees registered on the workspace token yet" });
  const id = newId("run");
  tx(db, () => {
    const done = kind === "regular" ? hasPayslip(db, wsId, month) : new Set<string>();
    const emps = everyone.filter((e) => !done.has(e.id));
    if (!emps.length) throw new HTTPException(409, { message: `Everyone already has a payslip for ${monthName(month)}. Pay or close that run, or prepare a bonus run to pay people again.` });
    db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, period, kind, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)").run(
      id,
      wsId,
      periodLabel,
      month,
      kind,
      actorUserId,
      now(),
    );
    const stmt = db.prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, status) VALUES (?, ?, ?, ?, ?, 'pending')");
    for (const e of emps) {
      try {
        checkApprovedWallet(db, wsId, e.user_id, e.stellar_address);
      } catch {
        throw new HTTPException(409, { message: `${e.name}'s wallet isn't the one the owner approved, so nobody was put on a pay run. Check it on Team.` });
      }
      const slip = { id: newId("pi"), employee_id: e.id, recipient_address: e.stellar_address };
      stmt.run(slip.id, id, e.id, e.stellar_address, encAmount(decAmount(e.salary_enc, of.salary(e)), of.payslip(slip)));
    }
    appendAudit(db, wsId, actor, "payroll.run_created", id, { periodLabel, period: month, kind, items: emps.length });
  });
  return id;
}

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
    .all(runId) as unknown as ItemRow[];
  const view = items.map(({ amount_enc, ...i }) => ({ ...i, amount: decAmount(amount_enc, of.payslip(i)).toString() }));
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

payrollRoutes.post("/workspaces/:ws/payroll/runs", requireUser, requireMember("owner", "manager"), async (c) => {
  const b = await body(
    c,
    z.object({
      periodLabel: z.string().trim().min(1).max(40),
      period: z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/, "a month like 2027-01").optional(),
      kind: z.enum(["regular", "bonus"]).default("regular"),
    }),
  );
  const month = b.period ?? now().slice(0, 7);
  if (c.get("member").role === "manager" && (b.kind !== "regular" || month !== monthAhead(0))) throw new HTTPException(403, { message: MANAGERS_RUN });
  if (month > monthAhead(12)) throw new HTTPException(400, { message: "Choose a month within the next year." });
  const id = createRun(c.get("db"), c.req.param("ws"), b.periodLabel, { month, kind: b.kind }, c.get("user").id, actorOf(c));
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
    if (db.prepare(`SELECT 1 FROM payroll_items WHERE run_id = ? AND status != 'paid' AND ${BEING_SIGNED}`).get(runId, offeredSince())) throw new HTTPException(409, { message: SIGNING });
    db.prepare("DELETE FROM sealed_payslips WHERE item_id IN (SELECT id FROM payroll_items WHERE run_id = ? AND status IN ('pending','failed') AND sent_json IS NULL)").run(runId);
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
const LEFT_PAYROLL = "no longer on payroll, so not paid";
/** The payslip's wallet must still be the one the owner approved for that person. Its amount opens only for that wallet too. */
export function checkPayslip(db: DB, wsId: string, item: ItemRow): bigint {
  const { user_id } = db.prepare("SELECT user_id FROM employees WHERE id = ?").get(item.employee_id) as { user_id: string };
  checkApprovedWallet(db, wsId, user_id, item.recipient_address);
  return decAmount(item.amount_enc, of.payslip(item));
}

const SIGNING = "the owner is approving this pay run right now; try again in 10 minutes";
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
  // An earlier attempt may have paid it already, with the answer lost: then this is the record, not a second payment.
  const own = db
    .prepare("SELECT i.* FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE i.id = ? AND i.run_id = ? AND r.workspace_id = ? AND i.status IN ('pending','failed')")
    .get(c.req.param("item"), c.req.param("run"), c.req.param("ws")) as ItemRow | undefined;
  if (own && (await settleItem(db, c.req.param("ws"), own, actorOf(c)))) {
    throw new HTTPException(409, { message: "an earlier payment to this person did go through; it is marked paid now" });
  }
  if (own && !onPayroll(db, own.employee_id)) throw new HTTPException(409, { message: LEFT_PAYROLL });
  if (own) checkPayslip(db, c.req.param("ws"), own);
  if (own) {
    const approval = await chainApproval(db, c.req.param("ws"), own).catch((e: unknown) => {
      throw new HTTPException(409, { message: errMsg(e) });
    });
    if (approval) throw new HTTPException(409, { message: "this payslip is approved on chain and paid from there; paying it from the treasury too would pay it twice" });
  }
  const r = db
    .prepare(`UPDATE payroll_items SET status = 'paying', paying_since = ?, error = NULL WHERE id = ? AND run_id = ? AND status IN ('pending','failed') AND NOT ${BEING_SIGNED}`)
    .run(now(), own?.id ?? "", c.req.param("run"), offeredSince());
  if (r.changes === 0) throw new HTTPException(409, { message: "item is already paid or being paid" });
  db.prepare("UPDATE payroll_runs SET method = 'owner_signed' WHERE id = ?").run(c.req.param("run"));
  refreshRunStatus(db, c.req.param("run"));
  return c.json({ ok: true });
});

/** Owner-signed path, between signing and sending: the transaction, so it can be looked up if the browser never comes back. */
payrollRoutes.post("/workspaces/:ws/payroll/runs/:run/items/:item/sent", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const sent = await body(c, sentTx);
  const item = db
    .prepare("SELECT i.id FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE i.id = ? AND i.run_id = ? AND r.workspace_id = ? AND r.method = 'owner_signed' AND i.status = 'paying'")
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
  const held = !!b.tx && db.prepare("UPDATE payroll_items SET status = 'paying', paying_since = ? WHERE id = ? AND status = 'failed'").run(now(), item.id).changes > 0;
  if (item.status !== "paying" && !held) throw new HTTPException(409, { message: `item is ${item.status}` });
  if (b.tx) {
    try {
      await checkOwnerPayment(db, ws.id, b.tx, "payroll_items", item.id);
    } catch (e) {
      if (held) db.prepare("UPDATE payroll_items SET status = 'failed' WHERE id = ? AND status = 'paying'").run(item.id);
      throw e;
    }
    db.prepare("UPDATE payroll_items SET status = 'paid', tx_hash = ?, error = NULL WHERE id = ?").run(b.tx, item.id);
    appendAudit(db, ws.id, actorOf(c), "payroll.item_paid", item.id, { run: item.run_id, to: item.recipient_address, tx: b.tx, method: "owner_signed" });
    notifyPaid(db, ws.id, item);
  } else {
    // The owner's browser says how much the company has left; managers and auditors read this.
    const error = /(private|confidential) balance/i.test(b.error ?? "") ? "the company's private balance doesn't cover this payment" : b.error;
    db.prepare("UPDATE payroll_items SET status = 'failed', error = ? WHERE id = ?").run(error ?? "failed in browser", item.id);
    appendAudit(db, ws.id, actorOf(c), "payroll.item_failed", item.id, { run: item.run_id, error: error ?? null });
  }
  return c.json({ status: refreshRunStatus(db, item.run_id) });
});

payrollRoutes.post("/workspaces/:ws/payroll/runs/:run/execute-operator", requireUser, requireMember("owner", "manager"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  if (ws.operators_status !== "ready") throw new HTTPException(409, { message: `payroll operator not ready (${ws.operators_status})` });
  const run = runView(db, c.req.param("run")); // 404s if missing
  if (c.get("member").role === "manager" && needsOwner(db, ws.id, c.req.param("run"))) throw new HTTPException(403, { message: "The owner has to pay this run: it is extra pay, or for another month." });
  tellOwner(c, `started payroll "${String((run as { period_label?: unknown }).period_label)}"`, "/payroll");
  background(executeRunWithOperator(db, ws.id, c.req.param("run"), actorOf(c)));
  return c.json({ started: true }, 202);
});

/**
 * Pay every unpaid item: the ones the owner approved on chain through the contract, the others from the payroll
 * operator's on-chain allowance (left alone with `approvedOnly`). Stops at the first allowance shortfall.
 */
export async function executeRunWithOperator(db: DB, wsId: string, runId: string, actor: string, approvedOnly = false): Promise<void> {
  const ws = getWorkspace(db, wsId);
  const operator = await operatorWallet(ws, "payroll", db);
  const owner = ownerAddress(db, ws);
  db.prepare("UPDATE payroll_runs SET method = 'operator' WHERE id = ?").run(runId);
  const items = db
    .prepare(
      `SELECT i.* FROM payroll_items i LEFT JOIN sealed_payslips s ON s.item_id = i.id
       WHERE i.run_id = ? AND i.status IN ('pending','failed') AND (? = 0 OR s.status = 'approved')`,
    )
    .all(runId, approvedOnly ? 1 : 0) as unknown as ItemRow[];
  await withLock(operator.address, async () => {
    for (const item of items) {
      const claimed = db.prepare("UPDATE payroll_items SET status = 'paying', paying_since = ?, error = NULL WHERE id = ? AND status IN ('pending','failed')").run(now(), item.id);
      if (claimed.changes === 0) continue;
      refreshRunStatus(db, runId);
      let approved = false;
      try {
        const landed = await landedAttempt(db, wsId, "payroll_items", item.id);
        const approval = landed ? null : await chainApproval(db, wsId, item);
        approved = !!approval;
        if (!landed && !approval?.paid && !onPayroll(db, item.employee_id)) throw new Error(LEFT_PAYROLL);
        if (approval) {
          const hash = approval.paid ? approval.tx : await paySealed(db, ws, approval.slip, item.recipient_address, checkPayslip(db, wsId, item));
          itemPaid(db, wsId, item, hash, actor, { method: "approved" });
          continue;
        }
        if (approvedOnly) throw new Error("the owner cancelled this payslip");
        const hash =
          landed?.hash ?? (await operator.payFromAllowance(owner, item.recipient_address, checkPayslip(db, wsId, item), noteSent(db, "payroll_items", item.id)));
        itemPaid(db, wsId, item, hash, actor, { method: "operator", operator: operator.address });
      } catch (e) {
        const { msg, stop } = operatorPaymentError(e, approved ? "sealed claims" : "payroll");
        db.prepare("UPDATE payroll_items SET status = 'failed', error = ? WHERE id = ?").run(msg, item.id);
        appendAudit(db, wsId, actor, "payroll.item_failed", item.id, { run: runId, error: msg, method: approved ? "approved" : "operator" });
        if (stop) {
          notify(db, wsId, membersWithRole(db, wsId, "owner"), "payroll", `Payroll stopped: ${msg}`, "/treasury");
          break;
        }
      }
    }
  });
  refreshRunStatus(db, runId);
}

function itemPaid(db: DB, wsId: string, item: ItemRow, hash: string | null, actor: string, how: Record<string, unknown>) {
  db.prepare("UPDATE payroll_items SET status = 'paid', tx_hash = ?, error = NULL WHERE id = ?").run(hash, item.id);
  appendAudit(db, wsId, actor, "payroll.item_paid", item.id, { run: item.run_id, to: item.recipient_address, tx: hash, ...how });
  notifyPaid(db, wsId, item);
}

/** An unpaid payslip whose last payment did land: mark it paid with that transaction. True if it was. */
export async function settleItem(db: DB, wsId: string, item: ItemRow, actor: string): Promise<boolean> {
  const landed = await landedAttempt(db, wsId, "payroll_items", item.id);
  if (!landed) return false;
  itemPaid(db, wsId, item, landed.hash, actor, { method: landed.by === "owner" ? "owner_signed" : "operator", found: "after a lost answer" });
  refreshRunStatus(db, item.run_id);
  return true;
}

/**
 * Every minute: look up payments whose answer never came back. One that landed is recorded, one that can no
 * longer land becomes payable again, without anyone having to press Retry.
 */
export async function settleLostPayments(db: DB): Promise<void> {
  const claims = db.prepare("SELECT id, workspace_id FROM expenses WHERE sent_json IS NOT NULL AND status IN ('approved','failed') LIMIT 50").all() as { id: string; workspace_id: string }[];
  const items = db
    .prepare("SELECT i.*, r.workspace_id FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE i.sent_json IS NOT NULL AND i.status = 'failed' LIMIT 50")
    .all() as unknown as (ItemRow & { workspace_id: string })[];
  // Still waiting, or the network didn't answer: the next round asks again.
  for (const e of claims) await recordIfLanded(db, e.workspace_id, e.id, "payment-check").catch(() => {});
  for (const i of items) await settleItem(db, i.workspace_id, i, "payment-check").catch(() => {});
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
      `SELECT pi.id, pi.employee_id, pi.recipient_address, pi.amount_enc, pi.status, pi.tx_hash, r.period_label, r.created_at FROM payroll_items pi
       JOIN payroll_runs r ON r.id = pi.run_id JOIN employees e ON e.id = pi.employee_id
       WHERE r.workspace_id = ? AND e.user_id = ? AND r.status != 'draft' ORDER BY r.created_at DESC`,
    )
    .all(c.req.param("ws"), c.get("user").id) as ({ amount_enc: string; id: string; employee_id: string; recipient_address: string } & Record<string, unknown>)[];
  return c.json(rows.map(({ amount_enc, employee_id, recipient_address, ...r }) => ({ ...r, amount: decAmount(amount_enc, of.payslip({ ...r, employee_id, recipient_address })).toString() })));
});

// ----- schedule ----------------------------------------------------------------

payrollRoutes.put("/workspaces/:ws/payroll/schedule", requireUser, requireMember("owner"), async (c) => {
  const b = await body(c, z.object({ nextPayrollAt: z.string().datetime().nullable(), auto: z.boolean() }));
  // A past payday would be due at once. An old form saved again after payday would pay everyone twice.
  if (b.nextPayrollAt && Date.parse(b.nextPayrollAt) <= Date.now()) throw new HTTPException(400, { message: "Choose a payday in the future." });
  if (b.nextPayrollAt && Date.parse(b.nextPayrollAt) > Date.now() + 366 * 86_400_000) throw new HTTPException(400, { message: "Choose a payday within the next year." });
  const day = b.nextPayrollAt ? new Date(b.nextPayrollAt).getUTCDate() : null;
  c.get("db").prepare("UPDATE workspaces SET next_payroll_at = ?, payday_day = ?, payroll_auto = ? WHERE id = ?").run(b.nextPayrollAt, day, b.auto ? 1 : 0, c.req.param("ws"));
  appendAudit(c.get("db"), c.req.param("ws"), actorOf(c), "payroll.schedule_set", c.req.param("ws"), b);
  return c.json({ ok: true });
});

/** The first payday after `after`: the same day each month, or the month's last day when it is shorter. */
export function nextPayday(from: string, day: number, after = Date.now()): string {
  const d = new Date(from);
  for (let month = d.getUTCMonth() + 1; ; month++) {
    const last = new Date(Date.UTC(d.getUTCFullYear(), month + 1, 0)).getUTCDate();
    const at = Date.UTC(d.getUTCFullYear(), month, Math.min(day, last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
    if (at > after) return new Date(at).toISOString();
  }
}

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

/** Workspaces whose payroll is due get one run, however late it is; with auto on, the operator pays it. */
export async function payrollTick(db: DB): Promise<void> {
  {
    const due = db
      .prepare("SELECT id, owner_user_id, next_payroll_at, payday_day, payroll_auto FROM workspaces WHERE next_payroll_at IS NOT NULL AND next_payroll_at <= ?")
      .all(now()) as { id: string; owner_user_id: string; next_payroll_at: string; payday_day: number | null; payroll_auto: number }[];
    for (const w of due) {
      // Moving the date claims this payday: while one round is still paying, the next one must not start it again.
      const next = nextPayday(w.next_payroll_at, w.payday_day ?? new Date(w.next_payroll_at).getUTCDate());
      const mine = db.prepare("UPDATE workspaces SET next_payroll_at = ? WHERE id = ? AND next_payroll_at = ?").run(next, w.id, w.next_payroll_at);
      if (!mine.changes) continue;
      try {
        const month = w.next_payroll_at.slice(0, 7);
        const runId = createRun(db, w.id, monthName(month), { month, kind: "regular" }, w.owner_user_id, "payroll-scheduler");
        if (w.payroll_auto && payrollAccount(db, w.id) && !(await operatorCanPay(db, w.id)))
          notify(db, w.id, membersWithRole(db, w.id, "owner"), "payroll", `Pay for ${monthName(month)} is ready. Approve it and everyone is paid.`, "/payroll");
        else if (w.payroll_auto) await executeRunWithOperator(db, w.id, runId, "payroll-scheduler");
        else notify(db, w.id, membersWithRole(db, w.id, "owner", "manager"), "payroll", "A scheduled payroll run is ready to pay", "/payroll");
      } catch (e) {
        notify(db, w.id, membersWithRole(db, w.id, "owner"), "payroll", `Scheduled payroll could not start: ${errMsg(e)}`, "/payroll");
      }
    }
  }
}

/** Longer than any payment takes, and than any function on Vercel may run (maxDuration 800 s): a row still 'paying' after this is abandoned. */
export const STALE_PAYMENT_MS = 20 * 60_000;

/** Every minute, in the long-running Node server. (On Vercel a cron does the same.) */
export function startPayrollScheduler(db: DB, everyMs = 60_000): () => void {
  const h = setInterval(() => {
    const round = async () => {
      recoverInterruptedPayments(db, STALE_PAYMENT_MS);
      const r: PromiseSettledResult<unknown>[] = await Promise.allSettled([settleLostPayments(db), payrollTick(db)]);
      r.push(...(await Promise.allSettled([payWaitingClaims(db)]))); // last, so claims never hold up a payday
      for (const x of r) if (x.status === "rejected") console.error("[scheduler]", x.reason);
      return r.filter((x) => x.status === "rejected").length;
    };
    void recordJob(db, "payroll", round, (failed) => failed).catch((e) => console.error("[scheduler]", e));
  }, everyMs);
  return () => clearInterval(h);
}

/**
 * Items left 'paying' by a crash may or may not have landed. Mark them for review, never auto-retry. A retry looks up
 * the transaction noted before it was sent (sent-payments.ts), so it can't pay twice.
 * The Node server runs this at start-up, when nothing else can be paying. On Vercel other instances may be
 * mid-payment, so the cron passes `olderThanMs` and only rows claimed longer ago than any function can run are touched.
 * A claim the owner was paying from their browser frees up after 5 minutes (they closed the tab): the late tab, if
 * there is one, is refused before it can send.
 */
const OWNER_GAVE_UP_MS = 5 * 60_000;
export function recoverInterruptedPayments(db: DB, olderThanMs = 0): void {
  const before = (ms: number) => new Date(Date.now() - ms).toISOString();
  const cutoff = before(olderThanMs);
  const r = db
    .prepare("UPDATE payroll_items SET status = 'failed', error = 'interrupted; paying again will check the chain first' WHERE status = 'paying' AND tx_hash IS NULL AND (paying_since IS NULL OR paying_since <= ?)")
    .run(cutoff);
  const e = db
    .prepare("UPDATE expenses SET status = 'failed', payment_error = 'payment interrupted; Retry will check the chain first' WHERE status = 'paying' AND (paying_since IS NULL OR paying_since <= CASE paid_via WHEN 'owner' THEN ? ELSE ? END)")
    .run(before(Math.min(olderThanMs, OWNER_GAVE_UP_MS)), cutoff);
  if (r.changes || e.changes) console.warn(`[recover] ${r.changes} payroll items and ${e.changes} expenses marked for review`);
}
