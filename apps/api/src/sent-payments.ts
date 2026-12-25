/**
 * Payments whose answer never came back (a timeout, a restart mid-payment) may still have landed. The hash is
 * written down after signing and before sending, so the next attempt asks the chain about that exact transaction
 * first: it records a payment that landed, and sends again only once the old one can no longer land.
 */
import { HTTPException } from "hono/http-exception";
import { txFate, type SentTx } from "@ledgerline/core";
import { z } from "zod";
import { payeeFor } from "./approvals.ts";
import type { DB } from "./db.ts";
import { getWorkspace, ownerAddress, verifyTx } from "./workspace-service.ts";

export type PaymentTable = "expenses" | "payroll_items";
/** Who signed it: the company's operator on this server, or the owner in their browser. */
type Payer = "operator" | "owner";
/** What the owner's browser reports between signing and sending. */
export const sentTx = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/), at: z.number().int().positive(), until: z.number().int().positive() });
let fate: (tx: SentTx) => ReturnType<typeof txFate> = (tx) => txFate(tx);
let verify = verifyTx;
/** Tests answer for the chain here. */
export function setTxFate(fn: typeof fate, check: typeof verifyTx = verifyTx): void {
  fate = fn;
  verify = check;
}

/**
 * Notes a signed transaction before it is sent. Refuses (and so stops the payment) while another attempt's is noted:
 * only `landedAttempt` clears one, once it can no longer land. Two tabs or a slow one can therefore never both send.
 */
export const noteSent = (db: DB, table: PaymentTable, id: string, by: Payer = "operator") => (tx: SentTx) => {
  const r = db.prepare(`UPDATE ${table} SET sent_json = ? WHERE id = ? AND sent_json IS NULL`).run(JSON.stringify({ ...tx, by }), id);
  if (r.changes === 0) throw new HTTPException(409, { message: "another payment of this is already under way. Nothing was sent." });
};

/** Who an expense or payslip pays: the address fixed when it was sent in or prepared, never the live users row. */
function payeeOf(db: DB, wsId: string, table: PaymentTable, id: string): string {
  if (table === "payroll_items") return (db.prepare("SELECT recipient_address AS a FROM payroll_items WHERE id = ?").get(id) as { a: string }).a;
  return payeeFor(db, wsId, id, (db.prepare("SELECT employee_user_id AS u FROM expenses WHERE id = ?").get(id) as { u: string }).u);
}

/** Is this transaction already recorded as paying another claim or payslip? */
const paidSomethingElse = (db: DB, wsId: string, hash: string, id: string) =>
  !!db
    .prepare(
      `SELECT id FROM expenses WHERE workspace_id = ? AND tx_hash = ? AND id != ?
       UNION ALL SELECT i.id FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE r.workspace_id = ? AND i.tx_hash = ? AND i.id != ?`,
    )
    .get(wsId, hash, id, wsId, hash, id);

/** A payment the owner's browser reports: it must be on chain, from the owner to `payee`, and not already count for something else. */
export async function checkOwnerPayment(db: DB, wsId: string, hash: string, table: PaymentTable, id: string): Promise<void> {
  const ws = getWorkspace(db, wsId);
  await verify(hash, ownerAddress(db, ws), ws.token_contract, payeeOf(db, wsId, table, id));
  if (paidSomethingElse(db, wsId, hash, id)) throw new HTTPException(409, { message: "that transaction already paid something else" });
}

/**
 * What the last attempt at this payment came to. Returns it if it landed, null if it is safe to pay (never
 * sent, refused, or expired unseen). Throws 409 while it could still land, or when the chain's history can't say.
 */
export async function landedAttempt(db: DB, wsId: string, table: PaymentTable, id: string): Promise<{ hash: string; by: Payer } | null> {
  const row = db.prepare(`SELECT sent_json FROM ${table} WHERE id = ?`).get(id) as { sent_json: string | null } | undefined;
  if (!row?.sent_json) return null;
  const { by, ...sent } = JSON.parse(row.sent_json) as SentTx & { by: Payer };
  const f = await fate(sent);
  if (f === "landed") {
    // The owner's browser reported this hash, so it is checked like any payment it reports.
    const ws = getWorkspace(db, wsId);
    if (by === "owner") await verify(sent.hash, ownerAddress(db, ws), ws.token_contract, payeeOf(db, wsId, table, id));
    // One that already paid something else says nothing about this: the note is dropped, and this stays unpaid.
    if (by !== "owner" || !paidSomethingElse(db, wsId, sent.hash, id)) return { hash: sent.hash, by };
  }
  if (f === "waiting") throw new HTTPException(409, { message: `the last payment attempt may still go through; try again in a few minutes (tx ${sent.hash})` });
  if (f === "unknown") throw new HTTPException(409, { message: `the last payment attempt is too old to check automatically; look it up on stellar.expert before paying again (tx ${sent.hash})` });
  db.prepare(`UPDATE ${table} SET sent_json = NULL WHERE id = ? AND sent_json = ?`).run(id, row.sent_json);
  return null;
}
