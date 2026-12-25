/**
 * The server's part in SealedPay (contracts/sealed-pay).
 *
 * The server deploys the contract and holds its confidential keys, so it can
 * build payments. It cannot approve a claim, change a filed and signed one, or
 * point the allowance anywhere else: browsers check the deployed code before
 * every signature, and the contract checks every payment. It could still offer
 * a different claim or approver; the approver's and owner's full-address
 * checks in the browser (apps/web/src/lib/sealed.ts) are there to catch that.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HTTPException } from "hono/http-exception";
import { Address, Operation, xdr } from "@stellar/stellar-sdk";
import {
  SEALED_PAY_WASM_SHA256,
  SealedOperator,
  TESTNET,
  allowMember,
  chainClient,
  randomScalar,
  readSealedClaim,
  sealedPaidTx,
  secretSigner,
  submitOperations,
  verifySealedContract,
  type SealedClaim,
} from "@ledgerline/core";
import { REPO_ROOT } from "@ledgerline/core/node";
import { chainContext, nodeProvers, withLock } from "./chain.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { now, type DB } from "./db.ts";
import { agentSigner, contractsOf, ownerAddress, type WorkspaceRow } from "./workspace-service.ts";

export interface SealedAccountRow {
  workspace_id: string;
  contract: string;
  secret_enc: string;
  status: "pending" | "ready";
  code: string | null;
}
export interface SealedClaimRow {
  expense_id: string;
  claim_id: string;
  blinding_enc: string | null;
  commitment: string | null;
  status: "offered" | "filed";
  filed_tx: string | null;
}

export const sealedAccount = (db: DB, wsId: string) =>
  db.prepare("SELECT * FROM sealed_accounts WHERE workspace_id = ?").get(wsId) as SealedAccountRow | undefined;
export const sealedClaim = (db: DB, expenseId: string) =>
  db.prepare("SELECT * FROM sealed_claims WHERE expense_id = ?").get(expenseId) as SealedClaimRow | undefined;

export interface SealedPayslipRow {
  item_id: string;
  claim_id: string;
  blinding_enc: string;
  commitment: string;
  /** When the owner's browser last said it was about to sign; empty if never. */
  offered_at: string;
  status: "offered" | "approved";
}
/** What the owner signs expires within 3 minutes. This long after an offer, an approval that isn't on chain won't come. */
export const OFFER_MS = 10 * 60_000;
export const sealedPayslip = (db: DB, itemId: string) =>
  db.prepare("SELECT * FROM sealed_payslips WHERE item_id = ?").get(itemId) as SealedPayslipRow | undefined;
/** The company's contract, if its build can approve payroll. */
export const payrollAccount = (db: DB, wsId: string) => {
  const a = sealedAccount(db, wsId);
  return a?.status === "ready" && a.code ? a : undefined;
};

/** The chain calls the routes make, replaceable in tests. */
export interface SealedChain {
  readClaim(ws: WorkspaceRow, contract: string, claimId: string): Promise<SealedClaim | null>;
  pay(ws: WorkspaceRow, account: SealedAccountRow, owner: string, claimId: string, payee: string, amount: bigint, blinding: string): Promise<string>;
  /** The transaction that paid a claim, when an earlier attempt's answer was lost. Best effort: null if not found. */
  paidTx?(ws: WorkspaceRow, contract: string, claimId: string, hint: string | null): Promise<string | null>;
  /** What is left of the money the owner set aside for sealed claims. */
  allowance?(ws: WorkspaceRow, account: SealedAccountRow, owner: string): Promise<{ v: bigint; status: string } | null>;
}

async function operatorFor(ws: WorkspaceRow, account: SealedAccountRow): Promise<SealedOperator> {
  const ctx = await chainContext();
  return new SealedOperator({
    client: chainClient(ctx.d, ws.token_contract),
    signer: secretSigner(decrypt(ws.expense_operator_secret_enc), TESTNET), // pays the network fee
    provers: nodeProvers,
    contract: account.contract,
    token: ws.token_contract,
    secret: BigInt("0x" + decrypt(account.secret_enc)),
  });
}

const testnet: SealedChain = {
  readClaim: async (ws, contract, claimId) => readSealedClaim(chainClient((await chainContext()).d, ws.token_contract), contract, claimId),
  pay: async (ws, account, ...rest) => {
    const payer = secretSigner(decrypt(ws.expense_operator_secret_enc), TESTNET).publicKey;
    const op = await operatorFor(ws, account);
    return withLock(payer, () => op.pay(...rest));
  },
  paidTx: async (ws, contract, claimId, hint) => sealedPaidTx(chainClient((await chainContext()).d, ws.token_contract), contract, claimId, hint),
  allowance: async (ws, account, owner) => (await operatorFor(ws, account)).allowance(owner),
};
let chain: SealedChain = testnet;
export const sealedChain = () => chain;
export function setSealedChain(c: SealedChain | null): void {
  chain = c ?? testnet;
}

/**
 * Has the contract paid this already? After an interrupted payment the chain says so, and the paying transaction is
 * looked up (from the hash in the earlier attempt's error, else the contract's events). `tx` is null only if it can't be found.
 */
export async function sealedPaid(db: DB, ws: WorkspaceRow, claimId: string, lastError: string | null): Promise<{ status: SealedClaim["status"] | null; tx: string | null }> {
  const { contract } = sealedAccount(db, ws.id)!;
  const status = (await chain.readClaim(ws, contract, claimId))?.status ?? null;
  if (status !== "paid") return { status, tx: null };
  const hint = /\(tx ([0-9a-f]{64})\)/.exec(lastError ?? "")?.[1] ?? null;
  // It is paid either way; only the link would be missing.
  const tx = await Promise.resolve(chain.paidTx?.(ws, contract, claimId, hint)).catch(() => null);
  return { status, tx: tx ?? null };
}

/** What is left of the money the owner set aside for sealed claims. Null if none was, or the contract isn't set up yet. */
export async function sealedAllowance(db: DB, ws: WorkspaceRow): Promise<{ v: bigint; status: string } | null> {
  const account = sealedAccount(db, ws.id);
  return (account?.status === "ready" && (await chain.allowance?.(ws, account, ownerAddress(db, ws)))) || null;
}

/** Pay what `sealedPaid` found approved. The contract pays each claim once, whatever is asked of it. */
export const paySealed = (db: DB, ws: WorkspaceRow, s: { claim_id: string; blinding_enc: string | null }, to: string, amount: bigint) =>
  chain.pay(ws, sealedAccount(db, ws.id)!, ownerAddress(db, ws), s.claim_id, to, amount, decrypt(s.blinding_enc!));

/** The contract code: next to the bundle on Vercel, in the repo otherwise. */
function sealedPayWasm(): Buffer {
  const dir = process.env.LEDGERLINE_WASM_DIR ?? join(REPO_ROOT, "contracts", "wasm");
  const path = join(dir, "sealed_pay.wasm");
  if (!existsSync(path)) throw new Error("this server does not carry the SealedPay contract");
  const wasm = readFileSync(path);
  if (createHash("sha256").update(wasm).digest("hex") !== SEALED_PAY_WASM_SHA256) throw new Error("sealed_pay.wasm is not the published build");
  return wasm;
}

/**
 * Deploy the workspace's SealedPay contract and allowlist it. Repeating it
 * returns the same contract, so an owner who closed the tab can carry on.
 * One left unfinished on an earlier build is replaced: it holds no money yet.
 */
export async function createSealedAccount(db: DB, ws: WorkspaceRow, owner: string): Promise<{ contract: string; registration: string | null }> {
  const ctx = await chainContext();
  const agent = agentSigner(ws);
  const account = await withLock(agent.publicKey, async () => {
    const existing = sealedAccount(db, ws.id);
    if (existing && (existing.status === "ready" || existing.code === SEALED_PAY_WASM_SHA256)) return existing;
    const wasm = sealedPayWasm();
    await submitOperations(agent, [Operation.uploadContractWasm({ wasm })], TESTNET);
    const made = await submitOperations(
      agent,
      [
        Operation.createCustomContract({
          address: new Address(agent.publicKey),
          wasmHash: Buffer.from(SEALED_PAY_WASM_SHA256, "hex"),
          constructorArgs: [new Address(owner).toScVal(), new Address(ws.token_contract).toScVal()],
          salt: randomBytes(32),
        }),
      ],
      TESTNET,
    );
    const contract = Address.fromScVal(made.returnValue as xdr.ScVal).toString();
    db.prepare("INSERT OR REPLACE INTO sealed_accounts (workspace_id, contract, secret_enc, status, created_at, code) VALUES (?, ?, ?, 'pending', ?, ?)").run(
      ws.id,
      contract,
      encrypt(randomScalar().toString(16)),
      now(),
      SEALED_PAY_WASM_SHA256,
    );
    return sealedAccount(db, ws.id)!;
  });
  await withLock(agent.publicKey, () => allowMember(ctx.d, contractsOf(ws), agent, account.contract));
  const op = await operatorFor(ws, account);
  return { contract: account.contract, registration: (await op.registered()) ? null : await op.registration() };
}

/** Checked on chain before the workspace starts sending claims to the contract. */
export async function verifySealedAccount(ws: WorkspaceRow, account: SealedAccountRow, owner: string): Promise<void> {
  const ctx = await chainContext();
  await verifySealedContract(chainClient(ctx.d, ws.token_contract), account.contract, { owner, token: ws.token_contract, earlier: account.status === "ready" });
  if (!(await (await operatorFor(ws, account)).registered())) throw new HTTPException(409, { message: "the SealedPay contract is not registered on the token yet" });
}
