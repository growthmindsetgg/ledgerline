/**
 * Public testnet utilities: the deployment the browser should talk to, the
 * tUSDC faucet, and auditor-key registration (the registry manager key lives
 * on the server). None of these move a user's confidential funds, and none
 * needs a session: the public "Watch it run" self-test on /proof uses all three.
 */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { randomInt } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { faucetPay, parseAmount, registerAuditorKey, TESTNET } from "@ledgerline/core";
import type { AppEnv } from "../auth.ts";
import { chainContext, withLock } from "../chain.ts";
import type { DB } from "../db.ts";
import { readArchive } from "../event-archive.ts";
import { LIMITS, clientIp, hashIp, rateLimit } from "../ratelimit.ts";
import { body as readBody } from "../util.ts";

const FAUCET_MAX = parseAmount("10000");
const FAUCET_COOLDOWN_MS = 10_000;
const lastFaucet = new Map<string, number>();

/**
 * Faucet calls allowed per client IP per hour. Fresh throwaway keys get past the per-address
 * cooldown, so the IP is the real limit. The /proof self-test makes 1 call and the one-click
 * test company 1, so 30 covers a judging room sharing one address doing both several times
 * over, while a script making fresh keys is stopped after 30 calls an hour.
 */
export const FAUCET_PER_IP_PER_HOUR = 30;
const WINDOW_MS = 60 * 60_000;

// The IP helpers moved to ratelimit.ts, shared with the other per-IP limits; same key, so stored hashes still match.
export { clientIp, hashIp } from "../ratelimit.ts";

/**
 * Take one faucet slot for this IP in the current hour, in one atomic statement (safe across
 * Vercel instances sharing the database). Returns when the next window opens if the IP is at its limit.
 */
export function takeFaucetSlot(db: DB, ipHash: string, at = Date.now(), limit = FAUCET_PER_IP_PER_HOUR): { ok: true } | { ok: false; retryAt: number } {
  const window = Math.floor(at / WINDOW_MS) * WINDOW_MS;
  const r = db
    .prepare(
      "INSERT INTO faucet_ip_windows (ip_hash, window_start, calls) VALUES (?, ?, 1) ON CONFLICT (ip_hash, window_start) DO UPDATE SET calls = calls + 1 WHERE faucet_ip_windows.calls < ?",
    )
    .run(ipHash, window, limit);
  // Old windows are useless; drop them while we're here (cheap: few rows per hour).
  db.prepare("DELETE FROM faucet_ip_windows WHERE window_start < ?").run(window - WINDOW_MS);
  return Number(r.changes) > 0 ? { ok: true } : { ok: false, retryAt: window + WINDOW_MS };
}

/** Give a slot back when a call is refused before any chain work (the per-address cooldown). */
export function returnFaucetSlot(db: DB, ipHash: string, at = Date.now()): void {
  const window = Math.floor(at / WINDOW_MS) * WINDOW_MS;
  db.prepare("UPDATE faucet_ip_windows SET calls = calls - 1 WHERE ip_hash = ? AND window_start = ? AND calls > 0").run(ipHash, window);
}

export const chainRoutes = new Hono<AppEnv>();

chainRoutes.get("/config", async (c) => {
  const ctx = await chainContext();
  return c.json({ network: TESTNET.name, rpcUrl: TESTNET.rpcUrl, deployments: ctx.d, deploymentSource: ctx.source });
});

/** A company token's saved events, for wallets and auditors whose history is older than the public RPC keeps. Public chain data. */
chainRoutes.get("/events/:token", rateLimit(LIMITS.events, "ip"), (c) => {
  const q = z
    .object({ startLedger: z.coerce.number().int().min(0), endLedger: z.coerce.number().int().min(0), after: z.string().regex(/^[\d-]{1,40}$/).optional() })
    .safeParse(c.req.query());
  if (!q.success) throw new HTTPException(400, { message: "startLedger and endLedger must be ledger numbers" });
  const page = readArchive(c.get("db"), c.req.param("token"), q.data);
  if (!page) throw new HTTPException(404, { message: "No company uses this token" });
  return c.json(page);
});

chainRoutes.post("/faucet", async (c) => {
  const body = await readBody(
    c,
    z.object({
      address: z.string().refine((a) => StrKey.isValidEd25519PublicKey(a), "invalid address"),
      amount: z.string().regex(/^\d{1,9}(\.\d{1,7})?$/, "enter an amount like 100"),
    }),
  );
  const amount = parseAmount(body.amount);
  if (amount <= 0n || amount > FAUCET_MAX) throw new HTTPException(400, { message: "faucet amount must be 0–10,000 tUSDC" });
  const db = c.get("db");
  const ipHash = hashIp(clientIp(c));
  const slot = takeFaucetSlot(db, ipHash);
  if (!slot.ok) {
    const mins = Math.max(1, Math.ceil((slot.retryAt - Date.now()) / 60_000));
    c.header("Retry-After", String(mins * 60));
    throw new HTTPException(429, {
      message: `The test-dollar faucet allows ${FAUCET_PER_IP_PER_HOUR} requests an hour from one network, and this one has used them. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`,
    });
  }
  const last = lastFaucet.get(body.address) ?? 0;
  if (Date.now() - last < FAUCET_COOLDOWN_MS) {
    returnFaucetSlot(db, ipHash);
    throw new HTTPException(429, { message: "faucet cooldown, try again in a few seconds" });
  }
  lastFaucet.set(body.address, Date.now());
  const ctx = await chainContext();
  try {
    const tx = await withLock(ctx.faucet.publicKey, () => faucetPay(ctx.d, ctx.faucet, body.address, amount));
    return c.json({ tx });
  } catch (e) {
    // The IP slot is not given back: calls that fail on chain (fresh keys without a trustline) still cost a signed submission.
    lastFaucet.delete(body.address);
    const msg = String((e as Error).message);
    if (/op_no_trust|NoTrust/i.test(msg)) throw new HTTPException(400, { message: "add a tUSDC trustline first" });
    throw e;
  }
});

chainRoutes.post("/auditor-keys", rateLimit(LIMITS.auditorKey, "ip"), async (c) => {
  const { publicKeyHex } = await readBody(c, z.object({ publicKeyHex: z.string().regex(/^[0-9a-f]{128}$/i, "expected a 64-byte public key, hex") }));
  const ctx = await chainContext();
  const auditorId = randomInt(1_000_000, 2 ** 31 - 1);
  const tx = await withLock(ctx.registryManager.publicKey, () =>
    registerAuditorKey(ctx.d, ctx.registryManager, auditorId, Buffer.from(publicKeyHex, "hex")),
  );
  return c.json({ auditorId, tx });
});
