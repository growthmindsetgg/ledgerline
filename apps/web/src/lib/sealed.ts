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
 *    address, and only adds people whose approved wallet it is;
 *  - the owner signs a pay run only after this browser has opened every hidden
 *    amount, and each payslip's id is the one for that person and that month.
 */
import {
  PAYROLL_PART,
  approveClaim,
  approvePayroll,
  cancelSealed,
  fileClaim,
  findPayslip,
  isSealedApprover,
  opensTo,
  payPeriod,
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
/**
 * The wallet the owner approved for this person. The owner's own is approved by setting it up; companies from before
 * wallet approvals have no row for it. `checkSealedContract` has seen that address on chain as the contract's owner,
 * so it stands in for the approval.
 */
const approvedWallet = (ws: WorkspaceInfo, m: MemberRow | undefined) =>
  m?.approved_address ?? (m?.role === "owner" && m.stellar_address === ws.ownerAddress ? ws.ownerAddress : null);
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
  const approved = approvedWallet(ws, team.find((m) => m.user_id === e.employee_user_id));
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

// ----- the owner: a pay run ----------------------------------------------------------------

/** As much of a pay run as signing it takes. */
interface PayRun {
  id: string;
  kind?: string | null;
  period?: string | null;
  created_at: string;
  items: { id: string; employee_id: string; recipient_address: string; amount: string; status: string; display_name: string; claim_id?: string | null }[];
}
interface OfferedSlip {
  item: string;
  claimId: string;
  payee: string;
  amount: string;
  blinding: string;
  commitment: string;
  approved: boolean;
}
export interface CheckedPayslip extends OfferedSlip {
  name: string;
}
/** A pay run opened and checked, ready for the owner to confirm. */
export interface CheckedPayRun {
  contract: string;
  slips: CheckedPayslip[];
  /** Unpaid, but not on offer: they left, or were taken off payroll. */
  leftOut: string[];
}
const runPath = (ws: string, run: string) => `/api/workspaces/${ws}/payroll/runs/${run}`;
const offered = (ws: string, run: string, signing: boolean) => api<{ contract: string; slips: OfferedSlip[]; offer?: string }>(`${runPath(ws, run)}/approval`, { body: { signing } });

/** The same for each, eight at a time: every one asks the chain. */
async function each<T, R>(list: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < list.length; i += 8) out.push(...(await Promise.all(list.slice(i, i + 8).map(fn))));
  return out;
}

/**
 * Check a pay run before the owner is asked to sign: the contract, that each hidden amount is the one shown, that each
 * wallet is the one the team list says the owner approved for that person, and that nobody is in it twice. This browser works out each
 * payslip's id from the person and the month, so one the chain already holds can't be approved again. Signs nothing.
 */
export async function checkPayRun(wallet: ConfidentialWallet, ws: WorkspaceInfo, run: PayRun): Promise<CheckedPayRun> {
  const [{ contract, slips }, team, employees] = await Promise.all([offered(ws.id, run.id, false), teamOf(ws.id), api<{ id: string; user_id: string }[]>(`/api/workspaces/${ws.id}/employees`)]);
  await checkSealedContract(wallet, ws, contract);
  const period = payPeriod({ id: run.id, kind: run.kind ?? null, period: run.period ?? null, created_at: run.created_at });
  if (new Set(slips.map((s) => s.payee)).size !== slips.length) throw new Error("Someone is in this pay run twice. Nothing was signed. Discard it and prepare it again.");
  const checked = await each(slips, async (s): Promise<CheckedPayslip> => {
    const item = run.items.find((i) => i.id === s.item);
    if (!item || item.recipient_address !== s.payee || item.amount !== s.amount) throw new Error("This pay run changed. Nothing was signed. Reload the page.");
    const userId = employees.find((e) => e.id === item.employee_id)?.user_id;
    const approved = approvedWallet(ws, team.find((m) => m.user_id === userId));
    if (!approved) throw new Error(`You haven't approved ${item.display_name}'s wallet yet, so this browser can't check where their pay goes. Nothing was signed. Approve it on Team.`);
    if (approved !== s.payee) throw new Error(`${item.display_name}'s pay would go to a wallet you didn't approve. Nothing was signed. Check with ${item.display_name}, then prepare the run again.`);
    if (!opensTo(s.commitment, BigInt(s.amount), s.blinding)) throw new Error(`The hidden amount for ${item.display_name} is not the amount shown. Nothing was signed.`);
    const found = await findPayslip((id) => readSealedClaim(wallet.client, contract, id), ws.ownerAddress, s.payee, period);
    if (found.claimId !== s.claimId) throw new Error(`The server named a different payslip for ${item.display_name}. Nothing was signed. Reload the page.`);
    if (found.claim && found.claim.commitment !== s.commitment) throw new Error(`${item.display_name} already has an approved payslip for this. Nothing was signed.`);
    return { ...s, name: item.display_name, approved: !!found.claim };
  });
  const listed = new Set(slips.map((s) => s.item));
  return { contract, slips: checked, leftOut: run.items.filter((i) => (i.status === "pending" || i.status === "failed") && !listed.has(i.id)).map((i) => i.display_name) };
}

/**
 * Sign exactly the payslips the owner confirmed, one signature per part, and have them paid. The server is asked again
 * before each one: from then until the signature has expired it pays none of them another way.
 */
export async function approvePayRun(wallet: ConfidentialWallet, ws: WorkspaceInfo, runId: string, checked: CheckedPayRun, onPart?: (part: number, of: number) => void): Promise<void> {
  const todo = checked.slips.filter((s) => !s.approved);
  const parts = Math.ceil(todo.length / PAYROLL_PART);
  for (let n = 0; n < parts; n++) {
    onPart?.(n + 1, parts);
    const part = todo.slice(n * PAYROLL_PART, (n + 1) * PAYROLL_PART);
    const { slips, offer } = await offered(ws.id, runId, true);
    const now = new Map(slips.map((s) => [s.item, s]));
    if (part.some((s) => now.get(s.item)?.claimId !== s.claimId || now.get(s.item)?.commitment !== s.commitment)) throw new Error("This pay run changed while you were looking at it. Nothing more was signed. Open it again.");
    await checkSealedContract(wallet, ws, checked.contract);
    try {
      await approvePayroll(wallet.client, wallet.signer, checked.contract, part);
    } catch (e) {
      // They said no in their wallet: the server needn't hold these payslips as long as for a signature it hasn't seen.
      if (offer && e instanceof Error && /^You declined/.test(e.message)) await api(`${runPath(ws.id, runId)}/approval/declined`, { body: { offer } }).catch(() => {});
      throw e;
    }
  }
  await api(`${runPath(ws.id, runId)}/approved`, { method: "POST" });
}

/** Take back what the owner approved and the contract has not paid, so the run can be closed. */
export async function cancelPayRun(wallet: ConfidentialWallet, ws: WorkspaceInfo, run: PayRun): Promise<void> {
  const contract = ws.sealed?.contract;
  const ids = run.items.filter((i) => i.status !== "paid" && i.claim_id).map((i) => i.claim_id!);
  if (!contract || !ids.length) return;
  const statuses = await each(ids, async (id) => (await readSealedClaim(wallet.client, contract, id))?.status);
  const approved = ids.filter((_, i) => statuses[i] === "approved");
  if (!approved.length) return;
  await checkSealedContract(wallet, ws, contract);
  for (let i = 0; i < approved.length; i += PAYROLL_PART) await cancelSealed(wallet.client, wallet.signer, contract, approved.slice(i, i + PAYROLL_PART));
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
