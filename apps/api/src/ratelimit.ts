/**
 * Per-IP and per-user rate limits, kept in the database: Vercel functions keep no memory
 * between calls, and several instances share one Turso database. Each limit is a fixed window
 * (calls per N minutes) counted by one atomic upsert, the same pattern as the faucet's per-IP
 * hour (routes/chain.ts). IPs and user ids are stored only as keyed hashes.
 *
 * The numbers are loose on purpose: they stop scripts, not people. One browser running the
 * one-click "Set up a test company for me" flow makes 3 sign-ins, 1 workspace draft and
 * 1 workspace; the public live test on /proof signs nobody in; `pnpm judge` never calls the API.
 */
import { createHmac } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "./auth.ts";
import type { DB } from "./db.ts";

export interface Limit {
  /** Names the counter, e.g. "auth.challenge"; separate scopes never share a count. */
  scope: string;
  limit: number;
  windowMs: number;
}

const MIN = 60_000;

/**
 * The limits in force. Why each number leaves room for the demo flows:
 * - Sign-in (per IP): the quick demo signs in 3 people (at most 6 with its one re-sign-in on an
 *   expired token). 60 per 10 minutes covers a judging room on one network running it ten times over.
 * - Receipt reading and claim submission (per user): one person filing a stack of receipts by hand
 *   does a few a minute; 30 per 10 minutes is ~180 an hour, and the AI spend cap bounds the cost on top.
 *   The invoice check on the Admin page keeps the server busy for longer than one receipt, and counts as one.
 * - Workspace creation (per user and per IP): a draft funds a fresh account from Friendbot. The
 *   quick demo makes 1 draft and 1 workspace per run.
 * - Auditor-key registration (per IP): needs no sign-in and costs a transaction. The /proof self-test and
 *   the quick demo make 1 each, so it gets the faucet's allowance.
 * - A teammate's address (per user): asked once for each person someone picks to send money to.
 * - Saved events (per IP): a wallet asks only when its history is over a week old, one call per 1,000 events.
 */
export const LIMITS = {
  challenge: { scope: "auth.challenge", limit: 60, windowMs: 10 * MIN },
  verify: { scope: "auth.verify", limit: 60, windowMs: 10 * MIN },
  extract: { scope: "expenses.extract", limit: 30, windowMs: 10 * MIN },
  submit: { scope: "expenses.submit", limit: 30, windowMs: 10 * MIN },
  draftUser: { scope: "workspaces.draft.user", limit: 10, windowMs: 60 * MIN },
  draftIp: { scope: "workspaces.draft.ip", limit: 30, windowMs: 60 * MIN },
  auditorKey: { scope: "chain.auditorKey", limit: 30, windowMs: 60 * MIN },
  memberAddress: { scope: "members.address", limit: 20, windowMs: 60 * MIN },
  events: { scope: "chain.events", limit: 300, windowMs: 10 * MIN },
  // Covering fees is also capped in XLM per person and per company (sponsor.ts); these only stop a loop.
  sponsorCover: { scope: "sponsor.cover", limit: 60, windowMs: 10 * MIN },
  sponsorSetup: { scope: "sponsor.setup", limit: 20, windowMs: 60 * MIN },
  // Messages to sign for an action (confirm.ts). Each leaves a row for five minutes.
  confirm: { scope: "actions.confirm", limit: 120, windowMs: 10 * MIN },
  cosign: { scope: "cosign.ask", limit: 120, windowMs: 10 * MIN },
  // Opening invite links (per IP). A code is 64 random bits, so this only stops noise.
  invite: { scope: "invites.open", limit: 60, windowMs: 10 * MIN },
  createUser: { scope: "workspaces.create.user", limit: 10, windowMs: 60 * MIN },
} as const satisfies Record<string, Limit>;

/**
 * The caller's IP. Vercel writes x-forwarded-for (first entry) and x-real-ip itself. On the plain server anyone can
 * send those headers, so the address of the connection counts. LEDGERLINE_TRUST_PROXY=1 says that a reverse proxy
 * stands in front: then it is the last entry, the one that proxy added.
 */
export function clientIp(c: Context): string {
  const forwarded = c.req.header("x-forwarded-for")?.split(",").map((ip) => ip.trim()) ?? [];
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  const socket = incoming?.socket?.remoteAddress;
  // A call from inside this process (tests, scripts) has no connection, so there the headers count too.
  if (process.env.VERCEL || !incoming) return forwarded[0] || c.req.header("x-real-ip")?.trim() || socket || "unknown";
  return (process.env.LEDGERLINE_TRUST_PROXY === "1" && forwarded.at(-1)) || socket || "unknown";
}

/** A keyed hash of the IP, so no table holds a raw address (the faucet's table uses this too). */
export function hashIp(ip: string): string {
  return createHmac("sha256", process.env.LEDGERLINE_DATA_KEY || "ledgerline-faucet-ip-v1").update(ip).digest("hex");
}

/** The stored key for a limit: a keyed hash of the IP or user id, never the value itself. */
export const limitKey = (kind: "ip" | "user", value: string) => (kind === "ip" ? hashIp(value) : hashIp(`user:${value}`));

/**
 * Take one call (or `amount` of whatever the limit counts) from `key`'s count in the current window, atomically
 * (safe across instances). Returns when the next window opens if that would pass the limit.
 */
export function takeSlot(db: DB, l: Limit, keyHash: string, at = Date.now(), amount = 1): { ok: true } | { ok: false; retryAt: number } {
  const window = Math.floor(at / l.windowMs) * l.windowMs;
  const r = db
    .prepare(
      "INSERT INTO rate_windows (scope, key_hash, window_start, calls) VALUES (?, ?, ?, ?) ON CONFLICT (scope, key_hash, window_start) DO UPDATE SET calls = calls + excluded.calls WHERE rate_windows.calls + excluded.calls <= ?",
    )
    .run(l.scope, keyHash, window, amount, l.limit);
  // Past windows are useless; drop this scope's while we're here.
  db.prepare("DELETE FROM rate_windows WHERE scope = ? AND window_start < ?").run(l.scope, window - l.windowMs);
  return Number(r.changes) > 0 ? { ok: true } : { ok: false, retryAt: window + l.windowMs };
}

/**
 * Middleware: refuse with 429 once the caller is over `l`. `by: "user"` must come after requireUser.
 * The count is taken before the handler runs, so refused and failing calls count too.
 */
export function rateLimit(l: Limit, by: "ip" | "user"): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const key = by === "ip" ? limitKey("ip", clientIp(c)) : limitKey("user", c.get("user").id);
    const slot = takeSlot(c.get("db"), l, key);
    if (!slot.ok) {
      const mins = Math.max(1, Math.ceil((slot.retryAt - Date.now()) / MIN));
      c.header("Retry-After", String(mins * 60));
      throw new HTTPException(429, { message: `Too many requests, try again in ${mins} minute${mins === 1 ? "" : "s"}.` });
    }
    await next();
  };
}
