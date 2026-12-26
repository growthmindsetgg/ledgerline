/** The books the Audit page compares the chain with: every payment on record, from GET /workspaces/:ws/books. */
import { csvCell, exactAmount, paidTwice } from "@ledgerline/core";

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

export interface CheckedRow {
  date: string;
  type: string;
  from: string;
  to: string;
  chain: bigint;
  /** What the company's own records say about this transaction; none for money moves it never recorded. */
  record?: BookRecord;
  result: string;
  tx: string;
}

/** The payment check as a spreadsheet: what Stellar holds beside what the company wrote down, one line per movement. */
export const checkedCsv = (rows: CheckedRow[]) =>
  [
    ["Date", "Type", "From", "To", "Amount on Stellar (tUSDC)", "Amount in records (tUSDC)", "Result", "Record", "Person", "Transaction"],
    ...rows.map((r) => [r.date, r.type, r.from, r.to, exactAmount(r.chain), r.record ? exactAmount(BigInt(r.record.amount)) : "", r.result, r.record?.what ?? "", r.record?.name ?? "", r.tx]),
  ]
    .map((cells) => cells.map(csvCell).join(",") + "\n")
    .join("");
