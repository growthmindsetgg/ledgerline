/**
 * In-browser self-test: the judge scenario with every proof made in this tab
 * (bb.js WASM). The only server calls are the tUSDC faucet and auditor-key
 * registration, which need admin keys and no session. Used by the public
 * "Watch it run" on /proof and by the owner's Admin page (components/live-test.tsx).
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
import type { LabEvent, LabStepId } from "./lab-steps";

export type { LabEvent, LabStepId } from "./lab-steps";

/** Thrown with the step that failed, so the page can say which one. */
export class LabError extends Error {
  constructor(
    readonly step: LabStepId,
    readonly reason: unknown,
  ) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

export async function runLab(emit: (e: LabEvent) => void): Promise<void> {
  const step = async <T,>(id: LabStepId, fn: (tx: (label: string, hash: string | null | undefined) => void) => Promise<T>, detail?: (r: T) => string): Promise<T> => {
    emit({ kind: "start", step: id });
    try {
      const r = await fn((label, hash) => {
        if (hash) emit({ kind: "tx", step: id, label, tx: hash });
      });
      emit({ kind: "done", step: id, detail: detail?.(r) });
      return r;
    } catch (e) {
      throw new LabError(id, e);
    }
  };

  if (!globalThis.crossOriginIsolated) {
    throw new LabError("accounts", new Error("This tab can't make proofs because it isn't cross-origin isolated. Reload the page; if that doesn't help, use a recent Chrome, Edge, Firefox or Safari."));
  }
  const { deployments: d } = await api<{ deployments: Deployments }>("/api/chain/config");
  const owner = Keypair.random();
  const ana = Keypair.random();
  await step("accounts", () => Promise.all([friendbotFund(owner.publicKey(), TESTNET), friendbotFund(ana.publicKey(), TESTNET)]));

  const auditor = generateAuditorKey();
  const { auditorId } = await step(
    "auditor",
    async (tx) => {
      const r = await api<{ auditorId: number; tx: string }>("/api/chain/auditor-keys", { method: "POST", body: { publicKeyHex: toHex(auditor.publicKey) } });
      tx("Auditor key", r.tx);
      return r;
    },
    (r) => `auditor #${r.auditorId}`,
  );
  const ownerSigner = secretSigner(owner.secret(), TESTNET);
  const created = await step(
    "company",
    () => createWorkspaceToken(d, ownerSigner, auditorId, TESTNET),
    (r) => `token ${r.token.slice(0, 4)}…${r.token.slice(-4)}`,
  );
  const ws: WorkspaceContracts = { token: created.token, policy: created.policy, auditorId };

  const mk = (kp: Keypair) =>
    new ConfidentialWallet({ secret: kp.secret(), workspace: ws, deployments: d, provers: browserProvers, fromLedger: created.fromLedger });
  const W = { owner: mk(owner), ana: mk(ana) };
  for (const [id, w] of [["owner-setup", W.owner], ["ana-setup", W.ana]] as const) {
    await step(id, async (tx) => {
      tx("Trustline", await w.ensureTrustline());
      tx("Allowlist", await allowMember(d, ws, ownerSigner, w.address, TESTNET));
      tx("Registration", await w.register());
    });
  }
  await step("faucet", async (tx) => {
    const r = await api<{ tx: string }>("/api/chain/faucet", { method: "POST", body: { address: owner.publicKey(), amount: "1000" } });
    tx("Faucet", r.tx);
    // Horizon trails the ledger by a few seconds; the deposit reads the public balance from it.
    for (let i = 0; i < 10 && ((await W.owner.publicBalance()) ?? 0n) < parseAmount("1000"); i++) await new Promise((res) => setTimeout(res, 1500));
  });
  await step("deposit", async (tx) => {
    const r = await W.owner.deposit(parseAmount("1000"));
    tx("Deposit", r.depositTx);
    tx("Merge", r.mergeTx);
  });
  await step("pay", async (tx) => tx("Private payment", await W.owner.pay(ana.publicKey(), parseAmount("120"))));
  await step("withdraw", async (tx) => {
    tx("Merge", await W.ana.merge());
    tx("Withdrawal", await W.ana.withdraw(parseAmount("20")));
  });
  const audited = await step(
    "audit",
    () => auditWorkspace(d, ws.token, auditor.secret, created.fromLedger, TESTNET),
    (r) => `${r.length} records decrypted`,
  );
  const lines: string[] = [];
  for (const [name, w] of [["Owner", W.owner], ["Ana", W.ana]] as const) {
    const b = await w.balances();
    lines.push(`${name}: ${formatAmount(b.spendable + b.receiving)} tUSDC private, ${formatAmount(b.publicBalance ?? 0n)} public`);
  }
  const who = (a: string) => (a === owner.publicKey() ? "owner" : a === ana.publicKey() ? "Ana" : `${a.slice(0, 4)}…`);
  for (const e of audited) lines.push(`Auditor reads: ${e.type} ${who(e.from)} → ${who(e.to)}, ${formatAmount(e.amount)} tUSDC`);
  emit({ kind: "result", lines });
}

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
