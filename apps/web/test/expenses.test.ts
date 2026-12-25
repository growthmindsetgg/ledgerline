/** The claim form's own sums and words, and the list of treasury payments still to be recorded. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EMPTY_FORM, fillForm, foreignOf, leftIn, overLimit, parseCents, spentIn, takeBack, unitsOf, whatNext, type Extraction, type Policy } from "../src/lib/claim-form.ts";
import type { CapBalance } from "../src/lib/caps.ts";
import { changeUnrecorded, followUnrecorded, parseUnrecorded } from "../src/lib/unrecorded.ts";

const usd = (n: number) => BigInt(Math.round(n * 100)) * 100_000n;
const meals: Policy = { category: "meals", perClaimMax: `${usd(100)}`, monthlyMax: `${usd(150)}`, receiptRequiredOver: `${usd(25)}`, autoApproveUnder: `${usd(100)}` };
const read = (x: Partial<Extraction>): Extraction => ({ vendor: null, amount: null, date: null, category: "other", description: null, confidence: 1, source: "claude", ...x });
const december = (left: number) => ({ month: "2026-12", left: usd(left) });
const about = { month: null, hasFile: true, unread: false, currency: null, foreign: false };

test("amounts go out to the cent, in the form the API takes", () => {
  const cases: [string, string, string | null][] = [
    ["12.", "12", null],
    [".5", "0.5", null],
    ["1,250.00", "1250.00", null],
    ["", "", null],
    ["12.345", "", "Use at most 2 decimal places."],
    ["1,250.125", "", "Use at most 2 decimal places."],
    ["0.123456789", "", "Use at most 2 decimal places."],
    ["2,50", "", "Use a point for decimals, like 12.50."],
  ];
  for (const [typed, value, error] of cases) {
    assert.deepEqual(parseCents(typed), { value, error }, typed);
    if (value) assert.match(value, /^\d+(\.\d{1,2})?$/, `the API takes ${value}`);
  }
  assert.equal(unitsOf("12.345"), null);
  assert.equal(unitsOf("0"), null);
  assert.equal(unitsOf("18.40"), usd(18.4));
});

test("a second receipt does not keep what the first one filled in", () => {
  const first = read({ vendor: "Hotel A", amount: "400.00", date: "2026-12-01", category: "lodging" });
  const form = { ...fillForm(EMPTY_FORM, first, null), description: "Client visit" };
  assert.equal(form.vendor, "Hotel A");
  // The second one can't be read at all: nothing of Hotel A stays, what the person typed does.
  assert.deepEqual(fillForm(form, read({ source: "none" }), first), { ...EMPTY_FORM, description: "Client visit" });
  // A field the person corrected is theirs.
  assert.equal(fillForm({ ...form, vendor: "Hotel Astoria" }, read({ source: "none" }), first).vendor, "Hotel Astoria");
  // With no reading before it, everything typed stays.
  assert.deepEqual(fillForm(form, read({ source: "none" }), null), form);
});

test("a receipt that is replaced without being read takes its details with it", () => {
  const first = read({ vendor: "Hotel A", amount: "400.00", date: "2026-12-01", category: "lodging" });
  const form = { ...fillForm(EMPTY_FORM, first, null), description: "Client visit" };
  assert.deepEqual(takeBack(form, first), { ...EMPTY_FORM, description: "Client visit" });
  assert.deepEqual(takeBack({ ...form, amount: "380.00", category: "travel" }, first), { ...EMPTY_FORM, amount: "380.00", category: "travel", description: "Client visit" }, "what the person changed is theirs");
  assert.deepEqual(takeBack(form, null), form, "nothing was read: everything was typed");
});

test("only the person's own decided claims of that category and month use up the limit", () => {
  const claim = { employee_user_id: "me", category: "meals", expense_date: "2026-12-03", status: "paid", amount: `${usd(40)}` };
  const claims = [
    claim,
    { ...claim, status: "approved" },
    { ...claim, status: "paying" },
    { ...claim, status: "failed" },
    { ...claim, status: "flagged" },
    { ...claim, status: "rejected" },
    { ...claim, employee_user_id: "someone else" },
    { ...claim, category: "travel" },
    { ...claim, expense_date: "2026-11-30" },
  ];
  assert.equal(spentIn(claims, "me", "meals", "2026-12"), usd(160));
  assert.equal(spentIn(claims, "me", "meals", "2026-11"), usd(40));
  assert.equal(leftIn(meals, usd(120)), usd(30));
  assert.equal(leftIn(meals, usd(160)), 0n, "a limit lowered later never leaves less than nothing");
});

test("a claim over a limit is said to go to a manager before it is sent", () => {
  assert.equal(overLimit(meals, usd(60), december(30)), "Only 30.00 tUSDC is left of the meals limit for December 2026.");
  assert.equal(overLimit(meals, usd(30), december(30)), null, "exactly what is left is fine");
  assert.match(overLimit(meals, usd(101), december(150))!, /^Over the meals limit of 100\.00 tUSDC per claim\./);
  assert.equal(overLimit(meals, usd(60), null), null, "no claims loaded: nothing is promised");
  assert.equal(whatNext(meals, null, { ...about, month: december(30) }), "Meals: up to 100.00 a claim, 150.00 a month. 30.00 is left for December 2026.");
  assert.equal(whatNext(meals, null, about), "Meals: up to 100.00 a claim, 150.00 a month.");
  assert.equal(whatNext(meals, usd(60), { ...about, month: december(30) }), "Only 30.00 tUSDC is left of the meals limit for December 2026. You can still send this: a manager has to approve it.");
  assert.equal(whatNext(meals, usd(20), { ...about, month: december(30) }), "Paid automatically, unless something looks wrong.");
});

const balance = (cap: number, used: number): CapBalance => ({ cap: `${usd(cap)}`, used: `${usd(used)}`, left: `${usd(Math.max(0, cap - used))}`, waiting: "0", from: "2026-12-21T00:00:00Z", to: "2026-12-28T00:00:00Z" });

test("a claim over the owner's amount is said to go to the owner", () => {
  const auto = { monthMax: null, used: "0", ownerOver: String(usd(50)) };
  assert.equal(whatNext(meals, usd(50), { ...about, auto }), "Paid automatically, unless something looks wrong.");
  assert.equal(whatNext(meals, usd(60), { ...about, auto }), "Claims over 50.00 tUSDC need the owner's approval. You can still send this.");
  assert.equal(whatNext(meals, usd(101), { ...about, auto }), "Over the meals limit of 100.00 tUSDC per claim. Claims over 50.00 tUSDC need the owner's approval. You can still send this.");
  assert.equal(whatNext(meals, usd(60), { ...about, auto, isOwner: true }), "A manager or another owner has to approve your own claims.");
});

test("the claim form says when a cap sends the claim to a manager, and only then", () => {
  const caps = { week: balance(100, 60), month: balance(300, 60) };
  const auto = "Paid automatically, unless something looks wrong.";
  assert.equal(whatNext(meals, usd(39), { ...about, caps }), auto);
  assert.equal(whatNext(meals, usd(40), { ...about, caps }), auto, "exactly at the cap is within it");
  assert.equal(whatNext(meals, usd(41), { ...about, caps }), "You have 40.00 left of your weekly cap. You can still send this: a manager has to approve it.");
  assert.match(whatNext(meals, usd(41), { ...about, caps: { week: balance(500, 60), month: balance(300, 280) } })!, /^You have 20\.00 left of your monthly cap\./);
  assert.match(whatNext(meals, usd(41), { ...about, caps: { week: balance(100, 60), month: balance(300, 290) } })!, /^You have 40\.00 left of your weekly cap and 10\.00 left of your monthly cap\./);
  assert.equal(whatNext(meals, usd(41), { ...about, caps: null }), auto, "an owner or auditor has no caps");
  assert.match(whatNext(meals, usd(101), { ...about, caps })!, /^Over the meals limit of 100\.00 tUSDC per claim\. You can still send this/, "the category's limit comes first");
});

test("a receipt in another currency goes to a manager, not to a rejection", () => {
  const euros = read({ amount: "400.00", risk: { currency: "EUR" } });
  assert.equal(foreignOf(euros, usd(400)), "EUR");
  assert.equal(foreignOf(euros, usd(432.5)), null, "another amount was typed, so that one is dollars");
  assert.equal(foreignOf(read({ amount: "400.00" }), usd(400)), null);
  assert.equal(foreignOf(read({ risk: { currency: "EUR" } }), usd(400)), null, "no amount was read");
  assert.equal(foreignOf(null, usd(400)), null);
  assert.match(whatNext(meals, usd(400), { ...about, currency: "EUR", foreign: true })!, /in EUR, so a manager checks it and enters the amount in US dollars/);
  assert.match(whatNext(meals, usd(50), { ...about, currency: "EUR" })!, /a manager checks the US dollar amount you entered/);
  assert.match(whatNext(meals, usd(400), { ...about, currency: "EUR" })!, /^Over the meals limit/, "a dollar amount over the limit says so");
});

const a = { tx: "aa", confirmed: true };
const b = { tx: "bb", confirmed: false };

test("a payment recorded or added in one tab never drops one made in another", () => {
  // Both tabs opened on an empty list; the other one stored its payment first.
  assert.deepEqual(changeUnrecorded({}, JSON.stringify({ a }), "b", b), { a, b });
  assert.deepEqual(changeUnrecorded({ b }, JSON.stringify({ a, b }), "b", null), { a });
  // The browser refused to store this one earlier: it stays, and is stored with the next change.
  assert.deepEqual(changeUnrecorded({ a }, null, "b", b), { a, b });
  assert.deepEqual(changeUnrecorded({ a }, "not json", "b", b), { a, b });
});

test("a tab follows the changes of another one", () => {
  assert.deepEqual(followUnrecorded({}, null, JSON.stringify({ a })), { a });
  assert.deepEqual(followUnrecorded({ a, b }, JSON.stringify({ a, b }), JSON.stringify({ b })), { b });
  assert.deepEqual(followUnrecorded({ a, b }, JSON.stringify({ b }), JSON.stringify({})), { a }, "one only this tab holds stays");
  for (const raw of [null, "null", "3", "{"]) assert.deepEqual(parseUnrecorded(raw), {}, String(raw));
});
