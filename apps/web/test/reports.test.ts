/** The month buttons on Reports and the numbers beside its charts. */
import { test } from "node:test";
import assert from "node:assert/strict";

// Set before anything reads the clock: a zone ahead of UTC is where the first hours of a month went wrong.
process.env.TZ = "Asia/Kolkata";
const { monthOf, ownZone, shiftMonth } = await import("../src/lib/month.ts");
const { compact, monthShort, niceStep } = await import("../src/components/charts.tsx");

test("the month is the reader's own, not the one in UTC", () => {
  assert.equal(monthOf(new Date("2027-01-31T20:00:00Z")), "2027-02"); // 1 February, 1:30 at night in India
  assert.equal(monthOf(new Date("2027-01-31T18:00:00Z")), "2027-01");
  assert.match(ownZone(), /^Asia\/(Kolkata|Calcutta)$/);
});

test("previous and next month go over the end of a year", () => {
  assert.equal(shiftMonth("2027-01", -1), "2026-12");
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2026-10", -1), "2026-09");
  assert.equal(shiftMonth("2027-01", -13), "2025-12");
});

test("each line of the chart has the number it stands at", () => {
  const axis = (max: number) => [0, 1, 2, 3, 4].map((t) => compact(t * niceStep(max)));
  for (const max of [0.3, 0.9, 1, 3, 7, 9.5, 10, 42, 950, 9000]) {
    const labels = axis(max);
    labels.forEach((l, t) => assert.ok(Math.abs(Number(l.replace("K", "e3")) - t * niceStep(max)) < 1e-7, `${max}: ${labels.join(", ")}`));
    assert.equal(new Set(labels).size, 5, `${max}: ${labels.join(", ")}`);
  }
  assert.deepEqual(axis(10), ["0", "2.5", "5", "7.5", "10"]);
});

test("months under the chart are in English whatever the browser speaks", (t) => {
  // A German browser: it answers in German wherever no language is asked for.
  const real = Date.prototype.toLocaleString;
  t.mock.method(Date.prototype, "toLocaleString", function (this: Date, locale?: string, options?: Intl.DateTimeFormatOptions) {
    return real.call(this, locale ?? "de-DE", options);
  });
  assert.equal(new Date("2026-05-01T00:00:00").toLocaleString(undefined, { month: "short" }), "Mai");
  assert.equal(monthShort("2026-05"), "May");
  assert.equal(monthShort("2026-12", true), "Dec 2026");
});
