/**
 * Amounts written before each was sealed to its own row (crypto.ts, encAmount) are sealed when the database is opened.
 * Until then they are refused, not trusted: an amount that doesn't say which row it belongs to could be anyone's.
 *
 * Safe to stop half-way and to run in several instances at once: a row changes only while it still holds exactly what
 * was read, and rows already sealed are skipped.
 */
import type { DB } from "./db.ts";
import { SEALED, decrypt, encAmount, of } from "./crypto.ts";

interface Column {
  table: string;
  column: string;
  /** The rest of what `belongsTo` reads. */
  from: string;
  belongsTo: (row: any) => string;
}
const limit = (column: string, which: Parameters<typeof of.limit>[1]): Column => ({ table: "expense_policies", column, from: "t.workspace_id, t.category FROM expense_policies t", belongsTo: (r) => of.limit(r, which) });
const COLUMNS: Column[] = [
  { table: "employees", column: "salary_enc", from: "t.workspace_id, t.user_id, u.stellar_address FROM employees t JOIN users u ON u.id = t.user_id", belongsTo: of.salary },
  { table: "payroll_items", column: "amount_enc", from: "t.id, t.employee_id, t.recipient_address FROM payroll_items t", belongsTo: of.payslip },
  { table: "expenses", column: "amount_enc", from: "t.id, t.employee_user_id FROM expenses t", belongsTo: of.claim },
  { table: "expenses", column: "read_amount_enc", from: "t.id FROM expenses t", belongsTo: of.reading },
  { table: "subscriptions", column: "amount_enc", from: "t.id FROM subscriptions t", belongsTo: of.subscription },
  limit("per_claim_max_enc", "claim"),
  limit("monthly_max_enc", "month"),
  limit("receipt_required_over_enc", "receipt"),
  limit("auto_approve_under_enc", "auto"),
];
const old = (column: string) => `${column} IS NOT NULL AND ${column} NOT GLOB '${SEALED}*'`;
/** Rows per statement: each one is a round trip to a hosted database. */
const CHUNK = 500;

export function sealOldAmounts(db: DB): void {
  // One question first: once everything is sealed, opening the database costs only this.
  const any = db.prepare(`SELECT ${COLUMNS.map((c) => `EXISTS (SELECT 1 FROM ${c.table} WHERE ${old(c.column)})`).join(" OR ")} AS n`).get() as { n: number };
  if (!any.n) return;
  let done = 0;
  for (const c of COLUMNS) {
    const rows = db.prepare(`SELECT t.rowid AS r, t.${c.column} AS o, ${c.from} WHERE ${old(`t.${c.column}`)}`).all() as { r: number; o: string }[];
    const sealed: { r: number; o: string; n: string }[] = [];
    for (const row of rows) {
      try {
        sealed.push({ r: Number(row.r), o: row.o, n: encAmount(BigInt(decrypt(row.o)), c.belongsTo(row)) });
      } catch {
        console.error(`[amounts] ${c.table} row ${row.r}: ${c.column} can't be read with this server's key, so it stays refused`);
      }
    }
    const put = db.prepare(`UPDATE ${c.table} SET ${c.column} = j.value ->> 'n' FROM json_each(?) AS j WHERE ${c.table}.rowid = j.value ->> 'r' AND ${c.table}.${c.column} = j.value ->> 'o'`);
    for (let i = 0; i < sealed.length; i += CHUNK) done += Number(put.run(JSON.stringify(sealed.slice(i, i + CHUNK))).changes);
  }
  if (done) console.log(`[amounts] sealed ${done} amounts to their rows`);
}
