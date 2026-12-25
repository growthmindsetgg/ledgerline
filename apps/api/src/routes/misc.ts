/**
 * Subscriptions (tracking), reports, the audit log, and what state each module is in: recurring buys and
 * lending run on testnet, the rest is designed but not built (GET /modules).
 */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { parseAmount, formatAmount, isCalendarDate } from "@ledgerline/core";
import { anchorWorkspace, appendAudit, listAudit, verifyAudit, withoutAmounts } from "../audit.ts";
import { actorOf, requireMember, requireUser, type AppEnv } from "../auth.ts";
import { decAmount, encAmount, of } from "../crypto.ts";
import { now, type DB } from "../db.ts";
import { approvedName, body, newId } from "../util.ts";

export const miscRoutes = new Hono<AppEnv>();

// ----- subscriptions ------------------------------------------------------------

miscRoutes.get("/workspaces/:ws/subscriptions", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const rows = c
    .get("db")
    .prepare(
      `SELECT s.*, ${approvedName("s.workspace_id")} AS owner_name FROM subscriptions s LEFT JOIN users u ON u.id = s.owner_user_id WHERE s.workspace_id = ? ORDER BY s.status, s.next_renewal`,
    )
    .all(c.req.param("ws")) as ({ id: string; amount_enc: string } & Record<string, unknown>)[];
  return c.json(rows.map(({ amount_enc, ...r }) => ({ ...r, amount: decAmount(amount_enc, of.subscription(r)).toString() })));
});

const subSchema = z.object({
  vendor: z.string().trim().min(1, "enter the vendor").max(60),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  cycle: z.enum(["monthly", "yearly"]),
  nextRenewal: z.string().refine(isCalendarDate, "that date doesn't exist"),
  ownerUserId: z.string().nullable().optional(),
});

miscRoutes.post("/workspaces/:ws/subscriptions", requireUser, requireMember("owner", "manager"), async (c) => {
  const b = await body(c, subSchema);
  const id = newId("sub");
  c.get("db")
    .prepare("INSERT INTO subscriptions (id, workspace_id, vendor, amount_enc, cycle, next_renewal, owner_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, c.req.param("ws"), b.vendor, encAmount(parseAmount(b.amount), of.subscription({ id })), b.cycle, b.nextRenewal, b.ownerUserId ?? null, now());
  appendAudit(c.get("db"), c.req.param("ws"), actorOf(c), "subscription.added", id, { vendor: b.vendor, cycle: b.cycle });
  return c.json({ id });
});

miscRoutes.post("/workspaces/:ws/subscriptions/:id/cancel", requireUser, requireMember("owner", "manager"), (c) => {
  const r = c.get("db").prepare("UPDATE subscriptions SET status = 'cancelled' WHERE id = ? AND workspace_id = ?").run(c.req.param("id"), c.req.param("ws"));
  if (!r.changes) throw new HTTPException(404, { message: "subscription not found" });
  appendAudit(c.get("db"), c.req.param("ws"), actorOf(c), "subscription.cancelled", c.req.param("id"));
  return c.json({ ok: true });
});

/** For an entry added by mistake: it leaves the list and the reports. The activity log keeps who removed what. */
miscRoutes.delete("/workspaces/:ws/subscriptions/:id", requireUser, requireMember("owner", "manager"), (c) => {
  const db = c.get("db");
  const [id, ws] = [c.req.param("id"), c.req.param("ws")];
  const sub = db.prepare("SELECT vendor, cycle, next_renewal FROM subscriptions WHERE id = ? AND workspace_id = ?").get(id, ws) as
    | { vendor: string; cycle: string; next_renewal: string }
    | undefined;
  if (!sub || !db.prepare("DELETE FROM subscriptions WHERE id = ? AND workspace_id = ?").run(id, ws).changes) {
    throw new HTTPException(404, { message: "subscription not found" });
  }
  appendAudit(db, ws, actorOf(c), "subscription.removed", id, { vendor: sub.vendor, cycle: sub.cycle, nextRenewal: sub.next_renewal });
  return c.json({ ok: true });
});

// ----- reports ---------------------------------------------------------------------

interface LedgerLine {
  date: string;
  kind: "payroll" | "expense" | "subscription";
  party: string;
  category: string;
  amount: bigint;
  status: string;
  tx: string | null;
  /** Set while a claim is in another currency: its amount isn't dollars, so it belongs in no total. */
  currency: string | null;
}

function ledger(db: DB, wsId: string): LedgerLine[] {
  const pay = db
    .prepare(
      `SELECT r.created_at AS date, ${approvedName("r.workspace_id")} AS party, pi.id, pi.employee_id, pi.recipient_address, pi.amount_enc, pi.status, pi.tx_hash, r.period_label FROM payroll_items pi
       JOIN payroll_runs r ON r.id = pi.run_id JOIN employees e ON e.id = pi.employee_id JOIN users u ON u.id = e.user_id WHERE r.workspace_id = ?`,
    )
    .all(wsId) as { date: string; party: string; id: string; employee_id: string; recipient_address: string; amount_enc: string; status: string; tx_hash: string | null; period_label: string }[];
  const exp = db
    .prepare(
      `SELECT e.expense_date AS date, ${approvedName("e.workspace_id")} AS party, e.id, e.employee_user_id, e.category, e.amount_enc, e.status, e.tx_hash, e.foreign_currency FROM expenses e JOIN users u ON u.id = e.employee_user_id WHERE e.workspace_id = ?`,
    )
    .all(wsId) as { date: string; party: string; id: string; employee_user_id: string; category: string; amount_enc: string; status: string; tx_hash: string | null; foreign_currency: string | null }[];
  const subs = db.prepare("SELECT id, vendor, amount_enc, cycle, next_renewal, status FROM subscriptions WHERE workspace_id = ?").all(wsId) as {
    id: string;
    vendor: string;
    amount_enc: string;
    cycle: string;
    next_renewal: string;
    status: string;
  }[];
  return [
    ...pay.map((p) => ({ date: p.date.slice(0, 10), kind: "payroll" as const, party: p.party, category: p.period_label, amount: decAmount(p.amount_enc, of.payslip(p)), status: p.status, tx: p.tx_hash, currency: null })),
    ...exp.map((e) => ({ date: e.date, kind: "expense" as const, party: e.party, category: e.category, amount: decAmount(e.amount_enc, of.claim(e)), status: e.status, tx: e.tx_hash, currency: e.foreign_currency })),
    ...subs.map((s) => ({ date: s.next_renewal, kind: "subscription" as const, party: s.vendor, category: s.cycle, amount: decAmount(s.amount_enc, of.subscription(s)), status: s.status, tx: null, currency: null })),
  ].sort((a, b) => b.date.localeCompare(a.date));
}

miscRoutes.get("/workspaces/:ws/reports/summary", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const db = c.get("db");
  const month = c.req.query("month") ?? now().slice(0, 7);
  const lines = ledger(db, c.req.param("ws"));
  const inMonth = lines.filter((l) => l.date.startsWith(month));
  const sum = (ls: LedgerLine[]) => ls.reduce((s, l) => s + l.amount, 0n).toString();
  const paidPayroll = inMonth.filter((l) => l.kind === "payroll" && l.status === "paid");
  const exp = inMonth.filter((l) => l.kind === "expense");
  const waiting = exp.filter((e) => ["flagged", "approved", "paying", "failed"].includes(e.status));
  // Whatever month they are from: these need somebody. Not to review yet, or not by this person: a claim its claimant
  // still has to sign, and their own.
  const todo = db
    .prepare(
      `SELECT count(CASE WHEN e.status = 'flagged' AND e.employee_user_id != ? AND coalesce(s.status, '') != 'offered' THEN 1 END) AS review,
         count(CASE WHEN e.status = 'failed' OR (e.status = 'approved' AND e.payment_error IS NOT NULL) THEN 1 END) AS unpaid
       FROM expenses e LEFT JOIN sealed_claims s ON s.expense_id = e.id WHERE e.workspace_id = ?`,
    )
    .get(c.get("user").id, c.req.param("ws")) as { review: number; unpaid: number };
  const byCategory: Record<string, string> = {};
  for (const l of exp.filter((e) => e.status === "paid")) byCategory[l.category] = (BigInt(byCategory[l.category] ?? "0") + l.amount).toString();
  const activeSubs = lines.filter((l) => l.kind === "subscription" && l.status === "active");
  const monthlyBurn = activeSubs.reduce((s, l) => s + (l.category === "yearly" ? l.amount / 12n : l.amount), 0n);
  const trend: { month: string; payroll: string; expenses: string }[] = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(`${month}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - i);
    const m = d.toISOString().slice(0, 7);
    const ls = lines.filter((l) => l.date.startsWith(m) && l.status === "paid");
    trend.push({ month: m, payroll: sum(ls.filter((l) => l.kind === "payroll")), expenses: sum(ls.filter((l) => l.kind === "expense")) });
  }
  return c.json({
    month,
    payrollPaid: sum(paidPayroll),
    payrollPeople: new Set(paidPayroll.map((l) => l.party)).size,
    expensesPaid: sum(exp.filter((e) => e.status === "paid")),
    expensesPending: sum(waiting.filter((e) => !e.currency)),
    expensesPendingCount: exp.filter((e) => e.status === "flagged").length,
    expensesPendingForeign: waiting.filter((e) => e.currency).length,
    claimsToReview: Number(todo.review),
    claimsUnpaid: Number(todo.unpaid),
    expensesByCategory: byCategory,
    subscriptionsMonthly: monthlyBurn.toString(),
    subscriptionsActive: activeSubs.length,
    upcomingRenewals: activeSubs.filter((s) => s.date >= now().slice(0, 10)).slice(-5).map((s) => ({ vendor: s.party, date: s.date, amount: s.amount.toString() })),
    trend,
  });
});

/**
 * One CSV cell. Names and vendors are typed by people, and a spreadsheet runs a cell starting with = + - @
 * as a formula when the file is opened, so those get a leading apostrophe (shown as plain text). Numbers don't.
 */
export function csvCell(s: string): string {
  const safe = /^\s*[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

miscRoutes.get("/workspaces/:ws/reports/ledger.csv", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const rows = ledger(c.get("db"), c.req.param("ws")).map((l) => {
    const amount = formatAmount(l.amount).replace(/,/g, "");
    const [dollars, other] = l.currency ? ["", `${amount} ${l.currency}`] : [amount, ""];
    return [l.date, l.kind, l.party, l.category, dollars, l.status, l.tx ?? "", other].map(csvCell).join(",");
  });
  appendAudit(c.get("db"), c.req.param("ws"), actorOf(c), "report.exported", "ledger.csv", { rows: rows.length });
  c.header("content-type", "text/csv; charset=utf-8");
  c.header("content-disposition", `attachment; filename="ledgerline-${c.req.param("ws")}.csv"`);
  return c.body(["date,kind,party,category,amount_tusdc,status,tx_hash,amount_other_currency", ...rows].join("\n") + "\n");
});

// ----- audit log ------------------------------------------------------------------

miscRoutes.get("/workspaces/:ws/audit", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const db = c.get("db");
  const rows = listAudit(db, c.req.param("ws"));
  const lastAnchored = [...rows].reverse().find((r) => r.anchoredTx);
  return c.json({ verify: verifyAudit(db, c.req.param("ws")), lastAnchored: lastAnchored ? { seq: lastAnchored.seq, tx: lastAnchored.anchoredTx, hash: lastAnchored.hash } : null, rows: rows.reverse().map(withoutAmounts) });
});

miscRoutes.post("/workspaces/:ws/audit/anchor", requireUser, requireMember("owner", "auditor"), async (c) => {
  const hash = await anchorWorkspace(c.get("db"), c.req.param("ws"));
  return c.json({ tx: hash });
});

// ----- not-yet-integrated modules ---------------------------------------------------

/**
 * Modules beside payroll and expenses, listed so the UI can show them honestly. The SIP runs on
 * testnet (test assets, simulated prices), and so does lending; yield is designed, not integrated.
 */
miscRoutes.get("/modules", (c) =>
  c.json([
    {
      key: "sip",
      name: "Adjustable SIP (recurring buys of test assets)",
      status: "testnet",
      interface:
        "SIP contract (contracts/sip): create(owner, terms) -> id; update(id, terms); skip_next | pause | resume | cancel(id), all signed by the employee; execute(id) by anyone, at most one buy per period; quote(id) -> { ok, reason }. Funded from the employee's public tUSDC through a capped, expiring allowance.",
      note: "Built on Stellar testnet with test assets (tGOLDTEST, tSILVERTEST, tSTOCKTEST) and simulated prices from two mock SEP-40 feeds; buys go through Soroswap testnet pools Ledgerline funded. Each buy is public. The employer has no function and no view. See docs/SIP-SPEC.md and GET /api/sip/config.",
    },
    {
      key: "lending",
      name: "Lend and borrow against test assets",
      status: "testnet",
      interface: "Lending contract (contracts/lend): supply | withdraw | borrow | repay, signed by the person; anyone may liquidate a loan past its limit.",
      note: "Ledgerline's own contract, tested on Stellar testnet with test assets and simulated prices. It has no reserve fund and no pause, has not been audited, and stays off on a server until its deployment file is set up.",
    },
    {
      key: "yield",
      name: "Idle treasury yield",
      status: "stub",
      interface: "deposit(amount) -> position; withdraw(position, amount) -> tx; apy() -> number",
      note: "Would move public (unwrapped) tUSDC into a yield venue; not integrated.",
    },
  ]),
);
