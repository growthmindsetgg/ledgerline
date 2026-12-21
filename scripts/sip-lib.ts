/**
 * Node-only helpers shared by sip-setup.ts and judge-sip.ts: which Ledgerline deployment a SIP
 * deployment belongs to, where its public ids and gitignored secrets live, and small invoke helpers.
 * Secrets are read from and written to gitignored folders only, and never printed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, type xdr } from "@stellar/stellar-sdk";
import { TESTNET, prepareInvoke, secretSigner, sipErrorCode, type Deployments, type SipDeployment, type SipSecrets } from "@ledgerline/core";
import { HOSTED_DIR, LOCAL_DIR, REPO_ROOT, deploymentsPath } from "@ledgerline/core/node";

export const net = TESTNET;
export type AppName = "hosted" | "canonical" | "local";

export function appNameArg(): AppName {
  const i = process.argv.indexOf("--deployment");
  const v = (i >= 0 ? process.argv[i + 1] : "hosted") as AppName;
  if (!["hosted", "canonical", "local"].includes(v)) throw new Error("--deployment must be hosted, canonical or local");
  return v;
}

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;

/** The Ledgerline deployment and its tUSDC issuer secret (the faucet key). */
export function loadApp(name: AppName): { d: Deployments; issuerSecret: string } {
  const paths = {
    hosted: [join(HOSTED_DIR, "testnet.json"), join(HOSTED_DIR, "secrets.json")],
    canonical: [deploymentsPath("testnet"), join(REPO_ROOT, ".secrets", "testnet.json")],
    local: [join(LOCAL_DIR, "testnet.json"), join(LOCAL_DIR, "secrets.json")],
  }[name];
  for (const p of paths) if (!existsSync(p)) throw new Error(`${name} deployment: ${p} is missing`);
  const d = readJson<Deployments>(paths[0]!);
  const { issuer } = readJson<{ issuer: string }>(paths[1]!);
  if (Keypair.fromSecret(issuer).publicKey() !== d.underlying.issuer) throw new Error(`${name} deployment: the issuer secret does not match its tUSDC issuer`);
  if (name === "hosted") {
    const committed = readJson<Deployments>(deploymentsPath("hosted-testnet"));
    if (committed.underlying.contractId !== d.underlying.contractId) throw new Error(".hosted/testnet.json does not match deployments/hosted-testnet.json");
  }
  return { d, issuerSecret: issuer };
}

/** Public ids: committed for the hosted deployment (the live site), else kept in .local/. */
export function sipDeploymentPath(name: AppName): string {
  return name === "hosted" ? join(REPO_ROOT, "deployments", "sip-testnet.json") : join(LOCAL_DIR, `sip-${name}.json`);
}
export const sipSecretsPath = (name: AppName) => join(LOCAL_DIR, `sip-${name}-secrets.json`);
export const sipProgressPath = (name: AppName) => join(LOCAL_DIR, `sip-${name}-progress.json`);

export function loadSip(name: AppName): { sip: SipDeployment; secrets: SipSecrets } {
  const p = sipDeploymentPath(name);
  if (!existsSync(p)) throw new Error(`no SIP deployment at ${p}: run pnpm sip:setup --deployment ${name}`);
  if (!existsSync(sipSecretsPath(name))) throw new Error(`no SIP secrets at ${sipSecretsPath(name)}`);
  return { sip: readJson<SipDeployment>(p), secrets: readJson<SipSecrets>(sipSecretsPath(name)) };
}

export function writeJson(p: string, v: unknown): void {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2) + "\n");
}

export function readJsonIf<T>(p: string): T | null {
  return existsSync(p) ? readJson<T>(p) : null;
}

/** Invoke and require success; returns the hash and return value. */
export async function invoke(contractId: string, method: string, args: xdr.ScVal[], secret: string): Promise<{ hash: string; returnValue?: xdr.ScVal }> {
  const p = await prepareInvoke(contractId, method, args, secretSigner(secret, net), net);
  const r = await p.submit();
  if (!r.ok) throw new Error(`${method} failed on chain (tx ${r.hash})`);
  return r;
}

export { sipErrorCode };

export async function retry<T>(label: string, fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      console.log(`  ${label}: ${(e as Error).message.split("\n")[0]}; retrying (${i}/${tries - 1})`);
      await new Promise((r) => setTimeout(r, 3_000 * i));
    }
  }
}

/** "2.5" -> units at `decimals`. */
export function decimalToUnits(s: string, decimals: number): bigint {
  const [w, f = ""] = s.split(".");
  return BigInt(w!) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}
