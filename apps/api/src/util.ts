import { randomBytes } from "node:crypto";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { InsufficientBalanceError } from "@ledgerline/core";
import { waitUntil } from "@vercel/functions";
import { scrubAmounts } from "./crypto.ts";
import { now, type DB } from "./db.ts";

/**
 * Run work after the response is sent (payments, operator setup). On Vercel the
 * function is kept alive until it settles (waitUntil); a plain Node server just
 * keeps running it. Failures are logged: callers record their own outcome.
 */
export function background(work: Promise<unknown>): void {
  const p = work.catch((e) => console.error("[background]", e));
  if (process.env.VERCEL) waitUntil(p);
}

export const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`;

/** Parse and validate a JSON body; 400 with the first issue on failure. */
export async function body<T extends z.ZodTypeAny>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HTTPException(400, { message: "expected a JSON body" });
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0]!;
    throw new HTTPException(400, { message: `${i.path.join(".") || "body"}: ${i.message}` });
  }
  return r.data;
}

/**
 * SQL for a member's name as the owner accepted it (memberships.joined_name), falling back to the display
 * name. People can change their display name whenever they sign in, so it must not be what a manager pays by.
 */
export const approvedName = (workspaceCol: string, user = "u") =>
  `COALESCE((SELECT jn.joined_name FROM memberships jn WHERE jn.workspace_id = ${workspaceCol} AND jn.user_id = ${user}.id), ${user}.display_name)`;

/** Letters that look like a Latin one: Cyrillic, then Greek, then digits, and i for l. */
const LOOKS_LIKE: Record<string, string> = Object.fromEntries(
  ["аa", "вb", "еe", "кk", "мm", "нh", "оo", "рp", "сc", "тt", "уy", "хx", "іl", "јj", "ѕs", "һh", "ԁd", "αa", "ιl", "κk", "νv", "οo", "ρp", "τt", "υu", "χx", "0o", "1l", "il", "ıl"].map((p) => [p[0]!, p[1]!]),
);

/**
 * What a name looks like at a glance: "Ana Torres", "ana  tórres", "Torres, Ana" and "Аna Torres" with a Cyrillic A
 * are the same. Empty for a name with no letters or digits, which matches nobody.
 */
export function nameKey(name: string): string {
  const plain = name.normalize("NFKD").toLowerCase().replace(/[\p{M}\p{Cf}]/gu, "");
  const words = [...plain].map((ch) => LOOKS_LIKE[ch] ?? ch).join("").split(/[^\p{L}\p{N}]+/u);
  return words.sort().join("");
}

export function notify(db: DB, workspaceId: string, userIds: string[], kind: string, message: string, link?: string): void {
  const stmt = db.prepare(
    "INSERT INTO notifications (id, workspace_id, user_id, kind, message, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const u of new Set(userIds)) stmt.run(newId("ntf"), workspaceId, u, kind, message, link ?? null, now());
}

/** User ids of active members with any of `roles`. A manager or auditor the owner hasn't confirmed yet is not one. */
export function membersWithRole(db: DB, workspaceId: string, ...roles: string[]): string[] {
  const rows = db
    .prepare(`SELECT user_id FROM memberships WHERE workspace_id = ? AND status = 'active' AND awaiting_owner = 0 AND role IN (${roles.map(() => "?").join(",")})`)
    .all(workspaceId, ...roles) as { user_id: string }[];
  return rows.map((r) => r.user_id);
}

/** The first line of an error. The Stellar RPC client throws plain `{ code, message }` objects, which would read "[object Object]". */
export const errMsg = (e: unknown) => {
  const message = (e as { message?: unknown } | null | undefined)?.message;
  return (typeof message === "string" && message ? message : String(e)).split("\n")[0]!.slice(0, 300);
};

/**
 * A payment failure from an operator, in words the owner can act on. It is stored readable in three tables, one of
 * them the log, so it never says how much is left: the Treasury page does.
 * `stop` is true when every later payment by this operator would fail the same way.
 */
export function operatorPaymentError(e: unknown, operator: "payroll" | "expense" | "sealed claims"): { msg: string; stop: boolean } {
  const name = e instanceof Error ? e.name : "";
  const raw = errMsg(e);
  // A sealed claim can only be paid by its contract, so the treasury is not a way out for it.
  const elsewhere = operator === "sealed claims" ? "" : "pay from the treasury or ";
  if (e instanceof InsufficientBalanceError)
    return { msg: `the ${operator} operator's allowance is too small for this payment; ${elsewhere}grant a larger allowance on the Treasury page`, stop: true };
  if (name === "DelegationNotFoundError" || /Error\(Contract, #3504\)|DelegationNotFound/.test(raw))
    return { msg: `the ${operator} operator has no allowance; grant one on the Treasury page`, stop: true };
  if (name === "DelegationExpiredError" || /Error\(Contract, #3505\)|DelegationExpired/.test(raw))
    return { msg: `the ${operator} operator's allowance has expired; replace it on the Treasury page`, stop: true };
  return { msg: scrubAmounts(raw), stop: false };
}
