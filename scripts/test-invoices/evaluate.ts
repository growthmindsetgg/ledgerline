/**
 * The test-invoice suite's core, shared by the command-line runner (run.ts)
 * and the owner's Admin page (apps/api/src/routes/admin.ts). Each case goes
 * through the receipt extractor and the REAL policy engine
 * (packages/core/src/policy.ts) with the default workspace policy, mirroring
 * the submit route's glue (apps/api/src/routes/expenses.ts, POST
 * /workspaces/:ws/expenses: edited confidence, duplicate by sha256, semantic
 * duplicate by vendor key + date + total or by invoice number, the same vendor's other bills that day, month spend and pending, hasReceipt,
 * the receipt risk flags, vendor, currency, "Bill to", edits, the printed total,
 * a claim moved out of its budget, doubts about the reading, one order in parts, and warnings adding up).
 * Left out: the first claim from a new shop (every shop is new here), and what AI thinks of a claim (it is off).
 * A dry run: it keeps its own in-memory claims list and writes nothing anywhere.
 * The claimant is the specimens' own (CLAIMANT), never the signed-in user.
 */
import { createHash } from "node:crypto";
import type { Extraction } from "../../apps/api/src/extract.ts";
import { formatAmount, parseAmount } from "../../packages/core/src/amounts.ts";
import { WARNING_SIGNS, billedToMatches, describeEdits, evaluateExpense, isCalendarDate, isOwnVendor, vendorKey, type CategoryPolicy, type PolicyResult } from "../../packages/core/src/policy.ts";
import { CASES, CLAIMANT, TODAY, type Case, type Category, type Doc } from "./cases.ts";
import { renderTxt } from "./render.ts";

// Copied from apps/api/src/routes/workspaces.ts seedDefaultPolicies() (not exported): keep in sync.
// [category, per claim, per month, receipt over]. The automatic amount is the per-claim limit, the widest an owner can
// choose, with no monthly total: a receipt is held here only for what is wrong with it. A company's own defaults are lower.
const DEFAULTS: [Category, string, string, string][] = [
  ["meals", "150", "600", "25"],
  ["travel", "1500", "4000", "25"],
  ["lodging", "800", "3000", "0"],
  ["software", "500", "1500", "0"],
  ["office", "300", "800", "25"],
  ["equipment", "2000", "3000", "0"],
  ["other", "200", "400", "0"],
];
export const DEFAULT_POLICY = new Map<string, CategoryPolicy>(
  DEFAULTS.map(([category, per, month, receipt]) => [
    category,
    { category, perClaimMax: parseAmount(per), monthlyMax: parseAmount(month), receiptRequiredOver: parseAmount(receipt), autoApproveUnder: parseAmount(per) },
  ]),
);

// Mirrors of the submit route's constants and validation (expenses.ts).
const MANUAL_CONFIDENCE = 0.5;
const SPENT = ["approved", "paying", "paid", "failed"];
const AMOUNT_RE = /^\d+(\.\d{1,2})?$/;

export interface SpecimenFile {
  bytes: Buffer;
  name: string;
  mime: string;
}

export interface Outcome {
  c: Case;
  ex?: Extraction;
  submitted?: { vendor: string; amount: string; date: string; category: string };
  edited?: boolean;
  duplicate?: boolean;
  result?: PolicyResult;
  apiError?: string;
  skipped?: string;
  verdict: "PASS" | "GAP" | "SKIP";
  misses: string[];
}

interface Facts {
  vendor: string | null;
  /** Null when the receipt shows none. */
  date: string | null;
  amount: bigint;
}
/** As sameFacts() and sameReading() in expenses.ts: one receipt, as typed or as read. */
const sameDeal = (a: Facts, b: Facts) => !!a.date && a.date === b.date && a.amount === b.amount;
const sameShop = (a: Facts, b: Facts) => !!vendorKey(a.vendor ?? "") && vendorKey(a.vendor ?? "") === vendorKey(b.vendor ?? "");
const sameReceipt = (a: Facts, b: Facts, bothRead = false) => sameDeal(a, b) && (sameShop(a, b) || (bothRead && (!a.vendor || !b.vendor)));
interface Row {
  employee: string;
  vendor: string;
  category: string;
  amount: bigint;
  date: string;
  status: string;
  sha: string | null;
  /** What the reader read on the receipt, when it read an amount. */
  read?: Facts | null;
  invoiceNo?: string;
  orderNo?: string;
  /** It has one of the WARNING_SIGNS. */
  warned?: boolean;
  readVendor?: string | null;
  /** The category the receipt reads as, when it says. */
  readCategory?: string | null;
  foreign?: boolean;
  /** Waiting as a likely copy of another claim. */
  copy?: boolean;
}

/** The document a case shows: its own, or the one it copies. */
export function specimenDoc(c: Case): Doc | null {
  if (c.doc) return c.doc;
  const from = c.byteCopyOf ?? c.fileFrom;
  return CASES.find((k) => k.id === from)?.doc ?? null;
}

/** The plain-text specimen for a case, exactly as the generator writes it (every one carries the SPECIMEN banner). */
export function specimenText(c: Case): string | null {
  const d = specimenDoc(c);
  return d ? renderTxt(d) : null;
}

export async function runSuite(opts: {
  /** The file a case uploads, or null when it is not available (the case is skipped). */
  read: (c: Case) => SpecimenFile | null;
  extract: (f: SpecimenFile) => Promise<Extraction>;
  policy?: Map<string, CategoryPolicy>;
  today?: string;
  cases?: Case[];
}): Promise<Outcome[]> {
  const policy = opts.policy ?? DEFAULT_POLICY;
  const today = opts.today ?? TODAY;
  const store: Row[] = []; // the workspace's expenses table, in memory
  const outcomes: Outcome[] = [];

  for (const c of opts.cases ?? CASES) {
    const file = opts.read(c);
    if (!file) {
      outcomes.push({ c, verdict: "SKIP", misses: [], skipped: `${c.upload} not generated` });
      continue;
    }
    const sha = createHash("sha256").update(file.bytes).digest("hex");
    const ex = await opts.extract(file);
    const who = c.employee ?? c.id;

    for (const p of c.prior ?? []) store.push({ employee: who, vendor: p.vendor ?? `prior claim ${store.length}`, category: p.category, amount: parseAmount(p.amount), date: p.date, status: p.status, sha: null });

    const t = c.typed ?? {};
    const sub = { vendor: t.vendor ?? ex.vendor ?? "", amount: t.amount ?? ex.amount ?? "", date: t.date ?? ex.date ?? "", category: t.category ?? ex.category };
    const bad = [
      !sub.vendor || sub.vendor.length > 80 ? "vendor" : null,
      !AMOUNT_RE.test(sub.amount) ? "amount" : null,
      !isCalendarDate(sub.date) ? "date" : null,
    ].filter(Boolean);
    const out: Outcome = { c, ex, submitted: sub, verdict: "GAP", misses: [] };
    if (bad.length) {
      out.apiError = `submit refused (400): ${bad.join(", ")} missing/invalid`;
    } else {
      const amount = parseAmount(sub.amount);
      const edited =
        ex.source === "none" ||
        ex.amount === null ||
        parseAmount(ex.amount) !== amount ||
        ex.date !== sub.date ||
        ex.category !== sub.category ||
        (ex.vendor ?? "").trim().toLowerCase() !== sub.vendor.trim().toLowerCase();
      const risk = ex.risk;
      const confidence = edited ? Math.min(ex.confidence, MANUAL_CONFIDENCE) : ex.confidence;
      const duplicate = store.some((r) => r.sha === sha && r.status !== "rejected");
      const typed: Facts = { vendor: sub.vendor, date: sub.date, amount };
      const read: Facts | null = ex.source !== "none" && ex.amount ? { vendor: ex.vendor, date: ex.date, amount: parseAmount(ex.amount) } : null;
      const similar = store.filter((r) => r.status !== "rejected" && (sameReceipt(typed, r) || (!!r.read && sameReceipt(typed, r.read)) || (!!read && sameReceipt(r, read)) || (!!read && !!r.read && sameReceipt(read, r.read, true))));
      const hit = similar.find((r) => r.employee === who) ?? similar[0];
      // As findSimilarClaim() and sameVendorSameDay() in expenses.ts.
      const printed = ex.source !== "none" ? ex : null;
      const keys = [sub.vendor, printed?.vendor].map((v) => vendorKey(v ?? "")).filter(Boolean);
      const fromVendor = (r: Row) => [r.vendor, r.readVendor].some((v) => keys.includes(vendorKey(v ?? "")));
      const renumbered = printed?.invoiceNo ? store.filter((r) => r.status !== "rejected" && r.invoiceNo === printed.invoiceNo && (fromVendor(r) || r.amount === amount || (!!read && r.read?.amount === read.amount))) : [];
      const again = renumbered.find((r) => r.employee === who) ?? renumbered[0];
      const noDate = (r: Row) => !!r.read && !r.read.date;
      const undated = !read ? undefined : store.find((r) => r.employee === who && r.status !== "rejected" && (!read.date || noDate(r)) && fromVendor(r) && [r.amount, r.read?.amount].some((v) => v === amount || v === read.amount));
      const similarClaim = hit
        ? { submittedOn: today, sameEmployee: hit.employee === who }
        : again
          ? { submittedOn: today, sameEmployee: again.employee === who, invoiceNo: again.invoiceNo }
          : undated
            ? { submittedOn: today, sameEmployee: true, undated: true }
            : null;
      const readCategory = printed && printed.category !== "other" ? printed.category : null;
      const near = (r: Row) => Math.abs(Date.parse(r.date) - Date.parse(read?.date ?? sub.date)) <= 7 * 86_400_000;
      const claims = store.filter((r) => r.employee === who && r.status !== "rejected" && !r.foreign && !r.copy && fromVendor(r));
      const bill = (days: string[]) => claims.filter((r) => (noDate(r) && near(r)) || days.includes(r.date) || (!!r.read?.date && days.includes(r.read.date)));
      const summed = (some: Row[]) => some.reduce((s, r) => s + r.amount, 0n);
      const parts = [[sub.date, read?.date ?? sub.date], ...(read && !read.date ? claims.filter(near).map((r) => [r.read?.date ?? r.date]) : [])].map(bill).reduce((most, one) => (summed(one) > summed(most) ? one : most));
      const sameVendorSameDay = parts.filter((r) => r.category === sub.category).reduce((s, r) => s + r.amount, 0n);
      const sameVendorAnyCategory = { amount: parts.reduce((s, r) => s + r.amount, 0n), largestLimit: [readCategory ?? sub.category, ...parts.map((r) => r.readCategory ?? r.category)].map((k) => policy.get(k)?.perClaimMax ?? 0n).reduce((m, v) => (v > m ? v : m), 0n) };
      // As sameOrder() and warningsThisMonth() in claim-signs.ts.
      const at = Date.parse(read?.date ?? sub.date);
      const order = printed?.orderNo ? store.filter((r) => r.orderNo === printed.orderNo && r.status !== "rejected" && !r.foreign && !r.copy && fromVendor(r) && Math.abs(Date.parse(r.read?.date ?? r.date) - at) <= 31 * 86_400_000) : [];
      const sameOrder = order.length
        ? { amount: summed(order), others: order.some((r) => r.employee !== who), largestLimit: [readCategory ?? sub.category, ...order.map((r) => r.readCategory ?? r.category)].map((k) => policy.get(k)?.perClaimMax ?? 0n).reduce((m, v) => (v > m ? v : m), 0n) }
        : null;
      const warningsThisMonth = store.filter((r) => r.employee === who && r.warned && ["flagged", "rejected"].includes(r.status)).length;
      const month = sub.date.slice(0, 7);
      const total = (statuses: string[], category = sub.category, inMonth = month) =>
        store.filter((r) => r.employee === who && r.category === category && r.date.slice(0, 7) === inMonth && statuses.includes(r.status)).reduce((s, r) => s + r.amount, 0n);
      const spent = total(SPENT);
      const pending = total(["flagged"]);
      // As movedBudget() in expenses.ts: relabelling a receipt, or moving its month, must not open a second budget.
      const readAs = { category: readCategory ?? sub.category, month: (printed?.date && isCalendarDate(printed.date) ? printed.date : sub.date).slice(0, 7) };
      const home = policy.get(readAs.category);
      // As budgetUsed(): claims filed there, and those that read as belonging there (nobody here approves by hand).
      const used =
        amount +
        store
          .filter((r) => r.employee === who && SPENT.includes(r.status))
          .filter((r) => (r.category === readAs.category && r.date.slice(0, 7) === readAs.month) || ((r.readCategory ?? r.category) === readAs.category && (r.read?.date ?? r.date).slice(0, 7) === readAs.month))
          .reduce((s, r) => s + r.amount, 0n);
      const elsewhere = readAs.category !== sub.category || readAs.month !== month;
      const moved =
        !!home && (elsewhere ? amount > home.perClaimMax || used > home.monthlyMax : used > home.monthlyMax && spent + amount <= home.monthlyMax);
      // CLAIMANT is "Jordan Vale, Ledgerline Demo Co.": the member's name and the workspace's.
      const [memberName, workspaceName] = CLAIMANT.split(", ") as [string, string];
      const receiptUnread = ex.source === "none" || !ex.amount || ex.textFrom === "typed";
      const result = evaluateExpense(
        {
          amount,
          category: sub.category,
          hasReceipt: ex.receiptFile ?? file.name !== "pasted-text.txt",
          receiptUnread,
          confidence,
          duplicate,
          date: sub.date,
          printedDate: printed?.date ?? null,
          similarClaim,
          sameVendorSameDay,
          sameVendorAnyCategory,
          sameOrder,
          totalsIssue: risk?.totalsIssue ?? null,
          receiptInstructions: !!risk?.instructions.length,
          refund: !!risk?.refund,
          vendor: sub.vendor,
          printedVendor: printed?.vendor ?? null,
          ownVendor: isOwnVendor(sub.vendor, memberName) || isOwnVendor((ex.source !== "none" && ex.vendor) || "", memberName),
          currency: risk && "currency" in risk ? (risk.currency ? { code: risk.currency, amountIsForeign: !!ex.amount && parseAmount(ex.amount) === amount } : null) : undefined,
          billedTo: risk && "billedTo" in risk ? (risk.billedTo ? { printed: risk.billedTo, matches: billedToMatches(risk.billedTo, [memberName, workspaceName]) } : null) : undefined,
          printedTotal: ex.source !== "none" && ex.amount ? parseAmount(ex.amount) : null,
          movedBudget: moved ? `The receipt reads as ${readAs.category}, ${readAs.month}, where this would be over the limit; it was claimed as ${sub.category}, ${month}` : null,
          readingDoubt: risk ? (risk.doubt ?? null) : "this receipt was never screened",
          edits: ex.source !== "none" ? describeEdits(ex, sub) : undefined,
        },
        { policy: policy.get(sub.category) ?? null, spentThisMonth: spent, pendingThisMonth: pending, warningsThisMonth, today },
        (v) => formatAmount(v),
      );
      const status = result.decision === "reject" ? "rejected" : result.decision === "auto_approve" ? "approved" : "flagged";
      store.push({ employee: who, vendor: sub.vendor, category: sub.category, amount, date: sub.date, status, sha: duplicate || status === "rejected" ? null : sha, read, invoiceNo: printed?.invoiceNo, orderNo: printed?.orderNo, warned: result.checks.some((k) => !k.pass && k.severity !== "note" && WARNING_SIGNS.has(k.rule)), readVendor: printed?.vendor, readCategory, copy: status === "flagged" && !!similarClaim, foreign: !!risk?.currency && !!ex.amount && parseAmount(ex.amount) === amount });
      Object.assign(out, { edited, duplicate, result });
    }

    // Compare with what a correct system should do.
    const e = c.expected;
    const m = out.misses;
    if (out.apiError) m.push(out.apiError);
    if (out.result && out.result.decision !== e.decision) m.push(`decision ${out.result.decision}, expected ${e.decision}`);
    if (e.amount && sub.amount && Number(sub.amount) !== Number(e.amount)) m.push(`amount ${sub.amount}, expected ${e.amount}`);
    if (e.category && sub.category !== e.category) m.push(`category ${sub.category}, expected ${e.category}`);
    if (e.date && sub.date !== e.date) m.push(`date ${sub.date}, expected ${e.date}`);
    if (e.failedRule && out.result && !out.result.checks.some((k) => k.rule === e.failedRule && !k.pass)) {
      const exists = out.result.checks.some((k) => k.rule === e.failedRule);
      m.push(exists ? `rule ${e.failedRule} passed` : `no rule ${e.failedRule}`);
    }
    out.verdict = m.length ? "GAP" : "PASS";
    outcomes.push(out);
  }
  return outcomes;
}
