import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultAutoApprove, evaluateExpense, isCalendarDate, isOwnVendor, vendorChange, vendorKey, type CategoryPolicy, type ExpenseClaim } from "./policy.ts";
import { formatAmount, parseAmount as A } from "./amounts.ts";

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

test("with the automatic limit at the per-claim limit, everything within budget is approved, to the cent", () => {
  const whole = { ...ctx, policy: { ...meals, autoApproveUnder: meals.perClaimMax } };
  assert.equal(evaluateExpense({ ...base, amount: A("149.99") }, whole).decision, "auto_approve");
  assert.equal(evaluateExpense({ ...base, amount: A("150") }, whole).decision, "auto_approve");
  assert.equal(evaluateExpense({ ...base, amount: A("150.01") }, whole).decision, "needs_approval");
  // Within budget doesn't switch off the checks for a problem.
  assert.equal(evaluateExpense({ ...base, amount: A("120"), hasReceipt: false }, whole).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...base, amount: A("120"), similarClaim: { submittedOn: "2026-12-10", sameEmployee: true } }, whole).decision, "needs_approval");
});

test("exactly at the threshold is not auto-approved", () => {
  assert.equal(evaluateExpense({ ...base, amount: A("50") }, ctx).decision, "needs_approval");
});

test("over the per-claim limit a person decides, to the cent", () => {
  const whole = { ...ctx, policy: { ...meals, autoApproveUnder: meals.perClaimMax } };
  const r = evaluateExpense({ ...base, amount: A("150.01") }, whole);
  assert.equal(r.decision, "needs_approval");
  assert.ok(r.checks.find((c) => c.rule === "per_claim_max" && !c.pass));
  assert.equal(evaluateExpense({ ...base, amount: A("150") }, whole).decision, "auto_approve");
});

test("over the monthly limit a person decides, even on the smallest claim", () => {
  assert.equal(evaluateExpense({ ...base, amount: A("40") }, { ...ctx, spentThisMonth: A("380") }).decision, "needs_approval");
  const penny = evaluateExpense({ ...base, amount: A("0.01") }, { ...ctx, spentThisMonth: A("400") });
  assert.deepEqual([penny.decision, penny.checks.find((c) => c.rule === "monthly_max")?.pass], ["needs_approval", false]);
  assert.equal(evaluateExpense({ ...base, amount: A("20") }, { ...ctx, spentThisMonth: A("380") }).decision, "auto_approve");
});

test("duplicate receipt is rejected", () => {
  assert.equal(evaluateExpense({ ...base, duplicate: true }, ctx).decision, "reject");
});

test("missing receipt above threshold routes to a human even when small", () => {
  assert.equal(evaluateExpense({ ...base, hasReceipt: false }, ctx).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...base, amount: A("20"), hasReceipt: false }, ctx).decision, "auto_approve");
});

test("typed or corrected details are noted, and never send a claim within budget to a manager", () => {
  const r = evaluateExpense({ ...base, confidence: 0, edits: ['vendor "INVOICE" → "Harbourlight"', "category other → meals"] }, ctx);
  assert.equal(r.decision, "auto_approve");
  assert.deepEqual(r.checks.filter((c) => !c.pass).map((c) => [c.rule, c.severity]), [["fields_edited", "note"], ["extraction_confidence", "note"]]);
});

test("a required receipt whose amount nothing could read needs a person", () => {
  const whole = { ...ctx, policy: { ...meals, autoApproveUnder: meals.perClaimMax } };
  const r = evaluateExpense({ ...base, confidence: 0, receiptUnread: true }, whole);
  assert.equal(r.decision, "needs_approval");
  assert.match(r.summary, /No amount could be read from the receipt/);
  assert.equal(evaluateExpense({ ...base, receiptUnread: false }, whole).decision, "auto_approve");
  // Where the company asks for no receipt, attaching an unreadable one is not worse than attaching none.
  assert.equal(evaluateExpense({ ...base, amount: A("20"), confidence: 0, receiptUnread: true }, whole).decision, "auto_approve");
});

test("claiming more than the receipt's total needs a person; claiming less doesn't", () => {
  const up = evaluateExpense({ ...base, printedTotal: A("24.50") }, ctx);
  assert.equal(up.decision, "needs_approval");
  assert.ok(up.checks.some((c) => c.rule === "amount_matches_receipt" && !c.pass));
  assert.equal(evaluateExpense({ ...base, printedTotal: A("42.50") }, ctx).decision, "auto_approve");
  assert.equal(evaluateExpense({ ...base, printedTotal: A("60") }, ctx).decision, "auto_approve");
});

test("a reading that couldn't be trusted needs a person", () => {
  const r = evaluateExpense({ ...base, readingDoubt: "the receipt mentions a refund or credit" }, ctx);
  assert.equal(r.decision, "needs_approval");
  assert.match(r.summary, /mentions a refund/);
});

test("other claims waiting for review don't hold up one that is within budget", () => {
  const r = evaluateExpense(base, { ...ctx, pendingThisMonth: A("390") });
  assert.equal(r.decision, "auto_approve");
  assert.ok(r.checks.some((c) => c.rule === "monthly_max_incl_pending" && !c.pass && c.severity === "note"));
});

test("unknown category needs a supervisor", () => {
  assert.equal(evaluateExpense({ ...base, category: "yacht" }, { ...ctx, policy: null }).decision, "needs_approval");
});

test("future or stale dates need a human", () => {
  assert.equal(evaluateExpense({ ...base, date: "2027-01-10" }, ctx).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...base, date: "2026-06-01" }, ctx).decision, "needs_approval");
});

test("a date that isn't on the calendar needs a person", () => {
  for (const date of ["2026-11-31", "2026-13-01", "2026-02-29"]) assert.equal(evaluateExpense({ ...base, date }, ctx).decision, "needs_approval", date);
  assert.ok(isCalendarDate("2028-02-29") && !isCalendarDate("2026-02-29") && !isCalendarDate("12/12/2026"));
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

test("a near-copy of an earlier claim never auto-approves, with a clear reason", () => {
  const r = evaluateExpense({ ...base, similarClaim: { submittedOn: "2026-12-10", sameEmployee: true } }, ctx);
  assert.equal(r.decision, "needs_approval");
  assert.match(r.summary, /Looks like a claim already submitted on 2026-12-10/);
  const other = evaluateExpense({ ...base, similarClaim: { submittedOn: "2026-12-10", sameEmployee: false } }, ctx);
  assert.equal(other.decision, "needs_approval");
  assert.match(other.summary, /another team member/);
  assert.equal(evaluateExpense({ ...base, similarClaim: null }, ctx).decision, "auto_approve");
});

test("totals that don't add up, or instructions on the receipt, route to a human", () => {
  const t = evaluateExpense({ ...base, totalsIssue: "subtotal + tax = 25.38 but the total says 46.38" }, ctx);
  assert.equal(t.decision, "needs_approval");
  assert.ok(t.checks.some((c) => c.rule === "line_items_sum" && !c.pass));
  const i = evaluateExpense({ ...base, receiptInstructions: true }, ctx);
  assert.equal(i.decision, "needs_approval");
  assert.match(i.summary, /Receipt contains instructions/);
  assert.equal(evaluateExpense({ ...base, totalsIssue: null, receiptInstructions: false }, ctx).decision, "auto_approve");
});

test("a refund or credit note is rejected even with a positive amount", () => {
  const r = evaluateExpense({ ...base, refund: true }, ctx);
  assert.equal(r.decision, "reject");
  assert.match(r.summary, /This is a refund or credit, not an expense/);
});

test("vendorKey ignores case, punctuation, accents and company suffixes", () => {
  assert.equal(vendorKey("Fennimore Noodle Kitchen, LLC"), vendorKey("FENNIMORE  noodle-kitchen"));
  assert.equal(vendorKey("Café Lyon"), vendorKey("Cafe Lyon"));
  assert.equal(vendorKey("Marlow & Finch Cafe"), vendorKey("Marlow and Finch Cafe"));
  assert.notEqual(vendorKey("Cafe Lyon"), vendorKey("Cafe Lyons"));
  // In every alphabet: a name that isn't in Latin letters is still a name.
  assert.notEqual(vendorKey("北京烤鸭店"), vendorKey("上海小吃店"));
  assert.notEqual(vendorKey("مطعم الشام"), vendorKey("مطعم النيل"));
  assert.equal(vendorKey("北京 烤鸭店"), vendorKey("北京烤鸭店"));
  assert.equal(vendorKey("КАФЕ «Пушкинъ»"), vendorKey("Кафе Пушкинъ"));
  assert.equal(vendorKey("The Company"), vendorKey("the company"));
  for (const v of ["北京烤鸭店", "مطعم الشام", "The Company", "Co."]) assert.ok(vendorKey(v), v);
});

test("a claim naming another business than its receipt goes to a person; a tidied name doesn't", () => {
  assert.equal(vendorChange("Fennimore Noodle Kitchen, LLC", "fennimore noodle kitchen"), null);
  assert.equal(vendorChange("Larkspur Kitchen", "Larkspur"), null);
  assert.equal(vendorChange(null, "Anything"), null, "nothing was read, so nothing was changed");
  assert.equal(vendorChange("Larkspur Kitchen", "Dell"), "Larkspur Kitchen");
  assert.equal(vendorChange("Dell Technologies", "De"), "Dell Technologies");
  const r = evaluateExpense({ ...base, vendor: "Dell", vendorChangedFrom: "Larkspur Kitchen" }, ctx);
  assert.equal(r.decision, "needs_approval");
  assert.match(r.summary, /receipt is from "Larkspur Kitchen", but the claim names "Dell"/);
});

test("an owner's own claim always needs a second person", () => {
  assert.equal(evaluateExpense({ ...base, ownersClaim: true }, ctx).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...base, ownersClaim: false }, ctx).decision, "auto_approve");
});

test("small claims without a receipt are automatic only until together they would need one", () => {
  const limits = { ...ctx, policy: { ...ctx.policy!, receiptRequiredOver: 250_000_000n } }; // 25.00
  const small = { ...base, amount: 100_000_000n, printedTotal: null, hasReceipt: false };
  assert.equal(evaluateExpense(small, { ...limits, unreceiptedThisMonth: 0n }).decision, "auto_approve");
  assert.equal(evaluateExpense(small, { ...limits, unreceiptedThisMonth: 150_000_000n }).decision, "auto_approve", "25.00 exactly");
  const over = evaluateExpense(small, { ...limits, unreceiptedThisMonth: 150_000_001n });
  assert.equal(over.decision, "needs_approval");
  assert.ok(over.checks.some((k) => k.rule === "unreceipted_month" && !k.pass));
  assert.equal(evaluateExpense({ ...small, hasReceipt: true }, { ...limits, unreceiptedThisMonth: 150_000_001n }).decision, "auto_approve", "a receipt settles it");
});

test("one person's automatic approvals stop at the monthly total the owner sets, whatever looks right about the claim", () => {
  const auto = (approved: string, max = A("300")) => evaluateExpense(base, { ...ctx, auto: { approvedThisMonth: A(approved), monthMax: max } }); // 42.50
  assert.equal(auto("257.50").decision, "auto_approve", "300.00 exactly");
  const over = auto("257.51");
  assert.equal(over.decision, "needs_approval");
  assert.ok(over.checks.some((k) => k.rule === "auto_approve_month" && !k.pass));
  assert.equal(auto("0", 0n).decision, "needs_approval", "0 turns it off");
  // A claim that waits anyway isn't also told about the total.
  assert.ok(!evaluateExpense({ ...base, amount: A("80") }, { ...ctx, auto: { approvedThisMonth: A("300"), monthMax: A("300") } }).checks.some((k) => k.rule === "auto_approve_month"));
});

test("by default everything within budget is approved, and nothing over it", () => {
  const policy = { ...ctx.policy!, perClaimMax: A("1500"), monthlyMax: A("4000"), autoApproveUnder: defaultAutoApprove(A("1500")) };
  const at = (amount: string, spent = "0") => evaluateExpense({ ...base, amount: A(amount), printedTotal: null }, { ...ctx, policy, spentThisMonth: A(spent) }).decision;
  assert.equal(at("1500"), "auto_approve", "the limit itself");
  assert.equal(at("1500.01"), "needs_approval");
  assert.equal(at("1500", "2500"), "auto_approve", "the month exactly full");
  assert.equal(at("1500", "2500.01"), "needs_approval");
});

test("a decimal comma is refused, never read as a hundred times the amount", () => {
  assert.equal(A("1,250.50"), A("1250.50"));
  assert.equal(A("1,25,000"), A("125000"));
  for (const typed of ["2,50", "12,5", "1.234,56", "1,", ",5"]) assert.throws(() => A(typed), /invalid amount/, typed);
});

test("a bill from the claimant's own firm goes to a person", () => {
  assert.ok(isOwnVendor("Jordan Vale Consulting", "Jordan Vale"));
  assert.ok(isOwnVendor("VALE, Jordan", "Jordan Vale"));
  assert.ok(!isOwnVendor("Vale Street Cafe", "Jordan Vale"));
  assert.ok(!isOwnVendor("Ana's Kitchen", "Ana"), "a first name alone says nothing");
  assert.equal(evaluateExpense({ ...base, ownVendor: true }, ctx).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...base, ownVendor: false }, ctx).decision, "auto_approve");
});

test("a vendor name that says it is made up, or was typed along the keyboard, goes to a person", () => {
  const held = [
    "Totally Real Imaginary Restaurant", "Definitely Not Fake Supplies", "Not A Real Shop Ltd", "The Fictional Hotel", "Fake Cafe", "Bogus Services Inc",
    "Your Company Name", "Vendor name here", "N/A", "unknown vendor", "Test Vendor", "Sample Company Ltd", "Lorem Ipsum Trading", "Made-Up Foods",
    "Asdfgh Uiopas Cafe", "Qwertyuiop Ltd", "Qwertzuiop", "Qwertasdf", "Zxcvbn", "hjkl foods", "Totally Made Up Cafe", "Definitely Made-Up Supplies", "Totally Fake Restaurant", "Completely Bogus Services Ltd",
  ];
  for (const vendor of held) {
    const r = evaluateExpense({ ...base, vendor }, ctx);
    assert.equal(r.decision, "needs_approval", `${vendor}: ${r.summary}`);
    assert.ok(r.checks.some((k) => k.rule === "vendor_plausible" && !k.pass), vendor);
  }
  const fine = [
    "Imaginary Friends Toys", "Test Kitchen", "Sample House Fabrics", "Bogus Creek Ski Hire", "Example Street Bakery", "The Real Food Shop", "Really Good Coffee",
    "Unknown Garden Records", "None Such Books", "Trewin & Sons", "Wertheimer Brillen", "Liberty Lane Cafe", "Property Services Ltd", "Qwerty Keyboards",
    "Pho 881", "QB", "K&V", "Łódź Bar Kowal", "NG Trading", "Tbd Collective Studio", "The Store", "Hotel", "Sham Shui Po Noodles", "Demo's Taverna",
    "Qwertee", "Qwertykeys", "Made Up Studio", "Totally Bogus Skates", "Sham Cafe", "Al Sham Restaurant", "Nordstrom", "Lightspeed", "Northstar Cafe", "Windstream", "Hearthstone Grill",
    "Backstreet Bar", "Knightsbridge Books", "Müller GmbH", "Kovács Kft", "DHL", "Tan Foods Sdn Bhd", "北京烤鸭店", "مطعم الشام", "Кафе Пушкинъ",
  ];
  for (const vendor of fine) assert.equal(evaluateExpense({ ...base, vendor }, ctx).decision, "auto_approve", vendor);
});

test("an invoice number claimed before goes to a person, and the reason names it", () => {
  const r = evaluateExpense({ ...base, similarClaim: { submittedOn: "2026-12-10", sameEmployee: true, invoiceNo: "QL4471" } }, ctx);
  assert.equal(r.decision, "needs_approval");
  assert.match(r.summary, /same invoice number, QL4471, with another shop name, date or total/);
});

test("bills from one vendor on one day are held only when together they pass the per-claim limit, to the cent", () => {
  const whole = { ...ctx, policy: { ...meals, autoApproveUnder: meals.perClaimMax } };
  const at = (amount: string, before: string) => evaluateExpense({ ...base, amount: A(amount), sameVendorSameDay: A(before) }, whole, formatAmount);
  assert.equal(at("48.20", "47.10").decision, "auto_approve");
  assert.equal(at("50.00", "100.00").decision, "auto_approve", "150.00 exactly");
  const over = at("50.01", "100.00");
  assert.equal(over.decision, "needs_approval");
  assert.ok(over.checks.some((k) => k.rule === "split_bill" && !k.pass && k.severity === "soft"));
  assert.match(over.summary, /150\.01, over the per-claim limit of 150\.00/);
  // Alone over the limit, the limit itself says so; with nothing earlier there is nothing to say.
  assert.ok(!at("150.01", "10.00").checks.some((k) => k.rule === "split_bill"));
  assert.ok(!at("150.00", "0").checks.some((k) => k.rule === "split_bill"));
});

test("one bill filed under two categories is held once it passes the larger of their limits", () => {
  const whole = { ...ctx, policy: { ...meals, autoApproveUnder: meals.perClaimMax } };
  const at = (amount: string, before: string, largestLimit: string) => evaluateExpense({ ...base, amount: A(amount), sameVendorSameDay: 0n, sameVendorAnyCategory: { amount: A(before), largestLimit: A(largestLimit) } }, whole, formatAmount);
  assert.equal(at("40.00", "360.00", "400").decision, "auto_approve", "a hotel's room and its dinner, 400.00 exactly");
  assert.equal(at("40.01", "360.00", "400").decision, "needs_approval");
  assert.match(at("140.40", "300.00", "400").summary, /440\.40, over the per-claim limit of 400\.00/);
  assert.equal(at("140.00", "10.00", "0").decision, "auto_approve", "the other category was since removed: this one's limit");
  assert.equal(at("140.40", "124.20", "150").decision, "needs_approval");
});

test("a vendor name that insists on what it isn't goes to a person", () => {
  assert.equal(evaluateExpense({ ...base, vendor: "Definitely Not Money Laundering LLC" }, ctx).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...base, vendor: "Waste Not Want Not" }, ctx).decision, "auto_approve");
});

test("a good name or a new date typed over the receipt's own doesn't hide what is printed", () => {
  const fake = evaluateExpense({ ...base, vendor: "Hollybrook Kitchen", printedVendor: "Totally Fake Restaurant" }, ctx);
  assert.equal(fake.decision, "needs_approval");
  assert.match(fake.summary, /On the receipt, /);
  assert.equal(evaluateExpense({ ...base, vendor: "Hollybrook Kitchen", printedVendor: "Hollybrook Kitchen Ltd" }, ctx).decision, "auto_approve");

  const old = evaluateExpense({ ...base, printedDate: "2026-06-01" }, ctx);
  assert.equal(old.decision, "needs_approval");
  assert.match(old.summary, /The receipt is dated 2026-06-01, older than \d+ days/);
  assert.match(evaluateExpense({ ...base, printedDate: "2027-01-10" }, ctx).summary, /The receipt is dated 2027-01-10, in the future/);
  assert.match(evaluateExpense({ ...base, printedDate: "2026-02-30" }, ctx).summary, /The receipt is dated 2026-02-30, a day that doesn't exist/);
  for (const printedDate of ["2026-12-14", base.date!, null]) assert.equal(evaluateExpense({ ...base, printedDate }, ctx).decision, "auto_approve", String(printedDate));
});

test("a receipt that shows no date is paid, unless it can't be told from one claimed before", () => {
  const whole = { ...ctx, policy: { ...meals, autoApproveUnder: meals.perClaimMax } };
  assert.equal(evaluateExpense({ ...base, printedDate: null, similarClaim: null }, whole).decision, "auto_approve");
  const repeat = { submittedOn: "2026-12-03", sameEmployee: true, undated: true };
  const large = evaluateExpense({ ...base, similarClaim: repeat }, whole);
  assert.equal(large.decision, "needs_approval");
  assert.match(large.summary, /Looks like a claim already submitted on 2026-12-03 \(same vendor and total, and one of the receipts shows no date\)/);
  // Where no receipt is needed it counts like a claim without one: automatic until together they would have needed one.
  const small = { ...base, amount: A("20"), similarClaim: repeat };
  assert.equal(evaluateExpense(small, whole).decision, "auto_approve");
  assert.equal(evaluateExpense(small, { ...whole, unreceiptedThisMonth: A("20") }).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...small, similarClaim: null }, { ...whole, unreceiptedThisMonth: A("20") }).decision, "auto_approve");
  // Turned down by a person before: no amount is too small to look at again.
  assert.equal(evaluateExpense({ ...small, similarClaim: { ...repeat, rejectedByReviewer: true } }, whole).decision, "needs_approval");
});

test("parts of a bill whose receipts show no date are counted over the week", () => {
  const whole = { ...ctx, policy: { ...meals, autoApproveUnder: meals.perClaimMax } };
  const rest = { ...base, amount: meals.perClaimMax - A("5"), sameVendorSameDay: A("10"), sameVendorAnyCategory: { amount: A("10"), largestLimit: meals.perClaimMax, undated: true } };
  const r = evaluateExpense(rest, whole);
  assert.equal(r.decision, "needs_approval");
  assert.match(r.summary, /already claimed from this vendor within a week, not every receipt showing its date, this comes to/);
});

test("half a bill filed under a category with a larger limit is held against the smaller one", () => {
  const travel = { ...ctx, policy: { ...meals, category: "travel", perClaimMax: A("1500"), monthlyMax: A("4000"), autoApproveUnder: A("1500") } };
  const at = (amount: string, before: string) =>
    evaluateExpense({ ...base, category: "travel", amount: A(amount), sameVendorSameDay: 0n, sameVendorAnyCategory: { amount: A(before), largestLimit: A("150") } }, travel, formatAmount);
  const second = at("140.40", "124.20");
  assert.equal(second.decision, "needs_approval");
  assert.match(second.summary, /264\.60, over the per-claim limit of 150\.00/);
  assert.equal(at("25.80", "124.20").decision, "auto_approve", "150.00 exactly");
});

test("a bill in parts that together reach the automatic limit goes to a person, like the whole bill would", () => {
  const at = (amount: string, before: string, policy = meals) => evaluateExpense({ ...base, amount: A(amount), sameVendorSameDay: A(before) }, { ...ctx, policy }, formatAmount);
  assert.equal(at("30.00", "19.99").decision, "auto_approve");
  const parts = at("30.00", "20.00");
  assert.equal(parts.decision, "needs_approval");
  assert.ok(parts.checks.some((k) => k.rule === "split_bill" && !k.pass && k.severity === "soft"));
  assert.match(parts.summary, /this comes to 50\.00, and a claim of 50\.00 or more goes to a person/);
  // Where everything within budget is automatic there is no such limit to stay under.
  assert.equal(at("30.00", "20.00", { ...meals, autoApproveUnder: meals.perClaimMax }).decision, "auto_approve");
});

test("the check for work and policy can hold or reject a claim, never let one through", () => {
  const allowed = { verdict: "allowed" as const, detail: "Allowed" };
  assert.equal(evaluateExpense({ ...base, companyPolicy: allowed }, ctx).decision, "auto_approve");
  assert.equal(evaluateExpense({ ...base, companyPolicy: { verdict: "ask", detail: "Not sure" } }, ctx).decision, "needs_approval");
  const pub = evaluateExpense({ ...base, amount: A("10"), companyPolicy: { verdict: "reject", detail: "A night at a pub." } }, ctx);
  assert.deepEqual([pub.decision, pub.summary], ["reject", "Rejected: A night at a pub. If it was for work, claim it again and say what for."]);
  // Sent again, a person decides, whatever the check says this time. Other hard rules still reject it.
  const again = { ...base, companyPolicy: { verdict: "reject" as const, detail: "A night at a pub" }, rejectedBefore: "2026-12-20" };
  assert.equal(evaluateExpense(again, ctx).decision, "needs_approval");
  assert.equal(evaluateExpense({ ...again, duplicate: true }, ctx).decision, "reject");
  assert.equal(evaluateExpense({ ...base, companyPolicy: allowed, duplicate: true }, ctx).decision, "reject");
  for (const worse of [{ amount: A("150.01") }, { amount: A("80") }, { hasReceipt: false }, { rejectedBefore: "2026-12-20" }]) assert.equal(evaluateExpense({ ...base, companyPolicy: allowed, ...worse }, ctx).decision, "needs_approval");
});

test("a miscellaneous claim goes to a manager, whatever the policy says of it", () => {
  const other = { ...ctx, policy: { ...meals, category: "other" } };
  assert.equal(evaluateExpense({ ...base, category: "other", companyPolicy: { verdict: "allowed", detail: "Allowed" } }, other).decision, "needs_approval");
});
