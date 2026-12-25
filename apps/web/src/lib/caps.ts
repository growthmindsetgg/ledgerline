import { formatAmount } from "@ledgerline/core";
import { editable, parseAmountInput } from "./amount";

/** What the API says about weekly and monthly caps (apps/api/src/routes/spending-caps.ts). Amounts are base units, as text. */
export interface CapBalance {
  cap: string;
  /** Claims sent in this period that were approved or paid. */
  used: string;
  /** Never below zero, also once a manager let somebody go over. */
  left: string;
  /** Claims that wait for a person. They don't count until they are approved. */
  waiting: string;
  from: string;
  /** The first moment of the next period. */
  to: string;
}
export interface PersonCaps {
  role: { id: string; name: string };
  /** Caps of their own; null follows the role. */
  own: { week: string | null; month: string | null };
  week: CapBalance;
  month: CapBalance;
}
/** `weekStart` counts from 0, Sunday; `monthStart` is a day from 1 to 28. */
export interface CapSettings { weekStart: number; monthStart: number; zone: string }
export interface CapRole { id: string; name: string; standard: boolean; week: string; month: string; people: number }
export interface CapMember extends PersonCaps { userId: string; name: string; memberRole: string }

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export function ordinal(n: number): string {
  const end = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${end}`;
}

/** "Mon 28 Dec": the day a period starts again, on the company's own calendar. */
export function resetDay(iso: string, zone: string): string {
  const day = (timeZone?: string) => new Date(iso).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone }).replace(",", "");
  try {
    return day(zone);
  } catch {
    return day(); // a zone this browser doesn't know
  }
}

/** Which caps an amount goes over. Exactly at the cap is still within it, as in packages/core/src/caps.ts. */
export function capsOver(p: Pick<PersonCaps, "week" | "month">, units: bigint): ("weekly" | "monthly")[] {
  const over = (b: CapBalance) => BigInt(b.used) + units > BigInt(b.cap);
  return [...(over(p.week) ? (["weekly"] as const) : []), ...(over(p.month) ? (["monthly"] as const) : [])];
}

/** How much of the cap is used, from 0 to 100, for the bar. */
export function usedShare(b: CapBalance): number {
  const cap = BigInt(b.cap);
  const used = BigInt(b.used);
  if (used >= cap) return 100;
  return Number((used * 1000n) / cap) / 10;
}

/** What a form of two caps says is wrong, and what it would send. With `role`, empty means "as the role says". */
export function readCaps(week: string, month: string, role?: { week: string; month: string }) {
  const read = (text: string) => {
    const { value, error } = parseAmountInput(text);
    return { value: value || null, error: error ?? (value === "" && !role ? "Enter an amount, or 0." : null) };
  };
  const w = read(week);
  const m = read(month);
  const units = (text: string | null, from?: string) => (text === null ? (from ? BigInt(from) : null) : toUnits(text));
  const wu = units(w.value, role?.week);
  const mu = units(m.value, role?.month);
  const crossed = !w.error && !m.error && wu !== null && mu !== null && wu > mu;
  const errors = { week: w.error ?? (crossed ? `This is more than the monthly cap of ${formatAmount(mu!)}.` : null), month: m.error };
  return { week: w.value, month: m.value, errors, ok: !errors.week && !errors.month };
}

const toUnits = (plain: string): bigint => {
  const [whole = "0", frac = ""] = plain.split(".");
  return BigInt(whole || "0") * 10_000_000n + BigInt(frac.padEnd(7, "0"));
};

export const capText = (units: string | null) => (units === null ? "" : editable(BigInt(units)));
