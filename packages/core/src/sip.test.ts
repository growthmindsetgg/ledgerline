import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { SIP_PERIODS, SIP_REASONS, planFromScVal, quoteFromScVal, sipErrorCode, sipReason, sipUnits, termsToScVal, type SipTerms } from "./sip.ts";

const asset = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const terms: SipTerms = { asset, amount: 250_000_000n, periodSecs: 604_800, startAt: 1_800_000_000, endAt: 1_900_000_000, maxSlippageBps: 100, maxPrice: null, stepUpBps: 0, maxAmount: 0n };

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
  assert.equal(sipReason(q.reason), "The two price feeds disagree by more than 1%");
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
