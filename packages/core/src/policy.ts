/**
 * Deterministic expense policy engine. The AI only proposes fields (vendor,
 * amount, date, category); this function alone decides, from configured
 * numbers, whether a claim is rejected, needs a supervisor, or may be paid
 * automatically. It has no model calls, no randomness and no I/O, so the same
 * inputs always give the same decision and every decision is explainable.
 *
 * Three outcomes. REJECT: the same receipt again, a refund or nothing at all, and spending that isn't for work or that
 * the company's own policy forbids. A PERSON decides: any claim past a limit, however small, because real costs come up
 * after a limit is reached; and any claim with a sign of a problem. PAID without a person: the rest. The owner can set a
 * lower amount or a monthly total for each person. Signs of a problem are
 * a claim past the person's weekly or monthly spending cap (caps.ts), a likely duplicate, an invoice number that was already claimed, one bill claimed in
 * parts that together pass the per-claim limit, a vendor name that is not a business, a missing receipt,
 * a required receipt whose amount nothing could read, a purchase that can't be real, one order claimed in parts, a large
 * first claim from a shop nobody has approved before, several warnings in one month, an amount above the
 * printed total, another vendor or currency, many small claims without receipts,
 * or an owner claiming for themselves. Other fields typed or corrected by hand are
 * a note on the record, not a reason to wait. The automatic path is further capped on
 * chain by the expense agent's confidential allowance.
 */
import { overCap, type CapUse } from "./caps.ts";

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
 * What is approved without a person where the owner hasn't said otherwise: anything within budget. A convincing fake
 * receipt passes every check here, so what one person could take that way is bounded by the category's monthly limit
 * and by the money set aside for expenses. An owner who wants less sets a lower amount, or a monthly total per person.
 */
export const defaultAutoApprove = (perClaimMax: bigint) => perClaimMax;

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
  /** The date read off the receipt. Typing a later one over it doesn't make an old receipt new. */
  printedDate?: string | null;
  /**
   * An earlier, non-rejected claim in this workspace with the same normalised
   * vendor, date and total (a near-copy: re-saved file, photo of the same
   * receipt). Soft: a human decides. `submittedOn` is when the earlier one was filed. `invoiceNo` is set when the
   * shop's name, date or total differ and it is the printed invoice number that was claimed before. `undated` is set
   * when one of the two receipts shows no date, so only the shop and the total agree: the days are what was typed.
   */
  similarClaim?: { submittedOn: string; sameEmployee: boolean; rejectedByReviewer?: boolean; invoiceNo?: string; undated?: boolean } | null;
  /**
   * What this person already claimed from the same vendor, for the same day and in the same category, leaving out
   * rejected claims. Soft: with this claim it may be one bill cut up to stay under the per-claim limit.
   */
  sameVendorSameDay?: bigint;
  /**
   * The same across every category, with the largest per-claim limit among those claims and this one. Each counts under the category
   * its receipt reads as, or the one it was filed under when the receipt doesn't say: a hotel's room and its breakfast are held against
   * the room's limit, and half a dinner filed as "travel" against the limit for meals. `undated` is set when one of the
   * receipts shows no date: it could be from any day near the one typed, so the claims of that week are counted.
   */
  sameVendorAnyCategory?: { amount: bigint; largestLimit: bigint; undated?: boolean };
  /**
   * What the company already claimed under the order number printed on this receipt, from the same vendor within a month,
   * and the largest per-claim limit among those claims. Soft: over it, one order may have been cut into several claims.
   * `others` is set when somebody else sent some of it. Then a person always looks: the sender reads this answer, and one
   * that depended on the sum would let them work out the other claim by trying amounts.
   */
  sameOrder?: { amount: bigint; largestLimit: bigint; others: boolean } | null;
  /**
   * The amount above which a shop needs a person's look the first time, when nobody here has approved a claim from this one yet.
   * `before` is what the same person already claimed from it, so that several small claims count as one large one.
   */
  newShop?: { name: string; over: bigint; before: bigint } | null;
  /** Drawn at random for a manager to look at, whatever else is true of it. A perfect fake can only be found this way. */
  spotCheck?: boolean;
  /** Set when the receipt's line items + tax (+ tip) do not add up to the total, or it prints conflicting totals. */
  totalsIssue?: string | null;
  /** Is it a work expense, and one the company's own written policy allows? "ask" goes to a person. Left out when nothing checked it. */
  companyPolicy?: { verdict: "allowed" | "ask" | "reject"; detail: string; /** What on it can't be part of a real purchase; null: nothing. Left out when the AI gave no answer. */ unreal?: string | null };
  /** The day a claim like this one was rejected by the check above. A person decides then: rewording a claim can't get it paid, and a wrong rejection can't stand unseen. */
  rejectedBefore?: string | null;
  /** The day a claim like this one was taken back by its sender while it waited for a person. Sent again, it still needs one. */
  withdrawnBefore?: string | null;
  /** The amount above which only the owner approves, when this claim is over it: alone, or with other bills from the same shop that day. */
  ownerOver?: bigint | null;
  /** The receipt text contains instruction-like lines aimed at the reviewer or the AI. */
  receiptInstructions?: boolean;
  /** The receipt is a refund, credit note or has a negative total: money received, not spent. */
  refund?: boolean;
  /** Vendor name as submitted; checked for being a plausible business name. */
  vendor?: string;
  /** The name printed on the receipt, checked the same way: a good name typed over "Fake Restaurant" doesn't hide it. */
  printedVendor?: string | null;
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
  /** Set when the claim was moved out of the category or month on the receipt, whose own limit it would break, or when claims moved out of this one have already used it up. */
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
  /** How many of this employee's other claims this month had one of WARNING_SIGNS and were not cleared by a person. Left out for an owner, whose claims always go to one. */
  warningsThisMonth?: number;
  /** What this employee already had approved without a person this month, in every category, and how much they may. Left out where the owner set no total. */
  auto?: { approvedThisMonth: bigint; monthMax: bigint };
  /** This employee's spending caps (caps.ts), and what they have spent in the week and the month they send this in. Left out for an owner, who has none. */
  caps?: { week: CapUse; month: CapUse };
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

/** Failed checks that say something about the receipt itself. A limit, a missing receipt or another currency is nobody's warning. */
export const WARNING_SIGNS: ReadonlySet<string> = new Set([
  "not_duplicate", "possible_duplicate", "split_bill", "order_in_parts", "line_items_sum", "vendor_plausible", "vendor_matches_receipt",
  "amount_matches_receipt", "no_embedded_instructions", "looks_real",
]);
/** After this many in a month, a manager looks at the person's next claims too, until those are cleared or the month is over. */
export const WARNINGS_BEFORE_REVIEW = 3;
/** Above this, the first claim from a shop goes to a person, until the owner sets another amount. In whole tUSDC. */
export const DEFAULT_NEW_SHOP_OVER = "100";
/** Why a claim drawn at random waits. It says nothing against the person, and doesn't count as a warning. */
export const SPOT_CHECK = "Picked at random for a manager to check. Nothing looks wrong with it";

/** Ends the reason of a claim turned down as personal or against the policy. Its sender can have a person look (POST /expenses/:id/ask). */
export const ASK_HINT = " If it was for work, ask a manager to look.";
/** The reason without that ending, or the one it had before: for everybody but the claim's sender, and once they asked. */
export const withoutAskHint = (reason: string): string => reason.replace(/ If it was for work, (ask a manager to look|claim it again and say what for)\./, "");

/** What a reviewer reads about an earlier claim that looks like this one. */
export const similarText = (s: NonNullable<ExpenseClaim["similarClaim"]>): string =>
  `Looks like a claim already submitted on ${s.submittedOn}${s.sameEmployee ? "" : " by another team member"} (${s.invoiceNo ? `same invoice number, ${s.invoiceNo}, with another shop name, date or total` : s.undated ? "same vendor and total, and one of the receipts shows no date" : "same vendor, date and total"})${s.rejectedByReviewer ? "; a reviewer rejected that claim" : ""}`;

/** Vendor key for duplicate matching, in any alphabet: case, accents, punctuation, spacing, "and" for "&" and company suffixes ignored. */
export function vendorKey(v: string): string {
  const words = v
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u);
  // A name of nothing but such words ("The Company") still has to match itself.
  return words.filter((w) => w && !COMPANY_SUFFIX.has(w)).join("") || v.trim().toLowerCase();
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
const NO_VOWEL_OK = new Set(["ltd", "pty", "bldg", "ctr", "hwy", "pkwy", "grp", "mfg", "svc", "svcs", "intl", "dept", "st", "rd", "dr", "mr", "mrs", "ms", "jr", "sr", "llc", "bbq", "nyc", "hq", "pc", "tv", "dvd", "cd", "mkt", "whs", "dlx", "xl", "xxl", "plz", "gmbh", "mbh", "pvt", "sdn", "bhd", "srl", "kft", "dhl"]);
const KEY_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"].flatMap((r) => [r, [...r].reverse().join("")]);
/** Runs of neighbouring keys that real words and surnames contain: Wertheim, liberty, Trew, Ytre. */
const REAL_RUNS = new Set(["wert", "erty", "trew", "ytre"]);
/** A word typed by running a finger along the keyboard: four neighbouring keys in a row ("asdfgh", "uiopas"). */
function keyboardRun(word: string): boolean {
  // "Qwerty" is a word by now, and starts real shop names (Qwertee, Qwertykeys); "qwertyuiop" is still a finger along the row.
  const typed = word.toLowerCase();
  const w = typed.startsWith("qwertyu") ? typed : typed.replace(/^qwerty?(?=.)/, "");
  for (let i = 0; i + 4 <= w.length; i++) {
    const run = w.slice(i, i + 4);
    if (!REAL_RUNS.has(run) && KEY_ROWS.some((r) => r.includes(run))) return true;
  }
  return false;
}

/** "Totally real", "not a real shop": a name that talks about whether it is genuine. */
const PROTESTS = /\b(totally|definitely|absolutely|completely|100 ?%|honestly|very|certainly)[\s-]+(real|legit|legitimate|genuine|not[\s-]+(a[\s-]+)?(fake|scam))\b|\bnot[\s-]+(an?[\s-]+)?(real|actual|genuine|fake|scam)\b|\b(doesn.?t|does[\s-]+not)[\s-]+exist\b|\blorem\s+ipsum\b|^\W*(definitely|totally|absolutely|certainly|honestly|obviously)[\s-]+not\b/i;
/** Left in a form or a template: "Your Company Name", "Vendor name here", "N/A". */
const PLACEHOLDER = /^\W*((your|the|insert|enter)\s+)*(company|business|vendor|merchant|supplier|shop|store|restaurant)\s+name(\s+here)?\W*$|^\W*(your\s+(company|business|shop|store|restaurant)|n\/?a|none|null|undefined|unknown(\s+(vendor|merchant|shop|store))?|tbd|tbc|placeholder|x{3,})\W*$/i;
/** "Made up" counts as one word. "Sham" is left out: it is also Arabic for Damascus, and many real restaurants carry it. */
const NOT_REAL = new Set(["imaginary", "fictional", "fictitious", "fake", "bogus", "phony", "phoney", "madeup", "counterfeit", "invented", "pretend", "nonexistent", "scam", "dummy", "placeholder"]);
/** Real shops use these words too ("Test Kitchen", "Sample House"), so they count only beside a word for any business. */
const TRYING_OUT = new Set(["test", "testing", "sample", "example", "demo"]);
const ANY_BUSINESS = new Set(["vendor", "merchant", "supplier", "company", "business", "seller", "payee", "corp", "corporation", "inc", "incorporated", "ltd", "limited", "llc", "co", "gmbh"]);
/** What a business is, not what it is called. */
const TRADE = new Set([...ANY_BUSINESS, "restaurant", "cafe", "coffee", "bar", "grill", "diner", "bistro", "shop", "store", "stores", "market", "hotel", "inn", "taxi", "cab", "cabs", "airline", "airlines", "software", "supplies", "supply", "services", "service", "foods", "food", "office", "the", "a", "an", "and", "of", "my"]);
/** "Totally Fake Restaurant" is no better a name than "Fake Restaurant". */
const STRESS = ["totally", "definitely", "absolutely", "completely", "honestly", "obviously", "clearly", "certainly", "very"];

/** A vendor name that says itself it is not a business. "Imaginary Friends Toys" has a name of its own and passes. */
function saysItIsFake(v: string): boolean {
  if (PROTESTS.test(v) || PLACEHOLDER.test(v)) return true;
  const words = v.toLowerCase().replace(/\bmade[\s-]+up\b/g, "madeup").normalize("NFKD").replace(/\p{M}/gu, "").match(/\p{L}+/gu) ?? [];
  const only = (own: Set<string>, rest: Set<string>) => words.some((w) => own.has(w)) && words.every((w) => own.has(w) || rest.has(w));
  return only(NOT_REAL, new Set([...TRADE, ...STRESS])) || only(TRYING_OUT, ANY_BUSINESS);
}

/** Letters that make one sound, so that "Nordstrom" and "Lightspeed" don't count as five consonants in a row. */
const ONE_SOUND = /sch|tch|ght|str|th|ch|sh|ck/g;

/**
 * A narrow check for made-up vendor names: one that says so ("Imaginary Restaurant", "Your Company Name"), a word
 * typed along a keyboard row ("Asdfgh"), or random letters ("Xqvorr Bltzmk Qqf"): at least half of the Latin-script
 * words of three letters or more have no vowel (y counts) or a run of five consonants ("th", "str" and the like are one).
 * Returns null when plausible.
 */
export function implausibleVendor(v: string): string | null {
  if (saysItIsFake(v)) return `the vendor name "${v}" says itself it isn't a real business`;
  const mashed = (v.match(/\p{L}+/gu) ?? []).filter(keyboardRun);
  if (mashed.length) return `the vendor name "${v}" looks typed at random (${mashed.join(", ")})`;
  const words = v.split(/[^\p{L}]+/u).filter((w) => w.length >= 3 && /^[a-z\u00c0-\u024f]+$/i.test(w));
  const considered = words.filter((w) => !NO_VOWEL_OK.has(w.toLowerCase()) && !(w.length <= 4 && w === w.toUpperCase()));
  const odd = considered.filter((w) => {
    const l = w.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    return !/[aeiouy]/.test(l) || /[^aeiouy]{5}/.test(l.replace(ONE_SOUND, "s"));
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

/** What is wrong with a day as the date of an expense, or null. */
function dayProblem(day: string, today: string): "doesn't exist" | "in the future" | `older than ${number} days` | null {
  const ageDays = Math.floor((Date.parse(today) - Date.parse(day)) / 86_400_000);
  if (!Number.isFinite(ageDays) || !isCalendarDate(day)) return "doesn't exist";
  return ageDays < -1 ? "in the future" : ageDays > MAX_AGE_DAYS ? `older than ${MAX_AGE_DAYS} days` : null;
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
  // One that can't be told from an earlier receipt proves nothing new. Where none is needed, it counts as a claim without one.
  const provesNothing = !!claim.similarClaim?.undated && !claim.similarClaim.rejectedByReviewer && !!ctx.policy && claim.amount <= ctx.policy.receiptRequiredOver;
  if (claim.similarClaim !== undefined) {
    const s = claim.similarClaim;
    add(
      "possible_duplicate",
      !s || provesNothing,
      "soft",
      !s
        ? "no earlier claim with the same vendor, date and total"
        : provesNothing
          ? `may be the receipt already claimed on ${s.submittedOn}, so it counts as a claim without one`
          : similarText(s),
    );
  }
  if (claim.totalsIssue !== undefined) {
    add("line_items_sum", !claim.totalsIssue, "soft", claim.totalsIssue ? `Totals don't add up: ${claim.totalsIssue}` : "line items, tax and total agree");
  }
  if (claim.vendor !== undefined) {
    const typed = implausibleVendor(claim.vendor);
    const printed = !typed && claim.printedVendor ? implausibleVendor(claim.printedVendor) : null;
    add("vendor_plausible", !typed && !printed, "soft", typed ?? (printed ? `On the receipt, ${printed}` : "vendor name looks like a business"));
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

  if (claim.companyPolicy) {
    const { verdict, detail, unreal } = claim.companyPolicy;
    if (unreal !== undefined) add("looks_real", !unreal, "soft", unreal ? `Something here doesn't look right: ${unreal}` : "nothing on it looks made up");
    const final = verdict === "reject" && !claim.rejectedBefore;
    add("company_policy", verdict === "allowed", final ? "hard" : "soft", final ? detail + ASK_HINT : detail);
  }
  if (claim.rejectedBefore) add("rejected_before", false, "soft", `A claim like this was rejected on ${claim.rejectedBefore}, so a manager must check this one`);
  if (claim.withdrawnBefore) add("withdrawn_before", false, "soft", `A claim like this was withdrawn on ${claim.withdrawnBefore} before anyone decided, so a manager must check this one`);
  if (claim.ownerOver !== undefined && claim.ownerOver !== null) add("owner_over", false, "soft", `Claims over ${fmt(claim.ownerOver)} need the owner's approval`);
  if (ctx.warningsThisMonth !== undefined && ctx.warningsThisMonth >= WARNINGS_BEFORE_REVIEW)
    add("repeat_warnings", false, "soft", `${ctx.warningsThisMonth} other claims this month had something to check, so a manager looks at this one too`);
  // Nobody has said what belongs here, so somebody has to look.
  if (claim.category === "other") add("miscellaneous", false, "soft", "Miscellaneous claims go to a manager");

  const p = ctx.policy;
  if (!p) {
    add("category_has_policy", false, "soft", `no policy for "${claim.category}"; a supervisor must review`);
  } else {
    // Over a limit, a person decides, whatever the amount. A figure in another currency is not dollars, so it only hints.
    const foreign = claim.currency?.amountIsForeign ? claim.currency.code : null;
    const inCur = foreign ? ` (the amount is in ${foreign}, not USD)` : "";
    add(
      "per_claim_max",
      claim.amount <= p.perClaimMax,
      "soft",
      claim.amount <= p.perClaimMax
        ? `within per-claim limit of ${fmt(p.perClaimMax)}`
        : `Over the ${fmt(p.perClaimMax)} limit for one claim${inCur}`,
    );
    // Two bills from one shop on one day are ordinary. Only a sum over the limit is worth a look.
    const across = claim.sameVendorAnyCategory;
    const before = claim.sameVendorSameDay ?? 0n;
    const highest = across && across.largestLimit > 0n ? across.largestLimit : p.perClaimMax;
    const [earlier, cap] = across && across.amount + claim.amount > highest && before + claim.amount <= p.perClaimMax ? [across.amount, highest] : [before, p.perClaimMax];
    if (earlier && !foreign && claim.amount <= p.perClaimMax) {
      const both = earlier + claim.amount;
      const when = across?.undated ? "within a week, not every receipt showing its date," : "for the same day";
      // Whoever wants to see every claim of 50 wants to see one sent as 30 and 30.
      const seen = p.autoApproveUnder > 0n && p.autoApproveUnder < p.perClaimMax && claim.amount < p.autoApproveUnder && before > 0n && before + claim.amount >= p.autoApproveUnder;
      add(
        "split_bill",
        both <= cap && !seen,
        "soft",
        both > cap
          ? `With ${fmt(earlier)} already claimed from this vendor ${when} this comes to ${fmt(both)}, over the per-claim limit of ${fmt(cap)}: it may be one bill in parts`
          : seen
            ? `With ${fmt(before)} already claimed from this vendor ${when} this comes to ${fmt(before + claim.amount)}, and a claim of ${fmt(p.autoApproveUnder)} or more goes to a person: it may be one bill in parts`
            : `${fmt(both)} from this vendor ${across?.undated ? "within a week" : "that day"}, within the per-claim limit`,
      );
    }
    // One order charged as it ships is ordinary too, and an order number may come round again: again only the sum counts.
    const order = claim.sameOrder;
    if (order && order.amount > 0n && !foreign && claim.amount <= p.perClaimMax && !checks.some((c) => c.rule === "split_bill" && !c.pass)) {
      const both = order.amount + claim.amount;
      const cap = order.largestLimit > p.perClaimMax ? order.largestLimit : p.perClaimMax;
      add(
        "order_in_parts",
        !order.others && both <= cap,
        "soft",
        order.others
          ? "Another team member already claimed under this order number"
          : both <= cap
            ? "with the other claims for this order, still within the per-claim limit"
            : `With ${fmt(order.amount)} already claimed for the same order this comes to ${fmt(both)}, over the per-claim limit of ${fmt(cap)}`,
      );
    }
    const shop = claim.newShop;
    if (shop && !foreign && shop.before + claim.amount > shop.over)
      add(
        "new_shop",
        false,
        "soft",
        `Nobody here has approved a claim from "${shop.name}" yet, ${shop.over === 0n ? "and every new shop goes to a manager first" : `and ${shop.before ? `with ${fmt(shop.before)} already claimed from it ` : ""}this is over the ${fmt(shop.over)} for a new shop`}`,
      );
    const after = ctx.spentThisMonth + claim.amount;
    add(
      "monthly_max",
      after <= p.monthlyMax,
      "soft",
      after <= p.monthlyMax
        ? `month total ${fmt(after)} within ${fmt(p.monthlyMax)}`
        : `This would bring the month to ${fmt(after)}, over the ${fmt(p.monthlyMax)} monthly limit${inCur}`,
    );
    if (ctx.pendingThisMonth !== undefined && ctx.pendingThisMonth > 0n) {
      const all = after + ctx.pendingThisMonth;
      add(
        "monthly_max_incl_pending",
        all <= p.monthlyMax,
        "note", // whoever approves the waiting ones sees where the month stands by then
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
    const unreceipted = !claim.hasReceipt || !!claim.receiptUnread || provesNothing;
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
    const typed = dayProblem(claim.date, ctx.today);
    const printed = claim.printedDate && claim.printedDate !== claim.date ? dayProblem(claim.printedDate, ctx.today) : null;
    const said = typed === "doesn't exist" ? "that date doesn't exist" : typed === "in the future" ? "date is in the future" : typed;
    add("date_reasonable", !typed && !printed, "soft", said ?? (printed ? `The receipt is dated ${claim.printedDate}, ${printed === "doesn't exist" ? "a day that doesn't exist" : printed}` : "date within policy window"));
  } else {
    add("date_reasonable", false, "soft", "no expense date");
  }

  add(
    "extraction_confidence",
    claim.confidence >= MIN_AUTO_CONFIDENCE,
    "note",
    claim.confidence >= MIN_AUTO_CONFIDENCE ? "details read from the receipt" : "Some details were typed in or corrected by hand",
  );

  // Both caps, together. A claim in another currency goes to a person anyway and counts once it is approved in dollars.
  if (ctx.caps && !claim.currency?.amountIsForeign) {
    for (const [rule, name, u] of [
      ["weekly_cap", "weekly", ctx.caps.week],
      ["monthly_cap", "monthly", ctx.caps.month],
    ] as const) {
      const over = overCap(u, claim.amount);
      const total = fmt(u.used + claim.amount);
      add(rule, !over, "soft", over ? `This would bring their spending to ${total}, over the ${name} cap of ${fmt(u.cap)}` : `${total} of the ${fmt(u.cap)} ${name} cap`);
    }
  }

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

  // Last, and only for a claim nothing else holds, so that the share of claims drawn is a share of the automatic ones.
  const drawn = !!claim.spotCheck && !hardFail.length && !softFail.length && autoEligible && !overMonth;
  if (drawn) add("spot_check", false, "soft", SPOT_CHECK);

  let decision: Decision;
  let summary: string;
  if (hardFail.length) {
    decision = "reject";
    summary = `Rejected: ${hardFail.map((c) => c.detail).join("; ")}`;
  } else if (drawn) {
    decision = "needs_approval";
    summary = `Needs approval: ${SPOT_CHECK}`;
  } else if (softFail.length || !autoEligible || overMonth) {
    decision = "needs_approval";
    summary = softFail.length ? `Needs approval: ${softFail.map((c) => c.detail).join("; ")}` : !p || p.autoApproveUnder === 0n ? "Needs approval: every claim in this category is reviewed" : overMonth ? `Needs approval: ${overMonth}` : `Needs approval: at or above the ${fmt(p.autoApproveUnder)} automatic limit`;
  } else {
    decision = "auto_approve";
    summary = "Within budget, so it was approved automatically";
  }
  return { decision, checks, summary };
}
