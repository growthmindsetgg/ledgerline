/**
 * Buy, sell, lend and borrow on Stellar testnet, through the same functions the Invest screen uses
 * (packages/core/src/invest.ts), then the refusals in docs/LEND-SPEC.md.
 *
 *   pnpm judge:invest                       # against the live site's deployment (default)
 *   pnpm judge:invest --deployment local    # or another one made with pnpm sip:setup
 *
 * Throwaway accounts make every transaction. A refusal is shown one of two ways: the network
 * refuses the call before it is sent (the wallet never signs), or the call is prepared while it
 * would pass, the attack is applied, and the signed transaction then fails on chain. Price attacks
 * and liquidations use a second lending pool whose feeds this script controls, never the live feeds. The server's
 * own job (apps/api/src/loans.ts) then finds and closes an unsafe loan there, paid by a throwaway account.
 * Exit code 0 only if every step did what it should. Writes deployments/invest-run.json (hosted) or
 * .local/invest-run-<name>.json.
 *
 * Run this and pnpm judge:sip one after the other, not together: against the same deployment both trade in its
 * Soroswap pools, so one's buys move the price the other is checking.
 */
import { join } from "node:path";
import { Asset, Keypair, Operation, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  faucetPay,
  feedAssetScVal,
  formatAmount,
  friendbotFund,
  healthText,
  investReason,
  ledgerTime,
  lendBorrow,
  lendLiquidate,
  lendRepay,
  lendSupply,
  lendWithdraw,
  prepareInvoke,
  quoteSwap,
  readFeeds,
  readHoldings,
  readLendAccount,
  readLendPool,
  repayAllAmount,
  secretSigner,
  sipArgs,
  sipErrorCode,
  sipUnits,
  submitOperations,
  summarisePositions,
  swap,
  swapTerms,
  tokenAllowance,
  type LendLoan,
} from "@ledgerline/core";
import { LOCAL_DIR, REPO_ROOT } from "@ledgerline/core/node";
import { closeUnsafeLoans, liveChain } from "../apps/api/src/loans.ts";
import { openDb } from "../apps/api/src/db.ts";
import { appNameArg, decimalToUnits, invoke, loadApp, loadSip, net, retry, writeJson } from "./sip-lib.ts";

const { u64, i128, addr } = sipArgs;
const UNIT = 10_000_000n;

interface Row {
  step: string;
  expected: string;
  result: string;
  pass: boolean;
  tx?: string;
  link?: string;
}
const rows: Row[] = [];
function record(r: Omit<Row, "link">) {
  rows.push({ ...r, link: r.tx ? net.explorerTx(r.tx) : undefined });
  console.log(`  ${r.pass ? "✓" : "✗"} ${r.step}: ${r.result}${r.tx ? `  ${net.explorerTx(r.tx)}` : ""}`);
}

async function main() {
  const name = appNameArg();
  const { sip: S, secrets } = loadSip(name);
  const { d, issuerSecret } = loadApp(name);
  if (!S.lend || !S.attack.lend) throw new Error(`the ${name} deployment has no lending pool yet: run pnpm sip:setup --deployment ${name}`);
  const t0 = Date.now();
  const usdc = d.underlying.contractId;
  const [usdcCode, usdcIssuer] = d.underlying.asset.split(":") as [string, string];
  const venue = { router: S.venue.router, tusdc: usdc, feeds: S.feeds };
  const by = (code: string) => S.assets.find((a) => a.code === code)!;
  const [gold, stock] = [by("tGOLDTEST"), by("tSTOCKTEST")];
  const lend = S.lend.contractId;
  const attack = S.attack.lend;
  const fmt = formatAmount;
  console.log(`Invest run against the ${name} deployment\n  router ${venue.router}\n  lending pool ${lend}\n  attack lending pool ${attack}`);

  const person = async (label: string, tusdc: bigint) => {
    const kp = Keypair.random();
    await retry("friendbot", () => friendbotFund(kp.publicKey(), net));
    const signer = secretSigner(kp.secret(), net);
    await submitOperations(signer, [new Asset(usdcCode, usdcIssuer), ...S.assets.map((a) => new Asset(a.code, a.issuer))].map((asset) => Operation.changeTrust({ asset })), net);
    await retry("faucet", () => faucetPay(d, secretSigner(issuerSecret, net), kp.publicKey(), tusdc * UNIT, net));
    return { label, signer, address: kp.publicKey(), secret: kp.secret() };
  };
  const tusdcAsset = { code: usdcCode, issuer: usdcIssuer, contractId: usdc };
  const holdings = (who: string) => readHoldings(who, [tusdcAsset, ...S.assets], net);

  /** Keep the live feeds fresh when no keeper is running (every asset at its base price). */
  const freshLiveFeeds = async () => {
    if (!(await readFeeds(S.feeds, stock.contractId, net)).problem) return;
    const ts = await ledgerTime(net);
    const ids = xdr.ScVal.scvVec(S.assets.map((a) => feedAssetScVal(a.contractId)));
    for (const [feed, secret, bp] of [[S.feeds.a.id, secrets.feedA, 9_995n], [S.feeds.b.id, secrets.feedB, 10_005n]] as const) {
      await invoke(feed, "set_prices", [ids, xdr.ScVal.scvVec(S.assets.map((a) => i128((decimalToUnits(a.basePrice, 14) * bp) / 10_000n))), u64(ts)], secret);
    }
  };

  /** The call must be refused with `code` before anything is sent. */
  const refused = async (step: string, code: number, call: () => Promise<unknown>) => {
    try {
      await call();
      record({ step, expected: `Refused (#${code})`, result: "NOT REFUSED", pass: false });
    } catch (e) {
      const got = sipErrorCode(e);
      record({ step, expected: `Refused (#${code})`, result: got === code ? `refused before sending: ${investReason(e)} (#${got})` : `another error: ${String((e as Error).message).slice(0, 140)}`, pass: got === code });
    }
  };
  /** Prepare while it would pass, apply the attack, submit; it must fail on chain, for the reason `why` gives. */
  const refusedOnChain = async (step: string, code: number, prepare: () => ReturnType<typeof prepareInvoke>, attackStep: () => Promise<unknown>, why: () => Promise<unknown>) => {
    const p = await prepare();
    await attackStep();
    const r = await p.submit();
    const got = await why().then(() => null, sipErrorCode);
    record({ step, expected: `Refused (#${code})`, result: r.ok ? "NOT REFUSED" : `refused on chain; the contract's reason is #${got}`, pass: !r.ok && got === code, tx: r.hash });
  };

  // ----- 1. Buy and sell -------------------------------------------------------------------------
  console.log("\n1. Buy and sell on Soroswap testnet");
  const ana = await person("Ana", 5_000n);
  const ravi = await person("Ravi", 6_000n);
  await freshLiveFeeds();
  /** A quote within the feeds. Earlier swaps can leave a pool off them until the keeper's next round. */
  const quoteWhenClose = async (asset: typeof gold, side: "buy" | "sell", amount: bigint) => {
    for (let i = 0; ; i++) {
      const q = await quoteSwap(venue, asset.contractId, side, amount, 100, net);
      if (!q.problem || i >= 24) return q;
      if (i === 0) console.log(`  … ${asset.code}: ${q.problem} Waiting for the keeper's pool upkeep.`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  };
  const buy = async (asset: typeof gold, tusdc: bigint) => {
    const q = await quoteWhenClose(asset, "buy", tusdc * UNIT);
    const before = (await holdings(ana.address))[asset.contractId]!;
    const r = await swap(venue, asset.contractId, q, ana.signer, net);
    const got = (await holdings(ana.address))[asset.contractId]! - before;
    record({
      step: `Ana buys ${asset.code} with ${tusdc} tUSDC`,
      expected: "At least the minimum received",
      result: `received ${sipUnits(got)} (estimate ${sipUnits(q.estimatedOut)}, minimum ${sipUnits(q.minOut)}, ${(q.belowFeedsBps / 100).toFixed(2)}% below the feeds)`,
      pass: got >= q.minOut && got === r.amountOut,
      tx: r.hash,
    });
    return got;
  };
  const goldGot = await buy(gold, 1_600n);
  const stockGot = await buy(stock, 1_000n);
  {
    const amount = stockGot / 4n;
    const q = await quoteWhenClose(stock, "sell", amount);
    const before = (await holdings(ana.address))[usdc]!;
    const r = await swap(venue, stock.contractId, q, ana.signer, net);
    const got = (await holdings(ana.address))[usdc]! - before;
    record({ step: `Ana sells ${sipUnits(amount)} tSTOCKTEST`, expected: "At least the minimum received", result: `received ${fmt(got)} tUSDC (minimum ${fmt(q.minOut)})`, pass: got >= q.minOut && got === r.amountOut, tx: r.hash });
  }
  const allowances = await Promise.all([usdc, gold.contractId, stock.contractId].map((t) => tokenAllowance(t, ana.address, venue.router, net)));
  record({ step: "Allowances to the router after the swaps", expected: "None", result: allowances.map(String).join(", "), pass: allowances.every((a) => a === 0n) });
  {
    const q = await quoteSwap(venue, stock.contractId, "buy", 100n * UNIT, 100, net);
    const deadline = async (add: number) => u64((await ledgerTime(net)) + add);
    const path = xdr.ScVal.scvVec([usdc, stock.contractId].map(addr));
    const args = async (min: bigint) => [i128(q.amountIn), i128(min), path, addr(ana.address), await deadline(300)];
    await refused("A minimum above what the pool pays", 507, async () => (await prepareInvoke(venue.router, "swap_exact_tokens_for_tokens", await args(q.estimatedOut * 2n), ana.signer, net)).submit());
    const before = (await holdings(ana.address))[usdc]!;
    await refusedOnChain(
      "Someone buys first, so the pool pays less than Ana's minimum",
      507,
      async () => prepareInvoke(venue.router, "swap_exact_tokens_for_tokens", await args(q.estimatedOut), ana.signer, net),
      async () => {
        // The keeper may trade the pool back at any moment, so buy until Ana's minimum is out of reach right now.
        for (let i = 0; i < 4; i++) {
          await swap(venue, stock.contractId, await quoteSwap(venue, stock.contractId, "buy", 500n * UNIT, 300, net), ravi.signer, net);
          if ((await quoteSwap(venue, stock.contractId, "buy", q.amountIn, 300, net)).estimatedOut < q.estimatedOut) return;
        }
      },
      async () => prepareInvoke(venue.router, "swap_exact_tokens_for_tokens", await args(q.estimatedOut), ana.signer, net),
    );
    // Ravi sells it back, so the shared pool isn't left off its feeds.
    await swap(venue, stock.contractId, await quoteSwap(venue, stock.contractId, "sell", (await holdings(ravi.address))[stock.contractId]!, 300, net), ravi.signer, net);
    const after = (await holdings(ana.address))[usdc]!;
    record({ step: "Ana's tUSDC after the refused buy", expected: "Unchanged", result: `${fmt(before)} before, ${fmt(after)} after`, pass: before === after });
    const over = (() => {
      try {
        swapTerms("buy", UNIT, UNIT, q.feeds, 301);
        return "accepted";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    record({ step: "Slippage of 3.01%", expected: "Refused in the app", result: over, pass: over !== "accepted" });
  }

  // ----- 2. Lend ----------------------------------------------------------------------------------
  console.log("\n2. Lend");
  const raviStart = (await holdings(ravi.address))[usdc]!;
  const sup = await lendSupply(lend, 2_000n * UNIT, ravi.signer, net);
  const raviIn = await readLendAccount(lend, ravi.address, net);
  record({ step: "Ravi supplies 2,000 tUSDC", expected: "Shown as supplied", result: `${fmt(raviIn.supplied)} tUSDC supplied; pool pays ${((await readLendPool(lend, net)).supplyRateBps / 100).toFixed(2)}% a year`, pass: raviIn.supplied >= 2_000n * UNIT - 2n, tx: sup.hash });
  const wd = await lendWithdraw(lend, 500n * UNIT, ravi.signer, net);
  record({ step: "Ravi withdraws 500 tUSDC", expected: "Paid out", result: `${fmt((await holdings(ravi.address))[usdc]! - raviStart)} net change`, pass: (await holdings(ravi.address))[usdc]! === raviStart - 1_500n * UNIT, tx: wd.hash });
  await refused("Ravi withdraws more than he supplied", 811, () => lendWithdraw(lend, 2_000n * UNIT, ravi.signer, net));

  // ----- 3. Borrow against two assets -------------------------------------------------------------------
  console.log("\n3. Borrow against test gold and test stock");
  await freshLiveFeeds();
  const lockGold = goldGot / 2n;
  const lockStock = (stockGot * 3n) / 4n;
  const b1 = await lendBorrow(lend, gold.contractId, lockGold, 300n * UNIT, ana.signer, net);
  record({ step: `Ana locks ${sipUnits(lockGold)} tGOLDTEST and borrows 300 tUSDC`, expected: "One transaction", result: "borrowed", pass: true, tx: b1.hash });
  const b2 = await lendBorrow(lend, stock.contractId, lockStock, 200n * UNIT, ana.signer, net);
  record({ step: `Ana locks ${sipUnits(lockStock)} tSTOCKTEST and borrows 200 tUSDC`, expected: "One transaction", result: "borrowed", pass: true, tx: b2.hash });
  const acct = await readLendAccount(lend, ana.address, net);
  const prices = Object.fromEntries(await Promise.all(S.assets.map(async (a) => [a.contractId, await readFeeds(S.feeds, a.contractId, net)] as const)));
  const sum = summarisePositions(S.assets.map((a) => a.contractId), await holdings(ana.address), prices, acct);
  const loanOf = (id: string) => acct.loans.find((l) => l.asset === id)!;
  record({
    step: "Ana's position across both loans",
    expected: "Borrowed is the sum of the loans; the weakest loan sets the health",
    result: `held ${fmt(sum.held)}, collateral ${fmt(sum.collateral)}, borrowed ${fmt(sum.borrowed)}, net ${fmt(sum.net)}, health ${healthText(sum.lowestHealthBps)}; gold liquidates below ${fmt(loanOf(gold.contractId).liqPrice)}, stock below ${fmt(loanOf(stock.contractId).liqPrice)}`,
    pass: !sum.incomplete && sum.borrowed === loanOf(gold.contractId).debt + loanOf(stock.contractId).debt && sum.lowestHealthBps === (loanOf(gold.contractId).healthBps < loanOf(stock.contractId).healthBps ? loanOf(gold.contractId) : loanOf(stock.contractId)).healthBps,
  });
  await refused("Ana borrows past the stock's 35% limit", 809, () => lendBorrow(lend, stock.contractId, 0n, loanOf(stock.contractId).canBorrow + UNIT, ana.signer, net));
  await refused("Ana takes back collateral that backs her loan", 809, () => lendRepay(lend, gold.contractId, 0n, null, ana.signer, net));
  await refused("Ravi liquidates Ana's healthy loan", 815, () => lendLiquidate(lend, ana.address, stock.contractId, UNIT, ravi.signer, net));
  const rp = await lendRepay(lend, gold.contractId, 100n * UNIT, 0n, ana.signer, net);
  const afterPart = (await readLendAccount(lend, ana.address, net)).loans.find((l) => l.asset === gold.contractId)!;
  record({ step: "Ana repays 100 tUSDC of the gold loan", expected: "The debt falls by 100", result: `${fmt(afterPart.debt)} tUSDC left`, pass: afterPart.debt <= 200n * UNIT + 100_000n, tx: rp.hash });
  for (const a of [gold, stock]) {
    const l = (await readLendAccount(lend, ana.address, net)).loans.find((x) => x.asset === a.contractId)!;
    const before = await holdings(ana.address);
    const r = await lendRepay(lend, a.contractId, repayAllAmount(l.debt), null, ana.signer, net);
    const now = (await readLendAccount(lend, ana.address, net)).loans.find((x) => x.asset === a.contractId)!;
    const after = await holdings(ana.address);
    record({
      step: `Ana closes the ${a.code} loan and takes her collateral back`,
      expected: "Nothing owed, all collateral returned, the unused part of the payment returned",
      result: `paid ${sipUnits(before[usdc]! - after[usdc]!, 7, 7)} tUSDC of ${sipUnits(repayAllAmount(l.debt), 7, 7)} signed; ${sipUnits(after[a.contractId]! - before[a.contractId]!)} ${a.code} back`,
      pass: now.debt === 0n && now.collateral === 0n && after[a.contractId]! - before[a.contractId]! === l.collateral && before[usdc]! - after[usdc]! < repayAllAmount(l.debt),
      tx: r.hash,
    });
  }
  const all = await lendWithdraw(lend, null, ravi.signer, net);
  const raviEnd = (await holdings(ravi.address))[usdc]!;
  record({ step: "Ravi withdraws everything", expected: "His 1,500 tUSDC and any interest", result: `${sipUnits(raviEnd - raviStart, 7, 7)} tUSDC more than he put in`, pass: raviEnd >= raviStart - 3n && (await readLendAccount(lend, ravi.address, net)).supplied === 0n, tx: all.hash });

  // ----- 4. Price attacks and liquidation ------------------------------------------------------------------
  console.log("\n4. Price attacks and liquidation (a second pool whose feeds this script controls)");
  const base = decimalToUnits(gold.basePrice, 14);
  const feeds = async (pa: bigint, pb: bigint, ageB = 0) => {
    const ts = await ledgerTime(net);
    const asset = feedAssetScVal(gold.contractId);
    await invoke(S.attack.feeds.a, "set_price", [asset, i128(pa), u64(ts)], secrets.attackFeedA);
    await invoke(S.attack.feeds.b, "set_price", [asset, i128(pb), u64(ts - ageB)], secrets.attackFeedB);
  };
  await feeds(base, base);
  await lendSupply(attack, 1_000n * UNIT, ravi.signer, net);
  const lock = 5n * UNIT; // 400 tUSDC of gold
  const open = await lendBorrow(attack, gold.contractId, lock, 200n * UNIT, ana.signer, net);
  record({ step: "Ana locks 5 tGOLDTEST and borrows 200 tUSDC", expected: "Borrowed", result: `health ${healthText((await readLendAccount(attack, ana.address, net)).lowestHealthBps)}`, pass: true, tx: open.hash });
  const borrowOne = () => prepareInvoke(attack, "borrow", [addr(ana.address), addr(gold.contractId), i128(0n), i128(UNIT)], ana.signer, net);
  for (const [step, code, a, b, age] of [
    ["Feed A moves 100 times up, then Ana borrows more", 806, base * 100n, base, 0],
    ["Feed B moves 100 times down, then Ana borrows more", 806, base, base / 100n, 0],
    ["Feed B stopped 11 minutes ago, then Ana borrows more", 805, base, base, 660],
    ["Both feeds move 100 times up, then Ana borrows more", 808, base * 100n, base * 100n, 0],
  ] as const) {
    await feeds(base, base);
    await refusedOnChain(step, code, borrowOne, () => feeds(a, b, age), borrowOne);
  }
  await feeds(base, base);
  await refused("Ravi liquidates Ana while the loan is healthy", 815, () => lendLiquidate(attack, ana.address, gold.contractId, 50n * UNIT, ravi.signer, net));
  const liq = async (step: string, amount: bigint, check: (paid: bigint, seized: bigint, left: { debt: bigint; collateral: bigint }) => boolean) => {
    const before = await holdings(ravi.address);
    const r = await lendLiquidate(attack, ana.address, gold.contractId, amount, ravi.signer, net);
    const [paid, seized] = (scValToNative(r.returnValue!) as bigint[]).map(BigInt) as [bigint, bigint];
    const after = await holdings(ravi.address);
    const left = (await readLendAccount(attack, ana.address, net)).loans[0]!;
    const moved = before[usdc]! - after[usdc]! === paid && after[gold.contractId]! - before[gold.contractId]! === seized;
    record({ step, expected: "Liquidated", result: `paid ${fmt(paid)} tUSDC for ${sipUnits(seized)} tGOLDTEST; Ana owes ${fmt(left.debt)} with ${sipUnits(left.collateral)} left, health ${healthText(left.healthBps)}`, pass: moved && check(paid, seized, left), tx: r.hash });
  };
  await feeds((base * 65n) / 100n, (base * 65n) / 100n);
  await liq("Gold falls 35%: Ravi repays part of the unhealthy loan", 200n * UNIT, (paid, _s, left) => paid < 101n * UNIT && left.debt > 0n && left.collateral > 0n);
  await feeds(base / 100n, base / 100n);
  const supBefore = (await readLendAccount(attack, ravi.address, net)).supplied;
  await liq("Gold falls 100 times: the rest is seized and the shortfall written off", 200n * UNIT, (_p, _s, left) => left.debt === 0n && left.collateral === 0n);
  const supAfter = (await readLendAccount(attack, ravi.address, net)).supplied;
  record({ step: "The supplier bears the shortfall", expected: "Ravi's supply falls at once", result: `${fmt(supBefore)} before, ${fmt(supAfter)} after`, pass: supAfter < supBefore });

  await feeds(base, base);
  await lendBorrow(attack, gold.contractId, lock, 200n * UNIT, ana.signer, net);
  const safe = await lendBorrow(attack, gold.contractId, lock, 50n * UNIT, ravi.signer, net);
  const job = () => closeUnsafeLoans(jobDb, { lend: attack, payer: ravi.address, assets: S.assets }, liveChain(attack, usdc, { a: { id: S.attack.feeds.a }, b: { id: S.attack.feeds.b } }, ravi.secret));
  const jobDb = openDb(":memory:");
  const quiet = await job();
  record({ step: "The server's job looks while both loans are safe", expected: "Finds both, closes neither", result: `${quiet.open} loans, ${quiet.closed.length} closed${quiet.errors.length ? `; ${quiet.errors.join("; ")}` : ""}`, pass: quiet.open === 2 && !quiet.closed.length && !quiet.errors.length, tx: safe.hash });
  await feeds((base * 60n) / 100n, (base * 60n) / 100n);
  const worked = await job();
  const [anaNow, raviNow] = (await Promise.all([ana, ravi].map((p) => readLendAccount(attack, p.address, net)))).map((a) => a.loans[0]!) as [LendLoan, LendLoan];
  record({
    step: "Gold falls 40%: the job closes Ana's loan until it is safe",
    expected: "Ana's loan is safe again, Ravi's safe one is untouched",
    result: `${worked.closed.length} closings; Ana owes ${fmt(anaNow.debt)}, health ${healthText(anaNow.healthBps)}; Ravi still has ${sipUnits(raviNow.collateral)} locked${worked.errors.length ? `; ${worked.errors.join("; ")}` : ""}`,
    pass: worked.closed.length > 0 && !worked.errors.length && anaNow.debt <= anaNow.liqLimit && raviNow.collateral === lock,
    tx: worked.closed[0]?.tx,
  });
  await feeds(base, base);
  for (const p of [ana, ravi]) {
    const l = (await readLendAccount(attack, p.address, net)).loans[0]!;
    if (l.collateral > 0n) await lendRepay(attack, gold.contractId, l.debt > 0n ? repayAllAmount(l.debt) : 0n, null, p.signer, net);
  }
  const out = await lendWithdraw(attack, null, ravi.signer, net);
  const left = await readLendPool(attack, net);
  record({ step: "Ravi leaves with what remains", expected: "The pool can pay it", result: `pool keeps ${sipUnits(left.cash, 7, 7)} tUSDC and is owed ${sipUnits(left.borrowed, 7, 7)}`, pass: left.borrowed === 0n, tx: out.hash });

  const seconds = Math.round((Date.now() - t0) / 1000);
  const failed = rows.filter((r) => !r.pass);
  writeJson(name === "hosted" ? join(REPO_ROOT, "deployments", "invest-run.json") : join(LOCAL_DIR, `invest-run-${name}.json`), {
    ranAt: new Date().toISOString(),
    seconds,
    deployment: name,
    router: venue.router,
    lend,
    attackLend: attack,
    note: "Test assets and simulated prices on Stellar testnet. Throwaway accounts.",
    accounts: { ana: ana.address, ravi: ravi.address },
    passed: failed.length === 0,
    steps: rows,
  });
  console.log(`\n${rows.length - failed.length}/${rows.length} checks passed in ${seconds}s. ${rows.filter((r) => r.tx).length} transactions listed.`);
  if (failed.length) {
    console.error(`FAILED: ${failed.map((f) => f.step).join("; ")}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("\nINVEST RUN FAILED:", e);
  process.exit(1);
});
