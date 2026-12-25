/** What the two Overview pages list, worked out from what the server sent. No screen code, so it can be tested. */

/** What waits for the reader (`waiting` in GET /reports/summary). */
export interface Waiting {
  claimsToReview: number;
  claimsToPay: number;
  walletsToApprove: { userId: string; name: string }[];
}

/** The fields of a pay run these pages read (GET /payroll/runs returns more). */
export interface PayRun {
  period_label: string;
  period?: string | null;
  kind?: string | null;
  created_at: string;
  items: { status: string }[];
}

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/**
 * Pay runs with someone still to pay. One being paid right now is left out until it settles. A manager gets only
 * the regular pay of the month it was prepared in, and only once automatic payments work (they pay from set-aside
 * money). Other runs can need the owner.
 */
export function runsToPay(runs: PayRun[], owner: boolean, automaticReady: boolean): PayRun[] {
  return runs.filter((r) => {
    if (r.items.some((i) => i.status === "paying") || !r.items.some((i) => i.status === "pending" || i.status === "failed")) return false;
    const made = r.created_at.slice(0, 7);
    return owner || (automaticReady && (r.kind ?? "regular") === "regular" && (r.period ?? made) === made);
  });
}

export interface WaitingNeed { key: string; text: string; meta?: string; to: string }

/**
 * The people and payments waiting for the reader, each with the page where it is done. Approved claims are paid by
 * themselves; one that wasn't usually needs money set aside or a treasury payment, so only the owner is asked to pay it.
 */
export function waitingNeeds(waiting: Waiting | undefined, runs: PayRun[], owner: boolean): WaitingNeed[] {
  const needs: WaitingNeed[] = [];
  if (waiting?.claimsToReview) needs.push({ key: "claims", text: `Review ${count(waiting.claimsToReview, "expense claim")}`, to: "/expenses" });
  if (owner && waiting?.claimsToPay) needs.push({ key: "claims-pay", text: `Pay ${count(waiting.claimsToPay, "approved claim")}`, to: "/expenses" });
  const wallets = waiting?.walletsToApprove ?? [];
  if (wallets.length === 1) needs.push({ key: "wallets", text: `Approve ${wallets[0]!.name}'s wallet`, to: `/people?approve=${encodeURIComponent(wallets[0]!.userId)}` });
  else if (wallets.length > 1) needs.push({ key: "wallets", text: `Approve ${count(wallets.length, "wallet")}`, to: "/people" });
  if (runs.length) needs.push({ key: "runs", text: `Finish ${count(runs.length, "pay run")}`, meta: runs.map((r) => r.period_label).join(", "), to: "/payroll" });
  return needs;
}

export interface Renewal { vendor: string; date: string; amount: string }
export type Upcoming = { kind: "payday"; date: string } | ({ kind: "renewal" } & Renewal);

/** The next payday and the next three renewals, soonest first. */
export function comingUp(payday: string | null, renewals: Renewal[]): Upcoming[] {
  const list: Upcoming[] = renewals.slice(0, 3).map((r) => ({ kind: "renewal", ...r }));
  if (payday) list.push({ kind: "payday", date: payday });
  return list.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
}

/** The fields of a payslip and of a claim the employee's list reads. The payment's time is `paid_at` on one and `paying_since` on the other. */
export interface SlipLite { id: string; period_label: string; amount: string; status: string; tx_hash: string | null; created_at: string; paid_at?: string | null }
export interface ClaimLite { id: string; vendor: string; amount: string; status: string; tx_hash: string | null; expense_date: string; created_at?: string; paying_since?: string | null; decision_reason: string | null; withdrawn_at?: string | null; can_ask?: boolean }
export interface MoneyRow { /** The claim to ask a manager about, when its sender still can. */ ask?: string; key: string; kind: "Pay" | "Reimbursement"; title: string; date: string; amount: string; status: string; tx: string | null; reason: string | null }

const newestFirst = (a: MoneyRow, b: MoneyRow) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0);

/**
 * The employee's money: what was really paid, dated by the payment, and apart from it the pay that hasn't arrived
 * (all of it) and the latest rejected claims. Claims still in progress have their own card.
 */
export function moneyRows(slips: SlipLite[], claims: ClaimLite[]): { paid: MoneyRow[]; unpaid: MoneyRow[] } {
  // Only a paid row is dated by its payment: a failed attempt has a time too, but nothing arrived then.
  const dated = (status: string, payment: string | null | undefined, otherwise: string) => (status === "paid" && payment) || otherwise;
  const pay: MoneyRow[] = slips.map((p) => ({ key: `p-${p.id}`, kind: "Pay", title: p.period_label, date: dated(p.status, p.paid_at, p.created_at), amount: p.amount, status: p.status, tx: p.tx_hash, reason: null }));
  // One they took back is nothing they are owed.
  const back: MoneyRow[] = claims.filter((c) => !c.withdrawn_at).map((c) => ({ key: `c-${c.id}`, kind: "Reimbursement", title: c.vendor, date: dated(c.status, c.paying_since, c.created_at ?? c.expense_date), amount: c.amount, status: c.status, tx: c.tx_hash, reason: c.decision_reason, ...(c.can_ask ? { ask: c.id } : {}) }));
  return {
    paid: [...pay, ...back].filter((r) => r.status === "paid").sort(newestFirst).slice(0, 8),
    unpaid: [
      ...pay.filter((r) => r.status !== "paid").sort(newestFirst),
      ...back.filter((r) => r.status === "rejected").sort(newestFirst).slice(0, 3),
    ],
  };
}
