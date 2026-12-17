/**
 * The API's chain context: the deployment it administers, its admin signers,
 * Node provers, and a per-account lock so two confidential operations from
 * the same account never race on the same spendable balance.
 */
import { CircuitProver, TESTNET, secretSigner, type CircuitName, type ProverFactory, type Signer } from "@ledgerline/core";
import { ensureLocalDeployment, loadCircuit, type LocalDeployment } from "@ledgerline/core/node";

export interface ChainContext extends LocalDeployment {
  /** Verifier/auditor-registry manager: registers workspace auditor keys. */
  registryManager: Signer;
  /** tUSDC issuer: the testnet faucet. */
  faucet: Signer;
  provers: ProverFactory;
}

let ctx: Promise<ChainContext> | null = null;

export function chainContext(): Promise<ChainContext> {
  ctx ??= (async () => {
    const dep = await ensureLocalDeployment((s) => console.log(`[deploy] ${s}`));
    console.log(`[chain] using ${dep.source} deployment; verifier ${dep.d.verifier}`);
    return {
      ...dep,
      registryManager: secretSigner(dep.secrets.deployer, TESTNET),
      faucet: secretSigner(dep.secrets.issuer, TESTNET),
      provers: nodeProvers,
    };
  })();
  return ctx;
}

const proverCache = new Map<CircuitName, CircuitProver>();
export const nodeProvers: ProverFactory = (name) => {
  let p = proverCache.get(name);
  if (!p) proverCache.set(name, (p = new CircuitProver(loadCircuit(name))));
  return p;
};

const locks = new Map<string, Promise<unknown>>();
/** Serialize async work per key (a Stellar account): sequence numbers and confidential state both need it. */
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn);
  // The stored tail never rejects: a failed task must not leave an unhandled rejection behind
  // (that would crash the process) or block the next task in the queue.
  const tail = next.then(
    () => {},
    () => {},
  );
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return next;
}
