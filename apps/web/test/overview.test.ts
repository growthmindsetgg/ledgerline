/** What the Overview pages list: nothing that waits is left out, and nothing unpaid is called paid. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { comingUp, moneyRows, runsToPay, waitingNeeds, type ClaimLite, type PayRun, type SlipLite } from "../src/lib/overview.ts";

const run = (label: string, statuses: string[], more: Partial<PayRun> = {}): PayRun => ({ period_label: label, created_at: "2027-01-05T09:00:00.000Z", items: statuses.map((status) => ({ status })), ...more });

test("each thing that waits is listed with its page, in the singular and the plural", () => {
  const one = waitingNeeds({ claimsToReview: 1, claimsToPay: 1, walletsToApprove: [{ userId: "u 1", name: "Ife Adebayo" }] }, [run("January 2027", ["pending"])], true);
  assert.deepEqual(one.map((n) => [n.text, n.meta, n.to]), [
    ["Review 1 expense claim", undefined, "/expenses"],
    ["Pay 1 approved claim", undefined, "/expenses"],
    ["Approve Ife Adebayo's wallet", undefined, "/people?approve=u%201"],
    ["Finish 1 pay run", "January 2027", "/payroll"],
  ]);
  const more = waitingNeeds(
    { claimsToReview: 3, claimsToPay: 2, walletsToApprove: [{ userId: "a", name: "A" }, { userId: "b", name: "B" }] },
    [run("January 2027", ["pending"]), run("Bonus", ["failed"])],
    true,
  );
  assert.deepEqual(more.map((n) => [n.text, n.meta, n.to]), [
    ["Review 3 expense claims", undefined, "/expenses"],
    ["Pay 2 approved claims", undefined, "/expenses"],
    ["Approve 2 wallets", undefined, "/people"],
    ["Finish 2 pay runs", "January 2027, Bonus", "/payroll"],
  ]);
});

test("nothing waiting lists nothing, and pay runs still show when the summary didn't load", () => {
  assert.deepEqual(waitingNeeds({ claimsToReview: 0, claimsToPay: 0, walletsToApprove: [] }, [], true), []);
  assert.deepEqual(waitingNeeds(undefined, [run("January 2027", ["pending"])], true).map((n) => n.key), ["runs"]);
});

test("a manager is asked to review claims, not to pay the ones that need the owner", () => {
  const waiting = { claimsToReview: 1, claimsToPay: 2, walletsToApprove: [] };
  assert.deepEqual(waitingNeeds(waiting, [run("January 2027", ["pending"])], false).map((n) => n.key), ["claims", "runs"]);
  assert.deepEqual(waitingNeeds({ ...waiting, claimsToReview: 0 }, [], false), []);
});

test("a pay run waits while someone in it is unpaid and nobody is being paid", () => {
  const runs = [run("draft", ["pending", "pending"]), run("part", ["paid", "failed"]), run("moving", ["paying", "pending"]), run("done", ["paid", "paid"])];
  assert.deepEqual(runsToPay(runs, true, false).map((r) => r.period_label), ["draft", "part"]);
});

test("a manager gets only the regular pay of the month it was prepared in", () => {
  const runs = [run("old", ["pending"]), run("this month", ["pending"], { period: "2027-01", kind: "regular" }), run("next month", ["pending"], { period: "2027-02" }), run("bonus", ["pending"], { kind: "bonus" })];
  assert.deepEqual(runsToPay(runs, false, true).map((r) => r.period_label), ["old", "this month"]);
  assert.equal(runsToPay(runs, true, false).length, 4);
  assert.deepEqual(runsToPay(runs, false, false), []); // nothing can be paid from set-aside money yet
});

test("coming up is soonest first, and the payday is never cut", () => {
  const renewals = ["2027-01-03", "2027-01-20", "2027-02-01", "2027-02-02"].map((date) => ({ vendor: date, date, amount: "1" }));
  const dates = (payday: string | null) => comingUp(payday, renewals).map((u) => (u.kind === "payday" ? "payday" : u.date));
  assert.deepEqual(dates("2027-01-15T09:00:00.000Z"), ["2027-01-03", "payday", "2027-01-20", "2027-02-01"]);
  assert.deepEqual(dates("2027-03-01T09:00:00.000Z"), ["2027-01-03", "2027-01-20", "2027-02-01", "payday"]);
  assert.deepEqual(dates(null), ["2027-01-03", "2027-01-20", "2027-02-01"]);
  assert.deepEqual(comingUp(null, []), []);
});

const slip = (id: string, status: string, more: Partial<SlipLite> = {}): SlipLite => ({ id, period_label: id, amount: "1", status, tx_hash: null, created_at: "2027-01-01T00:00:00.000Z", ...more });
const claim = (id: string, status: string, more: Partial<ClaimLite> = {}): ClaimLite => ({ id, vendor: id, amount: "1", status, tx_hash: null, expense_date: "2026-10-01", created_at: "2026-10-02T00:00:00.000Z", decision_reason: null, ...more });

test("only paid pay and claims are listed as paid, dated by the payment", () => {
  const { paid, unpaid } = moneyRows(
    [slip("jan", "paid"), slip("dec", "paid", { paid_at: "2027-01-20T00:00:00.000Z" }), slip("bonus", "pending"), slip("feb", "failed", { paid_at: "2027-02-02T00:00:00.000Z" })],
    [claim("taxi", "paid", { paying_since: "2027-01-10T00:00:00.000Z" }), claim("hotel", "rejected", { decision_reason: "Too late" }), claim("lunch", "flagged")],
  );
  assert.deepEqual(paid.map((r) => [r.title, r.date.slice(0, 10)]), [["dec", "2027-01-20"], ["taxi", "2027-01-10"], ["jan", "2027-01-01"]]);
  assert.deepEqual(unpaid.map((r) => [r.title, r.status, r.reason, r.date.slice(0, 10)]), [
    ["bonus", "pending", null, "2027-01-01"],
    ["feb", "failed", null, "2027-01-01"],
    ["hotel", "rejected", "Too late", "2026-10-02"],
  ]);
});

test("a claim taken back isn't listed as money not paid, and one a manager can be asked about says which it is", () => {
  const claim = (id: string, more: Partial<ClaimLite>): ClaimLite => ({ id, vendor: id, amount: "1", status: "rejected", tx_hash: null, expense_date: "2026-12-01", decision_reason: null, ...more });
  const { unpaid } = moneyRows([], [claim("back", { withdrawn_at: "2026-12-02T00:00:00Z" }), claim("pub", { can_ask: true }), claim("no", { can_ask: false })]);
  assert.deepEqual(unpaid.map((r) => [r.key, r.ask]), [["c-pub", "pub"], ["c-no", undefined]]);
});

test("pay that hasn't arrived is never cut from the list, however many claims were rejected", () => {
  const { unpaid } = moneyRows(Array.from({ length: 9 }, (_, i) => slip(`p${i}`, "failed")), Array.from({ length: 9 }, (_, i) => claim(`c${i}`, "rejected")));
  assert.equal(unpaid.filter((r) => r.kind === "Pay").length, 9);
  assert.equal(unpaid.filter((r) => r.kind === "Reimbursement").length, 3);
});
