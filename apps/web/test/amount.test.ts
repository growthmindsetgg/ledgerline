/** What a typed amount is read as. A misread comma or point sends the wrong sum, so doubtful texts are refused. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { editable, parseAmountInput } from "../src/lib/amount.ts";

test("plain amounts, the app's own thousands marks and half-typed numbers are read", () => {
  const read: [string, string][] = [
    ["", ""],
    ["  ", ""],
    [".", ""],
    ["250", "250"],
    [" 12.50 ", "12.50"],
    ["12.", "12"],
    [".5", "0.5"],
    ["0", "0"],
    ["1,250", "1250"],
    ["1,250.00", "1250.00"],
    ["12,345,678.9", "12345678.9"],
    ["1,25,000", "125000"],
    ["0.0000001", "0.0000001"],
  ];
  for (const [typed, value] of read) assert.deepEqual(parseAmountInput(typed), { value, error: null }, `"${typed}"`);
});

test("a decimal comma is refused, never read as a hundred times the amount", () => {
  for (const typed of ["2,50", "12,5", "1.234,56", "1,2345", ",50", "1,", "1250,00", "1234,567"]) {
    assert.deepEqual(parseAmountInput(typed), { value: "", error: "Use a point for decimals, like 12.50." }, `"${typed}"`);
  }
});

test("anything else that isn't a plain amount gives an error and no value", () => {
  for (const typed of ["-5", "+5", "1e3", "5 USD", "1 000", "1..2", "abc", "0x10", "12.123456789"]) {
    const read = parseAmountInput(typed);
    assert.equal(read.value, "", `"${typed}"`);
    assert.ok(read.error, `"${typed}" needs an error`);
  }
  assert.match(parseAmountInput("1.12345678").error!, /at most 7 decimal/);
});

test("an amount put back in a field is exact, without extra zeros", () => {
  const shown: [bigint, string][] = [[0n, "0"], [1n, "0.0000001"], [12_500_000n, "1.25"], [1_000_000_000n, "100"], [123_456_789_012_345_678n, "12345678901.2345678"]];
  for (const [units, text] of shown) {
    assert.equal(editable(units), text);
    assert.deepEqual(parseAmountInput(text), { value: text, error: null }, "and reads back the same");
  }
});
