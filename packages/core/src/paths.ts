/** Node-only filesystem locations (kept separate so node.ts and deploy.ts can share them without a cycle). */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Deployments } from "./deployments.ts";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export function deploymentsPath(network = "testnet"): string {
  return join(REPO_ROOT, "deployments", `${network}.json`);
}

export function loadDeployments(network = "testnet"): Deployments {
  const p = deploymentsPath(network);
  if (!existsSync(p)) throw new Error(`no deployments at ${p}`);
  return JSON.parse(readFileSync(p, "utf8")) as Deployments;
}

/** Read a verification key shipped with the SDK (the exact bytes the verifier must hold). */
export function loadVk(name: string): Buffer {
  const sdkRoot = dirname(dirname(fileURLToPath(import.meta.resolve("stellar-confidential-token-sdk"))));
  return readFileSync(join(sdkRoot, "circuits", "vks", `${name}.vk.bin`));
}
