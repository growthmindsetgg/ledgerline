/**
 * Spending caps (../spending-caps.ts): the owner sets them, for a role or for one person. Everybody sees their own caps
 * and what is left of them; owners and managers, who approve what goes over, see everybody's.
 */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { capLeft, formatAmount, parseAmount } from "@ledgerline/core";
import { appendAudit } from "../audit.ts";
import { actorOf, requireMember, requireUser, type AppEnv } from "../auth.ts";
import { oneLine, personIn, signed } from "../confirm.ts";
import { encAmount, of } from "../crypto.ts";
import { now, tx, type DB } from "../db.ts";
import { capPeriods, knownZone } from "../payday.ts";
import { balances, capBalances, capSettings, personCaps, spendingRoles, type Balance, type PersonBalances, type SpendingRole } from "../spending-caps.ts";
import { body, newId, notify } from "../util.ts";
import { loadExpense } from "./expenses.ts";

export const spendingCapRoutes = new Hono<AppEnv>();

const amountStr = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "amount like 42.50");
const MAX_ROLES = 30;

const balanceJson = (b: Balance) => ({ cap: b.cap.toString(), used: b.used.toString(), left: capLeft(b).toString(), waiting: b.waiting.toString(), from: b.from, to: b.to });
const roleJson = (r: SpendingRole) => ({ id: r.id, name: r.name, standard: r.standard, week: r.week.toString(), month: r.month.toString() });
const personJson = (p: PersonBalances) => ({
  role: { id: p.role.id, name: p.role.name },
  own: { week: p.own.week?.toString() ?? null, month: p.own.month?.toString() ?? null },
  week: balanceJson(p.week),
  month: balanceJson(p.month),
});

function parseCaps(b: { week: string; month: string }) {
  const caps = { week: parseAmount(b.week), month: parseAmount(b.month) };
  if (caps.week > caps.month) throw new HTTPException(400, { message: "The weekly cap can't be more than the monthly cap." });
  return caps;
}

// Caps bound what is paid without anybody looking, so whoever has only the owner's session can't change them.
const capWords = (b: Record<string, unknown>) => `${oneLine(b.week, 14)} a week, ${oneLine(b.month, 14)} a month`;
const signedRole = signed((c, b) => {
  const id = c.req.param("id");
  const role = id ? spendingRoles(c.get("db"), c.req.param("ws")!).find((r) => r.id === id) : undefined;
  if (c.req.method === "DELETE") return `Delete the spending role ${oneLine(role?.name ?? id, 40)}`;
  const name = oneLine(role?.standard ? role.name : (b.name ?? role?.name ?? id), 40);
  return `${id ? "Set the caps of the spending role" : "Add the spending role"} ${name}: ${capWords(b)}`;
});
const signedPerson = signed((c, b) => {
  const db = c.get("db");
  const role = b.roleId ? (ownSpendingRole(db, c.req.param("ws")!, String(b.roleId))?.name ?? "a role that is gone") : "the standard one";
  const own = (v: unknown) => (v === null || v === undefined ? "the role's" : oneLine(v, 14));
  return `Set ${oneLine(personIn(c, c.req.param("userId"))?.name ?? "someone", 60)}'s spending caps. Spending role: ${oneLine(role, 40)}. A week: ${own(b.week)}. A month: ${own(b.month)}`;
});
const signedPeriods = signed((_c, b) => `Change when spending caps start again: weeks on day ${oneLine(b.weekStart, 2)} (0 is Sunday), months on the ${oneLine(b.monthStart, 2)}, in ${oneLine(b.zone, 64)} time`);

/** One of the company's own spending roles, or null. The two standard ones are nobody's to give: they follow from what the person is here. */
export function ownSpendingRole(db: DB, wsId: string, id: string): SpendingRole | null {
  return spendingRoles(db, wsId).find((r) => r.id === id && !r.standard) ?? null;
}

/** The caller's own caps, and what is left of them. `person` is null for an owner or an auditor: they have none. */
spendingCapRoutes.get("/workspaces/:ws/spending-caps", requireUser, requireMember(), (c) => {
  const [db, ws] = [c.get("db"), c.req.param("ws")];
  const p = capBalances(db, ws, c.get("user").id, now());
  return c.json({ settings: capSettings(db, ws), person: p && personJson(p) });
});

/** Every spending role, and everybody who has caps with what is left of them. */
spendingCapRoutes.get("/workspaces/:ws/spending-caps/people", requireUser, requireMember("owner", "manager", "auditor"), (c) => {
  const [db, ws] = [c.get("db"), c.req.param("ws")];
  const settings = capSettings(db, ws);
  const periods = capPeriods(now(), settings);
  const roles = spendingRoles(db, ws);
  const members = db
    .prepare(
      `SELECT m.*, COALESCE(m.joined_name, u.display_name) AS name FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ? AND m.status != 'offboarded' ORDER BY m.created_at, m.rowid`,
    )
    .all(ws) as unknown as (Parameters<typeof personCaps>[0] & { name: string })[];
  // What each person spent is for those who approve claims; an auditor gets the rules, and opens single amounts with their key.
  const auditor = c.get("member").role === "auditor";
  const people = members.flatMap((m) => {
    const p = personCaps(m, roles);
    return p ? [{ userId: m.user_id, name: m.name, memberRole: m.role, ...personJson({ ...p, ...balances(db, ws, m.user_id, p.caps, periods) }) }] : [];
  });
  return c.json({
    settings,
    roles: roles.map((r) => ({ ...roleJson(r), people: people.filter((p) => p.role.id === r.id).length })),
    people: auditor ? [] : people,
  });
});

/** What a waiting claim would do to its sender's caps, in the week and the month they sent it in: for whoever decides. */
spendingCapRoutes.get("/workspaces/:ws/expenses/:id/caps", requireUser, requireMember("owner", "manager"), (c) => {
  const [db, ws] = [c.get("db"), c.req.param("ws")];
  const e = loadExpense(db, ws, c.req.param("id"));
  const p = capBalances(db, ws, e.employee_user_id, e.created_at, e.id);
  return c.json({ person: p && personJson(p) });
});

/** When a week and a month start, and on whose clock. */
spendingCapRoutes.put("/workspaces/:ws/spending-caps/periods", requireUser, requireMember("owner"), signedPeriods, async (c) => {
  const [db, ws] = [c.get("db"), c.req.param("ws")];
  const b = await body(c, z.object({ weekStart: z.number().int().min(0).max(6), monthStart: z.number().int().min(1).max(28), zone: z.string().max(64).refine(knownZone, "Unknown time zone.") }));
  tx(db, () => {
    db.prepare("UPDATE workspaces SET cap_week_start = ?, cap_month_start = ?, cap_zone = ? WHERE id = ?").run(b.weekStart, b.monthStart, b.zone, ws);
    appendAudit(db, ws, actorOf(c), "caps.updated", "periods", b);
  });
  return c.json({ ok: true });
});

function refuseSameName(db: DB, ws: string, name: string, exceptId?: string): void {
  const key = name.toLowerCase();
  if (spendingRoles(db, ws).some((r) => r.id !== exceptId && r.name.toLowerCase() === key)) throw new HTTPException(409, { message: `There is already a spending role called ${name}.` });
}

const roleBody = z.object({ name: z.string().trim().min(1).max(40), week: amountStr, month: amountStr });

spendingCapRoutes.post("/workspaces/:ws/spending-roles", requireUser, requireMember("owner"), signedRole, async (c) => {
  const [db, ws] = [c.get("db"), c.req.param("ws")];
  const b = await body(c, roleBody);
  const caps = parseCaps(b);
  const id = newId("srole");
  tx(db, () => {
    refuseSameName(db, ws, b.name);
    if (spendingRoles(db, ws).length >= MAX_ROLES) throw new HTTPException(409, { message: `A company can have ${MAX_ROLES} spending roles. Delete one first.` });
    db.prepare("INSERT INTO spending_roles (id, workspace_id, name, week_cap_enc, month_cap_enc, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      id,
      ws,
      b.name,
      encAmount(caps.week, of.roleCap({ id }, "week")),
      encAmount(caps.month, of.roleCap({ id }, "month")),
      now(),
    );
    appendAudit(db, ws, actorOf(c), "caps.updated", "role", { label: b.name, weekly: b.week, monthly: b.month, added: true });
  });
  return c.json({ id });
});

/** `:id` is "employee" or "manager" for the standard roles, whose names stay. */
spendingCapRoutes.put("/workspaces/:ws/spending-roles/:id", requireUser, requireMember("owner"), signedRole, async (c) => {
  const [db, ws, id] = [c.get("db"), c.req.param("ws"), c.req.param("id")];
  const b = await body(c, roleBody.partial({ name: true }));
  const caps = parseCaps(b);
  tx(db, () => {
    const role = spendingRoles(db, ws).find((r) => r.id === id);
    if (!role) throw new HTTPException(404, { message: "That spending role is gone. Refresh the page." });
    const name = role.standard ? role.name : (b.name ?? role.name);
    if (!role.standard) refuseSameName(db, ws, name, id);
    if (role.standard) db.prepare("INSERT OR IGNORE INTO spending_roles (id, workspace_id, name, for_role, week_cap_enc, month_cap_enc, created_at) VALUES (?, ?, ?, ?, '', '', ?)").run(newId("srole"), ws, name, id, now());
    const row = db.prepare(`SELECT id FROM spending_roles WHERE workspace_id = ? AND ${role.standard ? "for_role" : "id"} = ?`).get(ws, id) as { id: string };
    db.prepare("UPDATE spending_roles SET name = ?, week_cap_enc = ?, month_cap_enc = ? WHERE id = ?").run(name, encAmount(caps.week, of.roleCap(row, "week")), encAmount(caps.month, of.roleCap(row, "month")), row.id);
    appendAudit(db, ws, actorOf(c), "caps.updated", "role", { label: name, weekly: b.week, monthly: b.month });
  });
  return c.json({ ok: true });
});

/** Its people go back to the standard role for what they are here. Caps set for one of them alone stay. */
spendingCapRoutes.delete("/workspaces/:ws/spending-roles/:id", requireUser, requireMember("owner"), signedRole, (c) => {
  const [db, ws, id] = [c.get("db"), c.req.param("ws"), c.req.param("id")];
  tx(db, () => {
    const role = ownSpendingRole(db, ws, id);
    if (!role) throw new HTTPException(404, { message: "That spending role is gone. Refresh the page." });
    const moved = db.prepare("UPDATE memberships SET spending_role_id = NULL WHERE workspace_id = ? AND spending_role_id = ?").run(ws, id).changes;
    db.prepare("UPDATE invites SET spending_role_id = NULL WHERE workspace_id = ? AND spending_role_id = ?").run(ws, id);
    db.prepare("DELETE FROM spending_roles WHERE id = ?").run(id);
    appendAudit(db, ws, actorOf(c), "caps.updated", "role", { label: role.name, deleted: true, people: Number(moved) });
  });
  return c.json({ ok: true });
});

/** One person's spending role (null: the standard one) and their own caps (null: the role's). */
spendingCapRoutes.put("/workspaces/:ws/spending-caps/people/:userId", requireUser, requireMember("owner"), signedPerson, async (c) => {
  const [db, ws, userId] = [c.get("db"), c.req.param("ws"), c.req.param("userId")];
  const b = await body(c, z.object({ roleId: z.string().max(40).nullable(), week: amountStr.nullable(), month: amountStr.nullable() }));
  tx(db, () => {
    const m = db.prepare("SELECT m.*, COALESCE(m.joined_name, u.display_name) AS name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ?").get(ws, userId) as
      | (Parameters<typeof personCaps>[0] & { name: string })
      | undefined;
    if (!m) throw new HTTPException(404, { message: "member not found" });
    if (!personCaps(m, spendingRoles(db, ws))) throw new HTTPException(409, { message: "Only employees and managers have spending caps." });
    if (b.roleId && !ownSpendingRole(db, ws, b.roleId)) throw new HTTPException(404, { message: "That spending role is gone. Refresh the page." });
    const seal = (v: string | null, which: "week" | "month") => (v === null ? null : encAmount(parseAmount(v), of.personCap(m, which)));
    const next = { ...m, spending_role_id: b.roleId, week_cap_enc: seal(b.week, "week"), month_cap_enc: seal(b.month, "month") };
    const { role, caps } = personCaps(next, spendingRoles(db, ws))!;
    if (caps.week > caps.month) throw new HTTPException(400, { message: "The weekly cap can't be more than the monthly cap." });
    db.prepare("UPDATE memberships SET spending_role_id = ?, week_cap_enc = ?, month_cap_enc = ? WHERE workspace_id = ? AND user_id = ?").run(next.spending_role_id, next.week_cap_enc, next.month_cap_enc, ws, userId);
    // Caps are configuration, not salaries: logged in full, like the category limits, so the auditor can see what applied when.
    appendAudit(db, ws, actorOf(c), "caps.updated", "person", {
      label: m.name,
      role: role.name,
      weekly: formatAmount(caps.week),
      monthly: formatAmount(caps.month),
      ownWeekly: b.week !== null,
      ownMonthly: b.month !== null,
    });
    notify(db, ws, [userId], "expense", "Your spending caps were changed. Expenses shows what you have left.", "/expenses");
  });
  return c.json({ ok: true });
});
