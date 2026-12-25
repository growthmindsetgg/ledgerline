/**
 * Spending caps: how much an employee or a manager may claim in a week and in a month before a person has to approve the
 * next claim. The caps come from their spending role, unless the owner set one for them alone.
 *
 * What counts is every claim that is approved, being paid or paid, in every category, by the moment it was sent in: the
 * date on a receipt is the employee's to choose. A claim waiting for approval doesn't count until it is approved, and
 * then in the week and the month it was sent in. An owner has no cap: somebody else approves all of their claims anyway.
 */
import { capsFor, overCap, STANDARD_CAPS, type Caps, type CapUse } from "@ledgerline/core";
import { decAmount, of } from "./crypto.ts";
import type { DB } from "./db.ts";
import { capPeriods, zoneOf, type Period } from "./payday.ts";

export interface CapSettings {
  /** 0 for Sunday, 1 for Monday. */
  weekStart: number;
  /** A day of the month, 1 to 28. */
  monthStart: number;
  zone: string;
}

export function capSettings(db: DB, wsId: string): CapSettings {
  const w = db.prepare("SELECT cap_week_start, cap_month_start, COALESCE(cap_zone, payday_zone) AS zone FROM workspaces WHERE id = ?").get(wsId) as {
    cap_week_start: number;
    cap_month_start: number;
    zone: string | null;
  };
  return { weekStart: w.cap_week_start, monthStart: w.cap_month_start, zone: zoneOf(w.zone) };
}

export interface SpendingRole extends Caps {
  /** "employee" and "manager" are the standard roles, everybody's who was given no other. */
  id: string;
  name: string;
  standard: boolean;
}

interface RoleRow {
  id: string;
  name: string;
  for_role: "employee" | "manager" | null;
  week_cap_enc: string;
  month_cap_enc: string;
}

const isStandard = (id: string): id is keyof typeof STANDARD_CAPS => id === "employee" || id === "manager";

/** The company's spending roles: the two standard ones first, then its own in the order they were added. */
export function spendingRoles(db: DB, wsId: string): SpendingRole[] {
  const rows = db.prepare("SELECT id, name, for_role, week_cap_enc, month_cap_enc FROM spending_roles WHERE workspace_id = ? ORDER BY created_at, id").all(wsId) as unknown as RoleRow[];
  const caps = (r: RoleRow): Caps => ({ week: decAmount(r.week_cap_enc, of.roleCap(r, "week")), month: decAmount(r.month_cap_enc, of.roleCap(r, "month")) });
  const standard = (["employee", "manager"] as const).map((id) => {
    const saved = rows.find((r) => r.for_role === id);
    return { ...STANDARD_CAPS[id], ...(saved ? caps(saved) : {}), id, standard: true };
  });
  return [...standard, ...rows.filter((r) => !r.for_role).map((r) => ({ id: r.id, name: r.name, ...caps(r), standard: false }))];
}

export interface PersonCaps {
  role: SpendingRole;
  /** The caps the owner set for this person alone. */
  own: { week: bigint | null; month: bigint | null };
  /** The caps that apply. */
  caps: Caps;
}

interface MemberCapsRow {
  workspace_id: string;
  user_id: string;
  role: string;
  spending_role_id: string | null;
  week_cap_enc: string | null;
  month_cap_enc: string | null;
}

/** Null for an owner, who has no cap, and an auditor, who can't claim. */
export function personCaps(m: MemberCapsRow, roles: SpendingRole[]): PersonCaps | null {
  if (!isStandard(m.role)) return null;
  const role = roles.find((r) => r.id === m.spending_role_id) ?? roles.find((r) => r.id === m.role)!;
  const own = {
    week: m.week_cap_enc === null ? null : decAmount(m.week_cap_enc, of.personCap(m, "week")),
    month: m.month_cap_enc === null ? null : decAmount(m.month_cap_enc, of.personCap(m, "month")),
  };
  return { role, own, caps: capsFor(role, own) };
}

export interface Balance extends CapUse, Period {
  /** Sent in this period and waiting for approval: not counted yet. */
  waiting: bigint;
}

/** Approved and owed, being paid, or paid. */
const COUNTS = ["approved", "paying", "paid", "failed"];

/** What somebody's claims come to in each period. One in another currency isn't dollars until it is approved with an amount in dollars. */
export function balances(db: DB, wsId: string, userId: string, caps: Caps, periods: { week: Period; month: Period }, exceptId = ""): { week: Balance; month: Balance } {
  const since = periods.week.from < periods.month.from ? periods.week.from : periods.month.from;
  const claims = db
    .prepare(
      `SELECT id, employee_user_id, amount_enc, status, created_at FROM expenses
       WHERE workspace_id = ? AND employee_user_id = ? AND created_at >= ? AND foreign_currency IS NULL AND status != 'rejected' AND id != ?`,
    )
    .all(wsId, userId, since, exceptId) as { id: string; employee_user_id: string; amount_enc: string; status: string; created_at: string }[];
  const balance = (cap: bigint, p: Period): Balance => {
    const sum = (counted: boolean) =>
      claims.filter((e) => e.created_at >= p.from && e.created_at < p.to && COUNTS.includes(e.status) === counted).reduce((s, e) => s + decAmount(e.amount_enc, of.claim(e)), 0n);
    return { cap, used: sum(true), waiting: sum(false), ...p };
  };
  return { week: balance(caps.week, periods.week), month: balance(caps.month, periods.month) };
}

export type PersonBalances = PersonCaps & { week: Balance; month: Balance };

/** Somebody's caps and what counts against them in the week and the month that `at` falls in. Null: they have no cap. */
export function capBalances(db: DB, wsId: string, userId: string, at: string, exceptId?: string): PersonBalances | null {
  const m = db.prepare("SELECT workspace_id, user_id, role, spending_role_id, week_cap_enc, month_cap_enc FROM memberships WHERE workspace_id = ? AND user_id = ?").get(wsId, userId) as MemberCapsRow | undefined;
  const p = m && personCaps(m, spendingRoles(db, wsId));
  return p ? { ...p, ...balances(db, wsId, userId, p.caps, capPeriods(at, capSettings(db, wsId)), exceptId) } : null;
}

/** The caps a claim goes over, for the record of who let it through. */
export function capsPassed(db: DB, wsId: string, e: { id: string; employee_user_id: string; created_at: string }, amount: bigint): ("weekly" | "monthly")[] {
  const b = capBalances(db, wsId, e.employee_user_id, e.created_at, e.id);
  if (!b) return [];
  return [...(overCap(b.week, amount) ? (["weekly"] as const) : []), ...(overCap(b.month, amount) ? (["monthly"] as const) : [])];
}
