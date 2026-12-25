import { test } from "node:test";
import assert from "node:assert/strict";
import { capLeft, capsFor, overCap, STANDARD_CAPS } from "./caps.ts";
import { evaluateExpense, type CategoryPolicy } from "./policy.ts";
import { parseAmount as A } from "./index.ts";

const open: CategoryPolicy = { category: "meals", perClaimMax: A("5000"), monthlyMax: A("9000"), receiptRequiredOver: A("5000"), autoApproveUnder: A("5000") };
const decide = (amount: string, week: [cap: string, used: string], month: [cap: string, used: string], policy = open) => {
  const r = evaluateExpense(
    { amount: A(amount), category: "meals", hasReceipt: true, confidence: 0.95, duplicate: false, date: "2026-12-15" },
    { policy, spentThisMonth: 0n, today: "2026-12-17", caps: { week: { cap: A(week[0]), used: A(week[1]) }, month: { cap: A(month[0]), used: A(month[1]) } } },
  );
  return [r.decision, ...r.checks.filter((c) => c.rule.endsWith("_cap") && !c.pass).map((c) => c.rule)];
};

test("a claim up to both caps goes through; one cent past either needs a person", () => {
  assert.deepEqual(decide("100", ["500", "400"], ["1000", "900"]), ["auto_approve"], "both caps exactly");
  assert.deepEqual(decide("100.01", ["500", "400"], ["1000", "0"]), ["needs_approval", "weekly_cap"]);
  assert.deepEqual(decide("100.01", ["500", "0"], ["1000", "900"]), ["needs_approval", "monthly_cap"]);
  assert.deepEqual(decide("100.01", ["500", "400"], ["1000", "900"]), ["needs_approval", "weekly_cap", "monthly_cap"]);
});

test("a cap of zero sends every claim to a person, and a category's own limit still counts", () => {
  assert.deepEqual(decide("0.01", ["0", "0"], ["1000", "0"]), ["needs_approval", "weekly_cap"]);
  assert.equal(decide("60", ["10", "0"], ["10", "0"], { ...open, perClaimMax: A("50"), autoApproveUnder: A("50") })[0], "needs_approval");
});

test("what is left never goes below nothing, and one's own cap replaces only that cap of the role", () => {
  assert.equal(capLeft({ cap: A("100"), used: A("130") }), 0n);
  assert.equal(overCap({ cap: A("100"), used: A("60") }, A("40")), false);
  assert.deepEqual(capsFor(STANDARD_CAPS.employee, { week: A("50"), month: null }), { week: A("50"), month: STANDARD_CAPS.employee.month });
  assert.ok(STANDARD_CAPS.manager.week > STANDARD_CAPS.employee.week && STANDARD_CAPS.manager.month > STANDARD_CAPS.employee.month);
});
