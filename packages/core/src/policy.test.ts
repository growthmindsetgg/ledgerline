import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateExpense, type CategoryPolicy, type ExpenseClaim } from "./policy.ts";
import { parseAmount as A } from "./amounts.ts";

const meals: CategoryPolicy = {
  category: "meals",
  perClaimMax: A("150"),
  monthlyMax: A("400"),
  receiptRequiredOver: A("25"),
  autoApproveUnder: A("50"),
};
const base: ExpenseClaim = { amount: A("42.50"), category: "meals", hasReceipt: true, confidence: 0.95, duplicate: false, date: "2026-12-15" };
const ctx = { policy: meals, spentThisMonth: 0n, today: "2026-12-17" };

test("small, receipted, confident claim is auto-approved", () => {
  assert.equal(evaluateExpense(base, ctx).decision, "auto_approve");
});

test("above auto-approve threshold needs a supervisor", () => {
  assert.equal(evaluateExpense({ ...base, amount: A("80") }, ctx).decision, "needs_approval");
});

test("exactly at the threshold is not auto-approved", () => {
  assert.equal(evaluateExpense({ ...base, amount: A("50") }, ctx).decision, "needs_approval");
});

test("over per-claim max is rejected, never approvable", () => {
  const r = evaluateExpense({ ...base, amount: A("150.01") }, ctx);
  assert.equal(r.decision, "reject");
  assert.ok(r.checks.find((c) => c.rule === "per_claim_max" && !c.pass));
});

test("monthly limit counts prior spend", () => {
  assert.equal(evaluateExpense({ ...base, amount: A("40") }, { ...ctx, spentThisMonth: A("380") }).decision, "reject");
  assert.equal(evaluateExpense({ ...base, amount: A("20") }, { ...ctx, spentThisMonth: A("380") }).decision, "auto_approve");
});

test("duplicate receipt is rejected", () => {
  assert.equal(evaluateExpense({ ...base, duplicate: true }, ctx).decision, "reject");
});

test("missing receipt above threshold routes to a human even when small", () => {
  assert.equal(evaluateExpense({ ...base, hasReceipt: false }, ctx).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...base, amount: A("20"), hasReceipt: false }, ctx).decision, "auto_approve");
});

test("low extraction confidence blocks automatic payment", () => {
  assert.equal(evaluateExpense({ ...base, confidence: 0.6 }, ctx).decision, "needs_approval");
});

test("unknown category needs a supervisor", () => {
  assert.equal(evaluateExpense({ ...base, category: "yacht" }, { ...ctx, policy: null }).decision, "needs_approval");
});

test("future or stale dates need a human", () => {
  assert.equal(evaluateExpense({ ...base, date: "2027-01-10" }, ctx).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...base, date: "2026-06-01" }, ctx).decision, "needs_approval");
});

test("zero or negative amounts are rejected", () => {
  assert.equal(evaluateExpense({ ...base, amount: 0n }, ctx).decision, "reject");
});

test("auto-approve disabled when threshold is 0", () => {
  assert.equal(evaluateExpense(base, { ...ctx, policy: { ...meals, autoApproveUnder: 0n } }).decision, "needs_approval");
});

test("deterministic: same input, same output", () => {
  assert.deepEqual(evaluateExpense(base, ctx), evaluateExpense(base, ctx));
});
