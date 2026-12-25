/**
 * Address integrity.
 *
 *  - Wallet approval: before the workspace agent puts a member's wallet on the token allowlist, the owner
 *    approves that exact address (member_approvals). The owner's own wallet is approved by setting it up.
 *    Members already on chain before approvals existed keep working (their address is already allowlisted).
 *  - Payout pinning: an expense is paid to the address the claimant had when they submitted it
 *    (expense_payees), never to whatever the users table says at payment time. If the member has an
 *    approved wallet, the pinned address must match it, or the payment is refused. Payslips are held to the same rule.
 *
 * Every approval is an audit event carrying the address, so it is in the hash chain and the on-chain anchor.
 */
import { HTTPException } from "hono/http-exception";
import { appendAudit } from "./audit.ts";
import { now, type DB } from "./db.ts";

export function approvedAddress(db: DB, wsId: string, userId: string): string | null {
  const r = db.prepare("SELECT address FROM member_approvals WHERE workspace_id = ? AND user_id = ?").get(wsId, userId) as { address: string } | undefined;
  return r?.address ?? null;
}

/** Members on chain since before approvals existed have none to compare with; their address is already on the allowlist. */
export function checkApprovedWallet(db: DB, wsId: string, userId: string, address: string): void {
  const approved = approvedAddress(db, wsId, userId);
  if (approved && approved !== address) throw new HTTPException(409, { message: "the payout address does not match the wallet the owner approved" });
}

export function recordApproval(db: DB, wsId: string, userId: string, address: string, approvedBy: string, actor: string): void {
  db.prepare(
    `INSERT INTO member_approvals (workspace_id, user_id, address, approved_by, approved_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET address = excluded.address, approved_by = excluded.approved_by, approved_at = excluded.approved_at`,
  ).run(wsId, userId, address, approvedBy, now());
  db.prepare("UPDATE memberships SET awaiting_owner = 0 WHERE workspace_id = ? AND user_id = ?").run(wsId, userId);
  appendAudit(db, wsId, actor, "member.approved", address, { user: userId });
}

/**
 * May this member's wallet go on the allowlist? Members already on chain may re-run setup; the owner's
 * own wallet is approved on first setup; everyone else needs the owner's approval of their current address.
 */
export function allowlistGate(
  db: DB,
  wsId: string,
  member: { user_id: string; role: string; onchain_status: string },
  address: string,
  actor: string,
): { ok: true } | { ok: false; reason: string } {
  if (member.onchain_status !== "pending") return { ok: true };
  // The owner confirming an auditor lets them read the books, not hold the money.
  if (member.role === "auditor") return { ok: false, reason: "auditors don't hold funds, so there is no wallet to set up" };
  const approved = approvedAddress(db, wsId, member.user_id);
  if (member.role === "owner") {
    if (approved !== address) recordApproval(db, wsId, member.user_id, address, member.user_id, actor);
    return { ok: true };
  }
  if (!approved) return { ok: false, reason: "waiting for the owner to approve your wallet" };
  if (approved !== address) return { ok: false, reason: "your wallet changed since the owner approved it; ask the owner to approve it again" };
  return { ok: true };
}

/** Is this member's wallet cleared for setup (for the UI)? */
export function walletApproved(db: DB, wsId: string, member: { user_id: string; role: string; onchain_status: string }, address: string): boolean {
  if (member.onchain_status !== "pending" || member.role === "owner" || member.role === "auditor") return true;
  return approvedAddress(db, wsId, member.user_id) === address;
}

export function pinPayee(db: DB, expenseId: string, address: string): void {
  db.prepare("INSERT INTO expense_payees (expense_id, address, pinned_at) VALUES (?, ?, ?) ON CONFLICT (expense_id) DO NOTHING").run(expenseId, address, now());
}

/**
 * Where an expense is paid. Claims from before pinning are pinned now to the claimant's address, but only
 * if that address is already on chain for this workspace. A mismatch with the approved wallet throws.
 */
export function payeeFor(db: DB, wsId: string, expenseId: string, userId: string): string {
  let pinned = (db.prepare("SELECT address FROM expense_payees WHERE expense_id = ?").get(expenseId) as { address: string } | undefined)?.address;
  if (!pinned) {
    const u = db
      .prepare("SELECT u.stellar_address, m.onchain_status FROM users u JOIN memberships m ON m.user_id = u.id AND m.workspace_id = ? WHERE u.id = ?")
      .get(wsId, userId) as { stellar_address: string; onchain_status: string } | undefined;
    if (!u || !["allowlisted", "registered"].includes(u.onchain_status)) throw new HTTPException(409, { message: "the claimant's wallet is not set up, so there is no payout address" });
    pinPayee(db, expenseId, u.stellar_address);
    pinned = u.stellar_address;
  }
  checkApprovedWallet(db, wsId, userId, pinned);
  return pinned;
}
