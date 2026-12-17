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
