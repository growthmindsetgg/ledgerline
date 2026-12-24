import assert from "node:assert/strict";
import { test } from "node:test";
import { paidTwice, type PaidRun } from "./paid-twice.ts";

const run = (tx: string | null, over: Partial<PaidRun> = {}, to = "GANA"): PaidRun => ({
  period_label: "December 2026",
  period: "2026-12",
  kind: "regular",
  items: [{ tx_hash: tx, recipient_address: to, display_name: "Ana" }],
  ...over,
});

test("two regular payslips for one month are reported, with both payments", () => {
  assert.deepEqual(paidTwice([run("a"), run("b", { period_label: "Dec again" })]), [{ name: "Ana", period: "December 2026", txs: ["a", "b"] }]);
});

test("a bonus, another month, another person or an unsent payslip is not a second payment", () => {
  assert.deepEqual(paidTwice([run("a"), run("b", { kind: "bonus" }), run("c", { period: "2026-11" }), run("d", {}, "GBO"), run(null)]), []);
});

test("older runs without a month are compared by their label", () => {
  const old = { period: null, kind: null };
  assert.equal(paidTwice([run("a", old), run("b", old)]).length, 1);
  assert.equal(paidTwice([run("a", old), run("b", { ...old, period_label: "November 2026" })]).length, 0);
});
