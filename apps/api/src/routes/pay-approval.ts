/**
 * The owner approves a pay run on chain: one signature over every payee and hidden amount. The company's SealedPay
 * contract then pays exactly those people those amounts, each once, whatever this server does.
 *
 *   owner   POST /payroll/runs/:run/approval, check and sign `approve_payroll`, POST /payroll/runs/:run/approved
 *           (or, if they said no in their wallet, POST /payroll/runs/:run/approval/declined)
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
import { OFFER_MS, payrollAccount, sealedChain, sealedPayslip } from "../sealed-service.ts";
import { background, body, newId } from "../util.ts";
import { getWorkspace, ownerAddress } from "../workspace-service.ts";
import { checkPayslip, executeRunWithOperator, onPayroll, paydayIsDone, settleItem, type ItemRow } from "./payroll.ts";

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
  const offer = signing ? newId("offer") : null;
  if (signing) paydayIsDone(db, run.id); // the owner sees to it now
  const slips = await each(unpaid(db, run.id), async (item) => {
    if (await settleItem(db, ws.id, item, actorOf(c))) return null;
    if (!onPayroll(db, item.employee_id)) return null;
    const amount = checkPayslip(db, ws.id, item);
    const found = await findPayslip((id) => sealedChain().readClaim(ws, account.contract, id), owner, item.recipient_address, payPeriod(run));
    const fresh = sealAmount(amount);
    const slip = tx(db, () => {
      const still = db.prepare("SELECT amount_enc FROM payroll_items WHERE id = ? AND status IN ('pending','failed')").get(item.id) as { amount_enc: string } | undefined;
      if (!still) return null; // being paid since
      if (still.amount_enc !== item.amount_enc) throw new HTTPException(409, { message: "someone's pay in this run has just changed; open it again" });
      const had = sealedPayslip(db, item.id);
      const elsewhere = db.prepare("SELECT 1 FROM sealed_payslips WHERE claim_id = ? AND item_id != ?").get(found.claimId, item.id);
      if (elsewhere || (found.claim && (had?.claim_id !== found.claimId || had.commitment !== found.claim.commitment)))
        throw new HTTPException(409, { message: "someone in this run already has an approved payslip for this month from another run" });
      if (had?.claim_id !== found.claimId) {
        // The first one sticks: it may be on chain already, from an attempt whose answer was lost.
        db.prepare("INSERT OR REPLACE INTO sealed_payslips (item_id, claim_id, blinding_enc, commitment, offered_at, offer_id, offered_before, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'offered')").run(
          item.id,
          found.claimId,
          encrypt(fresh.blinding),
          fresh.commitment,
          signing ? now() : "",
          offer,
          had?.offered_at ?? null,
        );
      } else if (signing) db.prepare("UPDATE sealed_payslips SET offered_before = offered_at, offered_at = ?, offer_id = ? WHERE item_id = ?").run(now(), offer, item.id);
      return sealedPayslip(db, item.id)!;
    });
    if (!slip) return null;
    return { item: item.id, claimId: slip.claim_id, payee: item.recipient_address, amount: amount.toString(), blinding: decrypt(slip.blinding_enc), commitment: slip.commitment, approved: !!found.claim };
  });
  return c.json({ contract: account.contract, offer, slips: slips.filter((s) => s !== null) });
});

/**
 * The owner said no in their wallet, so nothing was signed for this offer (`offer`, from the answer above). Their word isn't
 * enough to let go at once: were it wrong, a signature made before now could still land for as long as a transaction is
 * valid (3 minutes, core tx.ts). So the wait is cut to that and room for a clock that is off, never below what an earlier offer of the
 * same payslip still needs (another tab), and never made longer. Paying asks the chain for an approval first, as always.
 */
const DECLINED_MS = 5 * 60_000;
payApprovalRoutes.post("/workspaces/:ws/payroll/runs/:run/approval/declined", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const { run } = runFor(db, c.req.param("ws"), c.req.param("run"));
  const { offer } = await body(c, z.object({ offer: z.string().min(1).max(60) }));
  const as = new Date(Date.now() - OFFER_MS + DECLINED_MS).toISOString();
  db.prepare(
    `UPDATE sealed_payslips SET offered_at = MAX(?, COALESCE(offered_before, '')) WHERE offer_id = ? AND status = 'offered' AND offered_at > ?
     AND item_id IN (SELECT id FROM payroll_items WHERE run_id = ?)`,
  ).run(as, offer, as, run.id);
  const { last } = db
    .prepare("SELECT MAX(s.offered_at) AS last FROM sealed_payslips s JOIN payroll_items i ON i.id = s.item_id WHERE i.run_id = ? AND i.status != 'paid' AND s.status = 'offered'")
    .get(run.id) as { last: string | null };
  const until = last ? Date.parse(last) + OFFER_MS : 0;
  return c.json({ ok: true, heldUntil: until > Date.now() ? new Date(until).toISOString() : null });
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
  paydayIsDone(db, run.id);
  background(executeRunWithOperator(db, ws.id, run.id, actorOf(c), true));
  return c.json({ approved: approved.length }, 202);
});
