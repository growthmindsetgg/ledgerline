/**
 * Deterministic expense policy engine. The AI only proposes fields (vendor,
 * amount, date, category); this function alone decides, from configured
 * numbers, whether a claim is rejected, needs a supervisor, or may be paid
 * automatically. It has no model calls, no randomness and no I/O, so the same
 * inputs always give the same decision and every decision is explainable.
 *
 * Hard limits (per-claim max, monthly max, duplicates) REJECT: no one can
 * approve past them in-app; an owner must change the policy first, which is
 * itself audited. The automatic path is further capped on chain by the expense
 * agent's confidential allowance.
 */

export interface CategoryPolicy {
  category: string;
  perClaimMax: bigint;
  monthlyMax: bigint;
  /** Claims above this need a receipt file. */
  receiptRequiredOver: bigint;
  /** Claims below this (and passing every rule) may be paid without a human. 0 disables. */
  autoApproveUnder: bigint;
}

export interface ExpenseClaim {
  amount: bigint;
  category: string;
  /** A real photo, scan or PDF of the receipt (decided from the file bytes). Typed text, pasted or as a .txt file, is not. */
  hasReceipt: boolean;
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
  /** Fields the employee changed from what was read off the receipt, e.g. "amount 42.00 → 92.00". */
  edits?: string[];
}

export interface PolicyContext {
  policy: CategoryPolicy | null;
  /** This employee's already approved/paid total in this category this calendar month. */
  spentThisMonth: bigint;
  /** This employee's claims in this category this month still waiting for a reviewer (flagged). */
  pendingThisMonth?: bigint;
  /** Today, ISO date (injected for determinism). */
  today: string;
}

export type Decision = "reject" | "needs_approval" | "auto_approve";

export interface PolicyCheck {
  rule: string;
  pass: boolean;
  /** "hard" failures reject; "soft" failures route to a supervisor. */
  severity: "hard" | "soft";
  detail: string;
}

export interface PolicyResult {
  decision: Decision;
  checks: PolicyCheck[];
  summary: string;
}

export const MIN_AUTO_CONFIDENCE = 0.8;

/** Vendor key for duplicate matching: case, accents, punctuation, spacing and company suffixes ignored. */
export function vendorKey(v: string): string {
  return v
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(the|inc|llc|ltd|limited|co|corp|corporation|company|gmbh|plc|pty|sa|srl|bv)\b/g, " ")
    .replace(/\s+/g, "");
}
const MAX_AGE_DAYS = 90;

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
  const add = (rule: string, pass: boolean, severity: "hard" | "soft", detail: string) =>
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
          ? `The receipt is in ${cur.code}; approving pays the same number in USD, so convert it first`
          : `The receipt is in ${cur.code}; check the USD amount the employee entered`,
    );
  }
  if (claim.edits !== undefined) {
    add("fields_edited", claim.edits.length === 0, "soft", claim.edits.length ? `Changed from the receipt: ${claim.edits.join("; ")}` : "fields as read from the receipt");
  }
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
        "soft",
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
            ? "a receipt file (photo, scan or PDF) is required for this category; typed or pasted text cannot be verified"
            : `a receipt file (photo, scan or PDF) is required above ${fmt(p.receiptRequiredOver)}; typed or pasted text cannot be verified`
        : "receipt not required at this amount",
    );
  }

  if (claim.date) {
    const ageDays = Math.floor((Date.parse(ctx.today) - Date.parse(claim.date)) / 86_400_000);
    const valid = Number.isFinite(ageDays);
    add(
      "date_reasonable",
      valid && ageDays >= -1 && ageDays <= MAX_AGE_DAYS,
      "soft",
      !valid ? "date could not be read" : ageDays < -1 ? "date is in the future" : ageDays > MAX_AGE_DAYS ? `older than ${MAX_AGE_DAYS} days` : "date within policy window",
    );
  } else {
    add("date_reasonable", false, "soft", "no expense date");
  }

  add(
    "extraction_confidence",
    claim.confidence >= MIN_AUTO_CONFIDENCE,
    "soft",
    claim.confidence >= MIN_AUTO_CONFIDENCE
      ? `extraction confidence ${claim.confidence.toFixed(2)}`
      : `extraction confidence ${claim.confidence.toFixed(2)} below ${MIN_AUTO_CONFIDENCE}; a human should check the fields`,
  );

  const hardFail = checks.filter((c) => !c.pass && c.severity === "hard");
  const softFail = checks.filter((c) => !c.pass && c.severity === "soft");
  const autoEligible = !!p && p.autoApproveUnder > 0n && claim.amount < p.autoApproveUnder;
  add(
    "auto_approve_threshold",
    autoEligible,
    "soft",
    !p || p.autoApproveUnder === 0n
      ? "automatic approval disabled for this category"
      : autoEligible
        ? `under the ${fmt(p.autoApproveUnder)} auto-approve threshold`
        : `at or above the ${fmt(p.autoApproveUnder)} auto-approve threshold`,
  );

  let decision: Decision;
  let summary: string;
  if (hardFail.length) {
    decision = "reject";
    summary = `Rejected: ${hardFail.map((c) => c.detail).join("; ")}`;
  } else if (softFail.length || !autoEligible) {
    decision = "needs_approval";
    summary = softFail.length ? `Needs approval: ${softFail.map((c) => c.detail).join("; ")}` : "Needs approval: above the auto-approve threshold";
  } else {
    decision = "auto_approve";
    summary = "All checks passed and under the auto-approve threshold: eligible for automatic payment";
  }
  return { decision, checks, summary };
}
