/**
 * Spending caps: how much one person's claims may come to in a week and in a month before a manager has to approve
 * the next one. Every employee and manager has both. They come from the person's spending role, and the owner can set
 * either one for that person alone.
 */

export interface Caps {
  week: bigint;
  month: bigint;
}

const usd = (n: number) => BigInt(n) * 10_000_000n;

/** The two spending roles every company starts with, for people the owner has given no other. */
export const STANDARD_CAPS: Record<"employee" | "manager", Caps & { name: string }> = {
  employee: { name: "Employee", week: usd(1000), month: usd(3000) },
  manager: { name: "Manager", week: usd(2500), month: usd(7500) },
};

/** What applies to somebody: their own cap where the owner set one, else their role's. The two are chosen separately. */
export const capsFor = (role: Caps, own: { week: bigint | null; month: bigint | null }): Caps => ({ week: own.week ?? role.week, month: own.month ?? role.month });

/** One cap and what counts against it so far. */
export interface CapUse {
  cap: bigint;
  used: bigint;
}

/** Reaching a cap exactly is still within it. */
export const overCap = (u: CapUse, amount: bigint): boolean => u.used + amount > u.cap;

/** What is left. A manager may approve past a cap, and then nothing is. */
export const capLeft = (u: CapUse): bigint => (u.used >= u.cap ? 0n : u.cap - u.used);
