/**
 * Node-only: deploy Ledgerline's shared on-chain infrastructure, and the
 * bootstrap every entry point (judge script, API) uses to find a deployment
 * it holds the admin keys for.
 *
 * Two places a deployment can live:
 * - deployments/testnet.json (committed): the maintainers' canonical deployment,
 *   cited in the README. Its admin keys (tUSDC issuer, registry manager) are
 *   NOT published, so a fresh clone cannot mint tUSDC or register auditor keys
 *   on it.
 * - .local/testnet.json + .local/secrets.json (gitignored): a deployment made
 *   on this machine. A fresh clone gets one automatically on first run (≈1 min),
 *   which never touches the committed file.
 * - Environment variables (the hosted Vercel instance): LEDGERLINE_DEPLOYMENT
 *   (the deployment JSON), LEDGERLINE_DEPLOYER_SECRET, LEDGERLINE_ISSUER_SECRET.
 *   `pnpm deploy:hosted` creates that deployment into .hosted/ (gitignored).
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Asset, Keypair, Operation, xdr } from "@stellar/stellar-sdk";
import { CIRCUIT_TYPE } from "stellar-confidential-token-sdk";
import type { Deployments } from "./deployments.ts";
import { TESTNET, friendbotFund, type NetworkConfig } from "./network.ts";
import { NetworkClient, secretSigner, submitOperations } from "./tx.ts";
import { REPO_ROOT, deploymentsPath, loadVk } from "./paths.ts";

export interface DeploySecrets {
  /** Deployer = verifier admin/manager and auditor-registry admin/manager. */
  deployer: string;
  /** tUSDC issuer (the testnet faucet). */
  issuer: string;
}

export interface LocalDeployment {
  d: Deployments;
  secrets: DeploySecrets;
  /** "canonical" = committed deployments/testnet.json; "local" = .local/; "env" = environment variables. */
  source: "canonical" | "local" | "env";
}

export const LOCAL_DIR = join(REPO_ROOT, ".local");
const CANONICAL_SECRETS = join(REPO_ROOT, ".secrets", "testnet.json");
const LOCAL_SECRETS = join(LOCAL_DIR, "secrets.json");
const LOCAL_DEPLOYMENT = join(LOCAL_DIR, "testnet.json");
export const HOSTED_DIR = join(REPO_ROOT, ".hosted");

/** The deployment named by environment variables, or null if none is set. Throws if it is set but inconsistent. */
export function envDeployment(env: NodeJS.ProcessEnv = process.env): LocalDeployment | null {
  const { LEDGERLINE_DEPLOYMENT: json, LEDGERLINE_DEPLOYER_SECRET: deployer, LEDGERLINE_ISSUER_SECRET: issuer } = env;
  if (!json && !deployer && !issuer) return null;
  if (!json || !deployer || !issuer) {
    throw new Error("set all of LEDGERLINE_DEPLOYMENT, LEDGERLINE_DEPLOYER_SECRET and LEDGERLINE_ISSUER_SECRET, or none");
  }
  const d = JSON.parse(json) as Deployments;
  const secrets = { deployer, issuer };
  if (!matches(d, secrets)) throw new Error("LEDGERLINE_ISSUER_SECRET does not match the issuer in LEDGERLINE_DEPLOYMENT");
  return { d, secrets, source: "env" };
}

function readJson<T>(p: string): T | null {
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : null;
}

function matches(d: Deployments | null, s: DeploySecrets | null): boolean {
  return !!d && !!s && d.underlying.issuer === Keypair.fromSecret(s.issuer).publicKey();
}

/** Find a deployment whose admin keys we hold, without deploying. */
export function findLocalDeployment(): LocalDeployment | null {
  const fromEnv = envDeployment();
  if (fromEnv) return fromEnv;
  const canonical = readJson<Deployments>(deploymentsPath("testnet"));
  const canonicalSecrets = readJson<DeploySecrets>(CANONICAL_SECRETS);
  if (matches(canonical, canonicalSecrets)) return { d: canonical!, secrets: canonicalSecrets!, source: "canonical" };
  const local = readJson<Deployments>(LOCAL_DEPLOYMENT);
  const localSecrets = readJson<DeploySecrets>(LOCAL_SECRETS);
  if (matches(local, localSecrets)) return { d: local!, secrets: localSecrets!, source: "local" };
  return null;
}

/** Find a deployment we can administer, or deploy a fresh one into .local/. */
export async function ensureLocalDeployment(log: (s: string) => void = console.log): Promise<LocalDeployment> {
  const found = findLocalDeployment();
  if (found) return found;
  // A serverless instance must never deploy contracts on a cold start.
  if (process.env.VERCEL) throw new Error("no deployment configured: set LEDGERLINE_DEPLOYMENT and the two admin secrets (see AGENTS.md)");
  log("No deployment with local admin keys; deploying a private copy of the shared contracts to testnet (≈1 min)…");
  return deployShared({ target: "local", log });
}

/**
 * Deploy tUSDC + SAC, the OZ confidential suite (verifier with the six pinned
 * VKs, auditor registry, factory) and AuditAnchor.
 * target "canonical" writes deployments/testnet.json + .secrets/ (maintainers only).
 */
export async function deployShared(opts: {
  target: "canonical" | "local" | "hosted";
  log?: (s: string) => void;
  net?: NetworkConfig;
}): Promise<LocalDeployment> {
  const log = opts.log ?? console.log;
  const net = opts.net ?? TESTNET;
  const secrets: DeploySecrets = { deployer: Keypair.random().secret(), issuer: Keypair.random().secret() };
  const secretsPath = { canonical: CANONICAL_SECRETS, local: LOCAL_SECRETS, hosted: join(HOSTED_DIR, "secrets.json") }[opts.target];
  const outPath = { canonical: deploymentsPath("testnet"), local: LOCAL_DEPLOYMENT, hosted: join(HOSTED_DIR, "testnet.json") }[opts.target];
  // Save keys before spending anything, so a crash mid-deploy loses no funds.
  mkdirSync(join(secretsPath, ".."), { recursive: true });
  writeFileSync(secretsPath, JSON.stringify(secrets, null, 2) + "\n");

  const deployer = Keypair.fromSecret(secrets.deployer);
  const issuer = Keypair.fromSecret(secrets.issuer);
  const deployerSigner = secretSigner(secrets.deployer, net);
  const issuerSigner = secretSigner(secrets.issuer, net);
  log(`deployer ${deployer.publicKey()}\nissuer   ${issuer.publicKey()}`);
  await Promise.all([friendbotFund(deployer.publicKey(), net), friendbotFund(issuer.publicKey(), net)]);

  const txs: { label: string; hash: string }[] = [];
  const wasmHashes: Record<string, string> = {};
  const wasmDir = join(REPO_ROOT, "contracts", "wasm");

  const asset = new Asset("tUSDC", issuer.publicKey());
  const underlying = asset.contractId(net.passphrase);
  const sac = await submitOperations(issuerSigner, [Operation.createStellarAssetContract({ asset })], net);
  txs.push({ label: "tUSDC SAC deploy", hash: sac.hash });
  log(`tUSDC SAC ${underlying}`);

  const upload = async (file: string, label: string): Promise<Buffer> => {
    const wasm = readFileSync(join(wasmDir, file));
    const r = await submitOperations(deployerSigner, [Operation.uploadContractWasm({ wasm })], net);
    const hash = Buffer.from(r.returnValue!.bytes());
    const local = createHash("sha256").update(wasm).digest("hex");
    if (hash.toString("hex") !== local) throw new Error(`${file}: on-chain hash ${hash.toString("hex")} != local ${local}`);
    wasmHashes[label] = local;
    txs.push({ label: `upload ${label}`, hash: r.hash });
    log(`uploaded ${label} ${local.slice(0, 16)}…`);
    return hash;
  };
  const create = async (wasmHash: Buffer, args: xdr.ScVal[], label: string): Promise<string> => {
    const r = await submitOperations(
      deployerSigner,
      [
        Operation.createCustomContract({
          address: new Address(deployer.publicKey()),
          wasmHash,
          constructorArgs: args,
          salt: randomBytes(32),
        }),
      ],
      net,
    );
    const id = Address.fromScVal(r.returnValue!).toString();
    txs.push({ label: `create ${label}`, hash: r.hash });
    log(`created ${label} ${id}`);
    return id;
  };
  const addr = (a: string) => new Address(a).toScVal();
  const D = deployer.publicKey();

  const verifierHash = await upload("confidential_verifier_example.wasm", "verifier");
  const auditorHash = await upload("confidential_auditor_example.wasm", "auditor");
  const factoryHash = await upload("confidential_factory_example.wasm", "factory");
  const tokenHash = await upload("confidential_compliant_token_example.wasm", "compliant_token");
  const allowlistHash = await upload("confidential_allowlist_policy_example.wasm", "allowlist_policy");
  const anchorHash = await upload("audit_anchor.wasm", "audit_anchor");

  const verifier = await create(verifierHash, [addr(D), addr(D)], "verifier");
  const auditorRegistry = await create(auditorHash, [addr(D), addr(D)], "auditor registry");
  const factory = await create(factoryHash, [xdr.ScVal.scvBytes(tokenHash), xdr.ScVal.scvBytes(allowlistHash)], "factory");
  const auditAnchor = await create(anchorHash, [], "audit anchor");

  const client = new NetworkClient({
    rpcUrl: net.rpcUrl,
    networkPassphrase: net.passphrase,
    contracts: { token: "", verifier, auditor: auditorRegistry },
  });
  const circuits: [string, number][] = [
    ["register", CIRCUIT_TYPE.Register],
    ["withdraw", CIRCUIT_TYPE.Withdraw],
    ["transfer", CIRCUIT_TYPE.Transfer],
    ["spender_transfer", CIRCUIT_TYPE.SpenderTransfer],
    ["set_spender", CIRCUIT_TYPE.SetSpender],
    ["clawback", CIRCUIT_TYPE.Clawback],
  ];
  for (const [name, type] of circuits) {
    const r = await client.invoke(
      verifier,
      "register_verification_key",
      [xdr.ScVal.scvU32(type), xdr.ScVal.scvBytes(loadVk(name)), addr(D)],
      deployerSigner,
    );
    txs.push({ label: `register VK ${name}`, hash: r.hash });
    log(`registered VK ${name}`);
  }

  const d: Deployments = {
    network: "testnet",
    deployedAt: new Date().toISOString(),
    ozStellarContracts: "v0.8.0 (ddc327e)",
    underlying: { asset: `tUSDC:${issuer.publicKey()}`, contractId: underlying, issuer: issuer.publicKey() },
    verifier,
    auditorRegistry,
    factory,
    auditAnchor,
    wasmHashes,
    txs,
  };
  mkdirSync(join(outPath, ".."), { recursive: true });
  writeFileSync(outPath, JSON.stringify(d, null, 2) + "\n");
  log(`wrote ${outPath}`);
  return { d, secrets, source: opts.target === "hosted" ? "env" : opts.target };
}
