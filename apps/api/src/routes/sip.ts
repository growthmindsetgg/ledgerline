/**
 * Adjustable SIP routes. Reads only: plans are created and changed by the employee's own
 * signature, in the browser, straight to the SIP contract. The API never signs for a plan.
 *
 * - GET /api/sip/config: the SIP deployment for this app's tUSDC, its test assets and their
 *   simulated feed prices. Public, like the chain it reads.
 * - GET /api/sip/mine: the signed-in person's own plans, quotes, buys and allowance. There is no
 *   route for anyone else's plans: the employer sees nothing here.
 */
import { Hono } from "hono";
import { rpc } from "@stellar/stellar-sdk";
import {
  SIP_DEFAULT_SLIPPAGE_BPS,
  SIP_MAX_ALLOWANCE_LEDGERS,
  SIP_MAX_FEED_SPREAD_BPS,
  SIP_MAX_PRICE_AGE_SECS,
  SIP_MAX_SLIPPAGE_BPS,
  SIP_MAX_STEP_UP_BPS,
  SIP_PERIODS,
  TESTNET,
  plansOf,
  readPlan,
  readQuote,
  sacAllowanceEntry,
  type SipPlan,
  type SipQuote,
} from "@ledgerline/core";
import { requireUser, type AppEnv } from "../auth.ts";
import { chainContext } from "../chain.ts";
import { keeperKeys, readPrices, refreshRunsFromEvents, rescheduleFromQuote, sipDeploymentFor } from "../sip.ts";
import { errMsg } from "../util.ts";

export const sipRoutes = new Hono<AppEnv>();

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

async function deployment() {
  const ctx = await chainContext();
  return sipDeploymentFor(ctx.d.underlying.contractId);
}

sipRoutes.get("/sip/config", async (c) => {
  const dep = await deployment();
  const limits = {
    periods: SIP_PERIODS,
    maxSlippageBps: SIP_MAX_SLIPPAGE_BPS,
    defaultSlippageBps: SIP_DEFAULT_SLIPPAGE_BPS,
    maxFeedSpreadBps: SIP_MAX_FEED_SPREAD_BPS,
    maxPriceAgeSecs: SIP_MAX_PRICE_AGE_SECS,
    maxStepUpBps: SIP_MAX_STEP_UP_BPS,
    maxAllowanceLedgers: SIP_MAX_ALLOWANCE_LEDGERS,
  };
  if (!dep) return c.json({ enabled: false, reason: "No SIP contract is set up for this deployment's tUSDC (run pnpm sip:setup).", limits });
  let prices: Awaited<ReturnType<typeof readPrices>> = [];
  let priceError: string | null = null;
  try {
    prices = await readPrices(dep);
  } catch (e) {
    priceError = errMsg(e);
  }
  return c.json({
    enabled: true,
    simulatedPrices: true,
    keeperConfigured: !!keeperKeys(dep),
    sip: dep.sip,
    underlying: dep.underlying,
    venue: dep.venue,
    feeds: dep.feeds,
    assets: dep.assets.map((a) => ({ ...a, feeds: prices.find((p) => p.asset === a.contractId) ?? null })),
    pools: dep.pools,
    // The lending pool's id. Positions are read from it by the browser; the API keeps none.
    lend: dep.lend ?? null,
    priceError,
    limits,
  });
});

interface Mine {
  plan: SipPlan;
  quote: SipQuote | null;
  lastSkip: { reason: number; at: string } | null;
}

sipRoutes.get("/sip/mine", requireUser, async (c) => {
  const db = c.get("db");
  const me = c.get("user").stellar_address;
  const dep = await deployment();
  if (!dep) return c.json({ enabled: false, plans: [], runs: [], allowance: null });
  const ids = await plansOf(dep.sip, me, TESTNET);
  const plans: Mine[] = await Promise.all(
    ids.map(async (id) => {
      const [plan, quote] = await Promise.all([readPlan(dep.sip, id, TESTNET), readQuote(dep.sip, id, TESTNET).catch(() => null)]);
      const cached = db.prepare("SELECT last_reason, checked_at FROM sip_plans WHERE sip = ? AND plan_id = ?").get(dep.sip, id) as
        | { last_reason: number | null; checked_at: string | null }
        | undefined;
      const lastSkip = cached && cached.last_reason && cached.checked_at ? { reason: cached.last_reason, at: cached.checked_at } : null;
      if (quote) rescheduleFromQuote(db, dep.sip, id, me, plan.status, quote);
      return { plan, quote, lastSkip };
    }),
  );
  try {
    await refreshRunsFromEvents(db, dep, me);
  } catch (e) {
    console.warn("[sip] events:", errMsg(e));
  }
  const runs = db
    .prepare("SELECT plan_id, period, tx_hash, amount_in, amount_out, ran_at FROM sip_runs WHERE sip = ? AND owner = ? ORDER BY ran_at DESC LIMIT 100")
    .all(dep.sip, me);
  const [entry, latest] = await Promise.all([
    sacAllowanceEntry(dep.underlying.contractId, me, dep.sip, TESTNET).catch(() => null),
    new rpc.Server(TESTNET.rpcUrl).getLatestLedger().then((l) => l.sequence),
  ]);
  const allowance = entry
    ? {
        amount: entry.expirationLedger >= latest ? entry.amount : 0n,
        expirationLedger: entry.expirationLedger,
        latestLedger: latest,
        // About 5 seconds a ledger on testnet.
        expiresAt: new Date(Date.now() + (entry.expirationLedger - latest) * 5_000).toISOString(),
        expired: entry.expirationLedger < latest,
      }
    : { amount: 0n, expirationLedger: 0, latestLedger: latest, expiresAt: null, expired: false };
  return c.json(json({ enabled: true, sip: dep.sip, plans: plans.sort((a, b) => b.plan.id - a.plan.id), runs, allowance }));
});
