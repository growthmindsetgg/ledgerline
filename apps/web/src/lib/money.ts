/** What Treasury and My wallet work out about money on the move. No page code, so it can be tested. */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const WAITING_TEXT = "Your wallet is still finishing something else. This starts by itself right after. Keep this page open.";

/** The last action in line for each account. Kept by address: the same account signs for all its companies. */
const lines = new Map<string, Promise<void>>();

/**
 * Run one wallet action at a time. Two transactions made at the same moment from one account get the same number, and
 * the network refuses one of them. So an action waits for those started before it on these pages, whether they worked
 * or not, and for a payment another page is making. `onWait` hears when the waiting starts and ends.
 */
export async function inTurn<T>(wallet: { address: string; readonly busy: boolean }, action: () => Promise<T>, onWait?: (waiting: boolean) => void): Promise<T> {
  const before = lines.get(wallet.address);
  let leave!: () => void;
  const mine = new Promise<void>((r) => (leave = r));
  lines.set(wallet.address, mine);
  try {
    if (before || wallet.busy) {
      onWait?.(true);
      await before;
      while (wallet.busy) await sleep(300);
      onWait?.(false);
    }
    return await action();
  } catch (e) {
    // Another tab, device or page can still get in between.
    if (e instanceof Error && e.message.includes("txBadSeq")) throw new Error("Something else from this wallet went out at the same moment, so the network refused this one. Try again.");
    throw e;
  } finally {
    leave();
    if (lines.get(wallet.address) === mine) lines.delete(wallet.address);
  }
}

type Held = { spendable: bigint; receiving: bigint; publicBalance: bigint | null };

/**
 * Adding funds failed somewhere in its two transactions. Did the first one, which moves the money, go through?
 * "unknown" when the two balances don't tell the same story yet.
 */
export function depositMoved(before: Held, now: Held, units: bigint): "yes" | "no" | "unknown" {
  if ((before.publicBalance ?? 0n) - (now.publicBalance ?? 0n) >= units) return "yes";
  return now.spendable + now.receiving - before.spendable - before.receiving >= units ? "unknown" : "no";
}

/** The public balance is read from a service a few seconds behind the network: wait until it shows what just happened. */
export async function untilPublic(wallet: { publicBalance(): Promise<bigint | null> }, shows: (units: bigint) => boolean, pause = 1500): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const units = await wallet.publicBalance().catch(() => null);
    if (units !== null && shows(units)) return;
    await sleep(pause);
  }
}

/** When a payslip was paid, or null while it isn't. An older server doesn't say: then the date its pay run was made. */
export const paidOn = (p: { status: string; created_at: string; paid_at?: string | null }): string | null => (p.status === "paid" ? (p.paid_at ?? p.created_at) : null);

/** Who can read a private balance. The owner makes and keeps the auditor key, so the owner can read everyone's. */
export const balanceHelp = (owner: boolean): string =>
  owner
    ? "Only you and your auditor can see this amount."
    : "Only you, the company's owner and the auditor can see this amount.";
