/**
 * Proof of one payment, made by the person who was paid and checkable by anyone.
 *
 * Amounts on chain are encrypted. The person paid can prove the amount of one transfer in zero knowledge
 * (the SDK's `disclose_recipient` circuit) without showing their keys or any other payment. The file carries a
 * key made for that one proof, so whoever holds the file can read the amount, now and later.
 *
 * A file names its own token, and a token can be anything. The check therefore reads the token from the
 * network first: it must run the same code as every Ledgerline token, wrap the same dollar and use the same verifier.
 */
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  DisclosureVerifyError,
  decryptDisclosure,
  fetchEvents,
  generateRecipientKeys,
  newDisclosureRequest,
  pointFromJson,
  proveRecipientDisclosure,
  recipientKeysFromSecret,
  verifyDisclosure,
  type CircuitProver,
  type ConfidentialEvent,
  type DisclosureBundle,
  type KeyPair,
} from "stellar-confidential-token-sdk";
import type { EventArchive } from "./archive.ts";
import type { Deployments } from "./deployments.ts";
import { TESTNET, type NetworkConfig } from "./network.ts";
import { NetworkClient } from "./tx.ts";

export const PAYMENT_PROOF_FORMAT = "ledgerline-payment-proof/1";
/** A real file is about 35 KB. */
export const PAYMENT_PROOF_MAX_BYTES = 200_000;

export interface PaymentProofFile {
  format: typeof PAYMENT_PROOF_FORMAT;
  network: "testnet";
  token: string;
  /** What the file says it proves, with the amount in stroops. The check compares it with what the proof shows. */
  claim: { from: string; to: string; amount: string; txHash: string };
  /** The key made for this proof alone. It is what lets a reader open the amount. */
  disclosureSecret: string;
  nu: string;
  bundle: DisclosureBundle;
}

export interface CheckedPayment {
  amount: bigint;
  from: string;
  to: string;
  txHash: string;
  ledger: number;
  /** Where the payment was read: Stellar's own server, or Ledgerline's saved copy once Stellar's has dropped it (about 7 days). */
  source: "network" | "archive";
}

type Transfer = Extract<ConfidentialEvent, { type: "transfer" | "spender_transfer" }>;
const isTransfer = (e: ConfidentialEvent): e is Transfer => e.type === "transfer" || e.type === "spender_transfer";

const clientFor = (token: string, d: Deployments, net: NetworkConfig) =>
  new NetworkClient({ rpcUrl: net.rpcUrl, networkPassphrase: net.passphrase, contracts: { token, verifier: d.verifier, auditor: d.auditorRegistry } });

/** The ledger a transaction is in, from Horizon, and every hash it goes by (a sponsored one has two). */
async function locate(txHash: string, net: NetworkConfig): Promise<{ ledger: number; hashes: string[] }> {
  const res = await fetch(`${net.horizonUrl}/transactions/${txHash}`);
  if (!res.ok) throw new Error(res.status === 404 ? "Stellar has no transaction with this hash." : "Stellar didn't answer. Try again in a moment.");
  const tx = (await res.json()) as { ledger: number; hash: string; inner_transaction?: { hash: string }; fee_bump_transaction?: { hash: string } };
  return { ledger: tx.ledger, hashes: [txHash, tx.hash, tx.inner_transaction?.hash, tx.fee_bump_transaction?.hash].filter((h): h is string => !!h) };
}

/** Prove the amount of one payment these keys received. `prover` must be the zero-knowledge one for `disclose_recipient`. */
export async function provePayment(
  who: { address: string; keys: KeyPair; token: string },
  txHash: string,
  deployments: Deployments,
  prover: CircuitProver,
  archive?: EventArchive,
  net: NetworkConfig = TESTNET,
): Promise<PaymentProofFile> {
  const { ledger, hashes } = await locate(txHash, net);
  const client = clientFor(who.token, deployments, net);
  const mine = (events: ConfidentialEvent[]) => events.filter(isTransfer).find((e) => hashes.includes(e.txHash) && e.to === who.address);
  let event = mine(await fetchEvents(client, { startLedger: ledger, contractId: who.token }).then((r) => r.events, () => []));
  if (!event && archive) event = mine((await archive.fetchEvents({ contractId: who.token, startLedger: ledger, endLedger: ledger })).events);
  if (!event) throw new Error("This payment to you wasn't found on Stellar. Try again in a few minutes.");

  const once = generateRecipientKeys();
  const request = newDisclosureRequest(once);
  const bundle = await proveRecipientDisclosure({ keys: who.keys, event, request, prover });
  const amount = decryptDisclosure(once.rR, pointFromJson(bundle.rDisc), BigInt(bundle.vTildeDisc), BigInt(request.nu));
  return {
    format: PAYMENT_PROOF_FORMAT,
    network: "testnet",
    token: who.token,
    claim: { from: event.from, to: event.to, amount: amount.toString(), txHash: event.txHash },
    disclosureSecret: `0x${once.rR.toString(16)}`,
    nu: request.nu,
    bundle,
  };
}

const HEX = /^0x[0-9a-f]+$/i;
const NUMBER = /^(0x[0-9a-f]{1,64}|\d{1,80})$/i;
const isText = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);

/** Read a file somebody else made. Throws a sentence for people when it isn't a payment proof. */
export function parsePaymentProof(text: string): PaymentProofFile {
  const no = new Error("This isn't a Ledgerline payment proof file.");
  if (text.length > PAYMENT_PROOF_MAX_BYTES) throw no;
  let f: PaymentProofFile;
  try {
    f = JSON.parse(text) as PaymentProofFile;
  } catch {
    throw no;
  }
  const b = f?.bundle;
  const ok =
    f?.format === PAYMENT_PROOF_FORMAT &&
    f.network === "testnet" &&
    isText(f.token, /^C[A-Z2-7]{55}$/) &&
    isText(f.claim?.from, /^[GC][A-Z2-7]{55}$/) &&
    isText(f.claim?.to, /^[GC][A-Z2-7]{55}$/) &&
    isText(f.claim?.amount, /^\d{1,39}$/) &&
    isText(f.claim?.txHash, /^[0-9a-f]{64}$/) &&
    isText(f.disclosureSecret, NUMBER) &&
    isText(f.nu, NUMBER) &&
    b?.circuitId === "disclose_recipient" &&
    Number.isSafeInteger(b.refE?.ledger) &&
    isText(b.refE.id, /^[0-9a-f-]{1,110}$/) &&
    b.refE.txHash === f.claim.txHash &&
    isText(b.proof, HEX) &&
    isText(b.rDisc?.x, NUMBER) &&
    isText(b.rDisc?.y, NUMBER) &&
    isText(b.vTildeDisc, NUMBER);
  if (!ok) throw no;
  return f;
}

/** The parts of a token contract's instance that decide what its events mean. */
export interface TokenFacts {
  wasm: string;
  underlying?: string;
  verifier?: string;
  auditor?: string;
}

/** Why this token isn't one of Ledgerline's, or null. Each address is compared under its own name: a fake could hold the right ones elsewhere. */
export function tokenProblem(t: TokenFacts, d: Deployments): string | null {
  if (t.wasm !== d.wasmHashes.compliant_token) return "The token in this file doesn't run Ledgerline's token contract, so the proof means nothing here.";
  if (t.underlying !== d.underlying.contractId) return "The token in this file isn't backed by tUSDC.";
  if (t.verifier !== d.verifier || t.auditor !== d.auditorRegistry) return "The token in this file uses a different proof checker from Ledgerline's.";
  return null;
}

async function readToken(client: NetworkClient, token: string): Promise<TokenFacts> {
  const entry = await client.server.getContractData(token, xdr.ScVal.scvLedgerKeyContractInstance());
  const instance = entry.val.contractData().val().instance();
  const executable = instance.executable();
  const named = new Map((instance.storage() ?? []).map((e) => [String(scValToNative(e.key())), scValToNative(e.val()) as unknown]));
  const text = (k: string) => (typeof named.get(k) === "string" ? (named.get(k) as string) : undefined);
  return {
    wasm: executable.switch().name === "contractExecutableWasm" ? executable.wasmHash().toString("hex") : "",
    underlying: text("UnderlyingAsset"),
    verifier: text("Verifier"),
    auditor: text("Auditor"),
  };
}

/**
 * Check a proof file against Stellar. `deployments` must come from the app, never from the file.
 * Resolves with what the proof shows; throws a sentence for people when any part of it doesn't hold.
 */
export async function verifyPaymentProof(
  file: PaymentProofFile,
  deployments: Deployments,
  prover: CircuitProver,
  pinnedVk: Uint8Array,
  archive?: EventArchive,
  net: NetworkConfig = TESTNET,
): Promise<CheckedPayment> {
  const client = clientFor(file.token, deployments, net);
  const problem = tokenProblem(await readToken(client, file.token), deployments);
  if (problem) throw new Error(problem);

  const keys = recipientKeysFromSecret(BigInt(file.disclosureSecret));
  const check = (indexer?: EventArchive) => verifyDisclosure({ client, bundle: file.bundle, request: { pR: keys.pR, nu: file.nu }, keys, prover, pinnedVk, indexer });
  let source: CheckedPayment["source"] = "network";
  const result = await check()
    .catch((e: unknown) => {
      if (!archive || !(e instanceof DisclosureVerifyError) || e.stage !== "resolve-event") throw e;
      source = "archive";
      return check(archive);
    })
    .catch((e: unknown) => {
      if (!(e instanceof DisclosureVerifyError)) throw e;
      throw new Error(e.stage === "resolve-event" ? "The payment in this file wasn't found on Stellar." : "The proof doesn't match the payment on Stellar. Don't rely on this file.");
    });

  const { event, amount } = result;
  const said = file.claim;
  if (result.role !== "recipient" || !isTransfer(event) || event.txHash !== said.txHash || event.to !== said.to || event.from !== said.from || amount !== BigInt(said.amount))
    throw new Error("The details written in this file differ from what its proof shows. Don't rely on this file.");
  return { amount, from: event.from, to: event.to, txHash: event.txHash, ledger: event.ledger, source };
}
