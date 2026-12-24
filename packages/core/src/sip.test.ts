import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { SIP_PERIODS, SIP_REASONS, firstBuyShort, plannedSpend, steppedAmount, planFromScVal, quoteFromScVal, sipErrorCode, sipReason, sipUnits, termsToScVal, type SipTerms } from "./sip.ts";

const asset = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const terms: SipTerms = { asset, amount: 250_000_000n, periodSecs: 604_800, startAt: 1_800_000_000, endAt: 1_900_000_000, maxSlippageBps: 100, maxPrice: null, stepUpBps: 0, maxAmount: 0n };

test("a new plan's first buy has to be covered by public tUSDC", () => {
  assert.equal(firstBuyShort(250n, 0n), 250n);
  assert.equal(firstBuyShort(250n, 249n), 1n);
  assert.equal(firstBuyShort(250n, 250n), 0n);
  assert.equal(firstBuyShort(250n, null), 0n, "not known yet: the contract still checks every buy");
});

test("terms encode as a struct map with sorted keys and a void for no max price", () => {
  const v = termsToScVal(terms);
  const keys = v.map()!.map((e) => e.key().sym().toString());
  assert.deepEqual(keys, [...keys].sort());
  assert.deepEqual(keys, ["amount", "asset", "end_at", "max_amount", "max_price", "max_slippage_bps", "period_secs", "start_at", "step_up_bps"]);
  const n = scValToNative(v);
  assert.equal(n.max_price, null);
  assert.equal(n.amount, 250_000_000n);
  assert.equal(scValToNative(termsToScVal({ ...terms, maxPrice: 20_200_000n })).max_price, 20_200_000n);
});

test("a plan and a quote decode from the contract's shapes", () => {
  const owner = Keypair.random().publicKey();
  const u64 = (n: number) => xdr.ScVal.scvU64(new xdr.Uint64(BigInt(n)));
  const i128 = (n: bigint) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: new xdr.Int64(0), lo: new xdr.Uint64(n) }));
  const map = (o: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.keys(o).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: o[k]! })));
  const plan = planFromScVal(
    map({
      id: u64(7),
      owner: new Address(owner).toScVal(),
      terms: termsToScVal(terms),
      status: xdr.ScVal.scvU32(1),
      last_period: u64(3),
      skip_period: xdr.ScVal.scvVoid(),
      runs: xdr.ScVal.scvU32(2),
      total_in: i128(500n),
      total_out: i128(6n),
      last_run_at: u64(1_800_100_000),
      created_at: u64(1_800_000_000),
    }),
  );
  assert.equal(plan.id, 7);
  assert.equal(plan.owner, owner);
  assert.equal(plan.status, "paused");
  assert.equal(plan.lastPeriod, 3);
  assert.equal(plan.skipPeriod, null);
  assert.equal(plan.terms.periodSecs, 604_800);
  assert.equal(plan.totalIn, 500n);
  const q = quoteFromScVal(
    map({ ok: xdr.ScVal.scvBool(false), reason: xdr.ScVal.scvU32(10), period: u64(0), amount: i128(1n), min_out: i128(0n), price_low: i128(0n), price_high: i128(0n), next_run_at: u64(5) }),
  );
  assert.equal(q.ok, false);
  assert.equal(sipReason(q.reason), "The two price sources disagree right now");
});

test("reasons, periods and error codes", () => {
  for (let c = 0; c <= 28; c++) assert.ok(SIP_REASONS[c], `reason ${c}`);
  assert.match(sipReason(99), /code 99/);
  assert.deepEqual(SIP_PERIODS.map((p) => p.secs), [604_800, 1_209_600, 2_419_200]);
  assert.ok(SIP_PERIODS.every((p) => !/month/i.test(p.label)));
  assert.equal(sipErrorCode(new Error("simulate execute failed: HostError: Error(Contract, #13)")), 13);
  assert.equal(sipErrorCode("nothing"), null);
  assert.equal(sipUnits(3_114_000n), "0.3114");
  assert.equal(sipUnits(12_345_678_901n, 7, 2), "1,234.56");
});

test("planned spend follows the contract's schedule", () => {
  const WEEK = 604_800;
  const DAY = 86_400;
  const start = terms.startAt;
  const plan = { terms, status: "active" as const, lastPeriod: null as number | null, skipPeriod: null as number | null };
  const spend = (p: Partial<typeof plan>, now: number, days = 30) => plannedSpend({ ...plan, ...p }, now, now + days * DAY);

  // On day 0: buys on days 0, 7, 14, 21 and 28.
  assert.deepEqual(spend({}, start), { total: 5n * terms.amount, buys: 5 });
  // This week's buy is made, so the next is on day 7; the same when this week is skipped.
  assert.equal(spend({ lastPeriod: 0 }, start + 60).buys, 4);
  assert.equal(spend({ skipPeriod: 0 }, start + 60).buys, 4);
  // A skip counts once, not again for a period already used.
  assert.equal(spend({ lastPeriod: 0, skipPeriod: 1 }, start + 60).buys, 3);
  // A missed week is not caught up: only the current one buys.
  assert.equal(spend({ lastPeriod: 0 }, start + 3 * WEEK + 60, 1).buys, 1);
  // Not started yet.
  assert.equal(spend({}, start - 40 * DAY).buys, 0);
  assert.equal(spend({}, start - 29 * DAY).buys, 1);
  // The end is exclusive.
  assert.equal(spend({ terms: { ...terms, endAt: start + 2 * WEEK } }, start).buys, 2);
  assert.equal(spend({ terms: { ...terms, endAt: start } }, start).buys, 0);
  assert.deepEqual(plannedSpend({ ...plan, status: "paused" as const }, start, start + WEEK), { total: 0n, buys: 0 });
});

test("the yearly step-up matches the contract and stops at the highest amount", () => {
  const YEAR = 31_536_000;
  const t = { ...terms, amount: 100n, stepUpBps: 1_000, maxAmount: 125n };
  const at = (years: number, less = 0) => steppedAmount(t, t.startAt + years * YEAR - less);
  assert.deepEqual([at(0), at(1, 1), at(1), at(2), at(3), at(9)], [100n, 100n, 110n, 121n, 125n, 125n]);
  assert.equal(steppedAmount({ ...t, stepUpBps: 0 }, t.startAt + 5 * YEAR), 100n);
});
