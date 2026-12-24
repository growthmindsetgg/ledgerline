/**
 * Sealed claims in the browser. The signatures that matter are made here,
 * with the person's own key: the claimant's over the sealed amount, the
 * approver's after opening it, and the owner's over the approver list.
 *
 * The server passes data between them, so nothing it says is signed unchecked:
 *  - before every SealedPay signature this browser checks the contract on chain
 *    (published code, this workspace's owner and token);
 *  - an approver signs only a claim whose on-chain payee is the claimant's
 *    owner-approved wallet, after seeing that full address;
 *  - the owner signs approver changes only after seeing each person's full
 *    address, and only adds people whose approved wallet it is.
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

interface MemberRow {
  user_id: string;
  display_name: string;
  stellar_address: string;
  role: string;
  status: string;
  approved_address: string | null;
}
const teamOf = (ws: string) => api<MemberRow[]>(`/api/workspaces/${ws}/members`);

// ----- the contract ------------------------------------------------------------------

/** Contracts already checked on this page, by contract, owner and token. Only successes are kept. */
const verified = new Set<string>();

/**
 * Check, on chain, that `contract` runs the published SealedPay code for this workspace's owner and
 * token, before anything is signed against it. `owner` defaults to the workspace's owner address.
 * A company that already uses an earlier published build keeps it; turning sealed claims on takes the current one.
 */
export async function checkSealedContract(wallet: ConfidentialWallet, ws: WorkspaceInfo, contract: string, owner = ws.ownerAddress): Promise<void> {
  const inUse = ws.sealed?.status === "ready";
  if (inUse && ws.sealed!.contract !== contract)
    throw new Error("The server named a different sealed-claims contract from this workspace's. Nothing was signed. Reload the page.");
  const key = `${contract}|${owner}|${ws.contracts.token}|${inUse}`;
  if (verified.has(key)) return;
  try {
    await verifySealedContract(wallet.client, contract, { owner, token: ws.contracts.token, earlier: inUse });
  } catch (e) {
    throw new Error(`The sealed-claims contract failed this browser's check (${e instanceof Error ? e.message : String(e)}). Nothing was signed.`);
  }
  verified.add(key);
}

// ----- the claimant ------------------------------------------------------------------

/** Sign a submitted claim. Safe to repeat: the server keeps the first blinding factor and the chain the first claim. */
export async function signClaim(wallet: ConfidentialWallet, ws: WorkspaceInfo, expenseId: string, amount: bigint): Promise<string | null> {
  const path = claimPath(ws.id, expenseId);
  const s = await api<{ contract: string; claimId: string; blinding: string; commitment: string }>(`${path}/seal`, { body: { blinding: sealAmount(amount).blinding } });
  if (!opensTo(s.commitment, amount, s.blinding)) throw new Error("The server sealed a different amount from the one you entered. Nothing was signed.");
  await checkSealedContract(wallet, ws, s.contract);
  const existing = await readSealedClaim(wallet.client, s.contract, s.claimId);
  if (existing && (existing.payee !== wallet.address || existing.commitment !== s.commitment))
    throw new Error("Someone else already filed a claim under this claim's id on chain, so it can't be signed. Nothing was signed. Reject this claim and submit the expense again.");
  const tx = existing ? null : await fileClaim(wallet.client, wallet.signer, s.contract, s.claimId, s.commitment);
  await api(`${path}/filed`, { body: { tx } });
  return tx;
}

// ----- the approver ------------------------------------------------------------------

/** A sealed claim opened and checked against the chain, ready for the approver to confirm. */
export interface CheckedClaim {
  contract: string;
  claimId: string;
  blinding: string;
  amount: bigint;
  /** The full address the claim pays on chain: the claimant's owner-approved wallet. */
  payee: string;
  claimant: string;
}

/**
 * Open a claim and check it before the approver is asked to sign: the contract, that the chain's copy
 * holds this amount, and that it pays the claimant's owner-approved wallet (not just the address the
 * same server response names). Signs nothing.
 */
export async function checkClaimForApproval(
  wallet: ConfidentialWallet,
  ws: WorkspaceInfo,
  e: { id: string; amount: string; employee_user_id: string; employee_name: string; payee_address?: string | null },
): Promise<CheckedClaim> {
  const [s, team] = await Promise.all([api<{ contract: string; claimId: string; blinding: string; payee: string }>(`${claimPath(ws.id, e.id)}/sealed?for=approve`), teamOf(ws.id)]);
  await checkSealedContract(wallet, ws, s.contract);
  const claimant = team.find((m) => m.user_id === e.employee_user_id);
  // The owner's wallet is approved by setting it up; companies from before wallet approvals have no row for it.
  // Its address was just checked on chain as the contract's owner, so it stands in for the approval.
  const approved = claimant?.approved_address ?? (claimant?.role === "owner" && claimant.stellar_address === ws.ownerAddress ? ws.ownerAddress : null);
  if (!approved)
    throw new Error(`The owner hasn't approved ${e.employee_name}'s wallet, so this browser can't check where the claim pays. Nothing was signed. The owner can approve it on the Team page.`);
  const claim = await readSealedClaim(wallet.client, s.contract, s.claimId);
  if (!claim) throw new Error("The employee has not signed this claim yet.");
  if (claim.payee !== approved || (e.payee_address && e.payee_address !== approved) || s.payee !== approved)
    throw new Error(`This claim pays an address on chain that is not the wallet the owner approved for ${e.employee_name}. Nothing was signed: don't approve it, and check with the employee and the owner.`);
  const amount = BigInt(e.amount);
  if (!opensTo(claim.commitment, amount, s.blinding))
    throw new Error("The amount on chain is not the amount shown here. Nothing was signed: don't approve it, and check with the employee.");
  return { contract: s.contract, claimId: s.claimId, blinding: s.blinding, amount, payee: approved, claimant: e.employee_name };
}

/** Sign the approval the approver confirmed. The chain's copy is checked again against what they saw. */
export async function approveCheckedClaim(wallet: ConfidentialWallet, ws: WorkspaceInfo, c: CheckedClaim): Promise<void> {
  await checkSealedContract(wallet, ws, c.contract);
  await approveClaim(wallet.client, wallet.signer, c.contract, c.claimId, { payee: c.payee, amount: c.amount, blinding: c.blinding });
}

/** Before rejecting a claim: if it is approved on chain, take that approval back. */
export async function withdrawApproval(wallet: ConfidentialWallet | null, ws: WorkspaceInfo, expenseId: string): Promise<void> {
  if (!wallet) throw new Error("Unlock your wallet first: a sealed claim is checked on chain before it is rejected.");
  const s = await api<{ contract: string; claimId: string }>(`${claimPath(ws.id, expenseId)}/sealed`);
  if ((await readSealedClaim(wallet.client, s.contract, s.claimId))?.status !== "approved") return;
  await checkSealedContract(wallet, ws, s.contract);
  await rejectClaim(wallet.client, wallet.signer, s.contract, s.claimId);
}

// ----- the owner: approver list ----------------------------------------------------------

export interface ApproverChange {
  address: string;
  name: string;
  role: string;
  /** true: add as an approver on chain; false: remove. */
  allowed: boolean;
}

interface ApproverOffer {
  user_id: string;
  display_name: string;
  role: string;
  status: string;
  address: string;
  approver: boolean;
}

const STELLAR_ADDRESS = /^G[A-Z2-7]{55}$/;

/**
 * The changes that would bring the contract's approver list in line with who may approve here. Only
 * addresses the server offers as approvers are added, and only if this browser agrees from the team list:
 * an active owner or manager whose current wallet is the one the owner approved (or the owner's own wallet,
 * this one). Every other address a member has had is removed if it is still on the list. Signs nothing:
 * the owner reviews the result first (see `applyApprovers`).
 */
export async function approverChanges(wallet: ConfidentialWallet, ws: WorkspaceInfo, contract: string): Promise<ApproverChange[]> {
  const [offers, team] = await Promise.all([api<ApproverOffer[]>(`/api/workspaces/${ws.id}/sealed/approvers`), teamOf(ws.id)]);
  const wanted = new Map<string, ApproverChange>();
  for (const o of offers) {
    if (!STELLAR_ADDRESS.test(o.address)) continue;
    const m = team.find((t) => t.user_id === o.user_id);
    const confirmed =
      o.approver &&
      !!m &&
      m.status === "active" &&
      (m.role === "owner" || m.role === "manager") &&
      m.stellar_address === o.address &&
      (m.approved_address === o.address || (m.role === "owner" && o.address === wallet.address));
    const prev = wanted.get(o.address);
    // One address, one answer: it stays an approver only if every row for it says so.
    wanted.set(o.address, { address: o.address, name: m?.display_name ?? o.display_name, role: m?.role ?? o.role, allowed: confirmed && (prev?.allowed ?? true) });
  }
  const list = [...wanted.values()];
  const current = await Promise.all(list.map((m) => isSealedApprover(wallet.client, contract, m.address)));
  return list.filter((m, i) => m.allowed !== current[i]);
}

/** Sign exactly the approver changes the owner reviewed, after checking the contract again. */
export async function applyApprovers(wallet: ConfidentialWallet, ws: WorkspaceInfo, contract: string, changes: ApproverChange[]): Promise<void> {
  if (changes.length === 0) return;
  await checkSealedContract(wallet, ws, contract, wallet.address);
  for (const c of changes) await setSealedApprover(wallet.client, wallet.signer, contract, c.address, c.allowed); // one sequence number: in order
}

/**
 * First half of turning sealed claims on. The server deploys the contract, but this browser checks its
 * code, owner and token on chain before the owner signs the registration. Returns the approver changes
 * for the owner to review; `finishSealedSetup` signs them and switches sealed claims on.
 */
export async function startSealedSetup(wallet: ConfidentialWallet, ws: WorkspaceInfo): Promise<{ contract: string; changes: ApproverChange[] }> {
  const { contract, registration } = await api<{ contract: string; registration: string | null }>(`/api/workspaces/${ws.id}/sealed`, { method: "POST" });
  await checkSealedContract(wallet, ws, contract, wallet.address);
  if (registration) await registerSealedContract(wallet.client, wallet.signer, contract, ws.contracts.auditorId, registration);
  return { contract, changes: await approverChanges(wallet, ws, contract) };
}

export async function finishSealedSetup(wallet: ConfidentialWallet, ws: WorkspaceInfo, contract: string, reviewed: ApproverChange[]): Promise<void> {
  await applyApprovers(wallet, ws, contract, reviewed);
  await api(`/api/workspaces/${ws.id}/sealed/ready`, { method: "POST" });
}

/** Is this address an approver on the workspace's SealedPay contract? (For the offboarding notice.) */
export async function isOnChainApprover(wallet: ConfidentialWallet, contract: string, address: string): Promise<boolean> {
  return isSealedApprover(wallet.client, contract, address);
}
