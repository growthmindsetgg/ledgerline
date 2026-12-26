/**
 * What the claim form works out before a claim is sent: the amount, the receipt's currency and what the spending
 * limits will do. The server decides (packages/core/src/policy.ts); this only tells people early.
 * No page code, so it can be tested.
 */
import { capsOver, type PersonCaps } from "./caps";
import { formatAmount, parseAmount } from "@ledgerline/core";
import { parseAmountInput } from "./amount";

export interface Extraction {
  vendor: string | null; amount: string | null; date: string | null; category: string; description: string | null; confidence: number; source: string;
  textFrom?: string | null; model?: string; notes?: string;
  /** `currency` is set when the receipt is not in US dollars. */
  risk?: { currency?: string | null } | null;
}
export interface Policy { category: string; perClaimMax: string; monthlyMax: string; receiptRequiredOver: string; autoApproveUnder: string }
/** What one person may have approved without a manager in a month, across every category (null: no total), and how much of it the caller has used. */
export interface AutoMonth { monthMax: string | null; used: string; /** Only the owner approves a claim above this (null: a manager can approve any). */ ownerOver?: string | null; /** A manager checks the first claims from a shop above this. */ newShopOver?: string; /** How many in 100 automatic claims a manager checks anyway, picked at random. */ spotCheckPercent?: number }

const fmt = (units: string | bigint) => formatAmount(BigInt(units));

/** A typed claim or limit. The API takes these to the cent, so more decimals are refused here, in words. */
export function parseCents(text: string): { value: string; error: string | null } {
  if (/^[\d,]*\.\d{3,}$/.test(text.trim())) return { value: "", error: "Use at most 2 decimal places." };
  return parseAmountInput(text);
}

/** A typed amount in base units; null when empty, not a plain number, or zero. */
export function unitsOf(text: string): bigint | null {
  const { value } = parseCents(text);
  if (!value) return null;
  const u = parseAmount(value);
  return u > 0n ? u : null;
}

export const EMPTY_FORM = { vendor: "", amount: "", date: "", category: "other", description: "" };

/**
 * The form after a receipt was read. What it couldn't read keeps what the person typed, but not what the receipt
 * read before it (`last`) filled in: that belongs to the other receipt. What it was for isn't on a receipt, so only the
 * person can say it.
 */
export function fillForm(was: typeof EMPTY_FORM, x: Extraction, last: Extraction | null): typeof EMPTY_FORM {
  const field = (k: "vendor" | "amount" | "date") => x[k] ?? (last && was[k] === last[k] ? "" : was[k]);
  const typedCategory = last && last.source !== "none" && was.category === last.category ? EMPTY_FORM.category : was.category;
  return { vendor: field("vendor"), amount: field("amount"), date: field("date"), category: x.source === "none" ? typedCategory : x.category, description: was.description };
}

/** The form without what the last reading filled in: its receipt was replaced or removed. What the person typed stays. */
export const takeBack = (was: typeof EMPTY_FORM, last: Extraction | null): typeof EMPTY_FORM =>
  fillForm(was, { vendor: null, amount: null, date: null, category: "other", description: null, confidence: 0, source: "none" }, last);

/** The currency the amount is in when it isn't US dollars: the receipt's, as long as its own number is the one claimed. The server's rule. */
export function foreignOf(x: Extraction | null | undefined, units: bigint | null): string | null {
  return units && x?.risk?.currency && x.amount && unitsOf(x.amount) === units ? x.risk.currency : null;
}

/** What a person's claims already use of a category's monthly limit, by the receipt's month. Waiting claims don't count, as on the server. */
export function spentIn(claims: { employee_user_id: string; category: string; expense_date: string; status: string; amount: string }[], userId: string, category: string, month: string): bigint {
  return claims
    .filter((c) => c.employee_user_id === userId && c.category === category && c.expense_date.slice(0, 7) === month && ["approved", "paying", "paid", "failed"].includes(c.status))
    .reduce((sum, c) => sum + BigInt(c.amount), 0n);
}

/** "other" is where the claims go that fit nowhere else. A manager always looks at those. */
export const categoryName = (c: string) => (c === "other" ? "Miscellaneous" : `${c.charAt(0).toUpperCase()}${c.slice(1)}`);
const inText = (c: string) => categoryName(c).toLowerCase();

/** The month a claim counts in, and what is left of its category's limit there. */
export interface MonthLeft { month: string; left: bigint }

export const leftIn = (p: Policy, spent: bigint) => (spent < BigInt(p.monthlyMax) ? BigInt(p.monthlyMax) - spent : 0n);

const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleString("en", { month: "long", year: "numeric", timeZone: "UTC" });

/** The category limit a claim in US dollars goes over, or null. A manager decides on those. */
export function overLimit(p: Policy, units: bigint | null, m: MonthLeft | null): string | null {
  if (!units) return null;
  if (units > BigInt(p.perClaimMax)) return `Over the ${inText(p.category)} limit of ${fmt(p.perClaimMax)} tUSDC per claim.`;
  if (m && units > m.left) return `Only ${fmt(m.left)} tUSDC is left of the ${inText(p.category)} limit for ${monthName(m.month)}.`;
  return null;
}

/** Every claim the limits allow is approved without a manager. The same test as packages/core/src/policy.ts. */
export const withinBudgetAuto = (p: Policy) => BigInt(p.autoApproveUnder) > 0n && BigInt(p.autoApproveUnder) >= BigInt(p.perClaimMax);

/** "You have 40.00 left of your weekly cap." For a claim over both caps, both. */
const capLeftLine = (over: ("weekly" | "monthly")[], caps: Pick<PersonCaps, "week" | "month">) =>
  `You have ${over.map((k) => `${fmt((k === "weekly" ? caps.week : caps.month).left)} left of your ${k} cap`).join(" and ")}.`;

/** One line under the claim form: the limits, then, once there is an amount, what happens to it or what it still needs. */
export function whatNext(
  p: Policy,
  units: bigint | null,
  about: { auto?: AutoMonth; month: MonthLeft | null; hasFile: boolean; unread: boolean; currency: string | null; foreign: boolean; isOwner?: boolean; companyPolicy?: boolean; caps?: Pick<PersonCaps, "week" | "month"> | null },
): string | null {
  const { auto, month, hasFile, unread, currency, foreign, isOwner, caps } = about;
  if (foreign) return `This receipt is in ${currency}, so a manager checks it and enters the amount in US dollars.`;
  if (!units && currency) return `This receipt is in ${currency}. Enter what it is worth in US dollars.`;
  if (!units) {
    const limits = `${categoryName(p.category)}: up to ${fmt(p.perClaimMax)} a claim, ${fmt(p.monthlyMax)} a month.`;
    return month ? `${limits} ${fmt(month.left)} is left for ${monthName(month.month)}.` : limits;
  }
  if (isOwner) return "A manager or another owner has to approve your own claims.";
  const limit = overLimit(p, units, month);
  if (auto?.ownerOver && units > BigInt(auto.ownerOver)) return `${limit ? `${limit} ` : ""}Claims over ${fmt(auto.ownerOver)} tUSDC need the owner's approval. You can still send this.`;
  if (limit) return `${limit} You can still send this: a manager has to approve it.`;
  if (p.category === "other") return "A manager checks every miscellaneous claim.";
  if (currency) return `This receipt is in ${currency}, so a manager checks the US dollar amount you entered.`;
  const over = caps ? capsOver(caps, units) : [];
  if (caps && over.length) return `${capLeftLine(over, caps)} You can still send this: a manager has to approve it.`;
  if (units > BigInt(p.receiptRequiredOver) && !hasFile) return "Attach a photo or PDF of the receipt, or a manager has to check this one.";
  if (units > BigInt(p.receiptRequiredOver) && unread) return "We couldn't read the amount on this receipt, so a manager checks this one.";
  if (units >= BigInt(p.autoApproveUnder) && !withinBudgetAuto(p)) return "A manager checks this one.";
  if (auto && auto.monthMax !== null && BigInt(auto.used) + units > BigInt(auto.monthMax)) return "You've reached what is paid automatically each month, so a manager checks this one.";
  return about.companyPolicy ? "Paid automatically if the expense policy allows it. Personal spending is rejected." : "Paid automatically, unless something looks wrong.";
}
