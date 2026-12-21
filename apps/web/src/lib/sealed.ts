/**
 * Sealed claims in the browser. The two signatures that matter are made here,
 * with the person's own key: the claimant's over the sealed amount, and the
 * approver's after opening it. The server only passes data between them.
 */
import {
  approveClaim,
  fileClaim,
  isSealedApprover,
  opensTo,
  readSealedClaim,
  registerSealedContract,
  rejectClaim,
  sealAmount,
  setSealedApprover,
  verifySealedContract,
  type ConfidentialWallet,
} from "@ledgerline/core";
import { api } from "./api";
import type { WorkspaceInfo } from "./session";

const claimPath = (ws: string, expenseId: string) => `/api/workspaces/${ws}/expenses/${expenseId}`;

/** Sign a submitted claim. Safe to repeat: the server keeps the first blinding factor and the chain the first claim. */
export async function signClaim(wallet: ConfidentialWallet, ws: string, expenseId: string, amount: bigint): Promise<string | null> {
  const path = claimPath(ws, expenseId);
  const s = await api<{ contract: string; claimId: string; blinding: string; commitment: string }>(`${path}/seal`, { body: { blinding: sealAmount(amount).blinding } });
  if (!opensTo(s.commitment, amount, s.blinding)) throw new Error("The server sealed a different amount from the one you entered. Nothing was signed.");
  const existing = await readSealedClaim(wallet.client, s.contract, s.claimId);
  const tx = existing ? null : await fileClaim(wallet.client, wallet.signer, s.contract, s.claimId, s.commitment);
  await api(`${path}/filed`, { body: { tx } });
  return tx;
}

/** Open the claim on chain, check it says what this page shows, and sign the approval. */
export async function approveSealed(wallet: ConfidentialWallet, ws: string, e: { id: string; amount: string; payee_address?: string | null }): Promise<void> {
  const s = await api<{ contract: string; claimId: string; blinding: string }>(`${claimPath(ws, e.id)}/sealed?for=approve`);
  if (!e.payee_address) throw new Error("This claim has no payout address yet. Reload the page.");
  await approveClaim(wallet.client, wallet.signer, s.contract, s.claimId, { payee: e.payee_address, amount: BigInt(e.amount), blinding: s.blinding });
}

/** Before rejecting a claim: if it is approved on chain, take that approval back. */
export async function withdrawApproval(wallet: ConfidentialWallet | null, ws: string, expenseId: string): Promise<void> {
  if (!wallet) throw new Error("Unlock your wallet first: a sealed claim is checked on chain before it is rejected.");
  const s = await api<{ contract: string; claimId: string }>(`${claimPath(ws, expenseId)}/sealed`);
  if ((await readSealedClaim(wallet.client, s.contract, s.claimId))?.status === "approved") await rejectClaim(wallet.client, wallet.signer, s.contract, s.claimId);
}

export interface ApproverChange {
  address: string;
  name: string;
  allowed: boolean;
}

/** People whose approver right on chain differs from their role here: active owners and managers have it, nobody else. */
export async function approverChanges(wallet: ConfidentialWallet, ws: WorkspaceInfo, contract: string): Promise<ApproverChange[]> {
  const members = await api<{ display_name: string; stellar_address: string; role: string; status: string }[]>(`/api/workspaces/${ws.id}/members`);
  const wanted = members.map((m) => ({ address: m.stellar_address, name: m.display_name, allowed: m.status === "active" && ["owner", "manager"].includes(m.role) }));
  const current = await Promise.all(wanted.map((m) => isSealedApprover(wallet.client, contract, m.address)));
  return wanted.filter((m, i) => m.allowed !== current[i]);
}

export async function applyApprovers(wallet: ConfidentialWallet, contract: string, changes: ApproverChange[]): Promise<void> {
  for (const c of changes) await setSealedApprover(wallet.client, wallet.signer, contract, c.address, c.allowed); // one sequence number: in order
}

/**
 * Turn sealed claims on. The server deploys the contract, but this browser
 * checks its code, owner and token on chain before the owner signs anything.
 */
export async function setUpSealed(wallet: ConfidentialWallet, ws: WorkspaceInfo): Promise<string> {
  const { contract, registration } = await api<{ contract: string; registration: string | null }>(`/api/workspaces/${ws.id}/sealed`, { method: "POST" });
  await verifySealedContract(wallet.client, contract, { owner: wallet.address, token: ws.contracts.token });
  if (registration) await registerSealedContract(wallet.client, wallet.signer, contract, ws.contracts.auditorId, registration);
  await applyApprovers(wallet, contract, await approverChanges(wallet, ws, contract));
  await api(`/api/workspaces/${ws.id}/sealed/ready`, { method: "POST" });
  return contract;
}
