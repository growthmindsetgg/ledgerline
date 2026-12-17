/**
 * Shape of deployments/testnet.json, written by scripts/deploy-testnet.ts.
 * Shared infrastructure only: each workspace deploys its own token + allowlist
 * through the factory when it is created.
 */
export interface Deployments {
  network: "testnet";
  deployedAt: string;
  ozStellarContracts: string; // git tag/commit the wasms were built from
  /** Underlying SEP-41 token the confidential tokens wrap (a SAC). */
  underlying: { asset: string; contractId: string; issuer?: string };
  verifier: string;
  auditorRegistry: string;
  factory: string;
  auditAnchor: string;
  /** Wasm hashes, so redeploys can be checked against the source. */
  wasmHashes: Record<string, string>;
  /** Deploy transactions, for the README verification table. */
  txs: { label: string; hash: string }[];
}
