/**
 * Adjustable SIP (contracts/sip): the shared description of a SIP deployment, ScVal
 * encoders and decoders for its types, and plain-words reasons for every refusal.
 * Browser-safe: used by the web app, the API keeper and the scripts.
 *
 * Everything here runs on Stellar testnet with test assets and simulated prices.
 */
import { Account, Address, BASE_FEE, Contract, SorobanDataBuilder, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Signer } from "stellar-confidential-token-sdk";
import type { LendDeployment } from "./invest.ts";
import { TESTNET, type NetworkConfig } from "./network.ts";
import { MAX_INCLUSION_FEE, TxFailedError, sendAndWait, simulateCall, validFor } from "./tx.ts";

/** The only periods the contract accepts: every 1, 2 and 4 weeks. Never "monthly". */
export const SIP_PERIODS = [
  { secs: 604_800, label: "Every week" },
  { secs: 1_209_600, label: "Every 2 weeks" },
  { secs: 2_419_200, label: "Every 4 weeks" },
] as const;
export const SIP_MAX_SLIPPAGE_BPS = 300;
export const SIP_DEFAULT_SLIPPAGE_BPS = 100;
export const SIP_MAX_FEED_SPREAD_BPS = 100;
export const SIP_MAX_PRICE_AGE_SECS = 600;
export const SIP_MAX_STEP_UP_BPS = 5_000;
/** Testnet's longest allowance (and entry) lifetime, about 180 days of 5-second ledgers. */
export const SIP_MAX_ALLOWANCE_LEDGERS = 3_110_400;
/** Feed prices carry 14 decimals (as Reflector does). */
export const SIP_FEED_DECIMALS = 14;

export interface SipAsset {
  /** Classic asset code, e.g. tGOLDTEST. Always a test asset, never a real ticker. */
  code: string;
  issuer: string;
  /** Its Stellar Asset Contract. */
  contractId: string;
  /** Plain name for screens, e.g. "Test gold". */
  name: string;
  /** Centre of the simulated price, in tUSDC (decimal string). */
  basePrice: string;
  decimals: number;
}

export interface SipDeployment {
  network: "testnet";
  deployedAt: string;
  /** Which Ledgerline deployment's tUSDC this SIP spends: "hosted" (the live site), "canonical" or "local". */
  appDeployment: string;
  /** The tUSDC SAC every plan spends. Must equal the app deployment's underlying contract. */
  underlying: { asset: string; contractId: string };
  /** The SIP contract the app uses. Its venue is the Soroswap testnet router. */
  sip: string;
  venue: { kind: "soroswap"; router: string; factory: string; source: string };
  /** Two independent mock SEP-40 feeds. Prices are simulated by the keeper. */
  feeds: { a: { id: string; updater: string }; b: { id: string; updater: string } };
  assets: SipAsset[];
  pools: { asset: string; pair: string }[];
  /** Holds only XLM; submits quote-then-execute. */
  keeper: string;
  liquidityProvider: string;
  /** A second SIP instance for the judge's attack runs: a mock venue that can lie and two feeds the judge controls. */
  attack: { sip: string; venue: string; feeds: { a: string; b: string }; asset: string; lend?: string };
  /** The lending pool (contracts/lend) for the same tUSDC, feeds and assets. Absent on deployments made before it existed. */
  lend?: LendDeployment;
  wasmHashes: Record<string, string>;
  txs: { label: string; hash: string }[];
}

/** Gitignored keys for a SIP deployment (.local/sip-<name>-secrets.json). */
export interface SipSecrets {
  deployer: string;
  assetIssuer: string;
  feedA: string;
  feedB: string;
  keeper: string;
  liquidity: string;
  attackAdmin: string;
  attackFeedA: string;
  attackFeedB: string;
}

export interface SipTerms {
  asset: string;
  /** tUSDC units (7 decimals) per run, before step-up. */
  amount: bigint;
  periodSecs: number;
  startAt: number;
  endAt: number;
  maxSlippageBps: number;
  /** tUSDC units per one whole asset, or null. */
  maxPrice: bigint | null;
  stepUpBps: number;
  maxAmount: bigint;
}

export type SipStatus = "active" | "paused" | "cancelled";

export interface SipPlan {
  id: number;
  owner: string;
  terms: SipTerms;
  status: SipStatus;
  lastPeriod: number | null;
  skipPeriod: number | null;
  runs: number;
  totalIn: bigint;
  totalOut: bigint;
  lastRunAt: number;
  createdAt: number;
}

const YEAR_SECS = 31_536_000;

/** What one buy costs in the period starting at `periodStart`: the contract's `stepped_amount`. */
export function steppedAmount(t: Pick<SipTerms, "amount" | "startAt" | "stepUpBps" | "maxAmount">, periodStart: number): bigint {
  if (t.stepUpBps === 0) return t.amount;
  const years = Math.floor(Math.max(0, periodStart - t.startAt) / YEAR_SECS);
  let a = t.amount;
  for (let y = 0; y < years && a < t.maxAmount; y++) a += (a * BigInt(t.stepUpBps)) / 10_000n;
  return a > t.maxAmount ? t.maxAmount : a;
}

/**
 * The most a plan can spend from `now` up to and including `until`, by the contract's schedule: one buy a period,
 * the current period's now if it isn't used, none at or after the end. Times are unix seconds.
 */
export function plannedSpend(
  plan: Pick<SipPlan, "status" | "lastPeriod" | "skipPeriod"> & { terms: Pick<SipTerms, "amount" | "startAt" | "endAt" | "periodSecs" | "stepUpBps" | "maxAmount"> },
  now: number,
  until: number,
): { total: bigint; buys: number } {
  const t = plan.terms;
  const out = { total: 0n, buys: 0 };
  if (plan.status !== "active") return out;
  for (let p = Math.floor(Math.max(0, now - t.startAt) / t.periodSecs); ; p++) {
    const start = t.startAt + p * t.periodSecs;
    const at = Math.max(now, start);
    if (at > until || at >= t.endAt) return out;
    if ((plan.lastPeriod !== null && plan.lastPeriod >= p) || plan.skipPeriod === p) continue;
    out.total += steppedAmount(t, start);
    out.buys++;
  }
}

/** The period "skip next" would skip, by the contract's rule: the current one while it isn't used yet, otherwise the one after it. It remembers one at a time. */
export function nextToSkip(plan: Pick<SipPlan, "lastPeriod"> & { terms: Pick<SipTerms, "startAt" | "periodSecs"> }, now: number): number {
  if (now < plan.terms.startAt) return 0;
  const p = Math.floor((now - plan.terms.startAt) / plan.terms.periodSecs);
  return plan.lastPeriod !== null && plan.lastPeriod >= p ? p + 1 : p;
}

interface PlanSpend {
  /** The most one buy may cost. */
  perBuy: bigint;
  periodSecs: number;
  endAt: number;
}

/**
 * The limit to suggest when a plan is created or changed. One limit covers every plan, so it keeps what the others may
 * still spend, and never ends before them or before the limit that is there now. Times are unix seconds.
 */
export function planLimit(o: {
  now: number;
  maxDays: number;
  next: PlanSpend;
  /** The plan as it is now, when it is being changed. */
  was: PlanSpend | null;
  others: Parameters<typeof plannedSpend>[0][];
  left: bigint;
  leftUntil: number | null;
}): { need: bigint; suggested: bigint; days: number; renew: boolean } {
  const DAY = 86_400;
  const cap = o.now + o.maxDays * DAY;
  const spend = (p: PlanSpend) => p.perBuy * BigInt(Math.max(1, Math.ceil((Math.min(p.endAt, cap) - o.now) / p.periodSecs)));
  const need = spend(o.next);
  const was = o.was ? spend(o.was) : 0n;
  const others = o.others.reduce((sum, p) => sum + plannedSpend(p, o.now, cap).total, 0n);
  const grown = o.left + (need > was ? need - was : 0n);
  const suggested = o.left >= need + others ? o.left : grown > need ? grown : need;
  const until = Math.min(cap, Math.max(o.next.endAt, o.leftUntil ?? 0, ...o.others.map((p) => p.terms.endAt)));
  const days = Math.max(1, Math.min(o.maxDays, Math.ceil((until - o.now) / DAY)));
  // A new plan, or a later end date, needs a limit that lasts as long.
  const renew = o.leftUntil === null || ((!o.was || o.next.endAt > o.was.endAt) && o.leftUntil < Math.min(o.next.endAt, cap) - DAY);
  return { need, suggested, days, renew };
}

export interface SipQuote {
  ok: boolean;
  reason: number;
  period: number;
  amount: bigint;
  minOut: bigint;
  priceLow: bigint;
  priceHigh: bigint;
  nextRunAt: number;
}

/** The smallest buy the keeper makes: it pays the network fee of every buy, so thousands of tiny plans must not empty it. */
export const SIP_MIN_BUY = 10_000_000n; // 1 tUSDC
/** Not a contract code: the keeper's own reason for leaving a plan alone. */
export const SIP_TOO_SMALL = 100;

/** Contract error codes (contracts/sip/src/lib.rs `Error`), in plain words. */
export const SIP_REASONS: Record<number, string> = {
  0: "Ready to buy",
  1: "No such plan",
  2: "Paused",
  3: "Stopped",
  4: "Not started yet",
  5: "Ended",
  6: "Already bought this period",
  7: "You skipped this period",
  8: "There is no price for this asset right now",
  9: "Prices are out of date right now",
  10: "The two price sources disagree right now",
  11: "The price can't be trusted right now",
  12: "The price is above your highest price",
  13: "The market gave less than your minimum, so nothing was bought",
  14: "Your plans' spending limit is too low or has ended",
  15: "Not enough public tUSDC in your account",
  16: "Your account can't hold this asset yet",
  17: "The purchase didn't complete, so nothing was bought",
  18: "This asset isn't offered",
  19: "The amount must be more than zero",
  20: "Choose every week, every 2 weeks or every 4 weeks",
  21: "The end date must be after the start and in the future",
  22: "The price change you accept can be at most 3%",
  23: "The highest price must be more than zero",
  24: "Step-up needs a ceiling at or above the amount, and at most 50% a year",
  25: "You have the most plans allowed (50)",
  26: "The SIP contract was set up wrongly",
  27: "The plan isn't paused",
  28: "The plan isn't active",
  [SIP_TOO_SMALL]: "Buys under 1 tUSDC aren't made automatically. Raise the amount",
};

export const sipReason = (code: number): string => SIP_REASONS[code] ?? `Refused by the contract (code ${code})`;

// ----- ScVal encoding ---------------------------------------------------------------

const u64 = (n: number | bigint) => xdr.ScVal.scvU64(new xdr.Uint64(BigInt(n)));
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const addr = (a: string) => new Address(a).toScVal();

/** A #[contracttype] struct: a map with symbol keys in sorted order. */
function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })),
  );
}

export function termsToScVal(t: SipTerms): xdr.ScVal {
  return struct({
    asset: addr(t.asset),
    amount: i128(t.amount),
    period_secs: u64(t.periodSecs),
    start_at: u64(t.startAt),
    end_at: u64(t.endAt),
    max_slippage_bps: u32(t.maxSlippageBps),
    max_price: t.maxPrice === null ? xdr.ScVal.scvVoid() : i128(t.maxPrice),
    step_up_bps: u32(t.stepUpBps),
    max_amount: i128(t.maxAmount),
  });
}

/** SEP-40 `Asset::Stellar(address)`. */
export function feedAssetScVal(contractId: string): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), addr(contractId)]);
}

export const sipArgs = { u64, u32, i128, addr };

const num = (v: unknown) => Number(v as bigint | number);
const big = (v: unknown) => BigInt(v as bigint | number);
const opt = (v: unknown) => (v === null || v === undefined ? null : num(v));
const STATUS: SipStatus[] = ["active", "paused", "cancelled"];

function termsFromNative(t: Record<string, unknown>): SipTerms {
  return {
    asset: String(t.asset),
    amount: big(t.amount),
    periodSecs: num(t.period_secs),
    startAt: num(t.start_at),
    endAt: num(t.end_at),
    maxSlippageBps: num(t.max_slippage_bps),
    maxPrice: t.max_price === null || t.max_price === undefined ? null : big(t.max_price),
    stepUpBps: num(t.step_up_bps),
    maxAmount: big(t.max_amount),
  };
}

export function planFromScVal(v: xdr.ScVal): SipPlan {
  const p = scValToNative(v) as Record<string, unknown>;
  return {
    id: num(p.id),
    owner: String(p.owner),
    terms: termsFromNative(p.terms as Record<string, unknown>),
    status: STATUS[num(p.status)] ?? "active",
    lastPeriod: opt(p.last_period),
    skipPeriod: opt(p.skip_period),
    runs: num(p.runs),
    totalIn: big(p.total_in),
    totalOut: big(p.total_out),
    lastRunAt: num(p.last_run_at),
    createdAt: num(p.created_at),
  };
}

export function quoteFromScVal(v: xdr.ScVal): SipQuote {
  const q = scValToNative(v) as Record<string, unknown>;
  return {
    ok: Boolean(q.ok),
    reason: num(q.reason),
    period: num(q.period),
    amount: big(q.amount),
    minOut: big(q.min_out),
    priceLow: big(q.price_low),
    priceHigh: big(q.price_high),
    nextRunAt: num(q.next_run_at),
  };
}

// ----- reads and writes ----------------------------------------------------------------

/** A throwaway account for read-only simulations (it never signs or pays). */
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/**
 * The latest ledger's close time, in seconds. Contracts compare times with the ledger's clock, not this
 * machine's: a feed price stamped by a fast PC clock is refused as being from the future.
 */
export async function ledgerTime(net: NetworkConfig = TESTNET): Promise<number> {
  const l = (await new rpc.Server(net.rpcUrl).getLatestLedger()) as { closeTime?: string | number };
  const t = Number(l.closeTime);
  // An RPC without closeTime: this machine's clock, a little back.
  return Number.isFinite(t) && t > 0 ? t : Math.floor(Date.now() / 1000) - 20;
}

/** Simulate a read-only contract call. */
export async function sipRead(contractId: string, method: string, args: xdr.ScVal[], net: NetworkConfig = TESTNET): Promise<xdr.ScVal> {
  const server = new rpc.Server(net.rpcUrl);
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: BASE_FEE, networkPassphrase: net.passphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await simulateCall(server, tx, method);
  if (!sim.result) throw new Error(`simulate ${method}: no result`);
  return sim.result.retval;
}

export async function readPlan(sip: string, id: number, net: NetworkConfig = TESTNET): Promise<SipPlan> {
  return planFromScVal(await sipRead(sip, "plan", [u64(id)], net));
}

export async function readQuote(sip: string, id: number, net: NetworkConfig = TESTNET): Promise<SipQuote> {
  return quoteFromScVal(await sipRead(sip, "quote", [u64(id)], net));
}

export async function plansOf(sip: string, owner: string, net: NetworkConfig = TESTNET): Promise<number[]> {
  const v = scValToNative(await sipRead(sip, "plans_of", [addr(owner)], net)) as bigint[];
  return v.map(Number);
}

export async function planCount(sip: string, net: NetworkConfig = TESTNET): Promise<number> {
  return num(scValToNative(await sipRead(sip, "plan_count", [], net)));
}

/** SEP-41 `allowance(from, spender)` in token units (0 once expired). */
export async function tokenAllowance(token: string, from: string, spender: string, net: NetworkConfig = TESTNET): Promise<bigint> {
  return big(scValToNative(await sipRead(token, "allowance", [addr(from), addr(spender)], net)));
}

/** The raw allowance entry of a SAC, with its expiration ledger, read from ledger storage. */
export async function sacAllowanceEntry(token: string, from: string, spender: string, net: NetworkConfig = TESTNET): Promise<{ amount: bigint; expirationLedger: number } | null> {
  const server = new rpc.Server(net.rpcUrl);
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(token).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Allowance"),
        struct({ from: addr(from), spender: addr(spender) }),
      ]),
      durability: xdr.ContractDataDurability.temporary(),
    }),
  );
  const r = await server.getLedgerEntries(key);
  const e = r.entries[0];
  if (!e) return null;
  // The SAC stores AllowanceValue { amount, live_until_ledger } (checked on testnet, 21 Dec 2026).
  const v = scValToNative(e.val.contractData().val()) as { amount: bigint; live_until_ledger?: number; expiration_ledger?: number };
  const until = Number(v.live_until_ledger ?? v.expiration_ledger);
  if (!Number.isFinite(until)) throw new Error("unexpected allowance entry shape");
  return { amount: BigInt(v.amount), expirationLedger: until };
}

export interface PreparedTx {
  /** Submit the signed transaction and wait. `ok` is false when it landed and failed; throws when it never landed or can't be confirmed. */
  submit(): Promise<{ hash: string; ok: boolean; returnValue?: xdr.ScVal }>;
}

/**
 * Give a simulated call room to do a little more work than the simulation did. A call simulated in the
 * same ledger as the lending pool's last change has no interest to add yet; the real one, a ledger later,
 * does, and the network fails a transaction that needs one instruction more than it declared.
 * The part of the fee that isn't used is refunded.
 */
export function withHeadroom(sim: rpc.Api.SimulateTransactionSuccessResponse): rpc.Api.SimulateTransactionSuccessResponse {
  const data = sim.transactionData.build();
  const res = data.resources();
  const extra = Math.ceil(res.instructions() / 5) + 300_000;
  const fee = BigInt(sim.minResourceFee) + BigInt(Math.ceil(extra / 100)) + 10_000n;
  return {
    ...sim,
    minResourceFee: fee.toString(),
    transactionData: new SorobanDataBuilder(data).setResources(res.instructions() + extra, res.diskReadBytes(), res.writeBytes()).setResourceFee(fee.toString()),
  };
}

/**
 * Build, simulate, sign and keep a contract call without sending it. The judge uses this to
 * show refusals on chain: prepare while the call would pass, change the state, then submit.
 */
export async function prepareInvoke(contractId: string, method: string, args: xdr.ScVal[], signer: Signer, net: NetworkConfig = TESTNET): Promise<PreparedTx> {
  const server = new rpc.Server(net.rpcUrl);
  const source = await server.getAccount(signer.publicKey);
  const tx = new TransactionBuilder(source, { fee: MAX_INCLUSION_FEE, networkPassphrase: net.passphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(validFor(signer, 300))
    .build();
  const sim = await simulateCall(server, tx, method);
  const assembled = rpc.assembleTransaction(tx, withHeadroom(sim)).build();
  const signed = TransactionBuilder.fromXDR(await signer.sign(assembled.toXDR()), net.passphrase);
  return {
    async submit() {
      try {
        const r = await sendAndWait(server, signed, method);
        return { hash: r.hash, ok: true, returnValue: r.returnValue };
      } catch (e) {
        // Only a transaction that landed and failed is an answer. Expired, rejected or unknown is an error.
        if (e instanceof TxFailedError && e.hash && e.message.includes("failed on-chain")) return { hash: e.hash, ok: false };
        throw e;
      }
    },
  };
}

/** The contract error code in a simulation or RPC error message, e.g. `Error(Contract, #10)`. */
export function sipErrorCode(e: unknown): number | null {
  const m = /Error\(Contract, #(\d+)\)/.exec(e instanceof Error ? e.message : String(e));
  return m ? Number(m[1]) : null;
}

/** A new plan buys right away. How much public tUSDC is missing for that first buy; 0 when it is covered or not known yet. */
export const firstBuyShort = (amount: bigint, inPublic: bigint | null): bigint => (inPublic !== null && amount > inPublic ? amount - inPublic : 0n);

/** Format tUSDC-style units (7 decimals) as a short decimal string. */
export function sipUnits(units: bigint, decimals = 7, maxFraction = 4): string {
  const neg = units < 0n;
  const u = neg ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = u / base;
  const frac = (u % base).toString().padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}
