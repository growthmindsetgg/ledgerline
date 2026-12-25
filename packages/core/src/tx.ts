/**
 * Small transaction helpers on top of @stellar/stellar-sdk, shared by the
 * browser (onboarding: trustlines) and Node (deploy script, API faucet).
 * Every helper returns the tx hash so callers can record it for verification.
 */
import { Contract, Keypair, Memo, TransactionBuilder, rpc, type FeeBumpTransaction, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { ChainClient, type InvokeResult, type Signer } from "stellar-confidential-token-sdk";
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

/**
 * The most a transaction offers the network, on top of its resource fee: 0.1 XLM. The network charges only
 * what a full ledger needs, usually 100 stroops. Offering just that minimum meant every busy ledger passed
 * our transactions over until they expired.
 */
export const MAX_INCLUSION_FEE = "1000000";
const POLL_MS = 1_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const timeLimit = (tx: Transaction | FeeBumpTransaction) => Number(("innerTransaction" in tx ? tx.innerTransaction : tx).timeBounds?.maxTime ?? 0);

/** A transaction's result; for a fee bump whose inner transaction failed, the inner one's, which is what says why. */
function innerResult(r: xdr.TransactionResult) {
  const result = r.result();
  return result.switch().name === "txFeeBumpInnerFailed" ? result.innerResultPair().result().result() : result;
}

/** The first operation's own result name, e.g. "paymentNoTrust". */
function whyFailed(r: rpc.Api.GetFailedTransactionResponse): string {
  try {
    const why = (innerResult(r.resultXdr).results()[0]!.tr().value() as { switch(): { name: string } }).switch().name;
    return `: ${why}`;
  } catch {
    return "";
  }
}

/**
 * Send a signed transaction and wait for its outcome. Waits until it lands, or until a ledger has closed past
 * its time limit without it, when it can no longer land: that error carries no hash, because nothing happened.
 * Only when the network can't be asked does this end in "confirmation timed out", with the hash to look up.
 */
export async function sendAndWait(server: rpc.Server, signed: Transaction | FeeBumpTransaction, what = "transaction"): Promise<InvokeResult> {
  const sent = await server.sendTransaction(signed);
  if (sent.status === "ERROR") {
    throw new TxFailedError(`send ${what} rejected: ${JSON.stringify(sent.errorResult ? innerResult(sent.errorResult).switch().name : undefined)}`);
  }
  let queued = sent.status !== "TRY_AGAIN_LATER";
  const until = timeLimit(signed) || Math.floor(Date.now() / 1000) + 180;
  while (Date.now() < (until + 45) * 1000) {
    await sleep(POLL_MS);
    // Not taken into the node's queue yet: offer the same transaction again.
    if (!queued) queued = await server.sendTransaction(signed).then((s) => s.status !== "TRY_AGAIN_LATER", () => false);
    const r = await server.getTransaction(sent.hash).catch(() => null);
    if (!r) continue;
    if (r.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash: sent.hash, status: r.status, returnValue: r.returnValue };
    if (r.status === rpc.Api.GetTransactionStatus.FAILED) throw new TxFailedError(`${what} failed on-chain${whyFailed(r)} (tx ${sent.hash})`, sent.hash);
    if (Number(r.latestLedgerCloseTime) > until) throw new TxFailedError(`${what} expired: the network was too busy to include it in time. Nothing was sent. Try again.`);
  }
  throw new TxFailedError(`${what} confirmation timed out (tx ${sent.hash})`, sent.hash);
}

/** What the network's public servers answer while they have too much to do. */
const BUSY = /queue full|retry later|status code (429|503)/i;

/** Ask something that changes nothing, and ask again a little later while the network is only too busy to answer. */
export async function whenNotBusy<T>(ask: () => Promise<T>): Promise<T> {
  for (const wait of [1_000, 3_000]) {
    try {
      return await ask();
    } catch (e) {
      if (!BUSY.test(e instanceof Error ? e.message : String(e))) throw e;
    }
    await sleep(wait);
  }
  return ask();
}

/** What a contract call would do. Throws with the reason if it would fail. */
export function simulateCall(server: rpc.Server, tx: Transaction, method: string): Promise<rpc.Api.SimulateTransactionSuccessResponse> {
  return whenNotBusy(async () => {
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`simulate ${method} failed: ${sim.error}`);
    return sim;
  });
}

/**
 * The token SDK's client, sending contract calls through `sendAndWait` with a fee that holds up on a busy network, and
 * asking again when a read is turned away.
 */
export class NetworkClient extends ChainClient {
  override simulateAt(contractId: string, method: string, args: xdr.ScVal[]): Promise<{ retval: xdr.ScVal; latestLedger: number }> {
    return whenNotBusy(() => super.simulateAt(contractId, method, args));
  }

  override async invoke(contractId: string, method: string, args: xdr.ScVal[], signer: Signer): Promise<InvokeResult> {
    const { networkPassphrase } = this.cfg;
    const tx = new TransactionBuilder(await this.server.getAccount(signer.publicKey), { fee: MAX_INCLUSION_FEE, networkPassphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(180)
      .build();
    const sim = await simulateCall(this.server, tx, method);
    const signed = TransactionBuilder.fromXDR(await signer.sign(rpc.assembleTransaction(tx, sim).build().toXDR()), networkPassphrase);
    return sendAndWait(this.server, signed, method);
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
  /** A text memo, at most 28 bytes. Exchanges use it to tell whose payment it is. */
  memo = "",
): Promise<SubmitResult> {
  const server = rpcServer(net);
  const source = await server.getAccount(signer.publicKey);
  const builder = new TransactionBuilder(source, { fee: MAX_INCLUSION_FEE, networkPassphrase: net.passphrase }).setTimeout(180);
  for (const op of ops) builder.addOperation(op);
  if (memo) builder.addMemo(Memo.text(memo));
  let tx = builder.build();
  // Soroban ops need simulation for resources/auth; RPC refuses to simulate classic ops.
  const SOROBAN_OPS = new Set(["invokeHostFunction", "extendFootprintTtl", "restoreFootprint"]);
  if (ops.some((op) => SOROBAN_OPS.has(op.body().switch().name))) tx = await whenNotBusy(() => server.prepareTransaction(tx));
  const signed = TransactionBuilder.fromXDR(await signer.sign(tx.toXDR()), net.passphrase);
  const { hash, returnValue } = await sendAndWait(server, signed);
  return { hash, returnValue };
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
 * After about a week the RPC has forgotten, so Horizon is asked; "unknown" when it can't answer.
 */
export async function txFate(sent: SentTx, net: NetworkConfig = TESTNET): Promise<"landed" | "failed" | "never" | "waiting" | "unknown"> {
  const r = await rpcServer(net).getTransaction(sent.hash);
  if (r.status === rpc.Api.GetTransactionStatus.SUCCESS) return "landed";
  if (r.status === rpc.Api.GetTransactionStatus.FAILED) return "failed";
  if (Number(r.oldestLedgerCloseTime) > sent.at) {
    const h = await fetch(`${net.horizonUrl}/transactions/${sent.hash}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (h?.ok) return ((await h.json()) as { successful: boolean }).successful ? "landed" : "failed";
    return h?.status === 404 ? "never" : "unknown";
  }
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
