/**
 * The adjustable SIP keeper (contracts/sip, docs/SIP-SPEC.md).
 *
 * Each tick (Vercel cron /api/cron/sip, or an interval in the local server):
 *  1. moves the two mock price feeds a little, independently, around each test asset's base
 *     price. These prices are SIMULATED: there is no real market behind the test assets;
 *  2. if it holds the liquidity key, trades each Soroswap pool back to the simulated price. People's
 *     buys and sells move a pool and nobody else trades these made-up assets, so without this a few
 *     buys would push the pool past every plan's slippage limit;
 *  3. finds plans on chain, asks `quote` for each due one and submits `execute` when it passes.
 * The keeper key holds only XLM. Stolen, it can run a due buy on the employee's own terms, or not.
 *
 * `sip_plans` and `sip_runs` are caches for the screens (plan ids, the last skip reason, buy
 * transaction hashes). The chain is the record: plan terms, status and totals are read from it.
 * Nothing here writes to the audit log: the employer sees nothing of a plan. Only the plan's owner is told, in
 * their own notifications and without amounts, when it can't buy, is about to end or has ended (tellPlanOwner).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  SIP_FEED_DECIMALS,
  SIP_MAX_SLIPPAGE_BPS,
  SIP_MIN_BUY,
  SIP_TOO_SMALL,
  TESTNET,
  feedAssetScVal,
  ledgerTime,
  planCount,
  prepareInvoke,
  quoteSwap,
  readFeeds,
  readPlan,
  readQuote,
  readReserves,
  rebalanceTrade,
  secretSigner,
  sipArgs,
  sipErrorCode,
  sipRead,
  swap,
  type SipDeployment,
  type SipQuote,
} from "@ledgerline/core";
import { LOCAL_DIR } from "@ledgerline/core/node";
import bundled from "../../../deployments/sip-testnet.json" with { type: "json" };
import { withLock } from "./chain.ts";
import { now, type DB } from "./db.ts";
import { recordJob } from "./jobs.ts";
import { errMsg, notify } from "./util.ts";

const net = TESTNET;

/** The SIP deployment that spends `tusdc`: env, then a local one, then the committed (hosted) one. */
export function sipDeploymentFor(tusdc: string): SipDeployment | null {
  const candidates: SipDeployment[] = [];
  const env = process.env.LEDGERLINE_SIP_DEPLOYMENT;
  if (env) candidates.push(JSON.parse(env) as SipDeployment);
  if (!process.env.VERCEL) {
    for (const n of ["local", "canonical", "hosted"]) {
      const p = join(LOCAL_DIR, `sip-${n}.json`);
      if (existsSync(p)) candidates.push(JSON.parse(readFileSync(p, "utf8")) as SipDeployment);
    }
  }
  candidates.push(bundled as unknown as SipDeployment);
  return candidates.find((c) => c.underlying?.contractId === tusdc) ?? null;
}

export interface KeeperKeys {
  keeper: string;
  feedA: string;
  feedB: string;
  /** Optional: the liquidity account, which trades the test pools back to the simulated price. */
  liquidity?: string;
}

/** Keeper and feed-updater secrets: environment variables, or .local/ for local development. Null if absent or not matching. */
export function keeperKeys(dep: SipDeployment): KeeperKeys | null {
  let k: Partial<KeeperKeys> = {
    keeper: process.env.LEDGERLINE_SIP_KEEPER_SECRET,
    feedA: process.env.LEDGERLINE_SIP_FEED_A_SECRET,
    feedB: process.env.LEDGERLINE_SIP_FEED_B_SECRET,
    liquidity: process.env.LEDGERLINE_SIP_LIQUIDITY_SECRET,
  };
  if (!k.keeper && !process.env.VERCEL) {
    const p = join(LOCAL_DIR, `sip-${dep.appDeployment}-secrets.json`);
    if (existsSync(p)) {
      const s = JSON.parse(readFileSync(p, "utf8")) as KeeperKeys;
      k = { keeper: s.keeper, feedA: s.feedA, feedB: s.feedB, liquidity: s.liquidity };
    }
  }
  if (!k.keeper || !k.feedA || !k.feedB) return null;
  const pk = (s: string) => {
    try {
      return Keypair.fromSecret(s).publicKey();
    } catch {
      return null;
    }
  };
  if (pk(k.keeper) !== dep.keeper || pk(k.feedA) !== dep.feeds.a.updater || pk(k.feedB) !== dep.feeds.b.updater) {
    console.warn("[sip] keeper or feed secrets do not match the SIP deployment; keeper disabled");
    return null;
  }
  if (k.liquidity && pk(k.liquidity) !== dep.liquidityProvider) {
    console.warn("[sip] the liquidity secret does not match the SIP deployment; the pools are left alone");
    k.liquidity = undefined;
  }
  return k as KeeperKeys;
}

// ----- simulated feed prices ---------------------------------------------------------

const SCALE = 10n ** BigInt(SIP_FEED_DECIMALS);
/** Each feed stays within 0.3% of the base price, so the two never differ by more than 0.6% (the contract allows 1%). */
const MAX_DEV_PPM = 3_000;
const STEP_PPM = 1_000;
/** Skip a feed that was written less than this long ago (overlapping cron runs). */
const MIN_UPDATE_GAP_SECS = 60;

export function basePriceUnits(basePrice: string): bigint {
  const [w, f = ""] = basePrice.split(".");
  return BigInt(w!) * SCALE + BigInt((f + "0".repeat(SIP_FEED_DECIMALS)).slice(0, SIP_FEED_DECIMALS) || "0");
}

/** One step of a mean-reverting random walk, kept within MAX_DEV_PPM of `base`. */
export function nextSimulatedPrice(last: bigint | null, base: bigint, rand: () => number = Math.random): bigint {
  const lastDev = last && last > 0n ? Number(((last - base) * 1_000_000n) / base) : 0;
  let dev = Math.round(lastDev * 0.6 + (rand() * 2 - 1) * STEP_PPM);
  dev = Math.max(-MAX_DEV_PPM, Math.min(MAX_DEV_PPM, dev));
  return base + (base * BigInt(dev)) / 1_000_000n;
}

async function lastPrice(feed: string, asset: string): Promise<{ price: bigint; timestamp: number } | null> {
  const v = scValToNative(await sipRead(feed, "lastprice", [feedAssetScVal(asset)], net)) as { price: bigint; timestamp: bigint } | null;
  return v ? { price: BigInt(v.price), timestamp: Number(v.timestamp) } : null;
}

export interface FeedPrice {
  asset: string;
  a: { price: string; timestamp: number } | null;
  b: { price: string; timestamp: number } | null;
}

/** Both feeds' latest prices for every asset (feed decimals: 14). */
export async function readPrices(dep: SipDeployment): Promise<FeedPrice[]> {
  return Promise.all(
    dep.assets.map(async (a) => {
      const [pa, pb] = await Promise.all([lastPrice(dep.feeds.a.id, a.contractId), lastPrice(dep.feeds.b.id, a.contractId)]);
      const fmt = (p: typeof pa) => (p ? { price: p.price.toString(), timestamp: p.timestamp } : null);
      return { asset: a.contractId, a: fmt(pa), b: fmt(pb) };
    }),
  );
}

async function updateFeed(dep: SipDeployment, feed: string, secret: string): Promise<string | null> {
  const signer = secretSigner(secret, net);
  return withLock(signer.publicKey, async () => {
    const lasts = await Promise.all(dep.assets.map((a) => lastPrice(feed, a.contractId)));
    // The ledger's clock: a price this machine's clock puts in the ledger's future is refused.
    const ts = await ledgerTime(net);
    if (lasts.every((l) => l && ts - l.timestamp < MIN_UPDATE_GAP_SECS)) return null;
    const prices = dep.assets.map((a, i) => nextSimulatedPrice(lasts[i]?.price ?? null, basePriceUnits(a.basePrice)));
    const p = await prepareInvoke(
      feed,
      "set_prices",
      [xdr.ScVal.scvVec(dep.assets.map((a) => feedAssetScVal(a.contractId))), xdr.ScVal.scvVec(prices.map(sipArgs.i128)), sipArgs.u64(ts)],
      signer,
      net,
    );
    const r = await p.submit();
    if (!r.ok) throw new Error(`feed update failed on chain (tx ${r.hash})`);
    return r.hash;
  });
}

// ----- pool upkeep ------------------------------------------------------------------------

/** Trade every pool that has drifted from the feeds back to them, with the liquidity account's own stock. */
async function rebalancePools(dep: SipDeployment, secret: string): Promise<{ done: { asset: string; tx: string }[]; errors: string[] }> {
  const signer = secretSigner(secret, net);
  const venue = { router: dep.venue.router, tusdc: dep.underlying.contractId, feeds: dep.feeds };
  const done: { asset: string; tx: string }[] = [];
  const errors: string[] = [];
  for (const a of dep.assets) {
    const pair = dep.pools.find((p) => p.asset === a.code)?.pair;
    if (!pair) continue;
    const drift = async () => {
      const [reserves, feeds] = await Promise.all([readReserves(pair, dep.underlying.contractId, net), readFeeds(dep.feeds, a.contractId, net)]);
      return feeds.problem ? null : rebalanceTrade(reserves.tusdc, reserves.asset, (feeds.low + feeds.high) / 2n);
    };
    try {
      if (!(await drift())) continue;
      const tx = await withLock(signer.publicKey, async () => {
        // Sized again inside the lock: another round may have traded this pool back while this one waited.
        const trade = await drift();
        if (!trade) return null;
        const stock = BigInt(scValToNative(await sipRead(trade.side === "buy" ? dep.underlying.contractId : a.contractId, "balance", [sipArgs.addr(signer.publicKey)], net)) as bigint);
        const amountIn = trade.amountIn < stock ? trade.amountIn : stock;
        if (amountIn <= 0n) throw new Error(`off the simulated price, and the liquidity account has nothing left to ${trade.side} with`);
        const q = await quoteSwap(venue, a.contractId, trade.side, amountIn, SIP_MAX_SLIPPAGE_BPS, net);
        if (q.problem) throw new Error(q.problem);
        return (await swap(venue, a.contractId, q, signer, net)).hash;
      });
      if (tx) done.push({ asset: a.code, tx });
    } catch (e) {
      errors.push(`pool ${a.code}: ${errMsg(e)}`);
    }
  }
  return { done, errors };
}

// ----- plans ---------------------------------------------------------------------------

interface CachedPlan {
  plan_id: number;
  owner: string;
  status: string;
  next_run_at: number | null;
}

const MAX_NEW_PLANS_PER_TICK = 50;

/**
 * Add the plans on chain that aren't in the cache yet, newest first. Every number is checked, not just those above the
 * highest one here: opening the Invest screen adds a plan as well (rescheduleFromQuote), and can do so before an
 * older plan was found. Newest first, so that a plan that can't be read only holds up older ones.
 */
async function syncPlans(db: DB, dep: SipDeployment): Promise<void> {
  const rows = db.prepare("SELECT plan_id FROM sip_plans WHERE sip = ?").all(dep.sip) as { plan_id: number }[];
  const known = new Set(rows.map((r) => Number(r.plan_id)));
  let left = MAX_NEW_PLANS_PER_TICK;
  for (let id = await planCount(dep.sip, net); id > 0 && left > 0; id--) {
    if (known.has(id)) continue;
    left--;
    const p = await readPlan(dep.sip, id, net);
    db.prepare("INSERT OR IGNORE INTO sip_plans (sip, plan_id, owner, status, checked_at) VALUES (?, ?, ?, ?, ?)").run(dep.sip, id, p.owner, p.status, now());
  }
}

/** The latest date the cache keeps. Anyone can make a plan that starts in a billion years, and SQLite can't hand such a number back. */
const cacheable = (next: number | null): number | null => (next === null ? null : Math.min(next, 4_102_444_800) /* 2100 */);

/**
 * When the keeper should next look at a plan, from a fresh quote. The owner can change a plan at any time (edit,
 * skip, pause, resume), so the Invest screen calls this with what it just read; otherwise a resumed or rescheduled
 * plan would wait for the keeper's old date.
 */
export function rescheduleFromQuote(db: DB, sip: string, planId: number, owner: string, planStatus: string, q: SipQuote): void {
  const nowSecs = Math.floor(Date.now() / 1000);
  const status = planStatus === "cancelled" || q.reason === 3 ? "cancelled" : q.reason === 2 ? "paused" : q.reason === 5 ? "ended" : "active";
  const next = q.ok ? nowSecs : q.reason === 4 || q.reason === 6 || q.reason === 7 ? q.nextRunAt : status === "paused" || status === "ended" ? nowSecs + 3_600 : nowSecs;
  db.prepare("INSERT OR IGNORE INTO sip_plans (sip, plan_id, owner, status, checked_at) VALUES (?, ?, ?, ?, ?)").run(sip, planId, owner, status, now());
  db.prepare("UPDATE sip_plans SET status = ?, next_run_at = ? WHERE sip = ? AND plan_id = ?").run(status, cacheable(next), sip, planId);
}

/** Cache a buy (from the keeper, or found in the contract's events) for the screens. */
export function cacheRun(db: DB, sip: string, r: { planId: number; owner: string; period: number; tx: string; amountIn: bigint; amountOut: bigint; at: string }): void {
  db.prepare(
    "INSERT OR IGNORE INTO sip_runs (sip, plan_id, owner, period, tx_hash, amount_in, amount_out, ran_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(sip, r.planId, r.owner, r.period, r.tx, r.amountIn.toString(), r.amountOut.toString(), r.at);
}

const PLAN_NEWS = {
  limit: "A recurring buy is waiting: your plans' spending limit is too low or has ended. Renew it to keep buying.",
  funds: "A recurring buy is waiting: there isn't enough public tUSDC in your account. Add some to keep buying.",
  asset: "A recurring buy is waiting: your account can't hold that asset yet. Open the plan and save it to add the asset.",
  lastBuy: "One of your recurring buy plans just made its last buy before it ends. Extend it to keep buying.",
  ended: "One of your recurring buy plans has ended. Extend it to keep buying.",
} as const;
export type PlanNews = keyof typeof PLAN_NEWS;

/** What a skipped buy means for its owner. Only what they can fix: prices and feeds sort themselves out. */
export const newsFor = (reason: number): PlanNews | null => (reason === 14 ? "limit" : reason === 15 ? "funds" : reason === 16 ? "asset" : null);

const NEWS_AGAIN_DAYS = 7;

/** Tell a plan's owner, and nobody else. The same news at most once a week. */
export const tellPlanOwner = (db: DB, owner: string, news: PlanNews): void => tellInvestor(db, owner, PLAN_NEWS[news], NEWS_AGAIN_DAYS * 86_400_000);

/** Tell the person with this wallet, and nobody else, in each company they're active in. The same words again only after `againMs`. */
export function tellInvestor(db: DB, owner: string, message: string, againMs: number): void {
  const since = new Date(Date.now() - againMs).toISOString();
  const rows = db
    .prepare(
      `SELECT m.workspace_id, m.user_id FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE u.stellar_address = ? AND m.status = 'active' AND NOT EXISTS (
         SELECT 1 FROM notifications n WHERE n.user_id = m.user_id AND n.workspace_id = m.workspace_id AND n.message = ? AND n.created_at > ?)`,
    )
    .all(owner, message, since) as { workspace_id: string; user_id: string }[];
  for (const m of rows) notify(db, m.workspace_id, [m.user_id], "invest", message, "/invest");
}

export interface TickResult {
  skipped?: string;
  feeds?: (string | null)[];
  /** Trades that brought a pool back to the simulated price. */
  pools?: { asset: string; tx: string }[];
  checked: number;
  bought: { planId: number; tx: string }[];
  errors: string[];
}

const MAX_PLANS_PER_TICK = 40;
/** Of plans that aren't due, but weren't looked at for an hour. */
const MAX_RECHECKS_PER_TICK = 10;
/** No new plan is started after this long, so a round ends on its own before Vercel stops it (800 s). */
const ROUND_MS = 8 * 60_000;
/** Only the owner can mend these (limit, balance, asset). Opening the Invest screen after mending one makes the plan due at once. */
const OWNER_WAIT_SECS = 15 * 60;
/** Counted as a problem, so Testing tools and the alerts show it: without the key, pools drift until buys are refused. */
export const NO_LIQUIDITY_KEY = "pools: no usable liquidity key, so drifted pools are not traded back";

/**
 * Look at each plan that is due, the longest-waiting first. One that can't be looked at goes to the back of the line:
 * anyone can create plans, so a few broken ones must never keep the others from their buys. When it is the contract
 * that can't work the plan out, rather than the network, trying again soon won't help: look again in an hour.
 */
export async function eachDuePlan(db: DB, sip: string, look: (p: CachedPlan) => Promise<void>, stopAt = Infinity): Promise<{ checked: number; errors: string[] }> {
  const nowSecs = Math.floor(Date.now() / 1000);
  const columns = "SELECT plan_id, owner, status, MIN(next_run_at, 4102444800) AS next_run_at FROM sip_plans WHERE sip = ? AND status != 'cancelled'";
  const due = db.prepare(`${columns} AND (next_run_at IS NULL OR next_run_at <= ?) ORDER BY checked_at LIMIT ?`).all(sip, nowSecs, MAX_PLANS_PER_TICK) as unknown as CachedPlan[];
  // Also a few plans not looked at for an hour, in case their owner changed them outside the Invest screen.
  const old = db
    .prepare(`${columns} AND next_run_at > ? AND (checked_at IS NULL OR checked_at < ?) ORDER BY checked_at LIMIT ?`)
    .all(sip, nowSecs, new Date(Date.now() - 3_600_000).toISOString(), MAX_RECHECKS_PER_TICK) as unknown as CachedPlan[];
  const errors: string[] = [];
  let checked = 0;
  for (const p of [...due, ...old]) {
    if (Date.now() >= stopAt) break;
    checked++;
    try {
      await look(p);
    } catch (e) {
      errors.push(`plan ${p.plan_id}: ${errMsg(e)}`);
      const next = /simulate quote failed/.test(errMsg(e)) ? nowSecs + 3_600 : p.next_run_at;
      db.prepare("UPDATE sip_plans SET next_run_at = ?, checked_at = ? WHERE sip = ? AND plan_id = ?").run(next, now(), sip, p.plan_id);
    }
  }
  return { checked, errors };
}

/** What to note when a buy threw. The contract's own refusal is a reason; anything else (network, fees, a timeout) is a problem of this round. */
export function refusalOf(e: unknown): number {
  const code = sipErrorCode(e);
  if (code === null) throw e;
  return code;
}

export async function sipTick(db: DB, tusdc: string): Promise<TickResult> {
  const stopAt = Date.now() + ROUND_MS;
  const out: TickResult = { checked: 0, bought: [], errors: [] };
  const dep = sipDeploymentFor(tusdc);
  if (!dep) return { ...out, skipped: "no SIP deployment for this tUSDC" };
  const keys = keeperKeys(dep);
  if (!keys) return { ...out, skipped: "keeper secrets not configured" };

  // 1. Simulated prices, both feeds at once (separate keys).
  out.feeds = await Promise.all(
    [
      [dep.feeds.a.id, keys.feedA],
      [dep.feeds.b.id, keys.feedB],
    ].map(([feed, secret]) =>
      updateFeed(dep, feed!, secret!).catch((e) => {
        out.errors.push(`feed: ${errMsg(e)}`);
        return null;
      }),
    ),
  );

  // 2. Pools people have pushed away from the simulated price.
  if (keys.liquidity) {
    const r = await rebalancePools(dep, keys.liquidity);
    out.pools = r.done;
    out.errors.push(...r.errors);
  } else {
    out.errors.push(NO_LIQUIDITY_KEY);
  }

  // 3. Due plans: quote, then execute.
  try {
    await syncPlans(db, dep);
  } catch (e) {
    out.errors.push(`sync: ${errMsg(e)}`);
  }
  const nowSecs = Math.floor(Date.now() / 1000);
  const keeper = secretSigner(keys.keeper, net);
  const plans = await eachDuePlan(db, dep.sip, async (p) => {
    const q = await readQuote(dep.sip, p.plan_id, net);
    let reason = q.reason;
    const status = q.reason === 3 ? "cancelled" : q.reason === 2 ? "paused" : q.reason === 5 ? "ended" : "active";
    const tooSmall = q.ok && q.amount < SIP_MIN_BUY;
    if (tooSmall) reason = SIP_TOO_SMALL;
    if (q.ok && !tooSmall) {
      const r = await withLock(keeper.publicKey, async () => {
        try {
          const prepared = await prepareInvoke(dep.sip, "execute", [sipArgs.u64(p.plan_id)], keeper, net);
          return await prepared.submit();
        } catch (e) {
          reason = refusalOf(e);
          return null;
        }
      });
      if (r?.ok) {
        const [spent, got] = scValToNative(r.returnValue!) as [bigint, bigint];
        cacheRun(db, dep.sip, { planId: p.plan_id, owner: p.owner, period: q.period, tx: r.hash, amountIn: BigInt(spent), amountOut: BigInt(got), at: now() });
        out.bought.push({ planId: p.plan_id, tx: r.hash });
        reason = 0;
      } else if (r && !r.ok) {
        out.errors.push(`plan ${p.plan_id}: execute failed on chain (tx ${r.hash})`);
      }
    }
    // After a buy, or when waiting for a later period: look again at the next period. Paused or ended (it can
    // be resumed or extended): hourly. Any other refusal (feeds, allowance, balance): at the next tick.
    let after: number | null = null;
    let news = newsFor(reason);
    if (status === "ended" && p.status !== "ended") news = "ended";
    if (reason === 0 && q.ok) {
      after = await readQuote(dep.sip, p.plan_id, net).then((x) => x.nextRunAt, () => null);
      const endAt = after === null ? null : await readPlan(dep.sip, p.plan_id, net).then((x) => x.terms.endAt, () => null);
      if (after !== null && endAt !== null && after >= endAt) news = "lastBuy";
    }
    else if (status === "paused" || status === "ended") after = nowSecs + 3_600;
    else if (q.reason === 4 || q.reason === 6 || q.reason === 7) after = q.nextRunAt;
    else if (tooSmall) after = nowSecs + 3_600;
    else if (newsFor(reason)) after = nowSecs + OWNER_WAIT_SECS;
    db.prepare("UPDATE sip_plans SET status = ?, last_reason = ?, next_run_at = ?, checked_at = ? WHERE sip = ? AND plan_id = ?").run(
      status,
      reason,
      cacheable(after),
      now(),
      dep.sip,
      p.plan_id,
    );
    if (news) tellPlanOwner(db, p.owner, news);
  }, stopAt);
  out.checked = plans.checked;
  out.errors.push(...plans.errors);
  // 4. Buys nobody noted: made by another runner, or by a round that was stopped before it could.
  try {
    await scanRuns(db, dep);
  } catch (e) {
    out.errors.push(`history: ${errMsg(e)}`);
  }
  if (out.errors.length) console.warn("[sip] tick:", out.errors.join("; "));
  return out;
}

export function startSipKeeper(db: DB, tusdc: string, everyMs: number): () => void {
  // One at a time: on a busy network a round can wait longer than `everyMs`.
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    await recordJob(db, "sip", () => sipTick(db, tusdc), (r) => r.errors.length).catch((e) => console.error("[sip]", e));
    running = false;
  };
  // The first round comes soon after a start: otherwise restarts closer together than `everyMs` would let prices go stale.
  const first = setTimeout(tick, Math.min(5_000, everyMs));
  const h = setInterval(tick, everyMs);
  return () => {
    clearTimeout(first);
    clearInterval(h);
  };
}

// ----- history from chain events ----------------------------------------------------------

/** How far back each instance has already looked for an owner's buys, so later views only read new ledgers. */
const scannedTo = new Map<string, number>();
/** The public RPC reads at most 10,000 ledgers (about 14 hours) per getEvents call. */
const EVENT_CHUNK = 10_000;

function cacheEvent(db: DB, sip: string, owner: string, ev: rpc.Api.EventResponse): void {
  const v = scValToNative(ev.value) as { id: bigint; period: bigint; amount_in: bigint; amount_out: bigint };
  cacheRun(db, sip, {
    planId: Number(v.id),
    owner,
    period: Number(v.period),
    tx: ev.txHash,
    amountIn: BigInt(v.amount_in),
    amountOut: BigInt(v.amount_out),
    at: ev.ledgerClosedAt,
  });
}

/** The public RPC keeps about a week of events (120,960 ledgers). */
const KEPT_LEDGERS = 110_000;
const EVENT_PAGE = 200;

/** Where to read next after a page: past the range, or, when the page was full, the ledger it stopped in. */
export const nextLedger = (from: number, to: number, ledgers: number[], page: number): number =>
  ledgers.length < page ? to + 1 : Math.max(from + 1, ledgers[ledgers.length - 1]!);

/** Everybody's buys since the last look, from the contract's events. How far it got is kept in the database, so no restart loses one. */
async function scanRuns(db: DB, dep: SipDeployment): Promise<void> {
  const server = new rpc.Server(net.rpcUrl);
  const latest = (await server.getLatestLedger()).sequence;
  const saved = (db.prepare("SELECT next_ledger FROM sip_scans WHERE sip = ?").get(dep.sip) as { next_ledger: number } | undefined)?.next_ledger;
  const bought = xdr.ScVal.scvSymbol("sip_bought").toXDR("base64");
  let from = Math.max(1, latest - KEPT_LEDGERS, saved ?? 0);
  for (let calls = 0; from <= latest && calls < 4; calls++) {
    const to = Math.min(latest, from + EVENT_CHUNK - 1);
    const res = await server.getEvents({ startLedger: from, endLedger: to + 1, filters: [{ type: "contract", contractIds: [dep.sip], topics: [[bought, "*"]] }], limit: EVENT_PAGE });
    for (const ev of res.events) cacheEvent(db, dep.sip, String(scValToNative(ev.topic[1]!)), ev);
    from = nextLedger(from, to, res.events.map((ev) => ev.ledger), EVENT_PAGE);
  }
  // The last few again next time, in case the newest was still closing. Never backwards: another instance may have got further.
  db.prepare("INSERT INTO sip_scans (sip, next_ledger) VALUES (?, ?) ON CONFLICT (sip) DO UPDATE SET next_ledger = MAX(next_ledger, excluded.next_ledger)").run(dep.sip, from > latest ? Math.max(1, latest - 5) : from);
}

/**
 * Buys of `owner` found in the contract's events, cached into sip_runs. The keeper caches its own buys as it makes
 * them; this fills in buys made by any other runner. The first view on an instance reads back about 42 hours
 * (three calls); later views read only the ledgers since.
 */
export async function refreshRunsFromEvents(db: DB, dep: SipDeployment, owner: string): Promise<void> {
  const server = new rpc.Server(net.rpcUrl);
  const latest = (await server.getLatestLedger()).sequence;
  const key = `${dep.sip}:${owner}`;
  const topic = [xdr.ScVal.scvSymbol("sip_bought").toXDR("base64"), sipArgs.addr(owner).toXDR("base64")];
  // Never further back than that: the RPC refuses ledgers it no longer has. scanRuns covers the gap.
  let from = Math.max(1, latest - 3 * EVENT_CHUNK, scannedTo.get(key) ?? 0);
  for (let calls = 0; from <= latest && calls < 4; calls++) {
    const to = Math.min(latest, from + EVENT_CHUNK - 1);
    const res = await server.getEvents({ startLedger: from, endLedger: to + 1, filters: [{ type: "contract", contractIds: [dep.sip], topics: [topic] }], limit: 200 });
    for (const ev of res.events) cacheEvent(db, dep.sip, owner, ev);
    from = to + 1;
  }
  // Re-read the last few ledgers next time, in case the newest one was still closing.
  scannedTo.set(key, Math.max(1, from - 5));
}
