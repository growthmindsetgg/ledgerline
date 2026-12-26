/**
 * Two people for everything the owner's wallet does.
 *
 * Stellar accounts can have more keys, and a number of them that has to sign. With two-person signing on, the owner's
 * account needs two signatures for any transaction: the owner's and one co-signer's. The network enforces it, so a
 * stolen owner key alone can move nothing, hand nothing over and switch nothing off. It is set with a normal account
 * setting; no contract changes.
 *
 * Every key weighs one and every threshold is two. The low one too: with one signature a thief could otherwise still
 * raise the account's sequence number to its end and leave the company without a working wallet.
 */
import { FeeBumpTransaction, Keypair, Operation, StrKey, TransactionBuilder, scValToNative, xdr, type Transaction, type rpc } from "@stellar/stellar-sdk";
import type { Signer } from "stellar-confidential-token-sdk";
import { TESTNET, type NetworkConfig } from "./network.ts";
import { rpcServer, whenNotBusy, type PatientSigner } from "./tx.ts";

/** How long the second person has, and so how long such a transaction stays valid. */
export const CO_SIGN_SECONDS = 30 * 60;
/** One to sign, one in reserve for when a key is lost. */
export const MAX_CO_SIGNERS = 2;
/** What every message the owner confirms an action with starts with. A co-signer signs no other text. */
export const CONFIRM_MESSAGE = "Confirm in Ledgerline\n";

export interface SigningRules {
  master: number;
  low: number;
  medium: number;
  high: number;
  /** Keys besides the account's own that can sign for it. Anything but a plain Stellar address is in hex. */
  signers: { key: string; weight: number }[];
}

export function signingRules(account: xdr.AccountEntry): SigningRules {
  const [master, low, medium, high] = account.thresholds() as unknown as [number, number, number, number];
  const signers = account
    .signers()
    .filter((s) => s.weight() > 0)
    .map((s) => ({ key: s.key().switch().name === "signerKeyTypeEd25519" ? StrKey.encodeEd25519PublicKey(s.key().ed25519()) : s.key().toXDR("hex"), weight: s.weight() }));
  return { master, low, medium, high, signers };
}

/** Exactly what `coSignerOps` sets: the owner and any one co-signer, never one key alone. */
export const needsTwo = (r: SigningRules): boolean =>
  r.master === 1 && r.low === 2 && r.medium === 2 && r.high === 2 && r.signers.length > 0 && r.signers.length <= MAX_CO_SIGNERS && r.signers.every((s) => s.weight === 1 && StrKey.isValidEd25519PublicKey(s.key));

/** One signature does everything and nobody else can give it: how an account starts out. */
export const needsOne = (r: SigningRules): boolean => r.signers.length === 0 && r.master > 0 && Math.max(r.low, r.medium, r.high) <= r.master;

/** The account's rules now. Null when there is no such account. */
export async function readSigning(address: string, server: Pick<rpc.Server, "getLedgerEntries"> = rpcServer()): Promise<SigningRules | null> {
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }));
  const { entries } = await whenNotBusy(() => server.getLedgerEntries(key));
  return entries[0] ? signingRules(entries[0].val.account()) : null;
}

/** The account settings that make `next` the co-signers. None: back to one signature. All in one transaction. */
export function coSignerOps(now: SigningRules, next: string[]): xdr.Operation[] {
  if (new Set(next).size !== next.length || next.length > MAX_CO_SIGNERS) throw new Error(`Choose up to ${MAX_CO_SIGNERS} different people.`);
  const bad = next.find((a) => !StrKey.isValidEd25519PublicKey(a));
  if (bad !== undefined) throw new Error("That isn't a Stellar address.");
  const gone = now.signers.filter((s) => !next.includes(s.key));
  if (gone.some((s) => !StrKey.isValidEd25519PublicKey(s.key))) throw new Error("This account has a kind of signing key that Ledgerline doesn't know. Remove it in the wallet that added it first.");
  const need = next.length ? 2 : 0;
  return [
    ...next.filter((a) => now.signers.find((s) => s.key === a)?.weight !== 1).map((ed25519PublicKey) => Operation.setOptions({ signer: { ed25519PublicKey, weight: 1 } })),
    Operation.setOptions({ masterWeight: 1, lowThreshold: need, medThreshold: need, highThreshold: need }),
    ...gone.map((s) => Operation.setOptions({ signer: { ed25519PublicKey: s.key, weight: 0 } })),
  ];
}

/** The transaction in this XDR, if it is a plain one that `owner` sends and has signed. Throws with the reason if not. */
export function ownersTransaction(txXdr: string, owner: string, net: NetworkConfig = TESTNET): Transaction {
  let tx: Transaction | FeeBumpTransaction;
  try {
    tx = TransactionBuilder.fromXDR(txXdr, net.passphrase);
  } catch {
    throw new Error("That isn't a Stellar transaction.");
  }
  if (tx instanceof FeeBumpTransaction || tx.source !== owner) throw new Error("That transaction isn't from the owner's wallet.");
  if (tx.operations.some((o) => o.source && o.source !== owner)) throw new Error("That transaction acts for another account as well.");
  if (!signatureBy(tx, owner)) throw new Error("The owner hasn't signed that transaction.");
  return tx;
}

/** This address's signature on the transaction, base64. Null when it hasn't signed. */
export function signatureBy(tx: Transaction, address: string): string | null {
  const key = Keypair.fromPublicKey(address);
  const found = tx.signatures.find((s) => s.hint().equals(key.signatureHint()) && verifies(key, tx.hash(), s.signature()));
  return found ? found.signature().toString("base64") : null;
}

function verifies(key: Keypair, hash: Buffer, signature: Buffer): boolean {
  try {
    return signature.length === 64 && key.verify(hash, signature);
  } catch {
    return false;
  }
}

export interface CoSignature {
  address: string;
  /** base64 */
  signature: string;
}

/** The owner's signer, with a second person: the owner signs, `ask` waits for the other signature, both go on. */
export function coSignedSigner(own: Signer, ask: (signedXdr: string) => Promise<CoSignature>, net: NetworkConfig = TESTNET): PatientSigner {
  return {
    ...own,
    publicKey: own.publicKey,
    signFor: CO_SIGN_SECONDS,
    async sign(txXdr: string) {
      const signed = await own.sign(txXdr);
      const tx = ownersTransaction(signed, own.publicKey, net);
      const { address, signature } = await ask(signed);
      const key = Keypair.fromPublicKey(address);
      const raw = Buffer.from(signature, "base64");
      if (address === own.publicKey || !verifies(key, tx.hash(), raw)) throw new Error("The second signature doesn't fit this transaction. Nothing was sent.");
      tx.addSignature(address, signature);
      return tx.toXDR();
    },
  };
}

// ----- what the second person is told ------------------------------------------

export type KnownContracts = Record<string, "money" | "people" | "sealed" | "dollar" | "app">;

export interface Told {
  /** One sentence for each thing the transaction does. */
  does: string[];
  /** What a co-signer should stop at. */
  warnings: string[];
}

const dollars = (units: unknown) => `${(Number(BigInt(String(units))) / 1e7).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 7 })} tUSDC`;

/**
 * What a transaction does, read from the transaction itself in the co-signer's own browser. The server hands it over, so
 * the server's word for what it is would be worth nothing. `name` says who an address is, or null when nobody knows.
 */
export function describeTransaction(tx: Transaction, known: KnownContracts, name: (address: string) => string | null): Told {
  const does: string[] = [];
  const warnings: string[] = [];
  const who = (a: unknown) => {
    const address = String(a);
    const n = address === tx.source ? "the owner's wallet" : name(address);
    if (!n) warnings.push(`${address} isn't anybody in this company.`);
    return n ? `${n}${address === tx.source ? "" : ` (${short(address)})`}` : address;
  };
  const call = (contract: string, method: string, args: unknown[]) => {
    const kind = known[contract];
    if (!kind) {
      warnings.push(`It calls a contract this page doesn't know: ${contract}.`);
      return `Call "${method}" on an unknown contract`;
    }
    const [a, b, c] = args;
    switch (`${kind}.${method}`) {
      case "sealed.approve_payroll": return `Approve ${plural(Array.isArray(a) ? a.length : 0, "payslip")}. The amounts are private: ask the owner what they are`;
      case "sealed.cancel": return `Cancel ${plural(Array.isArray(a) ? a.length : 0, "approved payment")}`;
      case "sealed.set_approver": return b ? `Let ${who(a)} approve claims` : `Stop ${name(String(a)) ?? String(a)} approving claims`;
      case "sealed.register": return "Set up the company's sealed payments";
      case "sealed.approve": return "Approve a sealed claim. The amount is private";
      case "sealed.reject": return "Reject a sealed claim";
      case "money.confidential_transfer": return `Send a private amount from the company's money to ${who(b)}. Ask the owner how much`;
      case "money.deposit": return `Put ${dollars(c)} into the private balance of ${who(b)}`;
      case "money.withdraw": return `Take ${dollars(c)} out of the private balance, to ${who(b)}`;
      case "money.merge": return "Make received money ready to spend";
      case "money.register": return "Open the owner's private account";
      case "money.set_spender": return `Let ${who(b)} spend from the owner's private balance, up to a private amount. Ask the owner how much`;
      case "money.revoke_spender": return `Stop ${name(String(b)) ?? String(b)} spending from the owner's private balance`;
      case "dollar.transfer": return `Send ${dollars(c)} to ${who(b)}, in public`;
      case "people.allow": return `Let ${who(a)} hold this company's money`;
      case "people.disallow": return `Stop ${name(String(a)) ?? String(a)} holding this company's money`;
    }
    if (kind === "money" || kind === "people") warnings.push(`"${method}" changes how the company's money is controlled. Ledgerline never asks an owner for this.`);
    else warnings.push(`This page can't say in words what "${method}" does.`);
    return `Call "${method}" on ${kind === "money" ? "the company's money" : kind === "people" ? "the list of who may hold it" : "one of Ledgerline's contracts"}`;
  };
  for (const op of tx.operations) {
    if (op.type === "invokeHostFunction") {
      if (op.func.switch().name !== "hostFunctionTypeInvokeContract") {
        does.push("Put new code on Stellar from the owner's wallet");
        warnings.push("Ledgerline never asks for this once a company exists.");
        continue;
      }
      const parts = (i: xdr.InvokeContractArgs) => [StrKey.encodeContract(i.contractAddress().contractId() as unknown as Buffer), String(i.functionName()), i.args().map((x) => scValToNative(x) as unknown)] as const;
      const root = op.func.invokeContract();
      does.push(call(...parts(root)));
      // What else the signature lets those contracts do in the owner's name.
      const inner = (i: xdr.SorobanAuthorizedInvocation): xdr.SorobanAuthorizedInvocation[] => [i, ...i.subInvocations().flatMap(inner)];
      for (const a of op.auth ?? []) {
        if (a.credentials().switch().name !== "sorobanCredentialsSourceAccount") continue;
        for (const i of inner(a.rootInvocation())) {
          if (i.function().switch().name !== "sorobanAuthorizedFunctionTypeContractFn") {
            warnings.push("It also puts a new contract on Stellar.");
            continue;
          }
          const f = i.function().contractFn();
          if (f.toXDR("base64") === root.toXDR("base64")) continue;
          does.push(`This also includes: ${lower(call(...parts(f)))}`);
        }
      }
    } else if (op.type === "setOptions") {
      const s = op.signer as { ed25519PublicKey?: string; weight?: number } | undefined;
      if (s?.ed25519PublicKey) does.push(Number(s.weight) > 0 ? `Let ${who(s.ed25519PublicKey)} sign with the owner` : `Stop ${name(s.ed25519PublicKey) ?? s.ed25519PublicKey} signing with the owner`);
      else if (s) warnings.push("It changes a kind of signing key this page doesn't know.");
      const levels = [op.lowThreshold, op.medThreshold, op.highThreshold].filter((n) => n !== undefined);
      if (levels.length) {
        const least = Math.min(...levels);
        does.push(least >= 2 ? "Ask for two signatures on everything the owner's wallet does" : "Turn two-person signing off, so the owner's wallet needs one signature again");
        if (least < 2) warnings.push("After this the owner's key alone controls the company.");
      }
      if (op.homeDomain !== undefined || op.setFlags || op.clearFlags || op.inflationDest) warnings.push("It changes other settings of the owner's account as well.");
    } else if (op.type === "payment") {
      does.push(`Send ${op.amount} ${op.asset.isNative() ? "XLM" : op.asset.getCode()} to ${who(op.destination)}, in public`);
    } else if (op.type === "changeTrust") {
      does.push(`${op.limit === "0.0000000" ? "Stop holding" : "Allow the owner's wallet to hold"} ${"code" in op.line ? op.line.code : "an asset"}`);
    } else {
      does.push(`A Stellar operation of the kind "${op.type}"`);
      warnings.push(`This page can't say in words what "${op.type}" does.`);
    }
  }
  return { does, warnings: [...new Set(warnings)] };
}

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const plural = (n: number, thing: string) => `${n} ${thing}${n === 1 ? "" : "s"}`;
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** May a co-signer sign this text? Only an owner's confirmation, for that owner's account: never a sign-in or anything else. */
export function ownersConfirmation(message: string, owner: string): boolean {
  return message.startsWith(CONFIRM_MESSAGE) && message.split("\n").filter((l) => l.startsWith("account: ")).join() === `account: ${owner}`;
}
