/** Invest maths that needs no network: swap minimums, feed checks, pool upkeep, loan previews and totals. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SorobanDataBuilder, type rpc } from "@stellar/stellar-sdk";
import { withHeadroom } from "./sip.ts";
import {
  checkFeeds,
  healthLevel,
  healthText,
  investReason,
  previewLoan,
  rebalanceTrade,
  repayAllAmount,
  summarisePositions,
  swapTerms,
  type FeedPair,
  type LendAccount,
  type LendLoan,
} from "./invest.ts";

const U = 10_000_000n;
const F = 10n ** 14n;
const at = (price: bigint, timestamp = 1_000) => ({ price, timestamp });
const ok = (low: bigint, high = low): FeedPair => ({ low, high, problem: null });

test("a prepared call may do more work than its simulation did", () => {
  // The real failure: simulated in the ledger of the pool's last change, needed 9,243 instructions more.
  const sim = { minResourceFee: "15965", transactionData: new SorobanDataBuilder().setResources(1_421_621, 124, 2_448).setResourceFee("15965") } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
  const out = withHeadroom(sim);
  const data = out.transactionData.build();
  assert.ok(data.resources().instructions() > 1_430_864 + 300_000);
  assert.equal(data.resources().writeBytes(), 2_448);
  assert.equal(data.resources().diskReadBytes(), 124);
  assert.equal(data.resourceFee().toString(), out.minResourceFee);
  assert.ok(BigInt(out.minResourceFee) > 15_965n);
  assert.equal(sim.transactionData.build().resources().instructions(), 1_421_621, "the simulation itself is left alone");
});

test("feeds: both present, fresh and within 1%, like the contracts", () => {
  assert.deepEqual(checkFeeds(at(80n * F), at(80n * F), 1_000), { low: 80n * U, high: 80n * U, problem: null });
  assert.equal(checkFeeds(at(80n * F), at(80n * F), 1_600).problem, null);
  assert.match(checkFeeds(at(80n * F), at(80n * F), 1_601).problem!, /out of date/);
  assert.match(checkFeeds(at(80n * F), at(80n * F, 300), 1_000).problem!, /out of date/);
  assert.equal(checkFeeds(at(100n * F), at(101n * F), 1_000).problem, null);
  assert.match(checkFeeds(at(100n * F), at(101n * F + 1n), 1_000).problem!, /disagree/);
  assert.match(checkFeeds(at(100n * F), at(10_000n * F), 1_000).problem!, /disagree/);
  assert.match(checkFeeds(null, at(1n), 1_000).problem!, /no price/);
  assert.match(checkFeeds(at(0n), at(1n), 1_000).problem!, /no price/);
});

test("swap minimum: the stricter of the pool's estimate and the feeds, less slippage", () => {
  // Buy with 80 tUSDC at 80: worth 1. The pool offers 0.995.
  const q = swapTerms("buy", 80n * U, 9_950_000n, ok(80n * U), 100);
  assert.equal(q.fairOut, U);
  assert.equal(q.minOut, 9_900_000n); // 1% under the feeds, which is above 1% under the estimate
  assert.equal(q.belowFeedsBps, 50);
  assert.equal(q.problem, null);
  // A pool paying more than the feeds: the minimum follows the estimate.
  const better = swapTerms("buy", 80n * U, 11_000_000n, ok(80n * U), 100);
  assert.equal(better.minOut, 10_890_000n);
  // A pool someone has pushed: refused, though the estimate itself is available.
  assert.match(swapTerms("buy", 80n * U, 9_000_000n, ok(80n * U), 300).problem!, /10\.00% less than the market price/);
  assert.equal(swapTerms("buy", 80n * U, 9_900_000n, ok(80n * U), 100).problem, null);
  assert.ok(swapTerms("buy", 80n * U, 9_899_999n, ok(80n * U), 100).problem);
});

test("a buy uses the lower feed and a sale the higher one", () => {
  const f = ok(80n * U, 808n * U / 10n);
  assert.equal(swapTerms("buy", 80n * U, U, f, 100).fairOut, U);
  assert.equal(swapTerms("sell", U, 80n * U, f, 100).fairOut, 808n * U / 10n);
});

test("slippage is capped at 3%, and unusable feeds or empty swaps are refused", () => {
  assert.throws(() => swapTerms("buy", U, U, ok(U), 301), /between 0% and 3%/);
  assert.throws(() => swapTerms("buy", U, U, ok(U), -1), /between 0% and 3%/);
  assert.throws(() => swapTerms("buy", U, U, ok(U), 1.5), /between 0% and 3%/);
  assert.match(swapTerms("sell", U, U, { ...ok(U), problem: "The two price sources disagree right now" }, 100).problem!, /disagree right now\. Try again/);
  assert.match(swapTerms("sell", 0n, 0n, ok(U), 100).problem!, /more than zero/);
  assert.match(swapTerms("sell", 1n, 0n, ok(U), 100).problem!, /too small/);
  // The minimum rounds up, so it is never zero when anything is due.
  assert.equal(swapTerms("sell", 1n, 1n, ok(U), 100).minOut, 1n);
});

test("pool upkeep trades a drifted pool back to the feeds and leaves a close one alone", () => {
  const price = 80n * U;
  const [x, y] = [400_000n * U, 5_000n * U];
  assert.equal(rebalanceTrade(x, y, price), null);
  assert.equal(rebalanceTrade(400_400n * U, y, price), null); // 0.1% off
  for (const [rx, ry, side] of [
    [410_000n * U, 4_878n * U, "sell"],
    [390_000n * U, 5_128n * U, "buy"],
  ] as const) {
    const t = rebalanceTrade(rx, ry, price)!;
    assert.equal(t.side, side);
    const k = rx * ry;
    const [nx, ny] = t.side === "buy" ? [rx + t.amountIn, k / (rx + t.amountIn)] : [k / (ry + t.amountIn), ry + t.amountIn];
    const spot = (nx * U) / ny;
    const off = spot > price ? spot - price : price - spot;
    assert.ok(off * 10_000n < price, `the pool ends at ${spot}`);
  }
  assert.equal(rebalanceTrade(0n, y, price), null);
});

const M = { asset: "G", ltvBps: 6_000, liqBps: 7_500, bonusBps: 500, debtCap: 0n, maxPrice: 0n };
test("loan preview matches the contract's figures", () => {
  // The numbers asserted in contracts/lend/src/test.rs: 100 gold, 4,800 borrowed, liquidated below 64.
  const p = previewLoan(M, 100n * U, 4_800n * U, 80n * U);
  assert.equal(p.value, 8_000n * U);
  assert.equal(p.limit, 4_800n * U);
  assert.equal(p.withinLimit, true);
  assert.equal(p.liqPrice, 64n * U);
  assert.equal(previewLoan(M, 100n * U, 4_800n * U, 64n * U).healthBps, 10_000n);
  assert.equal(previewLoan(M, 100n * U, 4_800n * U + 1n, 80n * U).withinLimit, false);
  assert.deepEqual(previewLoan(M, U, 0n, U).liqPrice, 0n);
});

test("closing a loan signs enough for an hour of the highest rate", () => {
  const debt = 1_000n * U;
  const hour = (debt * 50n * 3_600n) / (100n * 31_536_000n);
  assert.ok(repayAllAmount(debt) - debt > hour);
  assert.ok(repayAllAmount(debt) - debt < debt / 10_000n);
  assert.ok(repayAllAmount(1n) > 1n);
});

test("the summary adds up held, supplied, collateral and borrowed across assets", () => {
  const loan = (asset: string, collateral: bigint, debt: bigint, healthBps: bigint, price = 10n * U): LendLoan => ({ asset, collateral, debt, healthBps, price, priceReason: price ? 0 : 805, value: (collateral * price) / U, borrowLimit: 0n, liqLimit: 0n, canBorrow: 0n, liqPrice: 0n });
  const loans = [loan("G", 5n * U, 20n * U, 18_000n), loan("S", 4n * U, 10n * U, 12_000n), loan("K", 0n, 0n, 0n)];
  const account: LendAccount = { supplied: 100n * U, collateralValue: 90n * U, borrowed: 30n * U, lowestHealthBps: 12_000n, loans };
  const prices = { G: ok(10n * U, 11n * U), S: ok(10n * U), K: ok(2n * U) };
  const s = summarisePositions(["G", "S", "K"], { G: 3n * U, S: null, K: 5n * U }, prices, account);
  assert.equal(s.held, 40n * U); // 3 at the lower 10, 5 at 2
  assert.equal(s.net, (40n + 100n + 90n - 30n) * U);
  assert.equal(s.weakest?.asset, "S");
  assert.equal(s.lowestHealthBps, 12_000n);
  assert.equal(s.incomplete, false);
  // An asset without a usable price is left out and flagged, not valued at a guess.
  const gap = summarisePositions(["G", "S", "K"], { G: 3n * U, S: null, K: 5n * U }, { ...prices, K: { low: 2n * U, high: 3n * U, problem: "stale" } }, account);
  assert.equal(gap.held, 30n * U);
  assert.equal(gap.incomplete, true);
  // Nothing at all, and no lending pool on this deployment.
  const none = summarisePositions(["G"], {}, prices, null);
  assert.deepEqual([none.net, none.weakest, none.incomplete], [0n, null, false]);
});

test("health and refusals in plain words", () => {
  assert.equal(healthText(18_567n), "1.86");
  assert.equal(healthText(250_000n), "10+");
  assert.deepEqual([healthLevel(10_500n), healthLevel(12_000n), healthLevel(20_000n)], ["risk", "watch", "safe"]);
  assert.match(investReason(new Error("HostError: Error(Contract, #809)"))!, /more than you can borrow/);
  assert.match(investReason(new Error("HostError: Error(Contract, #507)"))!, /past your minimum/);
  assert.equal(investReason(new Error("Failed to fetch")), null);
});
