/**
 * Amounts written before each was sealed to its own row (crypto.ts, encAmount) are sealed when the database is opened.
 * Until then they are refused, not trusted: an amount that doesn't say which row it belongs to could be anyone's.
 * The words about a claim that quote its amount, and what was read from a receipt, used to be stored as they are, and
 * are sealed here too (encText).
 *
 * Safe to stop half-way and to run in several instances at once: a row changes only while it still holds exactly what
 * was read, and rows already sealed are skipped.
 */
import type { DB } from "./db.ts";
import { SEALED, decrypt, encAmount, encChecks, encText, of } from "./crypto.ts";

interface Column {
  table: string;
  column: string;
  /** The rest of what `belongsTo` reads. */
  from: string;
  belongsTo: (row: any) => string;
  /** Seals what the column held before: an amount, encrypted but not sealed, unless this says otherwise. */
  seal?: (old: string, belongsTo: string) => string;
  /** Which rows still hold the old kind, where the start of the value doesn't tell. */
  old?: (column: string) => string;
}
const limit = (column: string, which: Parameters<typeof of.limit>[1]): Column => ({ table: "expense_policies", column, from: "t.workspace_id, t.category FROM expense_policies t", belongsTo: (r) => of.limit(r, which) });
const COLUMNS: Column[] = [
  { table: "employees", column: "salary_enc", from: "t.workspace_id, t.user_id, u.stellar_address FROM employees t JOIN users u ON u.id = t.user_id", belongsTo: of.salary },
  { table: "payroll_items", column: "amount_enc", from: "t.id, t.employee_id, t.recipient_address FROM payroll_items t", belongsTo: of.payslip },
  { table: "expenses", column: "amount_enc", from: "t.id, t.employee_user_id FROM expenses t", belongsTo: of.claim },
  { table: "expenses", column: "read_amount_enc", from: "t.id FROM expenses t", belongsTo: of.reading },
  { table: "expenses", column: "decision_reason", from: "t.id, t.employee_user_id FROM expenses t", belongsTo: of.why, seal: encText },
  {
    table: "expenses",
    column: "policy_json",
    from: "t.id, t.employee_user_id FROM expenses t",
    belongsTo: of.why,
    seal: (checks, belongsTo) => encChecks(JSON.parse(checks), belongsTo),
    // Only the field itself can match: a quote inside a check's words is stored as \".
    old: (column) => `${column} LIKE '%"detail":"%' AND ${column} NOT LIKE '%"detail":"${SEALED}%'`,
  },
  { table: "uploads", column: "extraction_json", from: "t.id, t.user_id FROM uploads t", belongsTo: of.upload, seal: encText },
  { table: "subscriptions", column: "amount_enc", from: "t.id FROM subscriptions t", belongsTo: of.subscription },
  limit("per_claim_max_enc", "claim"),
  limit("monthly_max_enc", "month"),
  limit("receipt_required_over_enc", "receipt"),
  limit("auto_approve_under_enc", "auto"),
];
const old = (c: Column, column = c.column) => c.old?.(column) ?? `${column} IS NOT NULL AND ${column} NOT GLOB '${SEALED}*'`;
/** Rows per statement: each one is a round trip to a hosted database, and one claim's checks take a few kilobytes. */
const CHUNK = 100;

export function sealOldAmounts(db: DB): void {
  // One question first: once everything is sealed, opening the database costs only this.
  const any = db.prepare(`SELECT ${COLUMNS.map((c) => `EXISTS (SELECT 1 FROM ${c.table} WHERE ${old(c)})`).join(" OR ")} AS n`).get() as { n: number };
  if (!any.n) return;
  let done = 0;
  for (const c of COLUMNS) {
    const rows = db.prepare(`SELECT t.rowid AS r, t.${c.column} AS o, ${c.from} WHERE ${old(c, `t.${c.column}`)}`).all() as { r: number; o: string }[];
    const sealed: { r: number; o: string; n: string }[] = [];
    for (const row of rows) {
      try {
        const at = c.belongsTo(row);
        sealed.push({ r: Number(row.r), o: row.o, n: c.seal ? c.seal(row.o, at) : encAmount(BigInt(decrypt(row.o)), at) });
      } catch {
        console.error(`[amounts] ${c.table} row ${row.r}: ${c.column} can't be read, so it stays as it was (an amount is then refused)`);
      }
    }
    const put = db.prepare(`UPDATE ${c.table} SET ${c.column} = j.value ->> 'n' FROM json_each(?) AS j WHERE ${c.table}.rowid = j.value ->> 'r' AND ${c.table}.${c.column} = j.value ->> 'o'`);
    for (let i = 0; i < sealed.length; i += CHUNK) done += Number(put.run(JSON.stringify(sealed.slice(i, i + CHUNK))).changes);
  }
  if (done) console.log(`[amounts] sealed ${done} values to their rows`);
}
