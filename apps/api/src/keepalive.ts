/** Pays to keep this deployment's contracts, those behind Invest, and every company's own two, from being archived (see core's keepalive.ts). */
import { investKeys, keepAlive, sharedKeys, type KeepAliveResult } from "@ledgerline/core";
import { chainContext, withLock } from "./chain.ts";
import type { DB } from "./db.ts";
import { recordJob } from "./jobs.ts";
import { sipDeploymentFor } from "./sip.ts";

/** Renewing many entries takes several runs; each stops well before the function's own time limit. */
const BUDGET_MS = 240_000;

export function contractKeys(db: DB, d: Parameters<typeof sharedKeys>[0]) {
  const rows = db.prepare("SELECT token_contract, policy_contract FROM workspaces").all() as { token_contract: string; policy_contract: string }[];
  const sip = sipDeploymentFor(d.underlying.contractId);
  return [...sharedKeys(d, rows.flatMap((r) => [r.token_contract, r.policy_contract])), ...(sip ? investKeys(sip) : [])];
}

export async function keepAliveTick(db: DB): Promise<KeepAliveResult> {
  const { d, registryManager } = await chainContext();
  const r = await keepAlive(registryManager, contractKeys(db, d), {
    budgetMs: BUDGET_MS,
    // One entry at a time, so a new company waiting to register its auditor key is not held up by the rest.
    turn: (work) => withLock(registryManager.publicKey, work),
  });
  if (r.restored.length || r.extended.length) console.log(`[keepalive] restored ${r.restored.length}, extended ${r.extended.length}, ${r.left} left`);
  for (const e of r.errors) console.error("[keepalive]", e);
  return r;
}

/** Background job for the long-running Node server. */
export function startKeepAliveJob(db: DB, everyMs = 60 * 60_000): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await recordJob(db, "keepalive", () => keepAliveTick(db), (r) => r.errors.length);
    } catch (e) {
      console.error("[keepalive]", (e as Error).message);
    } finally {
      busy = false;
    }
  };
  void tick();
  const h = setInterval(tick, everyMs);
  return () => clearInterval(h);
}
