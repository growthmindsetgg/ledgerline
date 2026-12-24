/**
 * One-off buys and sells, lending and borrowing on the Invest screen. Browser-safe, and the only
 * place these transactions are built: the web app and `pnpm judge:invest` call the same functions.
 *
 * - A swap goes straight to the Soroswap router, signed by the person's own wallet. No Ledgerline
 *   contract is involved and nothing is approved, so no allowance is left behind.
 * - Lending and borrowing use contracts/lend (docs/LEND-SPEC.md). Positions, health and liquidation
 *   prices are read from that contract, never stored by Ledgerline.
 *
 * Everything here runs on Stellar testnet with test assets and simulated prices.
 */
import { Asset, Keypair, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Signer } from "stellar-confidential-token-sdk";
import { formatAmount } from "./amounts.ts";
import { TESTNET, type NetworkConfig } from "./network.ts";
import {
  SIP_DEFAULT_SLIPPAGE_BPS,
  SIP_FEED_DECIMALS,
  SIP_MAX_FEED_SPREAD_BPS,
  SIP_MAX_PRICE_AGE_SECS,
  SIP_MAX_SLIPPAGE_BPS,
  feedAssetScVal,
  ledgerTime,
  prepareInvoke,
  sipArgs,
  sipErrorCode,
  sipRead,
  sipUnits,
} from "./sip.ts";

const { i128, u64, u32, addr } = sipArgs;
const BPS = 10_000n;
const UNIT = 10_000_000n;
const I128_MAX = 2n ** 127n - 1n;
const big = (v: unknown) => BigInt(v as bigint | number);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

// ----- prices -------------------------------------------------------------------------------

export interface FeedIds {
  a: { id: string };
  b: { id: string };
}

/** Both feeds' prices for one asset, as tUSDC units per whole asset. `problem` says why they can't be used. */
export interface FeedPair {
  low: bigint;
  high: bigint;
  problem: string | null;
}

/** The rule every contract here uses: both prices present, fresh, and within 1% of each other. Prices have 14 decimals. */
export function checkFeeds(a: { price: bigint; timestamp: number } | null, b: { price: bigint; timestamp: number } | null, now: number): FeedPair {
  const none = (problem: string): FeedPair => ({ low: 0n, high: 0n, problem });
  if (!a || !b || a.price <= 0n || b.price <= 0n) return none(LEND_REASONS[804]!);
  const [low, high] = a.price < b.price ? [a.price, b.price] : [b.price, a.price];
  const scale = 10n ** BigInt(SIP_FEED_DECIMALS - 7);
  const pair = { low: low / scale, high: ceilDiv(high, scale) };
  if (now - Math.min(a.timestamp, b.timestamp) > SIP_MAX_PRICE_AGE_SECS) return { ...pair, problem: LEND_REASONS[805]! };
  if ((high - low) * BPS > BigInt(SIP_MAX_FEED_SPREAD_BPS) * low) return { ...pair, problem: LEND_REASONS[806]! };
  return { ...pair, problem: null };
}

export async function readFeeds(feeds: FeedIds, asset: string, net: NetworkConfig = TESTNET): Promise<FeedPair> {
  const one = async (feed: string) => {
    const v = scValToNative(await sipRead(feed, "lastprice", [feedAssetScVal(asset)], net)) as { price: bigint; timestamp: bigint } | null;
    return v ? { price: big(v.price), timestamp: Number(v.timestamp) } : null;
  };
  const [a, b, now] = await Promise.all([one(feeds.a.id), one(feeds.b.id), ledgerTime(net)]);
  return checkFeeds(a, b, now);
}

// ----- buy and sell ------------------------------------------------------------------------------

export type SwapSide = "buy" | "sell";
/** A signed swap can only be used for this long. */
export const SWAP_DEADLINE_SECS = 300;

export interface SwapQuote {
  side: SwapSide;
  /** tUSDC when buying, the asset when selling. */
  amountIn: bigint;
  /** What the pool would pay for it now, its 0.3% fee included. */
  estimatedOut: bigint;
  /** What the feeds say it is worth. */
  fairOut: bigint;
  /** The least the router may deliver. Enforced on chain by the router. */
  minOut: bigint;
  /** How much less than the feeds the pool pays, in basis points (negative: more). */
  belowFeedsBps: number;
  slippageBps: number;
  feeds: FeedPair;
  /** Why this swap should not be signed, or null. */
  problem: string | null;
}

/**
 * The minimum received, from the pool's estimate and the feeds.
 *
 * The estimate alone is not enough: if someone has just pushed the pool's price, the estimate is
 * already bad and a minimum taken from it protects nothing. So the minimum is the stricter of the
 * two, each less the slippage, and a pool paying less than that is refused. As in the SIP contract,
 * the feed that asks more of the pool counts: the lower price for a buy, the higher for a sale.
 */
export function swapTerms(side: SwapSide, amountIn: bigint, estimatedOut: bigint, feeds: FeedPair, slippageBps: number = SIP_DEFAULT_SLIPPAGE_BPS): SwapQuote {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > SIP_MAX_SLIPPAGE_BPS) throw new Error("The price change you accept must be between 0% and 3%.");
  const keep = BPS - BigInt(slippageBps);
  const fairOut = feeds.low > 0n && feeds.high > 0n ? (side === "buy" ? ceilDiv(amountIn * UNIT, feeds.low) : ceilDiv(amountIn * feeds.high, UNIT)) : 0n;
  const fromFeeds = ceilDiv(fairOut * keep, BPS);
  const fromPool = ceilDiv(estimatedOut * keep, BPS);
  const minOut = fromFeeds > fromPool ? fromFeeds : fromPool;
  const belowFeedsBps = fairOut > 0n ? Number(((fairOut - estimatedOut) * BPS) / fairOut) : 0;
  let problem: string | null = null;
  if (amountIn <= 0n) problem = "Enter more than zero.";
  else if (feeds.problem) problem = `${feeds.problem}. Try again in a few minutes.`;
  else if (estimatedOut <= 0n) problem = "This amount is too small to trade.";
  else if (estimatedOut < minOut) problem = `This trade gives ${(belowFeedsBps / 100).toFixed(2)}% less than the market price, more than the ${(slippageBps / 100).toString()}% you accept. Try a smaller amount, or again in a few minutes.`;
  return { side, amountIn, estimatedOut, fairOut, minOut, belowFeedsBps, slippageBps, feeds, problem };
}

export interface SwapVenue {
  router: string;
  /** The tUSDC contract. */
  tusdc: string;
  feeds: FeedIds;
}

const swapPath = (v: SwapVenue, asset: string, side: SwapSide) => (side === "buy" ? [v.tusdc, asset] : [asset, v.tusdc]);

/** Ask the Soroswap router and both feeds what a swap would give now. */
export async function quoteSwap(v: SwapVenue, asset: string, side: SwapSide, amountIn: bigint, slippageBps: number = SIP_DEFAULT_SLIPPAGE_BPS, net: NetworkConfig = TESTNET): Promise<SwapQuote> {
  const path = xdr.ScVal.scvVec(swapPath(v, asset, side).map(addr));
  const [out, feeds] = await Promise.all([
    amountIn > 0n
      ? sipRead(v.router, "router_get_amounts_out", [i128(amountIn), path], net).then(
          (r) => big((scValToNative(r) as bigint[]).at(-1) ?? 0n),
          (e) => {
            // Amounts too small to give anything out.
            if ([510, 512, 513].includes(sipErrorCode(e) ?? 0)) return 0n;
            throw e;
          },
        )
      : Promise.resolve(0n),
    readFeeds(v.feeds, asset, net),
  ]);
  return swapTerms(side, amountIn, out, feeds, slippageBps);
}

export interface Done {
  hash: string;
  returnValue?: xdr.ScVal;
}

async function send(contract: string, method: string, args: xdr.ScVal[], signer: Signer, net: NetworkConfig): Promise<Done> {
  const r = await (await prepareInvoke(contract, method, args, signer, net)).submit();
  if (!r.ok) throw new Error(`The network refused this after it was signed, so nothing changed (tx ${r.hash}).`);
  return r;
}

/** Sign and send a quoted swap. Returns what was delivered. The router refuses anything below `minOut`. */
export async function swap(v: SwapVenue, asset: string, q: SwapQuote, signer: Signer, net: NetworkConfig = TESTNET): Promise<{ hash: string; amountOut: bigint }> {
  if (q.problem) throw new Error(q.problem);
  if (q.minOut <= 0n) throw new Error("This trade has no minimum, so it was not sent.");
  const deadline = (await ledgerTime(net)) + SWAP_DEADLINE_SECS;
  const path = xdr.ScVal.scvVec(swapPath(v, asset, q.side).map(addr));
  const r = await send(v.router, "swap_exact_tokens_for_tokens", [i128(q.amountIn), i128(q.minOut), path, addr(signer.publicKey), u64(deadline)], signer, net);
  return { hash: r.hash, amountOut: big((scValToNative(r.returnValue!) as bigint[]).at(-1)) };
}

/** Integer square root, rounded down. */
function sqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << (BigInt(n.toString(2).length + 1) / 2n);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** Leave a pool alone while its price is within 0.25% of the feeds. */
export const REBALANCE_TOLERANCE_BPS = 25n;

/**
 * The trade that brings a pool's price back to the feeds', or null when it is close enough. The test
 * assets have no other market, so nobody else trades the pools back after people buy or sell.
 */
export function rebalanceTrade(reserveTusdc: bigint, reserveAsset: bigint, price: bigint): { side: SwapSide; amountIn: bigint } | null {
  if (reserveTusdc <= 0n || reserveAsset <= 0n || price <= 0n) return null;
  const spot = (reserveTusdc * UNIT) / reserveAsset;
  const off = spot > price ? spot - price : price - spot;
  if (off * BPS <= REBALANCE_TOLERANCE_BPS * price) return null;
  // At constant product k, the pool's price equals `price` when it holds sqrt(k * price) tUSDC.
  const target = sqrt((reserveTusdc * reserveAsset * price) / UNIT);
  if (target <= 0n) return null;
  if (spot > price) return { side: "sell", amountIn: (reserveTusdc * reserveAsset) / target - reserveAsset };
  return { side: "buy", amountIn: target - reserveTusdc };
}

/** A Soroswap pair's reserves. */
export async function readReserves(pair: string, tusdc: string, net: NetworkConfig = TESTNET): Promise<{ tusdc: bigint; asset: bigint }> {
  const [r, t0] = await Promise.all([sipRead(pair, "get_reserves", [], net), sipRead(pair, "token_0", [], net)]);
  const [r0, r1] = (scValToNative(r) as bigint[]).map(big) as [bigint, bigint];
  return String(scValToNative(t0)) === tusdc ? { tusdc: r0, asset: r1 } : { tusdc: r1, asset: r0 };
}

// ----- lend and borrow ---------------------------------------------------------------------------------

export interface LendMarketParams {
  asset: string;
  /** Most that can be borrowed, as a share of the collateral's value. */
  ltvBps: number;
  /** The loan can be liquidated once the debt is above this share. */
  liqBps: number;
  /** Extra collateral a liquidator receives. */
  bonusBps: number;
  /** Most tUSDC (units) everyone together may borrow against the asset. */
  debtCap: bigint;
  /** No new borrowing above this price (tUSDC units per whole asset). */
  maxPrice: bigint;
}

export interface LendDeployment {
  contractId: string;
  /** The project's own supply and loan, there so the pool has money to lend and a rate to earn. */
  seededBy: string;
}

export interface LendPool {
  supplied: bigint;
  borrowed: bigint;
  /** tUSDC free to borrow or withdraw now. */
  cash: bigint;
  utilisationBps: number;
  borrowRateBps: number;
  supplyRateBps: number;
  markets: (LendMarketParams & { collateral: bigint; borrowed: bigint })[];
}

export interface LendLoan {
  asset: string;
  collateral: bigint;
  debt: bigint;
  /** 0, or the contract code that says why the price blocks borrowing and unlocking. */
  priceReason: number;
  /** The lower feed price, tUSDC units per whole asset; 0 when unusable. */
  price: bigint;
  value: bigint;
  borrowLimit: bigint;
  liqLimit: bigint;
  canBorrow: bigint;
  /** 10000 = at the liquidation limit; higher is safer. 0 without a debt or a price. */
  healthBps: bigint;
  /** Liquidation is possible below this price; 0 without a debt. */
  liqPrice: bigint;
}

export interface LendAccount {
  supplied: bigint;
  collateralValue: bigint;
  borrowed: bigint;
  lowestHealthBps: bigint;
  loans: LendLoan[];
}

/** Loans of up to 100 tUSDC may be closed in one go (SMALL_LOAN in the contract). */
export const LEND_SMALL_LOAN = 100n * UNIT;

/** contracts/lend `Error` codes, in plain words. */
export const LEND_REASONS: Record<number, string> = {
  801: "The lending contract was set up wrongly",
  802: "This asset can't be locked for a loan",
  803: "Enter an amount above zero",
  804: "There is no price for this asset right now",
  805: "Prices are out of date right now",
  806: "The two price sources disagree right now",
  807: "The price can't be trusted right now",
  808: "The price is far above normal, so borrowing against this asset is on hold",
  809: "That is more than you can borrow with this much locked",
  810: "Borrowers have that money right now. Take less, or try again later",
  811: "That is more than you have lent",
  812: "That is more than this loan has locked",
  813: "Loans against this asset have reached their limit for now",
  814: "Nothing is owed on this loan",
  815: "This loan is safe, so its locked asset can't be sold",
  816: "The money didn't arrive in full",
  817: "That amount is too large",
};

/** Router and token errors people can run into here. Token codes are the Stellar Asset Contract's. */
const OTHER_REASONS: Record<number, string> = {
  10: "There isn't enough in your account for this",
  13: "Your account can't hold this asset yet",
  503: "The approval took too long, so the price expired",
  507: "The price moved past your minimum",
};

/** A refusal in plain words, or null when the error is not a known contract refusal. */
export function investReason(e: unknown): string | null {
  const c = sipErrorCode(e);
  const text = c === null ? undefined : (LEND_REASONS[c] ?? OTHER_REASONS[c]);
  return text ? `${text}. Nothing was sent.` : null;
}

function field(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })),
  );
}

export function marketParamsToScVal(p: LendMarketParams): xdr.ScVal {
  return field({
    asset: addr(p.asset),
    ltv_bps: u32(p.ltvBps),
    liq_bps: u32(p.liqBps),
    bonus_bps: u32(p.bonusBps),
    debt_cap: i128(p.debtCap),
    max_price: i128(p.maxPrice),
  });
}

type Native = Record<string, unknown>;

export async function readLendPool(lend: string, net: NetworkConfig = TESTNET): Promise<LendPool> {
  const p = scValToNative(await sipRead(lend, "pool", [], net)) as Native;
  return {
    supplied: big(p.supplied),
    borrowed: big(p.borrowed),
    cash: big(p.cash),
    utilisationBps: Number(p.utilisation_bps),
    borrowRateBps: Number(p.borrow_rate_bps),
    supplyRateBps: Number(p.supply_rate_bps),
    markets: (p.markets as Native[]).map((m) => {
      const q = m.params as Native;
      return {
        asset: String(q.asset),
        ltvBps: Number(q.ltv_bps),
        liqBps: Number(q.liq_bps),
        bonusBps: Number(q.bonus_bps),
        debtCap: big(q.debt_cap),
        maxPrice: big(q.max_price),
        collateral: big(m.collateral),
        borrowed: big(m.borrowed),
      };
    }),
  };
}

export async function readLendAccount(lend: string, owner: string, net: NetworkConfig = TESTNET): Promise<LendAccount> {
  const a = scValToNative(await sipRead(lend, "account", [addr(owner)], net)) as Native;
  return {
    supplied: big(a.supplied),
    collateralValue: big(a.collateral_value),
    borrowed: big(a.borrowed),
    lowestHealthBps: big(a.lowest_health_bps),
    loans: (a.loans as Native[]).map((l) => ({
      asset: String(l.asset),
      collateral: big(l.collateral),
      debt: big(l.debt),
      priceReason: Number(l.price_reason),
      price: big(l.price),
      value: big(l.value),
      borrowLimit: big(l.borrow_limit),
      liqLimit: big(l.liq_limit),
      canBorrow: big(l.can_borrow),
      healthBps: big(l.health_bps),
      liqPrice: big(l.liq_price),
    })),
  };
}

export const lendSupply = (lend: string, amount: bigint, s: Signer, net: NetworkConfig = TESTNET) => send(lend, "supply", [addr(s.publicKey), i128(amount)], s, net);

/** `amount` null takes everything, interest included. */
export const lendWithdraw = (lend: string, amount: bigint | null, s: Signer, net: NetworkConfig = TESTNET) =>
  send(lend, "withdraw", [addr(s.publicKey), i128(amount ?? I128_MAX)], s, net);

/** Lock `lock` of the asset and borrow `amount` tUSDC in one signature. Either may be 0. */
export const lendBorrow = (lend: string, asset: string, lock: bigint, amount: bigint, s: Signer, net: NetworkConfig = TESTNET) =>
  send(lend, "borrow", [addr(s.publicKey), addr(asset), i128(lock), i128(amount)], s, net);

/** Repay `amount` tUSDC and take `unlock` collateral back (null: all of it) in one signature. */
export const lendRepay = (lend: string, asset: string, amount: bigint, unlock: bigint | null, s: Signer, net: NetworkConfig = TESTNET) =>
  send(lend, "repay", [addr(s.publicKey), addr(asset), i128(amount), i128(unlock ?? I128_MAX)], s, net);

export const lendLiquidate = (lend: string, owner: string, asset: string, amount: bigint, s: Signer, net: NetworkConfig = TESTNET) =>
  send(lend, "liquidate", [addr(s.publicKey), addr(owner), addr(asset), i128(amount)], s, net);

/**
 * What to sign to close a loan. Interest keeps accruing until the ledger closes, so this adds about an
 * hour of it at the pool's highest rate; the contract returns what isn't needed in the same transaction.
 */
export const repayAllAmount = (debt: bigint): bigint => debt + ceilDiv(debt * 6n, 100_000n) + 10n;

/** What a loan would look like with this collateral and debt, by the contract's own rules. For previews before signing. */
export function previewLoan(m: LendMarketParams, collateral: bigint, debt: bigint, price: bigint): { value: bigint; limit: bigint; healthBps: bigint; liqPrice: bigint; withinLimit: boolean } {
  const value = (collateral * price) / UNIT;
  const limit = (value * BigInt(m.ltvBps)) / BPS;
  const liqLimit = (value * BigInt(m.liqBps)) / BPS;
  return {
    value,
    limit,
    healthBps: debt > 0n ? (liqLimit * BPS) / debt : 0n,
    liqPrice: debt > 0n && collateral > 0n ? ceilDiv(debt * UNIT * BPS, collateral * BigInt(m.liqBps)) : 0n,
    withinLimit: debt <= limit,
  };
}

// ----- what an account holds -----------------------------------------------------------------------------

/** Balances of classic assets from the ledger itself, by contract id. null: the account can't hold it yet (no trustline). */
export async function readHoldings(address: string, assets: { code: string; issuer: string; contractId: string }[], net: NetworkConfig = TESTNET): Promise<Record<string, bigint | null>> {
  const keys = assets.map((a) =>
    xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(address).xdrAccountId(), asset: new Asset(a.code, a.issuer).toTrustLineXDRObject() })),
  );
  const res = await new rpc.Server(net.rpcUrl).getLedgerEntries(...keys);
  const out: Record<string, bigint | null> = {};
  assets.forEach((a, i) => {
    const key = keys[i]!.toXDR("base64");
    const e = res.entries.find((x) => x.key.toXDR("base64") === key);
    out[a.contractId] = e ? BigInt(e.val.trustLine().balance().toString()) : null;
  });
  return out;
}

// ----- one person's whole position ----------------------------------------------------------------------------

export interface AssetPosition {
  asset: string;
  /** Lower feed price, tUSDC units per whole asset; null when no price can be used. */
  price: bigint | null;
  held: bigint;
  heldValue: bigint;
  loan: LendLoan | null;
}

export interface PositionSummary {
  /** Test assets in the wallet, at the lower feed price. */
  held: bigint;
  supplied: bigint;
  collateral: bigint;
  borrowed: bigint;
  /** held + supplied + collateral - borrowed. */
  net: bigint;
  lowestHealthBps: bigint;
  /** The loan with the lowest health. Each loan is liquidated on its own, so this is the one to watch. */
  weakest: LendLoan | null;
  /** Some amount could not be valued, so the totals leave it out. */
  incomplete: boolean;
  assets: AssetPosition[];
}

/** Add up what was read from chain, across the assets. Pure: no figure here is stored anywhere. */
export function summarisePositions(assets: string[], holdings: Record<string, bigint | null>, prices: Record<string, FeedPair | undefined>, account: LendAccount | null): PositionSummary {
  let incomplete = false;
  let weakest: LendLoan | null = null;
  const rows = assets.map((asset): AssetPosition => {
    const feed = prices[asset];
    const price = feed && !feed.problem ? feed.low : null;
    const held = holdings[asset] ?? 0n;
    const loan = account?.loans.find((l) => l.asset === asset) ?? null;
    if (held > 0n && price === null) incomplete = true;
    if (loan && loan.collateral > 0n && loan.price === 0n) incomplete = true;
    if (loan && loan.debt > 0n && loan.price > 0n && (!weakest || loan.healthBps < weakest.healthBps)) weakest = loan;
    return { asset, price, held, heldValue: price === null ? 0n : (held * price) / UNIT, loan };
  });
  const held = rows.reduce((s, r) => s + r.heldValue, 0n);
  const supplied = account?.supplied ?? 0n;
  const collateral = account?.collateralValue ?? 0n;
  const borrowed = account?.borrowed ?? 0n;
  return { held, supplied, collateral, borrowed, net: held + supplied + collateral - borrowed, lowestHealthBps: account?.lowestHealthBps ?? 0n, weakest, incomplete, assets: rows };
}

/** 1.00 = at the liquidation limit. "9.99+" hides digits that mean nothing. */
export const healthText = (bps: bigint): string => (bps >= 100_000n ? "10+" : (Number(bps) / 10_000).toFixed(2));

export type HealthLevel = "safe" | "watch" | "risk";
/** Bands for screens: below 1.10 a 9% price fall can liquidate the loan, below 1.35 a 26% fall can. */
export const healthLevel = (bps: bigint): HealthLevel => (bps < 11_000n ? "risk" : bps < 13_500n ? "watch" : "safe");

/** A price in tUSDC per whole asset, to 2 decimals. */
export const priceText = (units: bigint): string => formatAmount(units);
/** An asset amount, up to 4 decimals. */
export const assetText = (units: bigint): string => sipUnits(units);
