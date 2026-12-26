/**
 * Who controls each company on Stellar, checked every hour.
 *
 * The app has no way to hand a company over, but its contracts do: whoever holds the owner's key can name another owner,
 * and an account can be given more keys that sign for it. Neither goes through this server, so it looks for itself, and
 * the owner is told once when something is no longer as it was.
 */
import { companyControl, needsOne, needsTwo, rpcServer } from "@ledgerline/core";
import { appendAudit } from "./audit.ts";
import { coSignersOf } from "./co-sign.ts";
import { now, tx, type DB } from "./db.ts";
import { membersWithRole, notify } from "./util.ts";

type Company = { id: string; token: string; policy: string; owner: string; ownership_alert: string | null };
type Control = Awaited<ReturnType<typeof companyControl>>[number];

/** What is wrong, in words. Null when only the owner's wallet, with the co-signers the owner chose, controls the company. Undefined: the network didn't say. */
export function controlProblem(owner: string, c: Control, chosen: string[] = []): string | null | undefined {
  if (!c.tokenAdmin.known || !c.policyAdmin.known) return undefined;
  const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
  const other = [c.tokenAdmin.admin, c.policyAdmin.admin].find((a) => a !== owner);
  if (other !== undefined) return other ? `Another wallet, ${short(other)}, now controls this company's money on Stellar.` : "Nobody controls this company's money on Stellar any more.";
  const next = c.pending[0];
  if (next) return `Control of this company's money on Stellar has been offered to another wallet, ${short(next)}.`;
  const others = c.otherSigners.filter((a) => !chosen.includes(a));
  if (others.length) return `${others.length === 1 ? "Another key" : `${others.length} other keys`} can sign for the owner's wallet: ${others.slice(0, 3).map(short).join(", ")}.`;
  if (chosen.length && c.signing && !needsTwo(c.signing) && !needsOne(c.signing)) return "The owner's wallet no longer needs two signatures for everything.";
  return null;
}

export async function ownershipTick(db: DB, server: Parameters<typeof companyControl>[0] = rpcServer()): Promise<{ changed: number }> {
  const companies = db
    .prepare("SELECT w.id, w.token_contract AS token, w.policy_contract AS policy, u.stellar_address AS owner, w.ownership_alert FROM workspaces w JOIN users u ON u.id = w.owner_user_id")
    .all() as unknown as Company[];
  const control = await companyControl(server, companies);
  let changed = 0;
  companies.forEach((w, i) => {
    const chosen = coSignersOf(db, w.id);
    const problem = controlProblem(w.owner, control[i]!, chosen);
    const rules = control[i]!.signing;
    // Two people took two-person signing off, or one of the co-signers, without this app: its note follows.
    if (problem === null && rules && chosen.some((a) => !rules.signers.some((s) => s.key === a))) {
      const left = chosen.filter((a) => rules.signers.some((s) => s.key === a));
      tx(db, () => {
        if (!db.prepare("UPDATE workspaces SET cosigners = ? WHERE id = ? AND cosigners = ?").run(left.length ? JSON.stringify(left) : null, w.id, JSON.stringify(chosen)).changes) return;
        appendAudit(db, w.id, "ledgerline", left.length ? "co-sign.on" : "co-sign.off", w.id, { signers: left });
        notify(db, w.id, membersWithRole(db, w.id, "owner"), "security", left.length ? "One of your co-signers was removed on Stellar" : "Two-person signing was turned off on Stellar. If this wasn't you, stop payroll now", "/company");
      });
    }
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
