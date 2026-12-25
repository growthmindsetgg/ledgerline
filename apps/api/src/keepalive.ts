/**
 * Pays to keep this deployment's contracts, those behind Invest, and every company's own, from being archived (see
 * core's keepalive.ts). Runs every hour, so it also deletes the setups nobody finished.
 */
import { SEALED_PAY_EARLIER_SHA256, SEALED_PAY_WASM_SHA256, codeKey, investKeys, keepAlive, sharedKeys, type KeepAliveResult } from "@ledgerline/core";
import { chainContext, withLock } from "./chain.ts";
import type { DB } from "./db.ts";
import { recordJob } from "./jobs.ts";
import { ownershipTick } from "./ownership.ts";
import { deleteOldDrafts } from "./routes/workspaces.ts";
import { sipDeploymentFor } from "./sip.ts";
import { errMsg } from "./util.ts";

/** Renewing many entries takes several runs; each stops well before the function's own time limit. */
const BUDGET_MS = 240_000;

export function contractKeys(db: DB, d: Parameters<typeof sharedKeys>[0]) {
  const rows = db.prepare("SELECT token_contract, policy_contract FROM workspaces").all() as { token_contract: string; policy_contract: string }[];
  // Sealed claims have a contract of their own, and which build it runs is not known for the oldest: renew them all.
  const sealed = db.prepare("SELECT contract FROM sealed_accounts").all() as { contract: string }[];
  const sip = sipDeploymentFor(d.underlying.contractId);
  return [
    ...sharedKeys(d, [...rows.flatMap((r) => [r.token_contract, r.policy_contract]), ...sealed.map((r) => r.contract)]),
    ...(sealed.length ? [SEALED_PAY_WASM_SHA256, ...SEALED_PAY_EARLIER_SHA256].map(codeKey) : []),
    ...(sip ? investKeys(sip) : []),
  ];
}

export async function keepAliveTick(db: DB): Promise<KeepAliveResult> {
  deleteOldDrafts(db); // first: the work on chain can fail or take minutes
  // Before the renewals too, and on its own: a network that doesn't answer must not stop either.
  await ownershipTick(db).catch((e) => console.error("[ownership]", errMsg(e)));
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
