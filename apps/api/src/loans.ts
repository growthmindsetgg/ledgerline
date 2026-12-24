/**
 * Closes unsafe loans in the lending pool (contracts/lend, docs/LEND-SPEC.md).
 *
 * The contract lets anyone repay part of a loan that is past its limit and take that much of its locked asset plus a
 * bonus. If nobody does and the price keeps falling, the people lending lose money. So every two minutes:
 *  1. find new borrowers in the pool's events, and read every loan from the ledger;
 *  2. check that those loans explain all the debt the pool has on its books: a missed loan is reported, not ignored;
 *  3. close the unsafe ones, the largest first, with the liquidity account's own tUSDC.
 * The contract decides whether a loan is unsafe and what it costs. This job can't close a safe one.
 *
 * Only the borrower is told, without amounts: when their loan gets close to its limit, and when some of it was closed.
 */
import { scValToNative } from "@stellar/stellar-sdk";
import { TESTNET, closingAmount, findLoans, formatAmount, lendLiquidate, loanHealth, readFeeds, readLendAccount, readLoanBook, secretSigner, sipArgs, sipErrorCode, sipRead, type FeedPair, type LendLoan, type LoanBook, type LoanId } from "@ledgerline/core";
import { withLock } from "./chain.ts";
import { tx, type DB } from "./db.ts";
import { recordJob } from "./jobs.ts";
import { keeperKeys, sipDeploymentFor, tellInvestor } from "./sip.ts";
import { errMsg } from "./util.ts";

const net = TESTNET;
const UNIT = 10_000_000n;
/** Closing a smaller loan costs more in fees than it protects. */
export const MIN_DEBT = UNIT;
/** Loans this close above their limit are looked at too: prices move and interest is only estimated here. */
const LOOK_BPS = 10_100n;
/** The Invest screen says "At risk" below this. */
const WARN_BPS = 11_000n;
/**
 * One closing repays at most half of a normal loan, and one whose collateral only just covers it hardly gets safer
 * each time. After this many the next loan has its turn, and this one goes to the back of the line.
 */
const CLOSINGS_PER_TURN = 3;
/** Leave the rest for the next round, well before the next one starts. */
const ROUND_MS = 90_000;
const HOUR_MS = 3_600_000;

/** What the job needs from the network. The tests put a pool of their own here. */
export interface LoanChain {
  find(from: number | null): Promise<{ found: LoanId[]; next: number }>;
  book(ids: LoanId[]): Promise<LoanBook>;
  price(asset: string): Promise<FeedPair>;
  /** One loan by the contract's own reckoning, exact to the ledger. */
  loan(id: LoanId): Promise<LendLoan | null>;
  /** The liquidity account's tUSDC. */
  cash(): Promise<bigint>;
  close(id: LoanId, amount: bigint): Promise<{ hash: string; paid: bigint; seized: bigint }>;
}

export interface LoansResult {
  skipped?: string;
  /** Loans that owe something. */
  open: number;
  closed: { asset: string; tx: string }[];
  errors: string[];
}

export interface LoanPool {
  lend: string;
  /** The account that pays; its lock is shared with the pool upkeep in sip.ts. */
  payer: string;
  assets: { contractId: string; code: string; name: string }[];
}

const known = (db: DB, lend: string) => db.prepare("SELECT owner, asset FROM lend_borrowers WHERE lend = ? ORDER BY owner, asset").all(lend) as unknown as LoanId[];

/** Add borrowers from new events, and remember how far this got. */
async function scan(db: DB, lend: string, chain: LoanChain): Promise<void> {
  const from = (db.prepare("SELECT next_ledger FROM lend_scans WHERE lend = ?").get(lend) as { next_ledger: number } | undefined)?.next_ledger ?? null;
  const { found, next } = await chain.find(from);
  tx(db, () => {
    const add = db.prepare("INSERT OR IGNORE INTO lend_borrowers (lend, owner, asset) VALUES (?, ?, ?)");
    for (const l of found) add.run(lend, l.owner, l.asset);
    // Never backwards: another instance may have got further.
    db.prepare("INSERT INTO lend_scans (lend, next_ledger) VALUES (?, ?) ON CONFLICT (lend) DO UPDATE SET next_ledger = MAX(next_ledger, excluded.next_ledger)").run(lend, next);
  });
}

/** Close parts of one loan. "done" once the contract calls it safe, "more" when it needs another turn, "broke" when the money ran out. */
async function closeLoan(db: DB, pool: LoanPool, id: LoanId, bonusBps: number, chain: LoanChain, out: LoansResult): Promise<"done" | "more" | "broke"> {
  const asset = pool.assets.find((a) => a.contractId === id.asset)!;
  return withLock(pool.payer, async () => {
    for (let i = 0; i < CLOSINGS_PER_TURN; i++) {
      const l = await chain.loan(id);
      if (!l || l.debt < MIN_DEBT || l.price <= 0n || l.debt <= l.liqLimit) return "done";
      const cash = await chain.cash();
      // Asked for with all the money in the world, so the difference is what is missing.
      const wanted = closingAmount(l, { bonusBps }, l.debt * 2n);
      const amount = closingAmount(l, { bonusBps }, cash);
      if (amount > 0n) {
        let r;
        try {
          r = await chain.close(id, amount);
        } catch (e) {
          // Someone else closed it first, it was repaid, or the price came back.
          if ([814, 815].includes(sipErrorCode(e) ?? 0)) return "done";
          throw e;
        }
        out.closed.push({ asset: asset.code, tx: r.hash });
        tellInvestor(db, id.owner, `Part of your loan against ${asset.name} was closed, because it no longer had enough locked. Some of what you locked was sold to repay it.`, HOUR_MS);
      }
      if (amount < wanted) {
        out.errors.push(`${asset.code}: not enough tUSDC to close an unsafe loan (${formatAmount(cash)} left)`);
        return "broke";
      }
    }
    return "more";
  });
}

/** One round over one pool. */
export async function closeUnsafeLoans(db: DB, pool: LoanPool, chain: LoanChain, clock: () => number = Date.now): Promise<LoansResult> {
  const out: LoansResult = { open: 0, closed: [], errors: [] };
  const stopAt = clock() + ROUND_MS;
  // The loans already known are still looked at when the events can't be read.
  let scanned = true;
  await scan(db, pool.lend, chain).catch((e) => {
    scanned = false;
    out.errors.push(`events: ${errMsg(e)}`);
  });
  let book = await chain.book(known(db, pool.lend));
  if (book.unexplained.length && scanned) {
    // Most likely a loan opened between the two reads.
    await scan(db, pool.lend, chain).catch((e) => out.errors.push(`events: ${errMsg(e)}`));
    book = await chain.book(known(db, pool.lend));
  }
  const codeOf = (id: string) => pool.assets.find((a) => a.contractId === id)?.code ?? id;
  for (const u of book.unexplained) out.errors.push(`${codeOf(u.asset)}: ${formatAmount(u.debt)} tUSDC of loans can't be found, so they are not watched`);
  out.open = book.loans.length;

  const due: { loan: LoanId; bonusBps: number }[] = [];
  const prices = new Map<string, FeedPair | null>();
  for (const l of book.loans) {
    const market = book.pool.markets.find((m) => m.asset === l.asset);
    const asset = pool.assets.find((a) => a.contractId === l.asset);
    if (!market || !asset) continue;
    if (!prices.has(l.asset)) {
      const p = await chain.price(l.asset).catch((e): FeedPair => ({ low: 0n, high: 0n, problem: errMsg(e) }));
      if (p.problem) out.errors.push(`${asset.code}: no usable price, so its loans can't be checked (${p.problem})`);
      prices.set(l.asset, p.problem ? null : p);
    }
    const price = prices.get(l.asset);
    if (!price) continue;
    const health = loanHealth(l, price.low, market.liqBps);
    if (health < LOOK_BPS && l.debt >= MIN_DEBT) due.push({ loan: { owner: l.owner, asset: l.asset }, bonusBps: market.bonusBps });
    if (health > 10_000n && health < WARN_BPS) tellInvestor(db, l.owner, `Your loan against ${asset.name} is close to its limit. Repay some of it or lock more, or part of it will be closed.`, 24 * HOUR_MS);
  }

  for (let d = due.shift(); d; d = due.shift()) {
    if (clock() > stopAt) {
      out.errors.push(`out of time with ${due.length + 1} loans left for the next round`);
      break;
    }
    try {
      const r = await closeLoan(db, pool, d.loan, d.bonusBps, chain, out);
      if (r === "broke") break;
      if (r === "more") due.push(d);
    } catch (e) {
      // One loan that can't be closed must not keep the others from it.
      out.errors.push(`${codeOf(d.loan.asset)} loan of ${d.loan.owner.slice(0, 6)}…: ${errMsg(e)}`);
    }
  }
  if (out.errors.length) console.warn("[loans]", out.errors.join("; "));
  return out;
}

/** The real pool. `secret` is the liquidity account's key. */
export function liveChain(lend: string, tusdc: string, feeds: { a: { id: string }; b: { id: string } }, secret: string): LoanChain {
  const signer = secretSigner(secret, net);
  return {
    find: (from) => findLoans(lend, from, net),
    book: (ids) => readLoanBook(lend, ids, net),
    price: (asset) => readFeeds(feeds, asset, net),
    loan: async (id) => (await readLendAccount(lend, id.owner, net)).loans.find((l) => l.asset === id.asset) ?? null,
    cash: async () => BigInt(scValToNative(await sipRead(tusdc, "balance", [sipArgs.addr(signer.publicKey)], net)) as bigint),
    close: async (id, amount) => {
      const r = await lendLiquidate(lend, id.owner, id.asset, amount, signer, net);
      const [paid, seized] = (scValToNative(r.returnValue!) as bigint[]).map(BigInt) as [bigint, bigint];
      return { hash: r.hash, paid, seized };
    },
  };
}

export async function loansTick(db: DB, tusdc: string): Promise<LoansResult> {
  const nothing: LoansResult = { open: 0, closed: [], errors: [] };
  const dep = sipDeploymentFor(tusdc);
  if (!dep?.lend) return { ...nothing, skipped: "no lending pool for this tUSDC" };
  const keys = keeperKeys(dep);
  if (!keys) return { ...nothing, skipped: "keeper secrets not configured" };
  if (!keys.liquidity) return { ...nothing, errors: ["no usable liquidity key, so unsafe loans are not closed"] };
  const pool = { lend: dep.lend.contractId, payer: dep.liquidityProvider, assets: dep.assets };
  return closeUnsafeLoans(db, pool, liveChain(pool.lend, tusdc, dep.feeds, keys.liquidity));
}

export function startLoansJob(db: DB, tusdc: string, everyMs: number): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    await recordJob(db, "loans", () => loansTick(db, tusdc), (r) => r.errors.length).catch((e) => console.error("[loans]", e));
    running = false;
  };
  // Half a round after the SIP keeper, on the prices it just wrote.
  const first = setTimeout(tick, everyMs / 2);
  const h = setInterval(tick, everyMs);
  return () => {
    clearTimeout(first);
    clearInterval(h);
  };
}
