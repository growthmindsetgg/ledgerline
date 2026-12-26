/**
 * Signs that a claim needs a person, found by looking at the company's other claims: an order claimed in parts, a shop
 * nobody has approved before, and one person's warnings adding up. None of them rejects anything (core/policy.ts).
 */
import { DEFAULT_NEW_SHOP_OVER, WARNING_SIGNS, parseAmount, type ExpenseClaim } from "@ledgerline/core";
import { decAmount, encAmount, of } from "./crypto.ts";
import { now, type DB } from "./db.ts";
import { checksOf, loadPolicy, sameVendor } from "./routes/expenses.ts";

/** Above this, claims from a shop go to a person until one of them has been approved by somebody. 0: any amount. */
export function newShopOver(db: DB, wsId: string): bigint {
  const { new_shop_over_enc: v } = db.prepare("SELECT new_shop_over_enc FROM workspaces WHERE id = ?").get(wsId) as { new_shop_over_enc: string | null };
  return v ? decAmount(v, of.newShopOver({ id: wsId })) : parseAmount(DEFAULT_NEW_SHOP_OVER);
}

export function setNewShopOver(db: DB, wsId: string, over: bigint): void {
  db.prepare("UPDATE workspaces SET new_shop_over_enc = ? WHERE id = ?").run(encAmount(over, of.newShopOver({ id: wsId })), wsId);
}

interface Row {
  id: string; employee_user_id: string; vendor: string | null; read_vendor: string | null; category: string; read_category: string | null;
  amount_enc: string; status: string; policy_json: string; policy_enc: string | null;
}
const COLUMNS = "id, employee_user_id, vendor, read_vendor, category, read_category, amount_enc, status, policy_json, policy_enc";
const total = (rows: Row[]) => rows.reduce((s, r) => s + decAmount(r.amount_enc, of.claim(r)), 0n);

/**
 * A shop is known once a person has approved a claim from it. Claims paid without one don't count: a made-up shop could
 * otherwise be introduced with a coffee.
 */
export function newShop(db: DB, wsId: string, userId: string, name: string): ExpenseClaim["newShop"] {
  const from = (where: string, ...args: string[]) =>
    (db.prepare(`SELECT ${COLUMNS} FROM expenses WHERE workspace_id = ? AND ${where}`).all(wsId, ...args) as unknown as Row[]).filter((r) => sameVendor([name], [r.vendor, r.read_vendor]));
  if (from("decided_by IS NOT NULL AND status IN ('approved','paying','paid','failed')").length) return null;
  return { name, over: newShopOver(db, wsId), before: total(from("employee_user_id = ? AND status != 'rejected' AND foreign_currency IS NULL", userId)) };
}

/** Everybody's other claims for one order from one vendor, within a month of this receipt. A likely copy of another claim isn't a part of the order. */
export function sameOrder(db: DB, wsId: string, userId: string, orderNo: string, vendors: (string | null | undefined)[], date: string, category: string): ExpenseClaim["sameOrder"] {
  const rows = (
    db
      .prepare(
        `SELECT ${COLUMNS} FROM expenses WHERE workspace_id = ? AND read_order_no = ? AND status != 'rejected' AND foreign_currency IS NULL
         AND COALESCE(read_date, expense_date) BETWEEN date(?, '-31 days') AND date(?, '+31 days')`,
      )
      .all(wsId, orderNo, date, date) as unknown as Row[]
  ).filter((r) => sameVendor(vendors, [r.vendor, r.read_vendor]) && !(r.status === "flagged" && checksOf(r).some((k) => k.rule === "possible_duplicate" && !k.pass)));
  if (!rows.length) return null;
  const limits = [category, ...rows.map((r) => r.read_category ?? r.category)].map((k) => loadPolicy(db, wsId, k)?.perClaimMax ?? 0n);
  return { amount: total(rows), largestLimit: limits.reduce((m, v) => (v > m ? v : m), 0n), others: rows.some((r) => r.employee_user_id !== userId) };
}

/** Claims this person sent this month with a warning sign on them. One that somebody looked at and approved is cleared. */
export function warningsThisMonth(db: DB, wsId: string, userId: string): number {
  const rows = db
    .prepare("SELECT id, policy_json, policy_enc FROM expenses WHERE workspace_id = ? AND employee_user_id = ? AND status IN ('flagged','rejected') AND substr(created_at, 1, 7) = ?")
    .all(wsId, userId, now().slice(0, 7)) as { id: string; policy_json: string; policy_enc: string | null }[];
  return rows.filter((r) => checksOf(r).some((k) => !k.pass && k.severity !== "note" && WARNING_SIGNS.has(k.rule))).length;
}
