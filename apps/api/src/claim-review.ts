/**
 * Who may approve a claim, and who is told about it.
 *
 * Above an amount the owner sets, only the owner can approve: one manager's yes is not enough for a large claim. Bills
 * from one shop for one day count together, so cutting a bill up doesn't get it past a manager. The owner's own claims are
 * the exception, because nobody approves their own: a manager decides on those.
 */
import { formatAmount, vendorKey } from "@ledgerline/core";
import { decAmount, encAmount, of } from "./crypto.ts";
import type { DB } from "./db.ts";
import { membersWithRole, notify } from "./util.ts";

/** Null: the owner set no such amount, and a manager can approve any claim. */
export function ownerOver(db: DB, wsId: string): bigint | null {
  const { owner_over_enc: v } = db.prepare("SELECT owner_over_enc FROM workspaces WHERE id = ?").get(wsId) as { owner_over_enc: string | null };
  return v ? decAmount(v, of.ownerOver({ id: wsId })) : null;
}

export function setOwnerOver(db: DB, wsId: string, over: bigint | null): void {
  db.prepare("UPDATE workspaces SET owner_over_enc = ? WHERE id = ?").run(over === null ? null : encAmount(over, of.ownerOver({ id: wsId })), wsId);
}

export interface Waiting {
  id: string;
  employee_user_id: string;
  vendor: string | null;
  expense_date: string;
  /** What its receipt says, where that was read: typing another shop or day over it doesn't make it another bill. */
  read_vendor: string | null;
  read_date: string | null;
  /** Null while it is in another currency: whoever approves it says what it is in dollars. */
  amount: bigint | null;
}

type Bill = Omit<Waiting, "amount">;

/** Of these claims, the ones only the owner can approve. */
export function ownerOnly(db: DB, wsId: string, claims: Waiting[]): Set<string> {
  const over = claims.length ? ownerOver(db, wsId) : null;
  if (over === null) return new Set();
  const owners = new Set((db.prepare("SELECT user_id FROM memberships WHERE workspace_id = ? AND role = 'owner'").all(wsId) as { user_id: string }[]).map((m) => m.user_id));
  const days = (c: Bill) => [c.expense_date, c.read_date].filter((d) => !!d);
  const shops = (c: Bill) => [c.vendor, c.read_vendor].map((v) => vendorKey(v ?? "")).filter(Boolean);
  const share = (a: unknown[], b: unknown[]) => a.some((x) => b.includes(x));
  // Approved already, so another part of the same bill counts with it.
  const dates = JSON.stringify([...new Set(claims.flatMap(days))]);
  const approved = db
    .prepare(
      `SELECT id, employee_user_id, vendor, expense_date, read_vendor, read_date, amount_enc FROM expenses WHERE workspace_id = ? AND status IN ('approved','paying','paid','failed')
       AND (expense_date IN (SELECT value FROM json_each(?)) OR read_date IN (SELECT value FROM json_each(?))) AND employee_user_id IN (SELECT value FROM json_each(?))`,
    )
    .all(wsId, dates, dates, JSON.stringify([...new Set(claims.map((c) => c.employee_user_id))])) as (Bill & { amount_enc: string })[];
  const needs = claims.filter((c) => {
    if (c.amount === null || owners.has(c.employee_user_id)) return false;
    if (c.amount > over) return true;
    const others = approved.filter((a) => a.id !== c.id && a.employee_user_id === c.employee_user_id && share(days(a), days(c)) && share(shops(a), shops(c)));
    return others.reduce((s, a) => s + decAmount(a.amount_enc, of.claim(a)), c.amount) > over;
  });
  return new Set(needs.map((c) => c.id));
}

export const needsOwner = (db: DB, wsId: string, claim: Waiting): boolean => ownerOnly(db, wsId, [claim]).has(claim.id);

/** "Claims over 2,000.00 need the owner's approval." */
export const ownerOnlyText = (db: DB, wsId: string): string => `Claims over ${formatAmount(ownerOver(db, wsId) ?? 0n)} need the owner's approval.`;

/** The people who can approve a claim, never the one who sent it. */
export const approversOf = (db: DB, wsId: string, claim: Waiting): string[] =>
  membersWithRole(db, wsId, "owner", ...(needsOwner(db, wsId, claim) ? [] : ["manager"])).filter((u) => u !== claim.employee_user_id);

export function tellApprovers(db: DB, wsId: string, claim: Waiting, name: string, what: "submitted" | "asked"): void {
  const owner = needsOwner(db, wsId, claim);
  const who = approversOf(db, wsId, claim);
  const said = what === "asked" ? `${name} asked for a second look at a claim the AI rejected` : `${name} submitted an expense for review`;
  notify(db, wsId, who, "expense", owner ? `${said}. Only you can approve it` : said, "/expenses");
}
