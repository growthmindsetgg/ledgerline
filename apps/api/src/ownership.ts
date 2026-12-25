/**
 * Who controls each company on Stellar, checked every hour.
 *
 * The app has no way to hand a company over, but its contracts do: whoever holds the owner's key can name another owner,
 * and an account can be given more keys that sign for it. Neither goes through this server, so it looks for itself, and
 * the owner is told once when something is no longer as it was.
 */
import { companyControl, rpcServer } from "@ledgerline/core";
import { appendAudit } from "./audit.ts";
import { now, tx, type DB } from "./db.ts";
import { membersWithRole, notify } from "./util.ts";

type Company = { id: string; token: string; policy: string; owner: string; ownership_alert: string | null };
type Control = Awaited<ReturnType<typeof companyControl>>[number];

/** What is wrong, in words. Null when the owner's wallet alone controls the company. Undefined: the network didn't say. */
export function controlProblem(owner: string, c: Control): string | null | undefined {
  if (!c.tokenAdmin.known || !c.policyAdmin.known) return undefined;
  const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
  const other = [c.tokenAdmin.admin, c.policyAdmin.admin].find((a) => a !== owner);
  if (other !== undefined) return other ? `Another wallet, ${short(other)}, now controls this company's money on Stellar.` : "Nobody controls this company's money on Stellar any more.";
  const next = c.pending[0];
  if (next) return `Control of this company's money on Stellar has been offered to another wallet, ${short(next)}.`;
  if (c.otherSigners.length) return `${c.otherSigners.length === 1 ? "Another key" : `${c.otherSigners.length} other keys`} can sign for the owner's wallet: ${c.otherSigners.slice(0, 3).map(short).join(", ")}.`;
  return null;
}

export async function ownershipTick(db: DB, server: Parameters<typeof companyControl>[0] = rpcServer()): Promise<{ changed: number }> {
  const companies = db
    .prepare("SELECT w.id, w.token_contract AS token, w.policy_contract AS policy, u.stellar_address AS owner, w.ownership_alert FROM workspaces w JOIN users u ON u.id = w.owner_user_id")
    .all() as unknown as Company[];
  const control = await companyControl(server, companies);
  let changed = 0;
  companies.forEach((w, i) => {
    const problem = controlProblem(w.owner, control[i]!);
    if (problem === undefined || problem === w.ownership_alert) return;
    tx(db, () => {
      // Only while it still says what was read: two servers looking at once tell the owner once.
      if (!db.prepare("UPDATE workspaces SET ownership_alert = ? WHERE id = ? AND ownership_alert IS ?").run(problem, w.id, w.ownership_alert).changes) return;
      changed++;
      appendAudit(db, w.id, "ledgerline", problem ? "ownership.changed" : "ownership.restored", w.id, { found: problem ?? "the owner's wallet alone controls this company again", at: now() });
      if (problem) notify(db, w.id, membersWithRole(db, w.id, "owner"), "security", `${problem} If this wasn't you, stop payroll now`, "/company");
    });
  });
  return { changed };
}
