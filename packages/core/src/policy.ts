/**
 * Deterministic expense policy engine. The AI only proposes fields (vendor,
 * amount, date, category); this function alone decides, from configured
 * numbers, whether a claim is rejected, needs a supervisor, or may be paid
 * automatically. It has no model calls, no randomness and no I/O, so the same
 * inputs always give the same decision and every decision is explainable.
 *
 * Hard limits (per-claim max, monthly max, duplicates) REJECT: no one can
 * approve past them in-app; an owner must change the policy first, which is
 * itself audited. A small claim is approved without a person, up to a monthly
 * total for each person, unless a soft check finds a sign of a problem: a likely duplicate, a missing receipt,
 * a required receipt whose amount nothing could read, an amount above the
 * printed total, another vendor or currency, many small claims without receipts,
 * or an owner claiming for themselves. Other fields typed or corrected by hand are
 * a note on the record, not a reason to wait. The automatic path is further capped on
 * chain by the expense agent's confidential allowance.
 */

export interface CategoryPolicy {
  category: string;
  perClaimMax: bigint;
  monthlyMax: bigint;
  /** Claims above this need a receipt file. */
  receiptRequiredOver: bigint;
  /**
   * Claims below this (and passing every rule) are paid without a human. At the per-claim limit it means
   * "anything within budget". 0 disables.
   */
  autoApproveUnder: bigint;
}

/**
 * What is approved without a person where the owner hasn't said otherwise. A convincing fake receipt passes every check
 * here, so these numbers are what one person could take that way: small claims only, and only so many a month.
 */
export const DEFAULT_AUTO_UNDER = 100n * 10_000_000n;
/** For each person, across every category, by the month the claim was sent in. */
export const DEFAULT_AUTO_MONTH = 300n * 10_000_000n;
export const defaultAutoApprove = (perClaimMax: bigint) => (perClaimMax < DEFAULT_AUTO_UNDER ? perClaimMax : DEFAULT_AUTO_UNDER);

export interface ExpenseClaim {
  amount: bigint;
  category: string;
  /** A real photo, scan or PDF of the receipt (decided from the file bytes). Typed text, pasted or as a .txt file, is not. */
  hasReceipt: boolean;
  /**
   * The receipt file is there, but no amount could be read from it (a photo with no AI key, a blurred scan), so the
   * claimed amount is only what the employee typed. Any picture would do, so it can't stand in for a required receipt.
   */
  receiptUnread?: boolean;
  /** 0..1, from the extractor; 1 for manual entry the employee typed. */
  confidence: number;
  /** True if the same receipt file (by SHA-256) was already claimed in this workspace. */
  duplicate: boolean;
  /** ISO date of the expense, if known. */
  date?: string | null;
  /**
   * An earlier, non-rejected claim in this workspace with the same normalised
   * vendor, date and total (a near-copy: re-saved file, photo of the same
   * receipt). Soft: a human decides. `submittedOn` is when the earlier one was filed.
   */
  similarClaim?: { submittedOn: string; sameEmployee: boolean; rejectedByReviewer?: boolean } | null;
  /** Set when the receipt's line items + tax (+ tip) do not add up to the total, or it prints conflicting totals. */
  totalsIssue?: string | null;
  /** The receipt text contains instruction-like lines aimed at the reviewer or the AI. */
  receiptInstructions?: boolean;
  /** The receipt is a refund, credit note or has a negative total: money received, not spent. */
  refund?: boolean;
  /** Vendor name as submitted; checked for being a plausible business name. */
  vendor?: string;
  /**
   * The receipt's currency when it is not USD (null: USD or not stated). `amountIsForeign` is true while the
   * claimed amount is still the receipt's own figure: then it is not dollars, and the dollar limits can only flag it.
   */
  currency?: { code: string; amountIsForeign: boolean } | null;
  /** Who the receipt is billed to, when it says, and whether that is the claimant or the company. */
  billedTo?: { printed: string; matches: boolean } | null;
  /** The vendor carries the claimant's own name: they would be paying themselves. */
  ownVendor?: boolean;
  /** An owner is claiming. Nobody else set the limits they are inside, so another person has to look. */
  ownersClaim?: boolean;
  /** The vendor read off the receipt when the claim names a different business; null when they agree. */
  vendorChangedFrom?: string | null;
  /** Fields the employee changed from what was read off the receipt, e.g. "amount 42.00 → 92.00". Noted, not held. */
  edits?: string[];
  /** The total read off the receipt. Claiming more than it goes to a person; claiming less doesn't. */
  printedTotal?: bigint | null;
  /** Set when the claim was moved out of the category or month on the receipt, whose own limit it would break. */
  movedBudget?: string | null;
  /** Why the reading itself needs a person (a refund hint, a total that couldn't be confirmed), or that the receipt was never checked. */
  readingDoubt?: string | null;
}

export interface PolicyContext {
  policy: CategoryPolicy | null;
  /** This employee's already approved/paid total in this category this calendar month. */
  spentThisMonth: bigint;
  /** This employee's claims in this category this month still waiting for a reviewer (flagged). */
  pendingThisMonth?: bigint;
  /** This employee's other claims in this category this month that had no receipt anyone could read and that no person approved. */
  unreceiptedThisMonth?: bigint;
  /** What this employee already had approved without a person this month, in every category, and how much they may. */
  auto?: { approvedThisMonth: bigint; monthMax: bigint };
  /** Today, ISO date (injected for determinism). */
  today: string;
}

export type Decision = "reject" | "needs_approval" | "auto_approve";

export interface PolicyCheck {
  rule: string;
  pass: boolean;
  /** "hard" failures reject; "soft" failures route to a supervisor; "note" failures are only recorded. */
  severity: "hard" | "soft" | "note";
  detail: string;
}

export interface PolicyResult {
  decision: Decision;
  checks: PolicyCheck[];
  summary: string;
}

export const MIN_AUTO_CONFIDENCE = 0.8;

/** Vendor key for duplicate matching: case, accents, punctuation, spacing, "and" for "&" and company suffixes ignored. */
export function vendorKey(v: string): string {
  return v
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(the|and|inc|llc|ltd|limited|co|corp|corporation|company|gmbh|plc|pty|sa|srl|bv)\b/g, " ")
    .replace(/\s+/g, "");
}
const MAX_AGE_DAYS = 90;

/** A day that exists, as YYYY-MM-DD: not 31 November, not month 13 (which would open a month's budget of its own). */
export function isCalendarDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Name words, lower case, accents and company suffixes dropped: "Ledgerline Demo Co." → ["ledgerline", "demo"]. */
function nameWords(s: string): string[] {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2 && !COMPANY_SUFFIX.has(w));
}
const COMPANY_SUFFIX = new Set(["the", "inc", "llc", "ltd", "limited", "co", "corp", "corporation", "company", "gmbh", "plc", "pty", "sa", "srl", "bv", "and"]);

/** True when every word of one of `names` (the claimant, the company) appears in the "Bill to" text. */
export function billedToMatches(printed: string, names: string[]): boolean {
  const have = new Set(nameWords(printed));
  return names.some((n) => {
    const want = nameWords(n);
    return want.length > 0 && want.every((w) => have.has(w));
  });
}

/** Does a vendor's name hold the person's full name ("Jordan Vale Consulting")? One name alone ("Ana's Cafe") says nothing. */
export function isOwnVendor(vendor: string, person: string): boolean {
  return nameWords(person).length >= 2 && billedToMatches(vendor, [person]);
}

// Common abbreviations with no vowel, and short all-caps acronyms (KFC, CVS), are not suspicious.
const NO_VOWEL_OK = new Set(["ltd", "pty", "bldg", "ctr", "hwy", "pkwy", "grp", "mfg", "svc", "svcs", "intl", "dept", "st", "rd", "dr", "mr", "mrs", "ms", "jr", "sr", "llc", "bbq", "nyc", "hq", "pc", "tv", "dvd", "cd", "mkt", "whs", "dlx", "xl", "xxl", "plz"]);
/**
 * A narrow check for made-up vendor names ("Xqvorr Bltzmk Qqf"): at least half of the Latin-script words
 * of three letters or more have no vowel (y counts) or a run of five consonants. Returns null when plausible.
 */
export function implausibleVendor(v: string): string | null {
  const words = v.split(/[^\p{L}]+/u).filter((w) => w.length >= 3 && /^[a-z\u00c0-\u024f]+$/i.test(w));
  const considered = words.filter((w) => !NO_VOWEL_OK.has(w.toLowerCase()) && !(w.length <= 4 && w === w.toUpperCase()));
  const odd = considered.filter((w) => {
    const l = w.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    return !/[aeiouy]/.test(l) || /[^aeiouy]{5}/.test(l);
  });
  return odd.length && odd.length * 2 >= considered.length ? `the vendor name "${v}" doesn't look like a real business (${odd.join(", ")})` : null;
}

/** The vendor on the receipt, when the claim names another business. Case, "Ltd" and a shortened name don't count. */
export function vendorChange(read: string | null | undefined, sent: string): string | null {
  if (!read?.trim()) return null;
  const [a, b] = [vendorKey(read), vendorKey(sent)];
  // "Larkspur" for "Larkspur Kitchen" is the same place; one or two letters in common say nothing.
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const same = a || b ? a === b || (short.length >= 4 && long.startsWith(short)) : read.trim().toLowerCase() === sent.trim().toLowerCase();
  return same ? null : read.trim();
}

/** What the employee changed from the receipt's reading, field by field (only fields that were read). */
export function describeEdits(
  read: { vendor: string | null; amount: string | null; date: string | null; category: string },
  sent: { vendor: string; amount: string; date: string; category: string },
): string[] {
  const out: string[] = [];
  if (read.vendor && read.vendor.trim().toLowerCase() !== sent.vendor.trim().toLowerCase()) out.push(`vendor "${read.vendor}" → "${sent.vendor}"`);
  if (read.amount && Number(read.amount) !== Number(sent.amount)) out.push(`amount ${read.amount} → ${sent.amount}`);
  if (read.date && read.date !== sent.date) out.push(`date ${read.date} → ${sent.date}`);
  if (read.amount && read.category !== sent.category) out.push(`category ${read.category} → ${sent.category}`);
  return out;
}

export function evaluateExpense(claim: ExpenseClaim, ctx: PolicyContext, fmt: (v: bigint) => string = String): PolicyResult {
  const checks: PolicyCheck[] = [];
  const add = (rule: string, pass: boolean, severity: PolicyCheck["severity"], detail: string) =>
    checks.push({ rule, pass, severity, detail });

  add(
    "positive_amount",
    claim.amount > 0n && !claim.refund,
    "hard",
    claim.refund ? "This is a refund or credit, not an expense" : claim.amount > 0n ? "amount is positive" : "amount must be greater than zero",
  );
  add("not_duplicate", !claim.duplicate, "hard", claim.duplicate ? "this receipt was already claimed" : "receipt not seen before");
  if (claim.similarClaim !== undefined) {
    const s = claim.similarClaim;
    add(
      "possible_duplicate",
      !s,
      "soft",
      !s
        ? "no earlier claim with the same vendor, date and total"
        : `Looks like a claim already submitted on ${s.submittedOn}${s.sameEmployee ? "" : " by another team member"} (same vendor, date and total)${s.rejectedByReviewer ? "; a reviewer rejected that claim" : ""}`,
    );
  }
  if (claim.totalsIssue !== undefined) {
    add("line_items_sum", !claim.totalsIssue, "soft", claim.totalsIssue ? `Totals don't add up: ${claim.totalsIssue}` : "line items, tax and total agree");
  }
  if (claim.vendor !== undefined) {
    const odd = implausibleVendor(claim.vendor);
    add("vendor_plausible", !odd, "soft", odd ?? "vendor name looks like a business");
  }
  if (claim.ownersClaim) add("second_person", false, "soft", "An owner's own claim needs a manager, or another owner, to approve it");
  if (claim.vendorChangedFrom) add("vendor_matches_receipt", false, "soft", `The receipt is from "${claim.vendorChangedFrom}", but the claim names "${claim.vendor ?? "another vendor"}"`);
  if (claim.ownVendor) add("own_vendor", false, "soft", "The receipt is from the person claiming it");
  if (claim.billedTo !== undefined) {
    const b = claim.billedTo;
    add(
      "billed_to_matches",
      !b || b.matches,
      "soft",
      !b ? "no \"Bill to\" line on the receipt" : b.matches ? `billed to ${b.printed}` : `The receipt is billed to "${b.printed}", not the claimant or the company`,
    );
  }
  if (claim.currency !== undefined) {
    const cur = claim.currency;
    add(
      "currency_usd",
      !cur,
      "soft",
      !cur
        ? "receipt amounts are in USD"
        : cur.amountIsForeign
          ? `The receipt is in ${cur.code}, so the approver must enter the amount in USD`
          : `The receipt is in ${cur.code}; check the USD amount the employee entered`,
    );
  }
  if (claim.edits !== undefined) {
    add("fields_edited", claim.edits.length === 0, "note", claim.edits.length ? `Changed from the receipt: ${claim.edits.join("; ")}` : "fields as read from the receipt");
  }
  if (claim.printedTotal !== undefined && claim.printedTotal !== null) {
    add(
      "amount_matches_receipt",
      claim.amount <= claim.printedTotal,
      "soft",
      claim.amount <= claim.printedTotal ? "not above the receipt's total" : `The claim is for ${fmt(claim.amount)}, but the receipt's total reads ${fmt(claim.printedTotal)}`,
    );
  }
  if (claim.movedBudget) add("budget_moved", false, "soft", claim.movedBudget);
  if (claim.readingDoubt) add("reading_doubt", false, "soft", claim.readingDoubt.charAt(0).toUpperCase() + claim.readingDoubt.slice(1));
  if (claim.receiptInstructions !== undefined) {
    add(
      "no_embedded_instructions",
      !claim.receiptInstructions,
      "soft",
      claim.receiptInstructions ? "Receipt contains instructions; the amount was read from the total line only and a human must check it" : "no instruction-like text on the receipt",
    );
  }

  const p = ctx.policy;
  if (!p) {
    add("category_has_policy", false, "soft", `no policy for "${claim.category}"; a supervisor must review`);
  } else {
    // A figure in another currency is not dollars: the dollar limits flag it for a person instead of rejecting.
    // Approval re-checks them on the number that would actually be paid (expenses.ts approve route).
    const foreign = claim.currency?.amountIsForeign ? claim.currency.code : null;
    const limit: "hard" | "soft" = foreign ? "soft" : "hard";
    const inCur = foreign ? ` (the amount is in ${foreign}, not USD)` : "";
    add(
      "per_claim_max",
      claim.amount <= p.perClaimMax,
      limit,
      claim.amount <= p.perClaimMax
        ? `within per-claim limit of ${fmt(p.perClaimMax)}`
        : `exceeds per-claim limit of ${fmt(p.perClaimMax)}${inCur}`,
    );
    const after = ctx.spentThisMonth + claim.amount;
    add(
      "monthly_max",
      after <= p.monthlyMax,
      limit,
      after <= p.monthlyMax
        ? `month total ${fmt(after)} within ${fmt(p.monthlyMax)}`
        : `month total would be ${fmt(after)}, over the ${fmt(p.monthlyMax)} monthly limit${inCur}`,
    );
    if (ctx.pendingThisMonth !== undefined && ctx.pendingThisMonth > 0n) {
      const all = after + ctx.pendingThisMonth;
      add(
        "monthly_max_incl_pending",
        all <= p.monthlyMax,
        "note", // approving a waiting claim checks the month again, so the limit holds either way
        all <= p.monthlyMax
          ? `with ${fmt(ctx.pendingThisMonth)} waiting for review, the month total ${fmt(all)} is within ${fmt(p.monthlyMax)}`
          : `With ${fmt(ctx.pendingThisMonth)} already waiting for review, approving everything would take the month to ${fmt(all)}, over the ${fmt(p.monthlyMax)} limit`,
      );
    }
    const needsReceipt = claim.amount > p.receiptRequiredOver;
    add(
      "receipt_present",
      !needsReceipt || claim.hasReceipt,
      "soft",
      needsReceipt
        ? claim.hasReceipt
          ? "receipt attached"
          : p.receiptRequiredOver === 0n
            ? "a receipt photo or PDF is needed for this category"
            : `a receipt photo or PDF is needed above ${fmt(p.receiptRequiredOver)}`
        : "receipt not required at this amount",
    );
    // Many small claims without a receipt would otherwise add up to a large one nobody checked.
    const unreceipted = !claim.hasReceipt || !!claim.receiptUnread;
    if (unreceipted && !needsReceipt && ctx.unreceiptedThisMonth) {
      const all = ctx.unreceiptedThisMonth + claim.amount;
      add(
        "unreceipted_month",
        all <= p.receiptRequiredOver,
        "soft",
        all <= p.receiptRequiredOver
          ? `${fmt(all)} claimed without a receipt this month, within ${fmt(p.receiptRequiredOver)}`
          : `This makes ${fmt(all)} claimed without a receipt this month; above ${fmt(p.receiptRequiredOver)} a person must check`,
      );
    }
    if (needsReceipt && claim.hasReceipt && claim.receiptUnread !== undefined) {
      add(
        "receipt_read",
        !claim.receiptUnread,
        "soft",
        claim.receiptUnread ? "No amount could be read from the receipt file, so a person must check it" : "the receipt's amount was read",
      );
    }
  }

  if (claim.date) {
    const ageDays = Math.floor((Date.parse(ctx.today) - Date.parse(claim.date)) / 86_400_000);
    const valid = Number.isFinite(ageDays) && isCalendarDate(claim.date);
    add(
      "date_reasonable",
      valid && ageDays >= -1 && ageDays <= MAX_AGE_DAYS,
      "soft",
      !valid ? "that date doesn't exist" : ageDays < -1 ? "date is in the future" : ageDays > MAX_AGE_DAYS ? `older than ${MAX_AGE_DAYS} days` : "date within policy window",
    );
  } else {
    add("date_reasonable", false, "soft", "no expense date");
  }

  add(
    "extraction_confidence",
    claim.confidence >= MIN_AUTO_CONFIDENCE,
    "note",
    claim.confidence >= MIN_AUTO_CONFIDENCE ? "details read from the receipt" : "Some details were typed in or corrected by hand",
  );

  const hardFail = checks.filter((c) => !c.pass && c.severity === "hard");
  const softFail = checks.filter((c) => !c.pass && c.severity === "soft");
  const wholeBudget = !!p && p.autoApproveUnder > 0n && p.autoApproveUnder >= p.perClaimMax;
  const autoEligible = !!p && p.autoApproveUnder > 0n && (wholeBudget || claim.amount < p.autoApproveUnder);
  add(
    "auto_approve_threshold",
    autoEligible,
    "soft",
    !p || p.autoApproveUnder === 0n
      ? "automatic approval disabled for this category"
      : autoEligible
        ? wholeBudget
          ? "within budget"
          : `under the ${fmt(p.autoApproveUnder)} automatic limit`
        : `at or above the ${fmt(p.autoApproveUnder)} automatic limit`,
  );

  // Only worth saying about a claim that would otherwise go through.
  let overMonth: string | null = null;
  if (autoEligible && ctx.auto) {
    const { approvedThisMonth, monthMax } = ctx.auto;
    const after = approvedThisMonth + claim.amount;
    if (after > monthMax) overMonth = monthMax === 0n ? "automatic approval is off" : `${fmt(after)} would be approved automatically this month, over the ${fmt(monthMax)} for each person`;
    add("auto_approve_month", !overMonth, "soft", overMonth ?? `${fmt(after)} approved automatically this month, within the ${fmt(monthMax)} for each person`);
  }

  let decision: Decision;
  let summary: string;
  if (hardFail.length) {
    decision = "reject";
    summary = `Rejected: ${hardFail.map((c) => c.detail).join("; ")}`;
  } else if (softFail.length || !autoEligible || overMonth) {
    decision = "needs_approval";
    summary = softFail.length ? `Needs approval: ${softFail.map((c) => c.detail).join("; ")}` : !p || p.autoApproveUnder === 0n ? "Needs approval: every claim in this category is reviewed" : overMonth ? `Needs approval: ${overMonth}` : `Needs approval: at or above the ${fmt(p.autoApproveUnder)} automatic limit`;
  } else {
    decision = "auto_approve";
    summary = "Within budget, so it was approved automatically";
  }
  return { decision, checks, summary };
}
