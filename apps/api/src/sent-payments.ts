/**
 * Payments whose answer never came back (a timeout, a restart mid-payment) may still have landed. The hash is
 * written down after signing and before sending, so the next attempt asks the chain about that exact transaction
 * first: it records a payment that landed, and sends again only once the old one can no longer land.
 */
import { HTTPException } from "hono/http-exception";
import { txFate, type SentTx } from "@ledgerline/core";
import type { DB } from "./db.ts";

export type PaymentTable = "expenses" | "payroll_items";
let fate: (tx: SentTx) => ReturnType<typeof txFate> = (tx) => txFate(tx);
/** Tests answer for the chain here. */
export function setTxFate(fn: typeof fate): void {
  fate = fn;
}

/** Passed to the operator's payment: notes the signed transaction before it is sent. */
export const noteSent = (db: DB, table: PaymentTable, id: string) => (tx: SentTx) => {
  db.prepare(`UPDATE ${table} SET sent_json = ? WHERE id = ?`).run(JSON.stringify(tx), id);
};

/**
 * What the last attempt at this payment came to. Returns the hash if it landed, null if it is safe to pay (never
 * sent, refused, or expired unseen). Throws 409 while it could still land, or when the chain's history can't say.
 */
export async function landedAttempt(db: DB, table: PaymentTable, id: string): Promise<string | null> {
  const row = db.prepare(`SELECT sent_json FROM ${table} WHERE id = ?`).get(id) as { sent_json: string | null } | undefined;
  if (!row?.sent_json) return null;
  const sent = JSON.parse(row.sent_json) as SentTx;
  const f = await fate(sent);
  if (f === "landed") return sent.hash;
  if (f === "waiting") throw new HTTPException(409, { message: `the last payment attempt may still go through; try again in a few minutes (tx ${sent.hash})` });
  if (f === "unknown") throw new HTTPException(409, { message: `the last payment attempt is too old to check automatically; look it up on stellar.expert before paying again (tx ${sent.hash})` });
  db.prepare(`UPDATE ${table} SET sent_json = NULL WHERE id = ? AND sent_json = ?`).run(id, row.sent_json);
  return null;
}
