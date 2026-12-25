/** Every payment the company has on record, for the Audit page to compare with the chain. */
import { Hono } from "hono";
import { requireMember, requireUser, type AppEnv } from "../auth.ts";
import { decAmount, of } from "../crypto.ts";
import { approvedName } from "../util.ts";

export const bookRoutes = new Hono<AppEnv>();

/** What both queries return; the seal of the amount depends on which table the row came from. */
interface Paid {
  id: string;
  hash: string;
  label: string | null;
  name: string;
  amount_enc: string;
  date: string;
}
type PaidSlip = Paid & { employee_id: string; recipient_address: string; period: string | null; run_kind: string | null };
type PaidClaim = Paid & { employee_user_id: string };

// The lists of pay runs and claims stop at the newest 50 and 200. Books that stop early would call an older payment
// "not in your records", so this one never does.
bookRoutes.get("/workspaces/:ws/books", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const db = c.get("db");
  const ws = c.req.param("ws");
  const slips = db
    .prepare(
      `SELECT pi.id, pi.employee_id, pi.recipient_address, pi.amount_enc, pi.tx_hash AS hash, r.period_label AS label, r.period, r.kind AS run_kind,
         ${approvedName("r.workspace_id")} AS name, COALESCE(pi.paying_since, r.completed_at, r.created_at) AS date
       FROM payroll_items pi JOIN payroll_runs r ON r.id = pi.run_id JOIN employees e ON e.id = pi.employee_id JOIN users u ON u.id = e.user_id
       WHERE r.workspace_id = ? AND pi.tx_hash IS NOT NULL`,
    )
    .all(ws) as PaidSlip[];
  const claims = db
    .prepare(
      `SELECT e.id, e.employee_user_id, e.amount_enc, e.tx_hash AS hash, e.vendor AS label,
         ${approvedName("e.workspace_id")} AS name, COALESCE(e.paying_since, e.created_at) AS date
       FROM expenses e JOIN users u ON u.id = e.employee_user_id
       WHERE e.workspace_id = ? AND e.tx_hash IS NOT NULL`,
    )
    .all(ws) as PaidClaim[];
  const row = (p: Paid, kind: "payroll" | "expense", belongsTo: string) => ({
    hash: p.hash,
    kind,
    label: p.label,
    name: p.name,
    amount: decAmount(p.amount_enc, belongsTo).toString(),
    date: p.date,
  });
  return c.json(
    [
      ...slips.map((p) => ({ ...row(p, "payroll", of.payslip(p)), address: p.recipient_address, period: p.period, run_kind: p.run_kind })),
      ...claims.map((p) => ({ ...row(p, "expense", of.claim(p)), address: null, period: null, run_kind: null })),
    ].sort((a, b) => b.date.localeCompare(a.date)),
  );
});
