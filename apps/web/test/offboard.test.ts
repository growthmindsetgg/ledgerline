import assert from "node:assert/strict";
import { test } from "node:test";
import { mayHoldMoney, offboardWords } from "../src/lib/offboard";

const words = (role: string, onchain_status = "registered") => offboardWords({ display_name: "Ana", role, onchain_status });

test("an auditor is told about the key, never about payroll or cashing out", () => {
  const { before, after } = words("auditor", "pending");
  for (const text of [before, after]) {
    assert.match(text, /auditor key/);
    assert.match(text, /can still read this company's amounts/);
    assert.doesNotMatch(text, /payroll|cash out/);
  }
});

test("a manager also loses manager access; an employee only goes off payroll", () => {
  assert.equal(words("manager").before, "Takes Ana off payroll and ends their manager access. They can still cash out.");
  assert.equal(words("manager").after, "Offboarded Ana. They're off payroll, have no manager access and can still cash out.");
  assert.equal(words("employee").before, "Takes Ana off payroll. They can still cash out.");
  assert.equal(words("employee").after, "Offboarded Ana. They're off payroll and can still cash out.");
});

test("cashing out is not promised to someone whose wallet was never finished", () => {
  for (const role of ["manager", "employee"]) for (const text of Object.values(words(role, "pending"))) assert.doesNotMatch(text, /cash out/);
});

test("an auditor who worked here before may still hold money, with or without a pay record", () => {
  const ben = { user_id: "ben", role: "auditor" };
  const joined = (role: string, accepted_by: string | null = "ben") => ({ role, accepted_by });
  assert.equal(mayHoldMoney(ben, [], [joined("auditor"), joined("employee", "ana"), joined("employee", null)]), false);
  assert.equal(mayHoldMoney(ben, [{ user_id: "ben" }], [joined("auditor")]), true);
  assert.equal(mayHoldMoney(ben, [], [joined("auditor"), joined("employee")]), true);
  assert.equal(mayHoldMoney(ben, [], [joined("auditor"), joined("manager")]), true);
  assert.equal(mayHoldMoney(ben, [], undefined), true, "can't tell, so warn");
  assert.equal(mayHoldMoney({ user_id: "ana", role: "employee" }, [], []), true);
});
