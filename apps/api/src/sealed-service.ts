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
  contractCode,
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
import { agentSigner, contractsOf, type WorkspaceRow } from "./workspace-service.ts";

export interface SealedAccountRow {
  workspace_id: string;
  contract: string;
  secret_enc: string;
  status: "pending" | "ready";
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

/** The chain calls the routes make, replaceable in tests. */
export interface SealedChain {
  readClaim(ws: WorkspaceRow, contract: string, claimId: string): Promise<SealedClaim | null>;
  pay(ws: WorkspaceRow, account: SealedAccountRow, owner: string, claimId: string, payee: string, amount: bigint, blinding: string): Promise<string>;
  /** The transaction that paid a claim, when an earlier attempt's answer was lost. Best effort: null if not found. */
  paidTx?(ws: WorkspaceRow, contract: string, claimId: string, hint: string | null): Promise<string | null>;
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
};
let chain: SealedChain = testnet;
export const sealedChain = () => chain;
export function setSealedChain(c: SealedChain | null): void {
  chain = c ?? testnet;
}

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
    if (existing && (existing.status === "ready" || (await contractCode(chainClient(ctx.d, ws.token_contract), existing.contract)) === SEALED_PAY_WASM_SHA256)) return existing;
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
    db.prepare("INSERT OR REPLACE INTO sealed_accounts (workspace_id, contract, secret_enc, status, created_at) VALUES (?, ?, ?, 'pending', ?)").run(
      ws.id,
      contract,
      encrypt(randomScalar().toString(16)),
      now(),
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
