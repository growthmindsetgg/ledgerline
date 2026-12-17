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
  hasReceipt: boolean;
  /** 0..1, from the extractor; 1 for manual entry the employee typed. */
  confidence: number;
  /** True if the same receipt file (by SHA-256) was already claimed in this workspace. */
  duplicate: boolean;
  /** ISO date of the expense, if known. */
  date?: string | null;
}

export interface PolicyContext {
  policy: CategoryPolicy | null;
  /** This employee's already approved/paid total in this category this calendar month. */
  spentThisMonth: bigint;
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
const MAX_AGE_DAYS = 90;

export function evaluateExpense(claim: ExpenseClaim, ctx: PolicyContext, fmt: (v: bigint) => string = String): PolicyResult {
  const checks: PolicyCheck[] = [];
  const add = (rule: string, pass: boolean, severity: "hard" | "soft", detail: string) =>
    checks.push({ rule, pass, severity, detail });

  add("positive_amount", claim.amount > 0n, "hard", claim.amount > 0n ? "amount is positive" : "amount must be greater than zero");
  add("not_duplicate", !claim.duplicate, "hard", claim.duplicate ? "this receipt was already claimed" : "receipt not seen before");

  const p = ctx.policy;
  if (!p) {
    add("category_has_policy", false, "soft", `no policy for "${claim.category}"; a supervisor must review`);
  } else {
    add(
      "per_claim_max",
      claim.amount <= p.perClaimMax,
      "hard",
      claim.amount <= p.perClaimMax
        ? `within per-claim limit of ${fmt(p.perClaimMax)}`
        : `exceeds per-claim limit of ${fmt(p.perClaimMax)}`,
    );
    const after = ctx.spentThisMonth + claim.amount;
    add(
      "monthly_max",
      after <= p.monthlyMax,
      "hard",
      after <= p.monthlyMax
        ? `month total ${fmt(after)} within ${fmt(p.monthlyMax)}`
        : `month total would be ${fmt(after)}, over the ${fmt(p.monthlyMax)} monthly limit`,
    );
    const needsReceipt = claim.amount > p.receiptRequiredOver;
    add(
      "receipt_present",
      !needsReceipt || claim.hasReceipt,
      "soft",
      needsReceipt
        ? claim.hasReceipt
          ? "receipt attached"
          : p.receiptRequiredOver === 0n
            ? "a receipt file is required for this category (pasted text cannot be verified)"
            : `a receipt file is required above ${fmt(p.receiptRequiredOver)} (pasted text cannot be verified)`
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
