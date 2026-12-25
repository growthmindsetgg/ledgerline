/**
 * Server-side view of a workspace: its contracts, its server-held keys, the
 * operator wallets (which can only spend inside the owner's on-chain
 * allowance), and the chain checks the API runs before trusting anything the
 * browser reports.
 */
import { HTTPException } from "hono/http-exception";
import { Address, FeeBumpTransaction, Keypair, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import {
  ConfidentialWallet,
  MANAGER_ROLE,
  TESTNET,
  allowMember,
  chainClient,
  friendbotFund,
  hasRole,
  rpcServer,
  secretSigner,
  verifyCompanyContracts,
  type Signer,
  type WorkspaceContracts,
} from "@ledgerline/core";
import { chainContext, nodeProvers, withLock } from "./chain.ts";
import { decrypt } from "./crypto.ts";
import type { DB } from "./db.ts";
import { archiveOf } from "./event-archive.ts";

export interface WorkspaceRow {
  id: string;
  name: string;
  owner_user_id: string;
  token_contract: string;
  policy_contract: string;
  auditor_id: number;
  from_ledger: number;
  agent_secret_enc: string;
  payroll_operator_secret_enc: string;
  expense_operator_secret_enc: string;
  anchor_writer_secret_enc: string | null;
  operators_status: string;
  next_payroll_at: string | null;
  payday_day: number | null;
  payday_zone: string | null;
  payroll_auto: number;
  created_at: string;
}

export function getWorkspace(db: DB, id: string): WorkspaceRow {
  const ws = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | undefined;
  if (!ws) throw new HTTPException(404, { message: "workspace not found" });
  return ws;
}

export const contractsOf = (ws: WorkspaceRow): WorkspaceContracts => ({
  token: ws.token_contract,
  policy: ws.policy_contract,
  auditorId: ws.auditor_id,
});

export const ownerAddress = (db: DB, ws: WorkspaceRow) =>
  (db.prepare("SELECT stellar_address FROM users WHERE id = ?").get(ws.owner_user_id) as { stellar_address: string }).stellar_address;

export const agentSigner = (ws: WorkspaceRow): Signer => secretSigner(decrypt(ws.agent_secret_enc), TESTNET);
export const publicKeyOf = (secretEnc: string) => Keypair.fromSecret(decrypt(secretEnc)).publicKey();

export type OperatorKind = "payroll" | "expense";

export async function operatorWallet(ws: WorkspaceRow, kind: OperatorKind, db?: DB): Promise<ConfidentialWallet> {
  const ctx = await chainContext();
  return new ConfidentialWallet({
    secret: decrypt(kind === "payroll" ? ws.payroll_operator_secret_enc : ws.expense_operator_secret_enc),
    workspace: contractsOf(ws),
    deployments: ctx.d,
    provers: nodeProvers,
    fromLedger: ws.from_ledger,
    archive: db && archiveOf(db),
  });
}

/** What the browser claims about a new workspace token, checked on chain. */
export async function verifyWorkspaceToken(token: string, policy: string, owner: string, agent: string): Promise<void> {
  const ctx = await chainContext();
  const client = chainClient(ctx.d, token);
  for (let tries = 1; ; tries++) {
    try {
      await verifyCompanyContracts(client, ctx.d, { token, policy, owner });
      if (await hasRole(client, policy, agent, MANAGER_ROLE)) return;
      throw new Error("the workspace agent does not hold the allowlist manager role on this policy");
    } catch (e) {
      // A plain Error is what the check found. Anything else means the network couldn't be read.
      if (e instanceof Error && e.constructor === Error) throw new HTTPException(400, { message: e.message });
    }
    // The node asked may be a few seconds behind the one the browser used.
    if (tries < 4) {
      await new Promise((res) => setTimeout(res, 1500));
      continue;
    }
    // The SDK calls a contract missing when the network gave no answer too, so ask whether it answers at all.
    const answers = await client.latestLedger().then(() => true, () => false);
    if (answers) throw new HTTPException(400, { message: "the network doesn't know these contracts yet, try again in a moment" });
    throw new HTTPException(503, { message: "couldn't reach the Stellar network; try again in a minute" });
  }
}

/** A member's registration, checked on chain (and that it is under the workspace auditor). */
export async function verifyRegistered(ws: WorkspaceRow, address: string): Promise<void> {
  const ctx = await chainContext();
  const acct = await chainClient(ctx.d, ws.token_contract).confidentialBalance(address);
  if (!acct) throw new HTTPException(400, { message: "account is not registered on the workspace token yet" });
  if (acct.auditorId !== ws.auditor_id) {
    throw new HTTPException(400, { message: `account registered under auditor ${acct.auditorId}, not the workspace auditor ${ws.auditor_id}` });
  }
}

/**
 * Check a payment the owner's browser reports: it succeeded, was sent by `source`, and called the
 * workspace token `contract` to pay `payee`. The amount is encrypted, so the auditor view cross-checks that.
 */
export async function verifyTx(hash: string, source: string, contract: string, payee: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new HTTPException(400, { message: "invalid tx hash" });
  const server = rpcServer(TESTNET);
  for (let i = 0; i < 10; i++) {
    const r = await server.getTransaction(hash);
    if (r.status === "SUCCESS") {
      const parsed = TransactionBuilder.fromXDR(r.envelopeXdr.toXDR("base64"), TESTNET.passphrase);
      const src = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction.source : parsed.source;
      if (src !== source) throw new HTTPException(400, { message: "transaction was not sent by the expected account" });
      const inner = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
      const calls = inner.operations.flatMap((op) =>
        op.type === "invokeHostFunction" && op.func.switch().name === "hostFunctionTypeInvokeContract" ? [op.func.invokeContract()] : [],
      );
      const onToken = calls.filter((c) => Address.fromScAddress(c.contractAddress()).toString() === contract);
      if (!onToken.length) throw new HTTPException(400, { message: "transaction did not call this workspace's token" });
      if (!onToken.some((c) => transferPayee(c) === payee)) throw new HTTPException(400, { message: "that transaction paid someone else" });
      return;
    }
    if (r.status === "FAILED") throw new HTTPException(400, { message: "transaction failed on chain" });
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new HTTPException(400, { message: "transaction not found on chain" });
}

/** Who a `confidential_transfer(from, to, data)` call pays; null for any other call. */
export function transferPayee(call: xdr.InvokeContractArgs): string | null {
  if (call.functionName().toString() !== "confidential_transfer") return null;
  const to = call.args()[1];
  return to?.switch().name === "scvAddress" ? Address.fromScVal(to).toString() : null;
}

/** The on-chain part of operator setup. Tests swap it out through `setOperatorSetupSteps`. */
type OperatorSetupSteps = (ws: WorkspaceRow) => Promise<void>;

/**
 * Fund, allowlist and register both operator accounts. Every step checks the chain first and does
 * nothing when it is already done (Friendbot accepts a funded account, `allowMember` and `register`
 * return null), so running it again after a failure picks up where the last run stopped.
 */
const registerOperators: OperatorSetupSteps = async (ws) => {
  const ctx = await chainContext();
  const agent = agentSigner(ws);
  for (const kind of ["payroll", "expense"] as const) {
    const w = await operatorWallet(ws, kind);
    await friendbotFund(w.address, TESTNET);
    await withLock(agent.publicKey, () => allowMember(ctx.d, contractsOf(ws), agent, w.address));
    await withLock(w.address, () => w.register());
  }
};

let operatorSteps: OperatorSetupSteps = registerOperators;

/** Test seam: run operator setup through a stub (or back to the chain with null). */
export function setOperatorSetupSteps(fn: OperatorSetupSteps | null): void {
  operatorSteps = fn ?? registerOperators;
}

/**
 * After a workspace is created: allowlist and register the two operator
 * accounts on its token (server-side proofs), so the owner can grant them
 * allowances. Runs in the background; status lands in operators_status
 * ('pending' while it runs, then 'ready' or 'failed: <reason>').
 */
export async function setupOperators(db: DB, wsId: string): Promise<void> {
  // Everything that can throw is inside the try, so a run never leaves the status stuck at 'pending'.
  try {
    await operatorSteps(getWorkspace(db, wsId));
    db.prepare("UPDATE workspaces SET operators_status = 'ready' WHERE id = ?").run(wsId);
  } catch (e) {
    console.error(`[operators] ${wsId}:`, e);
    const msg = e instanceof Error ? e.message : String(e);
    db.prepare("UPDATE workspaces SET operators_status = ? WHERE id = ?").run(`failed: ${msg.slice(0, 200)}`, wsId);
  }
}

/**
 * Claim a failed operator setup for another run: 'failed: …' becomes 'pending' in one statement,
 * so two clicks (or two instances) never start two runs. False when it is ready or already running.
 */
export function claimOperatorRetry(db: DB, wsId: string): boolean {
  const r = db.prepare("UPDATE workspaces SET operators_status = 'pending' WHERE id = ? AND operators_status LIKE 'failed%'").run(wsId);
  if (Number(r.changes) > 0) return true;
  // A run cut off mid-way (a function timeout, a restart) leaves 'pending' for good: once it is stale, it can be retried.
  return operatorStatusOf(db, getWorkspace(db, wsId)) === STALE_STATUS;
}

/** How long a setup may stay 'pending' before it counts as stopped. A normal run takes about a minute. */
const OPERATOR_SETUP_STALE_MS = 10 * 60_000;
const STALE_STATUS = "failed: setup stopped before it finished";

/**
 * The status to show: the stored one, except that a 'pending' run started more than 10 minutes ago
 * (at creation, or at the last retry) is reported as failed, so the owner gets the Try again button.
 */
export function operatorStatusOf(db: DB, ws: WorkspaceRow): string {
  if (ws.operators_status !== "pending") return ws.operators_status;
  const retry = db
    .prepare("SELECT body_json FROM audit_events WHERE workspace_id = ? AND body_json LIKE '%workspace.operators_retried%' ORDER BY seq DESC LIMIT 1")
    .get(ws.id) as { body_json: string } | undefined;
  const startedAt = retry ? (JSON.parse(retry.body_json) as { at: string }).at : ws.created_at;
  return Date.now() - Date.parse(startedAt) > OPERATOR_SETUP_STALE_MS ? STALE_STATUS : "pending";
}
