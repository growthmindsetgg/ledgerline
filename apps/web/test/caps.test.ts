import { test } from "node:test";
import assert from "node:assert/strict";
import { capsOver, ordinal, readCaps, resetDay, usedShare, type CapBalance } from "../src/lib/caps.ts";

const usd = (n: number) => BigInt(Math.round(n * 100)) * 100_000n;
const balance = (cap: number, used: number): CapBalance => ({ cap: `${usd(cap)}`, used: `${usd(used)}`, left: `${usd(Math.max(0, cap - used))}`, waiting: "0", from: "", to: "" });

test("both caps are checked together", () => {
  const p = { week: balance(100, 50), month: balance(120, 50) };
  assert.deepEqual(capsOver(p, usd(50)), []);
  assert.deepEqual(capsOver(p, usd(50.01)), ["weekly"]);
  assert.deepEqual(capsOver(p, usd(70.01)), ["weekly", "monthly"]);
  assert.deepEqual(capsOver({ week: balance(0, 0), month: balance(0, 0) }, 1n), ["weekly", "monthly"], "a cap of 0 sends every claim to a manager");
});

test("the bar never runs past its end", () => {
  assert.equal(usedShare(balance(200, 50)), 25);
  assert.equal(usedShare(balance(100, 180)), 100);
  assert.equal(usedShare(balance(0, 0)), 100, "nothing is left of a cap of 0");
});

test("a form of caps is only sent when it makes sense", () => {
  const role = { week: `${usd(100)}`, month: `${usd(300)}` };
  assert.deepEqual(readCaps("", "", role), { week: null, month: null, errors: { week: null, month: null }, ok: true });
  assert.equal(readCaps("300", "", role).ok, true);
  assert.equal(readCaps("301", "", role).errors.week, "This is more than the monthly cap of 300.00.", "also against the role's cap");
  assert.equal(readCaps("", "50", role).ok, false);
  assert.equal(readCaps("", "").errors.week, "Enter an amount, or 0.", "a role needs both");
  assert.equal(readCaps("1,000", "3,000.50").month, "3000.50");
  assert.equal(readCaps("2,50", "300").ok, false);
});

test("days are said the way people say them, on the company's calendar", () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 28].map(ordinal), ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "28th"]);
  assert.equal(resetDay("2026-12-27T18:30:00.000Z", "Asia/Kolkata"), "Mon 28 Dec");
  assert.equal(resetDay("2026-12-28T00:00:00.000Z", "UTC"), "Mon 28 Dec");
});
