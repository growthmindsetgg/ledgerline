/** The books the Audit page compares the chain with: every payment on record, from GET /workspaces/:ws/books. */
import { paidTwice } from "@ledgerline/core";

export interface BookRow {
  hash: string;
  kind: "payroll" | "expense";
  /** The pay run's name, or who the claim's receipt is from. */
  label: string | null;
  name: string;
  amount: string;
  date: string;
  /** Payslips only: the wallet it was sent to, the month it was for, and whether it was a bonus. */
  address: string | null;
  period: string | null;
  run_kind: string | null;
}

export interface BookRecord {
  what: string;
  name: string;
  amount: string;
}

/** The record behind each transaction. */
export const recordsByTx = (books: BookRow[]): Map<string, BookRecord> =>
  new Map(books.map((b) => [b.hash, { what: `${b.kind === "payroll" ? "Payroll" : "Expense"} ${b.label ?? ""}`.trim(), name: b.name, amount: b.amount }]));

/** People paid more than once for the same month, over all payslips ever sent. */
export const paidTwiceIn = (books: BookRow[]) =>
  paidTwice(
    books
      .filter((b) => b.kind === "payroll")
      .map((b) => ({ period_label: b.label ?? "", period: b.period, kind: b.run_kind, items: [{ tx_hash: b.hash, recipient_address: b.address ?? "", display_name: b.name }] })),
  );
