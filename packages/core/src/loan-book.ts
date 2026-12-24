/**
 * Every open loan in the lending pool (contracts/lend), for the job that closes unsafe ones.
 *
 * The contract has no list of borrowers. They are found in its events, and each loan is then read from the
 * ledger itself, up to 199 in one request. The pool also keeps the total debt per asset, so a loan that was
 * missed shows up as debt that no known loan explains. Browser-safe; reads only.
 */
import { Address, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { LEND_SMALL_LOAN, readLendPool, type LendLoan, type LendMarketParams, type LendPool } from "./invest.ts";
import { TESTNET, type NetworkConfig } from "./network.ts";
import { ledgerTime, sipArgs } from "./sip.ts";

const WAD = 10n ** 18n;
const BPS = 10_000n;
const UNIT = 10_000_000n;
const YEAR_SECS = 31_536_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export interface LoanId {
  owner: string;
  asset: string;
}

/** The public RPC reads at most 10,000 ledgers (about 14 hours) per getEvents call, and keeps about 7 days. */
const EVENT_CHUNK = 10_000;
const EVENT_PAGE = 1_000;
/** Read again each time, in case the last answer came from a node that was a little behind. */
const EVENT_OVERLAP = 20;
/** The network drops its oldest ledgers while they are being read, and refuses a start it no longer has. */
const OLDEST_MARGIN = 120;

/**
 * Who opened or added to a loan since ledger `from` (null: as far back as the network keeps). Everyone with a debt
 * appears here at least once. `next` is where to start the next time; a long catch-up may take several calls.
 */
export async function findLoans(lend: string, from: number | null, net: NetworkConfig = TESTNET, maxCalls = 20): Promise<{ found: LoanId[]; next: number }> {
  const server = new rpc.Server(net.rpcUrl);
  const { oldestLedger, latestLedger } = (await server.getHealth()) as unknown as { oldestLedger: number; latestLedger: number };
  const found = new Map<string, LoanId>();
  let at = Math.max(Math.min(oldestLedger + OLDEST_MARGIN, latestLedger), from ?? 0);
  for (let calls = 0; at <= latestLedger && calls < maxCalls; calls++) {
    const to = Math.min(latestLedger, at + EVENT_CHUNK - 1);
    const topics = [[xdr.ScVal.scvSymbol("lend_borrowed").toXDR("base64"), "*", "*"]];
    const { events } = await server.getEvents({ startLedger: at, endLedger: to + 1, filters: [{ type: "contract", contractIds: [lend], topics }], limit: EVENT_PAGE });
    for (const e of events) {
      const id = { owner: String(scValToNative(e.topic[1]!)), asset: String(scValToNative(e.topic[2]!)) };
      found.set(`${id.owner}:${id.asset}`, id);
    }
    // A full page may have stopped inside a ledger, so that ledger is read again.
    const last = events.at(-1)?.ledger;
    at = events.length === EVENT_PAGE && last! > at ? last! : to + 1;
  }
  return { found: [...found.values()], next: at > latestLedger ? Math.max(1, latestLedger - EVENT_OVERLAP) : at };
}

export interface OpenLoan extends LoanId {
  collateral: bigint;
  /** With interest up to now, rounded up a little: enough to pick loans to look at. The contract has the exact figure. */
  debt: bigint;
}

export interface LoanBook {
  pool: LendPool;
  /** The known loans that owe something, the largest first. */
  loans: OpenLoan[];
  /** Debt per asset that no known loan explains. */
  unexplained: { asset: string; debt: bigint }[];
}

interface StoredLoan {
  collateral: bigint;
  scaled_debt: bigint;
}

/** Add up what the ledger holds. Pure. `loans[i]` is what is stored for `ids[i]`, if anything. */
export function sumLoans(
  ids: LoanId[],
  loans: (StoredLoan | null)[],
  totals: { asset: string; scaledDebt: bigint }[],
  index: { value: bigint; accruedAt: number; borrowRateBps: number; now: number },
): Pick<LoanBook, "loans" | "unexplained"> {
  // The rate shown is rounded down, so one basis point more is never too little.
  const grow = BigInt(Math.max(0, index.now - index.accruedAt)) * BigInt(index.borrowRateBps + 1);
  const indexNow = index.value + ceilDiv(index.value * grow, BPS * YEAR_SECS);
  const debtOf = (scaled: bigint) => ceilDiv(scaled * indexNow, WAD);
  const open: OpenLoan[] = [];
  const known = new Map<string, bigint>();
  ids.forEach((id, i) => {
    const l = loans[i];
    if (!l || l.scaled_debt <= 0n) return;
    known.set(id.asset, (known.get(id.asset) ?? 0n) + l.scaled_debt);
    open.push({ ...id, collateral: l.collateral, debt: debtOf(l.scaled_debt) });
  });
  open.sort((a, b) => (a.debt < b.debt ? 1 : a.debt > b.debt ? -1 : 0));
  const unexplained = totals.map((t) => ({ asset: t.asset, debt: debtOf(t.scaledDebt - (known.get(t.asset) ?? 0n)) })).filter((t) => t.debt > 0n);
  return { loans: open, unexplained };
}

const KEYS_PER_CALL = 200;

/** Read these loans, the pool's totals and its limits. The totals come with the first 199 loans, from the same ledger. */
export async function readLoanBook(lend: string, ids: LoanId[], net: NetworkConfig = TESTNET): Promise<LoanBook> {
  const server = new rpc.Server(net.rpcUrl);
  const contract = new Address(lend).toScAddress();
  const entry = (key: xdr.ScVal) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability: xdr.ContractDataDurability.persistent() }));
  const instance = entry(xdr.ScVal.scvLedgerKeyContractInstance());
  const keys = [instance, ...ids.map((l) => entry(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Loan"), sipArgs.addr(l.owner), sipArgs.addr(l.asset)])))];
  const chunks = Array.from({ length: Math.ceil(keys.length / KEYS_PER_CALL) }, (_, i) => keys.slice(i * KEYS_PER_CALL, (i + 1) * KEYS_PER_CALL));
  const stored = new Map<string, xdr.ScVal>();
  for (const chunk of chunks) for (const e of (await server.getLedgerEntries(...chunk)).entries) stored.set(e.key.toXDR("base64"), e.val.contractData().val());
  const inst = stored.get(instance.toXDR("base64"));
  if (!inst) throw new Error("the lending pool's own record could not be read");

  let state: { index: bigint; accrued_at: bigint } | null = null;
  const totals: { asset: string; scaledDebt: bigint }[] = [];
  for (const m of inst.instance().storage() ?? []) {
    const key = scValToNative(m.key()) as string[];
    if (key[0] === "Pool") state = scValToNative(m.val()) as { index: bigint; accrued_at: bigint };
    if (key[0] === "Totals") totals.push({ asset: String(key[1]), scaledDebt: BigInt((scValToNative(m.val()) as StoredLoan).scaled_debt) });
  }
  if (!state) throw new Error("the lending pool's books could not be read");
  const loans = keys.slice(1).map((k) => {
    const v = stored.get(k.toXDR("base64"));
    return v ? (scValToNative(v) as StoredLoan) : null;
  });
  const [pool, now] = await Promise.all([readLendPool(lend, net), ledgerTime(net)]);
  return { pool, ...sumLoans(ids, loans, totals, { value: BigInt(state.index), accruedAt: Number(state.accrued_at), borrowRateBps: pool.borrowRateBps, now }) };
}

/** Limit divided by debt, in basis points, at this price. At 10000 or less the loan can be closed, or is about to be. */
export function loanHealth(l: { collateral: bigint; debt: bigint }, price: bigint, liqBps: number): bigint {
  return l.debt <= 0n ? 0n : (l.collateral * price * BigInt(liqBps)) / (UNIT * l.debt);
}

/**
 * How much tUSDC to offer to close a loan, by the contract's own rules (docs/LEND-SPEC.md): half the debt; all of a
 * small one; or, once the collateral no longer covers debt and bonus, what the collateral pays for. 1% is added
 * because the price can move before the ledger closes. The contract returns what it doesn't use.
 */
export function closingAmount(l: Pick<LendLoan, "debt" | "value">, m: Pick<LendMarketParams, "bonusBps">, cash: bigint): bigint {
  const covered = ceilDiv(l.value * BPS, BPS + BigInt(m.bonusBps));
  const need = covered < l.debt ? covered : l.debt <= LEND_SMALL_LOAN ? l.debt : ceilDiv(l.debt, 2n);
  const offer = need + need / 100n + 10n;
  return offer < cash ? offer : cash;
}
