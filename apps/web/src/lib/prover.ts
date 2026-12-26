/**
 * Browser proving setup. bb.js is served from /bbjs (copied there by
 * scripts/copy-bbjs.mjs, with one change: its proving parameters come from our
 * own site, not from Aztec's server) and imported at runtime as native ESM,
 * because a bundled copy cannot find its own wasm worker. Requires cross-origin
 * isolation (COOP/COEP headers, set in vite.config.ts) for SharedArrayBuffer.
 */
import { proverFromArtifact, setUltraHonkBackendLoader, type CircuitProver } from "@ledgerline/core";
import register from "stellar-confidential-token-sdk/circuits/register.json";
import transfer from "stellar-confidential-token-sdk/circuits/transfer.json";
import withdraw from "stellar-confidential-token-sdk/circuits/withdraw.json";
import setSpender from "stellar-confidential-token-sdk/circuits/set_spender.json";
import spenderTransfer from "stellar-confidential-token-sdk/circuits/spender_transfer.json";

let installed = false;
export function installBrowserProver(): void {
  if (installed) return;
  installed = true;
  setUltraHonkBackendLoader(async () => {
    // A full URL, not a path: Vite tags paths with ?import and then refuses to serve /public files as modules.
    // Never build this import from text (new Function): the site's content security policy blocks that.
    const url = new URL("/bbjs/index.js", location.origin).href;
    const mod = await import(/* @vite-ignore */ url);
    return mod.UltraHonkBackend;
  });
}

const artifacts = { register, transfer, withdraw, set_spender: setSpender, spender_transfer: spenderTransfer };
export type BrowserCircuit = keyof typeof artifacts;
const cache = new Map<BrowserCircuit, CircuitProver>();

/** One prover per circuit, created lazily and reused (backend init is expensive). */
export function prover(name: BrowserCircuit): CircuitProver {
  installBrowserProver();
  let p = cache.get(name);
  if (!p) {
    p = proverFromArtifact(artifacts[name] as unknown as { bytecode: string });
    cache.set(name, p);
  }
  return p;
}

/** ProverFactory for ConfidentialWallet in the browser. */
export const browserProvers = (name: BrowserCircuit): CircuitProver => prover(name);

/** The circuit behind "Prove a payment" and its published key. Loaded only when somebody makes or checks a proof. */
export async function paymentProver(): Promise<{ prover: CircuitProver; pinnedVk: Uint8Array }> {
  installBrowserProver();
  const [artifact, vk] = await Promise.all([
    import("stellar-confidential-token-sdk/circuits/disclosure/disclose_recipient.json"),
    import("stellar-confidential-token-sdk/circuits/disclosure/disclose_recipient.vk.json"),
  ]);
  return {
    // zk: the proof must give nothing away about the keys behind it, and the published key is for that kind of proof.
    prover: proverFromArtifact(artifact.default as unknown as { bytecode: string }, { zk: true }),
    pinnedVk: Uint8Array.from(atob(vk.default.vkBase64), (c) => c.charCodeAt(0)),
  };
}
