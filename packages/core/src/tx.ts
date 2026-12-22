/**
 * Small transaction helpers on top of @stellar/stellar-sdk, shared by the
 * browser (onboarding: trustlines) and Node (deploy script, API faucet).
 * Every helper returns the tx hash so callers can record it for verification.
 */
import { BASE_FEE, Keypair, TransactionBuilder, rpc, type xdr } from "@stellar/stellar-sdk";
import type { Signer } from "stellar-confidential-token-sdk";
import { TESTNET, type NetworkConfig } from "./network.ts";

export interface SubmitResult {
  hash: string;
  returnValue?: xdr.ScVal;
}

export class TxFailedError extends Error {
  constructor(
    message: string,
    readonly hash?: string,
  ) {
    super(message);
    this.name = "TxFailedError";
  }
}

export function rpcServer(net: NetworkConfig = TESTNET): rpc.Server {
  return new rpc.Server(net.rpcUrl, { allowHttp: net.rpcUrl.startsWith("http://") });
}

/** Build, prepare (simulate for Soroban ops), sign, send and wait for one operation. */
export async function submitOperations(
  signer: Signer,
  ops: xdr.Operation[],
  net: NetworkConfig = TESTNET,
): Promise<SubmitResult> {
  const server = rpcServer(net);
  const source = await server.getAccount(signer.publicKey);
  const builder = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: net.passphrase }).setTimeout(
    180,
  );
  for (const op of ops) builder.addOperation(op);
  let tx = builder.build();
  // Soroban ops need simulation for resources/auth; RPC refuses to simulate classic ops.
  const SOROBAN_OPS = new Set(["invokeHostFunction", "extendFootprintTtl", "restoreFootprint"]);
  if (ops.some((op) => SOROBAN_OPS.has(op.body().switch().name))) tx = await server.prepareTransaction(tx);
  const signed = TransactionBuilder.fromXDR(await signer.sign(tx.toXDR()), net.passphrase);
  const sent = await server.sendTransaction(signed);
  if (sent.status === "ERROR") {
    throw new TxFailedError(`send rejected: ${JSON.stringify(sent.errorResult?.result().switch().name ?? sent.errorResult)}`);
  }
  const res = await server.pollTransaction(sent.hash, { attempts: 60 });
  if (res.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new TxFailedError(`tx ${sent.hash} ${res.status}`, sent.hash);
  }
  return { hash: sent.hash, returnValue: (res as rpc.Api.GetSuccessfulTransactionResponse).returnValue };
}

/** A transaction as signed, noted down before it is sent, so its fate can be looked up if the answer is lost. */
export interface SentTx {
  hash: string;
  /** Unix seconds: when it was signed, and the last ledger time it can be included at. */
  at: number;
  until: number;
}

/** The same signer, reporting each transaction it signs before anyone can send it. */
export function reportingSigner(signer: Signer, onSigned: (tx: SentTx) => void | Promise<void>, net: NetworkConfig = TESTNET): Signer {
  return {
    ...signer,
    publicKey: signer.publicKey,
    async sign(txXdr: string) {
      const signed = await signer.sign(txXdr);
      const tx = TransactionBuilder.fromXDR(signed, net.passphrase);
      const bounds = "innerTransaction" in tx ? tx.innerTransaction.timeBounds : tx.timeBounds;
      await onSigned({ hash: tx.hash().toString("hex"), at: Math.floor(Date.now() / 1000), until: Number(bounds?.maxTime ?? 0) });
      return signed;
    },
  };
}

/**
 * What became of a transaction that may or may not have been sent. "never" only when it can no longer land:
 * the network has closed a ledger past its time limit and has no record of it. "waiting": it still could.
 * "unknown": too long ago for the RPC's history to say.
 */
export async function txFate(sent: SentTx, net: NetworkConfig = TESTNET): Promise<"landed" | "failed" | "never" | "waiting" | "unknown"> {
  const r = await rpcServer(net).getTransaction(sent.hash);
  if (r.status === rpc.Api.GetTransactionStatus.SUCCESS) return "landed";
  if (r.status === rpc.Api.GetTransactionStatus.FAILED) return "failed";
  if (Number(r.oldestLedgerCloseTime) > sent.at) return "unknown";
  return sent.until > 0 && Number(r.latestLedgerCloseTime) > sent.until ? "never" : "waiting";
}

/** A Signer for a raw secret key (Node scripts, the API's operator key, demo browser wallets). */
export function secretSigner(secret: string, net: NetworkConfig = TESTNET): Signer {
  const kp = Keypair.fromSecret(secret);
  return {
    publicKey: kp.publicKey(),
    async sign(txXdr: string) {
      const tx = TransactionBuilder.fromXDR(txXdr, net.passphrase);
      tx.sign(kp);
      return tx.toXDR();
    },
  };
}
