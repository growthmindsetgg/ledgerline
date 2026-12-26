/**
 * Who signs with the owner. Stellar enforces it (packages/core/src/co-sign.ts); this is the app's note of which of the
 * account's extra keys are people the owner chose, so that it can ask them, name them, and still raise the alarm about
 * any other key. The note only ever follows the network: it changes after the account itself has.
 */
import { needsOne, needsTwo, type SigningRules } from "@ledgerline/core";
import { walletApproved } from "./approvals.ts";
import type { DB } from "./db.ts";

export interface CoSigner {
  userId: string;
  name: string;
  address: string;
}

/** The addresses that sign with this company's owner. Empty: the owner signs alone. */
export function coSignersOf(db: DB, wsId: string): string[] {
  const kept = (db.prepare("SELECT cosigners FROM workspaces WHERE id = ?").get(wsId) as { cosigners: string | null } | undefined)?.cosigners;
  return kept ? (JSON.parse(kept) as string[]) : [];
}

/** Everybody the owner could choose: people in the company now, with the wallet the owner approved. */
export function eligible(db: DB, wsId: string): CoSigner[] {
  const people = db
    .prepare(
      `SELECT m.user_id, m.role, m.onchain_status, COALESCE(m.joined_name, u.display_name) AS name, u.stellar_address AS address
       FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ? AND m.status = 'active' AND m.awaiting_owner = 0 AND m.role <> 'owner' ORDER BY name`,
    )
    .all(wsId) as unknown as { user_id: string; role: string; onchain_status: string; name: string; address: string }[];
  return people.filter((p) => walletApproved(db, wsId, p, p.address)).map((p) => ({ userId: p.user_id, name: p.name, address: p.address }));
}

/** The companies this owner's wallet controls: they share one account, so they share its signing rules. */
export const companiesOf = (db: DB, ownerId: string) => db.prepare("SELECT id, name FROM workspaces WHERE owner_user_id = ?").all(ownerId) as unknown as { id: string; name: string }[];

/** What the account's rules mean here. A string says why they can't be used. */
export function chosen(db: DB, ownerId: string, rules: SigningRules): string[] | string {
  if (needsOne(rules)) return [];
  if (!needsTwo(rules)) return "The owner's account has signing settings that Ledgerline didn't make. Look at them in your wallet first.";
  const keys = rules.signers.map((s) => s.key);
  for (const w of companiesOf(db, ownerId)) {
    const known = new Set(eligible(db, w.id).map((p) => p.address));
    const stranger = keys.find((k) => !known.has(k));
    if (stranger) return `${stranger.slice(0, 4)}…${stranger.slice(-4)} can sign for the owner's wallet, but isn't an approved member of ${w.name}.`;
  }
  return keys;
}
