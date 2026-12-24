/**
 * The API's chain context: the deployment it administers, its admin signers,
 * Node provers, and a per-account lock so two confidential operations from
 * the same account never race on the same spendable balance.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HTTPException } from "hono/http-exception";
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

/** The SDK finds circuits relative to its own files; once bundled for Vercel they ship in LEDGERLINE_CIRCUITS_DIR instead. */
function readCircuit(name: CircuitName): ReturnType<typeof loadCircuit> {
  const dir = process.env.LEDGERLINE_CIRCUITS_DIR;
  return dir ? JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) : loadCircuit(name);
}

const proverCache = new Map<CircuitName, CircuitProver>();
export const nodeProvers: ProverFactory = (name) => {
  let p = proverCache.get(name);
  if (!p) proverCache.set(name, (p = new CircuitProver(readCircuit(name))));
  return p;
};

/**
 * Cross-instance leases (see db.ts leaseStore). Unset in the single long-running
 * Node server, where the in-process queue below is enough; set on Vercel, where
 * several function instances can act for the same account at once.
 */
export interface LeaseStore {
  acquire(key: string, holder: string, ttlMs: number): boolean;
  release(key: string, holder: string): void;
}
let leases: LeaseStore | null = null;
export function useLeases(store: LeaseStore | null): void {
  leases = store;
}

const LEASE_TTL_MS = 15 * 60_000; // longer than any function may run (800 s)
const LEASE_WAIT_MS = 120_000;

async function underLease<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (!leases) return fn();
  const holder = randomUUID();
  const deadline = Date.now() + LEASE_WAIT_MS;
  while (!leases.acquire(key, holder, LEASE_TTL_MS)) {
    if (Date.now() > deadline) throw new HTTPException(503, { message: "this account is busy with another payment; try again in a minute" });
    await new Promise((r) => setTimeout(r, 400));
  }
  try {
    return await fn();
  } finally {
    leases.release(key, holder);
  }
}

const locks = new Map<string, Promise<unknown>>();
/** Serialize async work per key (a Stellar account): sequence numbers and confidential state both need it. */
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(() => underLease(key, fn));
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
