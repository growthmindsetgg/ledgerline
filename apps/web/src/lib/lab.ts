/**
 * In-browser self-test: the judge scenario with every proof made in this tab
 * (bb.js WASM). The only server calls are the tUSDC faucet and auditor-key
 * registration, which need admin keys. Used by the owner's Admin page (/admin).
 */
import { Keypair } from "@stellar/stellar-sdk";
import {
  ConfidentialWallet,
  TESTNET,
  allowMember,
  auditWorkspace,
  createWorkspaceToken,
  formatAmount,
  friendbotFund,
  generateAuditorKey,
  parseAmount,
  secretSigner,
  type Deployments,
  type WorkspaceContracts,
} from "@ledgerline/core";
import { browserProvers } from "./prover";
import { api } from "./api";

export type LabLog = (line: string, tx?: string | null) => void;

export async function runLab(log: LabLog): Promise<void> {
  const t0 = performance.now();
  const step = async <T,>(label: string, fn: () => Promise<T>, txOf?: (r: T) => string | null | undefined): Promise<T> => {
    const t = performance.now();
    const r = await fn();
    log(`${label} (${((performance.now() - t) / 1000).toFixed(1)}s)`, txOf ? txOf(r) ?? null : null);
    return r;
  };

  log(`crossOriginIsolated=${String(globalThis.crossOriginIsolated)}`);
  const { deployments: d } = await api<{ deployments: Deployments }>("/api/chain/config");
  const owner = Keypair.random();
  const ana = Keypair.random();
  await step("fund owner + Ana with Friendbot", () =>
    Promise.all([friendbotFund(owner.publicKey(), TESTNET), friendbotFund(ana.publicKey(), TESTNET)]),
  );

  const auditor = generateAuditorKey();
  const { auditorId } = await step(
    "register workspace auditor key (server: registry manager)",
    () =>
      api<{ auditorId: number; tx: string }>("/api/chain/auditor-keys", {
        method: "POST",
        body: { publicKeyHex: toHex(auditor.publicKey) },
      }),
    (r) => r.tx,
  );
  const ownerSigner = secretSigner(owner.secret(), TESTNET);
  const created = await step("owner creates workspace token via factory (signed in browser)", () =>
    createWorkspaceToken(d, ownerSigner, auditorId, TESTNET),
  );
  const ws: WorkspaceContracts = { token: created.token, policy: created.policy, auditorId };
  log(`token ${ws.token}`);

  const mk = (kp: Keypair) =>
    new ConfidentialWallet({ secret: kp.secret(), workspace: ws, deployments: d, provers: browserProvers, fromLedger: created.fromLedger });
  const W = { owner: mk(owner), ana: mk(ana) };
  for (const [name, w] of Object.entries(W)) {
    await step(`${name}: trustline`, () => w.ensureTrustline(), (h) => h);
    await step(`${name}: allowlisted`, () => allowMember(d, ws, ownerSigner, w.address, TESTNET), (h) => h);
    await step(`${name}: register (register proof in browser)`, () => w.register(), (h) => h);
  }
  await step("faucet 1,000 tUSDC to owner", () =>
    api<{ tx: string }>("/api/chain/faucet", { method: "POST", body: { address: owner.publicKey(), amount: "1000" } }),
    (r) => r.tx,
  );
  await step("owner deposits 1,000", () => W.owner.deposit(parseAmount("1000")), (r) => r.depositTx);
  await step("owner pays Ana 120 (transfer proof in browser)", () => W.owner.pay(ana.publicKey(), parseAmount("120")), (h) => h);
  await step("Ana merges", () => W.ana.merge(), (h) => h);
  await step("Ana withdraws 20 (withdraw proof in browser)", () => W.ana.withdraw(parseAmount("20")), (h) => h);
  for (const [name, w] of Object.entries(W)) {
    const b = await w.balances();
    log(`${name}: confidential ${formatAmount(b.spendable + b.receiving)}, public ${formatAmount(b.publicBalance ?? 0n)} tUSDC`);
  }
  const audited = await step("auditor decrypts history (event sync from RPC)", () =>
    auditWorkspace(d, ws.token, auditor.secret, created.fromLedger, TESTNET),
  );
  for (const e of audited) log(`  ${e.type}: ${e.from.slice(0, 5)}→${e.to.slice(0, 5)} ${formatAmount(e.amount)}`);
  log(`done in ${((performance.now() - t0) / 1000).toFixed(0)}s`);
}

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
