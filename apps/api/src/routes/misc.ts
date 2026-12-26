/**
 * Subscriptions (tracking), reports, the audit log, and what state each module is in: recurring buys and
 * lending run on testnet, the rest is designed but not built (GET /modules).
 */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { parseAmount, formatAmount, isCalendarDate } from "@ledgerline/core";
import { anchorWorkspace, appendAudit, listAudit, verifyAudit } from "../audit.ts";
import { actorOf, requireMember, requireUser, type AppEnv, type Membership } from "../auth.ts";
import { ownerOnly } from "../claim-review.ts";
import { decAmount, encAmount, of } from "../crypto.ts";
import { now, textOf, type DB } from "../db.ts";
import { dateIn, zoneOf } from "../payday.ts";
import { approvedName, body, newId } from "../util.ts";
import { waiting } from "./expenses.ts";
import { wordsOn } from "./payroll.ts";

export const miscRoutes = new Hono<AppEnv>();

// ----- subscriptions ------------------------------------------------------------

/**
 * The day a subscription renews next. Only the first date is stored; once it has passed, the next one is that date
 * moved on by whole months or years. Counting from the first date each time keeps a 31st from sliding to the 28th.
 */
export function renewsOn(first: string, cycle: string, today: string): string {
  if (first >= today) return first;
  const [year, month, day] = first.split("-").map(Number) as [number, number, number];
  const [thisYear, thisMonth] = today.split("-").map(Number) as [number, number];
  const step = cycle === "yearly" ? 12 : 1;
  const at = (times: number) => {
    const months = year * 12 + (month - 1) + times * step;
    const [y, m] = [Math.floor(months / 12), months % 12];
    const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return [String(y).padStart(4, "0"), String(m + 1).padStart(2, "0"), String(Math.min(day, last)).padStart(2, "0")].join("-");
  };
  let times = Math.max(1, Math.floor(((thisYear - year) * 12 + (thisMonth - month)) / step));
  while (at(times) < today) times++;
  return at(times);
}

/** The date to show for a stored subscription: a cancelled one keeps the date it was cancelled with. */
const renewal = (s: { status: string; cycle: string; next_renewal: string }) =>
  s.status === "active" ? renewsOn(s.next_renewal, s.cycle, now().slice(0, 10)) : s.next_renewal;

miscRoutes.get("/workspaces/:ws/subscriptions", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const rows = c
    .get("db")
    .prepare(
      `SELECT s.*, ${approvedName("s.workspace_id")} AS owner_name FROM subscriptions s LEFT JOIN users u ON u.id = s.owner_user_id WHERE s.workspace_id = ?`,
    )
    .all(c.req.param("ws")) as ({ id: string; amount_enc: string; status: string; cycle: string; next_renewal: string } & Record<string, unknown>)[];
  return c.json(
    rows
      .map(({ amount_enc, ...r }) => ({ ...r, next_renewal: renewal(r), amount: decAmount(amount_enc, of.subscription(r)).toString() }))
      // active ones first, the next to renew on top
      .sort((a, b) => a.status.localeCompare(b.status) || a.next_renewal.localeCompare(b.next_renewal)),
  );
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
  // The list shows this person's name, so it has to be someone who works here, not the id of a stranger.
  if (b.ownerUserId != null && !c.get("db").prepare("SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ? AND status = 'active'").get(c.req.param("ws"), b.ownerUserId)) {
    throw new HTTPException(400, { message: "the person responsible must be an active member of this company" });
  }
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
  /** The person paid, by id: two people can share a name. Null for a subscription. */
  userId: string | null;
  party: string;
  category: string;
  amount: bigint;
  status: string;
  tx: string | null;
  /** Set while a claim is in another currency: its amount isn't dollars, so it belongs in no total. */
  currency: string | null;
  claim?: ClaimDetails;
  /** What the payslip says besides its amount, which is lower by the deductions already. Only the export has it. */
  slip?: ReturnType<typeof wordsOn>;
}

/** What a bookkeeper needs to file a claim. Only the export has it. */
interface ClaimDetails {
  id: string;
  shop: string;
  /** The day on the claim. The line's own date is the day it was paid. */
  receiptDate: string;
  invoiceNo: string;
  what: string;
  approver: string;
  receipt: boolean;
}

/**
 * Every line of the reports and the ledger file. A payment has the date it was paid, on the clock in `zone`, whichever
 * month its pay run or receipt is for. What isn't paid yet has the date the run was prepared, or the receipt's.
 */
function ledger(db: DB, wsId: string, zone: string, details = false): LedgerLine[] {
  const pay = db
    .prepare(
      // Payments from before the payment time was kept: when their run was finished, or prepared.
      `SELECT CASE pi.status WHEN 'paid' THEN COALESCE(pi.paying_since, r.completed_at, r.created_at) ELSE r.created_at END AS at,
         ${approvedName("r.workspace_id")} AS party, e.user_id, pi.id, pi.employee_id, pi.recipient_address, pi.amount_enc, pi.reason_enc, pi.status, pi.tx_hash, r.period_label FROM payroll_items pi
       JOIN payroll_runs r ON r.id = pi.run_id JOIN employees e ON e.id = pi.employee_id JOIN users u ON u.id = e.user_id WHERE r.workspace_id = ?`,
    )
    .all(wsId) as { at: string; party: string; user_id: string; id: string; employee_id: string; recipient_address: string; amount_enc: string; reason_enc: string | null; status: string; tx_hash: string | null; period_label: string }[];
  const exp = db
    .prepare(
      // A claim without a receipt date has the day it was sent in.
      `SELECT CASE WHEN e.status = 'paid' THEN COALESCE(e.paying_since, e.created_at) WHEN e.expense_date IS NULL THEN e.created_at END AS at, e.expense_date, ${approvedName("e.workspace_id")} AS party, e.id, e.employee_user_id, e.category, e.amount_enc, CASE WHEN e.withdrawn_at IS NOT NULL THEN 'withdrawn' ELSE e.status END AS status, e.tx_hash, e.foreign_currency,
         e.vendor, e.read_invoice_no, e.description, e.description_enc, e.policy_decision, e.decided_by, ${approvedName("e.workspace_id", "d")} AS decided_by_name,
         EXISTS (SELECT 1 FROM receipt_files r WHERE r.upload_id = e.upload_id) AS receipt_kept
       FROM expenses e JOIN users u ON u.id = e.employee_user_id LEFT JOIN users d ON d.id = e.decided_by WHERE e.workspace_id = ?`,
    )
    .all(wsId) as (Omit<ClaimRow, "expense_date"> & { at: string | null; expense_date: string; party: string; id: string; employee_user_id: string; category: string; amount_enc: string; status: string; tx_hash: string | null; foreign_currency: string | null })[];
  const subs = db.prepare("SELECT id, vendor, amount_enc, cycle, next_renewal, status FROM subscriptions WHERE workspace_id = ?").all(wsId) as {
    id: string;
    vendor: string;
    amount_enc: string;
    cycle: string;
    next_renewal: string;
    status: string;
  }[];
  return [
    ...pay.map((p) => ({ date: dateIn(p.at, zone), kind: "payroll" as const, userId: p.user_id, party: p.party, category: p.period_label, amount: decAmount(p.amount_enc, of.payslip(p)), status: p.status, tx: p.tx_hash, currency: null, ...(details ? { slip: wordsOn(db, p) } : {}) })),
    ...exp.map((e) => ({ date: e.at ? dateIn(e.at, zone) : e.expense_date, kind: "expense" as const, userId: e.employee_user_id, party: e.party, category: e.category, amount: decAmount(e.amount_enc, of.claim(e)), status: e.status, tx: e.tx_hash, currency: e.foreign_currency, ...(details ? { claim: claimDetails(e) } : {}) })),
    ...subs.map((s) => ({ date: renewal(s), kind: "subscription" as const, userId: null, party: s.vendor, category: s.cycle, amount: decAmount(s.amount_enc, of.subscription(s)), status: s.status, tx: null, currency: null })),
  ].sort((a, b) => b.date.localeCompare(a.date));
}

interface ClaimRow {
  id: string; status: string; expense_date: string | null; vendor: string | null; read_invoice_no: string | null; description: string | null; description_enc: string | null;
  policy_decision: string; decided_by: string | null; decided_by_name: string | null; receipt_kept: number;
}

function claimDetails(e: ClaimRow): ClaimDetails {
  // Nobody is named for a claim that is waiting, turned down or taken back: this column says who let it be paid.
  const approved = !["flagged", "rejected", "withdrawn"].includes(e.status);
  return {
    id: e.id,
    shop: e.vendor ?? "",
    receiptDate: e.expense_date ?? "",
    invoiceNo: e.read_invoice_no ?? "",
    what: textOf(e.description, null, e.description_enc, of.claimText(e, "description")) ?? "",
    approver: !approved ? "" : e.decided_by ? (e.decided_by_name ?? "") : "automatic",
    receipt: !!e.receipt_kept,
  };
}

/**
 * What waits for the person asking, whatever month the report shows: the claims in their queue on Expenses (never
 * their own), and, for the owner, the people whose wallet is not approved yet.
 */
function waitingFor(db: DB, wsId: string, me: Membership) {
  if (me.role !== "owner" && me.role !== "manager") return { claimsToReview: 0, claimsToPay: 0, walletsToApprove: [] };
  // Claims only the owner can approve are not in a manager's queue.
  const forOwner = me.role === "manager" ? ownerOnly(db, wsId, (db.prepare("SELECT * FROM expenses WHERE workspace_id = ? AND employee_user_id != ? AND status = 'flagged'").all(wsId, me.user_id) as unknown as Parameters<typeof waiting>[0][]).map(waiting)).size : 0;
  const claims = db
    .prepare(
      `SELECT COALESCE(SUM(status = 'flagged'), 0) AS review,
         COALESCE(SUM(status = 'failed' OR (status = 'approved' AND COALESCE(payment_error, '') != '')), 0) AS pay
       FROM expenses WHERE workspace_id = ? AND employee_user_id != ?`,
    )
    .get(wsId, me.user_id) as { review: number; pay: number };
  const wallets =
    me.role === "owner"
      ? (db
          .prepare(
            `SELECT u.id AS userId, COALESCE(m.joined_name, u.display_name) AS name FROM memberships m JOIN users u ON u.id = m.user_id
             LEFT JOIN member_approvals a ON a.workspace_id = m.workspace_id AND a.user_id = m.user_id
             WHERE m.workspace_id = ? AND m.status = 'active' AND m.role IN ('manager', 'employee') AND m.onchain_status = 'pending'
               AND (a.address IS NULL OR a.address != u.stellar_address) ORDER BY m.created_at`,
          )
          .all(wsId) as { userId: string; name: string }[])
      : [];
  return { claimsToReview: Number(claims.review) - forOwner, claimsToPay: Number(claims.pay), walletsToApprove: wallets };
}

/** The month asked for, or null when none was. */
function monthOf(month: string | undefined): string | null {
  if (month === undefined) return null;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HTTPException(400, { message: "choose a month, for example 2027-01" });
  return month;
}

miscRoutes.get("/workspaces/:ws/reports/summary", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const db = c.get("db");
  const zone = zoneOf(c.req.query("zone") ?? null);
  const month = monthOf(c.req.query("month")) ?? dateIn(now(), zone).slice(0, 7);
  const lines = ledger(db, c.req.param("ws"), zone);
  const inMonth = lines.filter((l) => l.date.startsWith(month));
  const sum = (ls: LedgerLine[]) => ls.reduce((s, l) => s + l.amount, 0n).toString();
  const paidPayroll = inMonth.filter((l) => l.kind === "payroll" && l.status === "paid");
  const exp = inMonth.filter((l) => l.kind === "expense");
  const toReview = exp.filter((e) => e.status === "flagged");
  // Approved and still owed, also while a payment is under way or after one failed.
  const toPay = exp.filter((e) => ["approved", "paying", "failed"].includes(e.status));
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
    zone,
    payrollPaid: sum(paidPayroll),
    payrollPeople: new Set(paidPayroll.map((l) => l.userId)).size,
    expensesPaid: sum(exp.filter((e) => e.status === "paid")),
    expensesPending: sum(toReview.filter((e) => !e.currency)),
    expensesPendingCount: toReview.length,
    expensesPendingForeign: toReview.filter((e) => e.currency).length,
    expensesToPay: sum(toPay),
    expensesToPayCount: toPay.length,
    expensesByCategory: byCategory,
    subscriptionsMonthly: monthlyBurn.toString(),
    subscriptionsActive: activeSubs.length,
    // the ledger runs newest first; the next one to renew belongs on top here
    upcomingRenewals: activeSubs.slice(-5).reverse().map((s) => ({ vendor: s.party, date: s.date, amount: s.amount.toString() })),
    trend,
    waiting: waitingFor(db, c.req.param("ws"), c.get("member")),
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

/** An amount with every decimal it has (pay can have seven), and at least two: 20.00, 1000.5678901. */
const exactAmount = (units: bigint) => formatAmount(units, 7).replace(/,/g, "").replace(/(\.\d\d\d*?)0+$/, "$1");

/** New columns go at the end, so that a sheet or an import set up for the old ones still fits. */
const LEDGER_COLUMNS = "date,kind,party,category,amount_tusdc,status,tx_hash,amount_other_currency,shop,receipt_date,invoice_number,description,approved_by,receipt_file,claim_id,taken_off_tusdc,taken_off_for";

miscRoutes.get("/workspaces/:ws/reports/ledger.csv", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  // Every line there is, or the lines of one month.
  const month = monthOf(c.req.query("month"));
  const rows = ledger(c.get("db"), c.req.param("ws"), zoneOf(c.req.query("zone") ?? null), true)
    .filter((l) => !month || l.date.startsWith(month))
    .map((l) => {
      const [dollars, other] = l.currency ? ["", `${exactAmount(l.amount)} ${l.currency}`] : [exactAmount(l.amount), ""];
      const x = l.claim;
      const claim = x ? [x.shop, x.receiptDate, x.invoiceNo, x.what, x.approver, x.receipt ? "yes" : "no", x.id] : ["", "", "", l.slip?.reason ?? "", "", "", ""];
      const off = l.slip?.deductions ?? [];
      const takenOff = off.length ? [exactAmount(off.reduce((s, d) => s + BigInt(d.amount), 0n)), off.map((d) => d.reason).join("; ")] : ["", ""];
      return [l.date, l.kind, l.party, l.category, dollars, l.status, l.tx ?? "", other, ...claim, ...takenOff].map(csvCell).join(",");
    });
  appendAudit(c.get("db"), c.req.param("ws"), actorOf(c), "report.exported", "ledger.csv", { rows: rows.length });
  c.header("content-type", "text/csv; charset=utf-8");
  c.header("content-disposition", `attachment; filename="ledgerline-${c.req.param("ws")}${month ? `-${month}` : ""}.csv"`);
  return c.body([LEDGER_COLUMNS, ...rows].join("\n") + "\n");
});

// ----- audit log ------------------------------------------------------------------

miscRoutes.get("/workspaces/:ws/audit", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const db = c.get("db");
  const rows = listAudit(db, c.req.param("ws"));
  const lastAnchored = [...rows].reverse().find((r) => r.anchoredTx);
  return c.json({ verify: verifyAudit(db, c.req.param("ws")), lastAnchored: lastAnchored ? { seq: lastAnchored.seq, tx: lastAnchored.anchoredTx, hash: lastAnchored.hash } : null, rows: rows.reverse() });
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
