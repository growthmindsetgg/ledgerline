/**
 * The owner approves a pay run on chain: one signature over every payee and hidden amount. The company's SealedPay
 * contract then pays exactly those people those amounts, each once, whatever this server does.
 *
 *   owner   POST /payroll/runs/:run/approval, check and sign `approve_payroll`, POST /payroll/runs/:run/approved
 *
 * Paying what was approved is in payroll.ts (executeRunWithOperator).
 */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { findPayslip, payPeriod, sealAmount } from "@ledgerline/core";
import { appendAudit } from "../audit.ts";
import { actorOf, requireMember, requireUser, type AppEnv } from "../auth.ts";
import { decrypt, encrypt } from "../crypto.ts";
import { now, tx, type DB } from "../db.ts";
import { payrollAccount, sealedChain, sealedPayslip } from "../sealed-service.ts";
import { background, body } from "../util.ts";
import { getWorkspace, ownerAddress } from "../workspace-service.ts";
import { checkPayslip, executeRunWithOperator, onPayroll, settleItem, type ItemRow } from "./payroll.ts";

export const payApprovalRoutes = new Hono<AppEnv>();

function runFor(db: DB, wsId: string, runId: string) {
  const run = db.prepare("SELECT * FROM payroll_runs WHERE id = ? AND workspace_id = ?").get(runId, wsId) as
    | { id: string; kind: string | null; period: string | null; created_at: string }
    | undefined;
  if (!run) throw new HTTPException(404, { message: "run not found" });
  const account = payrollAccount(db, wsId);
  if (!account) throw new HTTPException(409, { message: "this company can't approve pay on chain yet" });
  return { run, account };
}

const unpaid = (db: DB, runId: string) => db.prepare("SELECT * FROM payroll_items WHERE run_id = ? AND status IN ('pending','failed')").all(runId) as unknown as ItemRow[];

/** The same for each, ten at a time: every one asks the chain. */
async function each<T, R>(list: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < list.length; i += 10) out.push(...(await Promise.all(list.slice(i, i + 10).map(fn))));
  return out;
}

/**
 * What the owner's browser checks, and with `signing` is about to sign: until that signature has expired, nothing on
 * offer here is paid another way (chainApproval), and nothing being paid is on offer.
 */
payApprovalRoutes.post("/workspaces/:ws/payroll/runs/:run/approval", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const { run, account } = runFor(db, ws.id, c.req.param("run"));
  const owner = ownerAddress(db, ws);
  const { signing } = await body(c, z.object({ signing: z.boolean() }));
  const slips = await each(unpaid(db, run.id), async (item) => {
    if (await settleItem(db, ws.id, item, actorOf(c))) return null;
    if (!onPayroll(db, item.employee_id)) return null;
    const amount = checkPayslip(db, ws.id, item);
    const found = await findPayslip((id) => sealedChain().readClaim(ws, account.contract, id), owner, item.recipient_address, payPeriod(run));
    const fresh = sealAmount(amount);
    const slip = tx(db, () => {
      if (!db.prepare("SELECT 1 FROM payroll_items WHERE id = ? AND status IN ('pending','failed')").get(item.id)) return null; // being paid since
      const had = sealedPayslip(db, item.id);
      const elsewhere = db.prepare("SELECT 1 FROM sealed_payslips WHERE claim_id = ? AND item_id != ?").get(found.claimId, item.id);
      if (elsewhere || (found.claim && (had?.claim_id !== found.claimId || had.commitment !== found.claim.commitment)))
        throw new HTTPException(409, { message: "someone in this run already has an approved payslip for this month from another run" });
      if (had?.claim_id !== found.claimId) {
        // The first one sticks: it may be on chain already, from an attempt whose answer was lost.
        db.prepare("INSERT OR REPLACE INTO sealed_payslips (item_id, claim_id, blinding_enc, commitment, offered_at, status) VALUES (?, ?, ?, ?, ?, 'offered')").run(
          item.id,
          found.claimId,
          encrypt(fresh.blinding),
          fresh.commitment,
          signing ? now() : "",
        );
      } else if (signing) db.prepare("UPDATE sealed_payslips SET offered_at = ? WHERE item_id = ?").run(now(), item.id);
      return sealedPayslip(db, item.id)!;
    });
    if (!slip) return null;
    return { item: item.id, claimId: slip.claim_id, payee: item.recipient_address, amount: amount.toString(), blinding: decrypt(slip.blinding_enc), commitment: slip.commitment, approved: !!found.claim };
  });
  return c.json({ contract: account.contract, slips: slips.filter((s) => s !== null) });
});

/** The owner has signed: what the chain now holds as approved is paid straight away. */
payApprovalRoutes.post("/workspaces/:ws/payroll/runs/:run/approved", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const { run, account } = runFor(db, ws.id, c.req.param("run"));
  const marked = await each(unpaid(db, run.id), async (item) => {
    const slip = sealedPayslip(db, item.id);
    if (!slip) return null;
    const claim = await sealedChain().readClaim(ws, account.contract, slip.claim_id);
    if (!claim || claim.commitment !== slip.commitment || claim.payee !== item.recipient_address || (claim.status !== "approved" && claim.status !== "paid")) return null;
    const first = db.prepare("UPDATE sealed_payslips SET status = 'approved' WHERE item_id = ? AND status = 'offered'").run(item.id);
    return Number(first.changes);
  });
  const approved = marked.filter((n) => n !== null);
  if (!approved.length) throw new HTTPException(409, { message: "this pay run is not approved on chain yet" });
  if (approved.some((n) => n)) appendAudit(db, ws.id, actorOf(c), "payroll.approved", run.id, { contract: account.contract, items: approved.length });
  background(executeRunWithOperator(db, ws.id, run.id, actorOf(c), true));
  return c.json({ approved: approved.length }, 202);
});
