/**
 * Sealed claims: an expense a person must approve goes through the workspace's
 * SealedPay contract, so the server cannot pay it without that approval.
 *
 *   owner     POST /sealed, sign register + approvers + allowance, POST /sealed/ready
 *   employee  POST /expenses/:id/seal, sign `request`, POST /expenses/:id/filed
 *   approver  GET  /expenses/:id/sealed, check and sign `approve`, POST /expenses/:id/approve
 *
 * Claims the policy auto-approves stay with the expense operator and its own
 * (smaller) allowance.
 */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { opensTo, sealWith } from "@ledgerline/core";
import { appendAudit } from "../audit.ts";
import { payeeFor } from "../approvals.ts";
import { actorOf, memberName, requireMember, requireUser, type AppEnv } from "../auth.ts";
import { needsOwner, ownerOnlyText, tellApprovers } from "../claim-review.ts";
import { decAmount, decrypt, encrypt, of } from "../crypto.ts";
import type { DB } from "../db.ts";
import { createSealedAccount, sealedAccount, sealedChain, sealedClaim, verifySealedAccount } from "../sealed-service.ts";
import { body, errMsg } from "../util.ts";
import { getWorkspace, ownerAddress } from "../workspace-service.ts";
import { loadExpense, refuseClosed, refuseForeignSealed, waiting } from "./expenses.ts";

export const sealedRoutes = new Hono<AppEnv>();

// ----- turning it on ----------------------------------------------------------

sealedRoutes.post("/workspaces/:ws/sealed", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  if (ws.operators_status !== "ready") throw new HTTPException(409, { message: "the operators are still being set up; try again in a minute" });
  return c.json(await createSealedAccount(db, ws, ownerAddress(db, ws)));
});

sealedRoutes.post("/workspaces/:ws/sealed/ready", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const account = sealedAccount(db, ws.id);
  if (!account) throw new HTTPException(404, { message: "set up sealed claims first" });
  try {
    await verifySealedAccount(ws, account, ownerAddress(db, ws));
  } catch (e) {
    throw new HTTPException(409, { message: errMsg(e) });
  }
  if (account.status !== "ready") {
    db.prepare("UPDATE sealed_accounts SET status = 'ready' WHERE workspace_id = ?").run(ws.id);
    appendAudit(db, ws.id, actorOf(c), "sealed.enabled", account.contract, {});
  }
  return c.json({ ok: true });
});

/**
 * The approver list the owner may sign. Only active owners and managers whose current wallet is the one the
 * owner approved (member_approvals) are offered as approvers. Every other address a member has had here is
 * listed with `approver: false`, so the owner's browser can take it off the contract's list. The browser
 * re-checks each row against the team list and shows the owner every full address before anything is signed.
 */
export interface ApproverOffer {
  user_id: string;
  display_name: string;
  role: string;
  status: string;
  address: string;
  approver: boolean;
}

export function approverOffers(db: DB, wsId: string): ApproverOffer[] {
  const ws = getWorkspace(db, wsId);
  const rows = db
    .prepare(
      `SELECT u.id AS user_id, COALESCE(m.joined_name, u.display_name) AS display_name, u.stellar_address, m.role, m.status, a.address AS approved_address
       FROM memberships m JOIN users u ON u.id = m.user_id LEFT JOIN member_approvals a ON a.workspace_id = m.workspace_id AND a.user_id = m.user_id
       WHERE m.workspace_id = ? ORDER BY m.created_at`,
    )
    .all(wsId) as { user_id: string; display_name: string; stellar_address: string; role: string; status: string; approved_address: string | null }[];
  const out: ApproverOffer[] = [];
  for (const r of rows) {
    const base = { user_id: r.user_id, display_name: r.display_name, role: r.role, status: r.status };
    const reviewer = r.status === "active" && (r.role === "owner" || r.role === "manager");
    // The owner's own wallet counts as approved by setting it up; workspaces from before approvals have no row for it.
    const approved = r.approved_address === r.stellar_address || (r.role === "owner" && r.user_id === ws.owner_user_id && r.approved_address === null);
    out.push({ ...base, address: r.stellar_address, approver: reviewer && approved });
    if (r.approved_address && r.approved_address !== r.stellar_address) out.push({ ...base, address: r.approved_address, approver: false });
  }
  return out;
}

sealedRoutes.get("/workspaces/:ws/sealed/approvers", requireUser, requireMember("owner"), (c) => {
  return c.json(approverOffers(c.get("db"), c.req.param("ws")));
});

// ----- one claim ----------------------------------------------------------------

function sealedExpense(db: DB, wsId: string, id: string) {
  const e = loadExpense(db, wsId, id);
  const s = sealedClaim(db, id);
  const account = sealedAccount(db, wsId);
  if (!s || !account) throw new HTTPException(404, { message: "this is not a sealed claim" });
  return { e, s, account, payee: payeeFor(db, wsId, id, e.employee_user_id) };
}

/** The claimant sends the blinding factor before signing, so the claim can always be opened once it is on chain. */
sealedRoutes.post("/workspaces/:ws/expenses/:id/seal", requireUser, requireMember("owner", "manager", "employee"), async (c) => {
  const db = c.get("db");
  const { e, s, account, payee } = sealedExpense(db, c.req.param("ws"), c.req.param("id"));
  if (e.employee_user_id !== c.get("user").id) throw new HTTPException(403, { message: "only the claimant can sign this claim" });
  if (e.status !== "flagged") throw new HTTPException(409, { message: `expense is ${e.status}` });
  if (payee !== c.get("user").stellar_address) throw new HTTPException(409, { message: "your wallet changed since you submitted this claim; submit it again" });
  const b = await body(c, z.object({ blinding: z.string().regex(/^[0-9a-f]{64}$/) }));
  const amount = decAmount(e.amount_enc, of.claim(e));
  let commitment: string;
  try {
    commitment = sealWith(amount, b.blinding);
  } catch {
    throw new HTTPException(400, { message: "invalid blinding factor" });
  }
  // The first one sticks: it may already be on chain from an attempt whose answer was lost.
  db.prepare("UPDATE sealed_claims SET blinding_enc = ?, commitment = ? WHERE expense_id = ? AND commitment IS NULL").run(encrypt(b.blinding), commitment, e.id);
  const now = sealedClaim(db, e.id)!;
  return c.json({ contract: account.contract, claimId: s.claim_id, blinding: decrypt(now.blinding_enc!), commitment: now.commitment });
});

sealedRoutes.post("/workspaces/:ws/expenses/:id/filed", requireUser, requireMember("owner", "manager", "employee"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const { e, s, account, payee } = sealedExpense(db, ws.id, c.req.param("id"));
  if (e.employee_user_id !== c.get("user").id) throw new HTTPException(403, { message: "only the claimant can sign this claim" });
  const { tx } = await body(c, z.object({ tx: z.string().regex(/^[0-9a-f]{64}$/).nullable() }));
  const onChain = await sealedChain().readClaim(ws, account.contract, s.claim_id);
  if (!onChain) throw new HTTPException(409, { message: "the claim is not on chain yet" });
  if (onChain.payee !== payee || onChain.commitment !== s.commitment) throw new HTTPException(409, { message: "the claim on chain does not match this one" });
  const first = db.prepare("UPDATE sealed_claims SET status = 'filed', filed_tx = ? WHERE expense_id = ? AND status = 'offered'").run(tx, e.id);
  if (Number(first.changes)) {
    appendAudit(db, ws.id, actorOf(c), "expense.sealed", e.id, { claimId: s.claim_id, contract: account.contract, tx });
    // Taken back while it was being signed: nobody has to look at it.
    if (e.status === "flagged") tellApprovers(db, ws.id, waiting(e), memberName(c), e.asked_at ? "asked" : "submitted");
  }
  return c.json({ ok: true });
});

/** What an approver's browser needs to open the claim itself. Refused, before they sign, for a claim that could never be paid. */
sealedRoutes.get("/workspaces/:ws/expenses/:id/sealed", requireUser, requireMember("owner", "manager"), async (c) => {
  const db = c.get("db");
  const { e, s, account, payee } = sealedExpense(db, c.req.param("ws"), c.req.param("id"));
  if (e.employee_user_id === c.get("user").id) throw new HTTPException(403, { message: "you cannot approve your own expense" });
  if (s.status !== "filed") throw new HTTPException(409, { message: "the employee has not signed this claim yet" });
  if (e.withdrawn_at && c.req.query("for") === "approve") throw new HTTPException(409, { message: "this claim was withdrawn by the person who sent it" });
  if (e.status === "flagged" && c.req.query("for") === "approve") {
    if (c.get("member").role !== "owner" && needsOwner(db, c.req.param("ws"), waiting(e))) throw new HTTPException(403, { message: ownerOnlyText(db, c.req.param("ws")) });
    refuseForeignSealed(e);
    refuseClosed(db, c.req.param("ws"), e);
  }
  return c.json({ contract: account.contract, claimId: s.claim_id, payee, blinding: decrypt(s.blinding_enc!) });
});

/** Refuses unless the chain holds this very claim, approved by a person's key. */
export async function requireChainApproval(db: DB, wsId: string, expenseId: string): Promise<void> {
  const s = sealedClaim(db, expenseId);
  if (!s) return;
  const { account, payee, e } = sealedExpense(db, wsId, expenseId);
  const onChain = await sealedChain().readClaim(getWorkspace(db, wsId), account.contract, s.claim_id);
  const matches = onChain && onChain.payee === payee && opensTo(onChain.commitment, decAmount(e.amount_enc, of.claim(e)), decrypt(s.blinding_enc!));
  if (!matches || onChain.status !== "approved") throw new HTTPException(409, { message: "this claim needs your signature on chain before it can be paid" });
}

/** A claim approved on chain stays payable, so rejecting it here first needs the approval withdrawn there. */
export async function requireNoChainApproval(db: DB, wsId: string, expenseId: string): Promise<void> {
  const s = sealedClaim(db, expenseId);
  if (!s || s.status !== "filed") return;
  const onChain = await sealedChain().readClaim(getWorkspace(db, wsId), sealedAccount(db, wsId)!.contract, s.claim_id);
  if (onChain?.status === "paid") throw new HTTPException(409, { message: "this claim was already paid on chain" });
  if (onChain?.status === "approved") throw new HTTPException(409, { message: "withdraw the approval on chain first" });
}
