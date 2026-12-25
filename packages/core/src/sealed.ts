/**
 * Client side of the SealedPay contract (contracts/sealed-pay): claims whose
 * amounts stay hidden, approved by a person's own key, and paid only if the
 * payment matches what was approved.
 *
 *   employee  sealAmount() → fileClaim()    signs C = amount*G + blinding*H
 *   approver  opensTo() → approveClaim()    checks the amount, then signs C
 *   server    SealedOperator.pay()          proves the transfer; the contract
 *                                           checks it matches C and the payee
 *
 * Payroll skips the first two: the owner's approvePayroll() files and approves
 * every payslip of a run under one signature, and the server pays each the same way.
 *
 * The server holds the contract's confidential keys, so it can build payments,
 * but the contract releases only approved ones. Browser-safe.
 */
import { Address, hash, xdr, type rpc } from "@stellar/stellar-sdk";
import {
  Fp,
  SpenderWallet,
  addressToField,
  buildRegisterWitness,
  buildSpenderTransferWitness,
  commit,
  deriveKeys,
  encodeRegisterData,
  encodeSpenderTransferData,
  parseContractErrorCode,
  pointFromBytes,
  pointToBytes,
  randomScalar,
  toBytes32BE,
  type ChainClient,
  type KeyPair,
  type Signer,
} from "stellar-confidential-token-sdk";
import { InsufficientBalanceError, type ProverFactory } from "./wallet.ts";

/** sha256 of contracts/wasm/sealed_pay.wasm. Owners check it on chain before trusting a contract the server deployed. */
export const SEALED_PAY_WASM_SHA256 = "55b435b582a50ba8a33e742735c93d56ad7827c7c2edd97e0758ac82a72f2a58";
/**
 * Earlier published builds. A company that turned sealed claims on with one keeps it, because the contract has no
 * upgrade function; no new company gets one. None of them can approve payroll.
 */
export const SEALED_PAY_EARLIER_SHA256: readonly string[] = [
  // Removing an approver leaves the approvals they had already given in force, and someone who sees a claim id before
  // it is filed can file under it first.
  "d19b4e3a7b1ff2dde50f49bb5ed37c25b29e7226e6758148b069a7c5ea9a42f9",
  "f97a9546328f81b0624c625d04f2c39421d33f4209f2947dff84b5ea10652ba8",
];
/** Payslips approved in one transaction. The contract's tests check that this many fit the network's limits. */
export const PAYROLL_PART = 50;

const CLAIM_NOT_FOUND = 4002;
const STATUSES = ["requested", "approved", "rejected", "paid"] as const;
export type SealedStatus = (typeof STATUSES)[number];

export interface SealedClaim {
  payee: string;
  /** Hex of the 64-byte commitment. */
  commitment: string;
  status: SealedStatus;
}

export interface SealedOpening {
  /** Hex of the 32-byte blinding factor. Whoever knows it can test guesses of the amount, so keep it private. */
  blinding: string;
  commitment: string;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const hexBytes = (h: string, length: number): Uint8Array => {
  if (!new RegExp(`^[0-9a-f]{${length * 2}}$`).test(h)) throw new Error(`expected ${length} bytes of hex`);
  return new Uint8Array(Buffer.from(h, "hex"));
};
const bytesArg = (h: string, length: number) => xdr.ScVal.scvBytes(Buffer.from(hexBytes(h, length)));
const addressArg = (a: string) => new Address(a).toScVal();

// ----- sealing ----------------------------------------------------------------

export function sealWith(amount: bigint, blinding: string): string {
  const r = BigInt("0x" + hex(hexBytes(blinding, 32)));
  if (r === 0n || r >= Fp.ORDER) throw new Error("blinding factor out of range");
  return hex(pointToBytes(commit(amount, r)));
}

/** Seal an amount under a fresh random blinding factor. Never reuse one. */
export function sealAmount(amount: bigint): SealedOpening {
  const blinding = hex(toBytes32BE(randomScalar()));
  return { blinding, commitment: sealWith(amount, blinding) };
}

/** Does this sealed amount hold exactly `amount`? */
export function opensTo(commitment: string, amount: bigint, blinding: string): boolean {
  try {
    return pointFromBytes(hexBytes(commitment, 64)).equals(pointFromBytes(hexBytes(sealWith(amount, blinding), 64)));
  } catch {
    return false;
  }
}

// ----- the contract --------------------------------------------------------------

/** Every claim id starts with this: the start of the sha256 of the address that files it. The contract takes it from nobody else. */
const claimTag = (author: string) => hex(hash(addressArg(author).toXDR()).subarray(0, 16));

/** A fresh id for a claim `payee` files. (The first published build takes any id, so these work there too.) */
export function newClaimId(payee: string): string {
  return claimTag(payee) + hex(toBytes32BE(randomScalar()).subarray(16));
}

/** What a payslip is for: a month ("2027-01") for regular pay, the run itself for extra pay. */
export const payPeriod = (run: { id: string; kind: string | null; period: string | null; created_at: string }) =>
  run.kind === "bonus" ? `bonus ${run.id}` : (run.period ?? run.created_at.slice(0, 7));

/**
 * A payslip's id follows from who is paid for what, so the owner's browser works it out itself and the contract, which
 * takes each id once, refuses a second payslip for the same person and month. `attempt` counts the cancelled ones before it.
 */
export function payslipId(owner: string, payee: string, period: string, attempt: number): string {
  return claimTag(owner) + hex(hash(Buffer.from(`payslip|${period}|${payee}|${attempt}`)).subarray(0, 16));
}

/** The id of this person's payslip for `period`, and what the chain holds under it: null while it is not approved yet. */
export async function findPayslip(read: (claimId: string) => Promise<SealedClaim | null>, owner: string, payee: string, period: string): Promise<{ claimId: string; claim: SealedClaim | null }> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const claimId = payslipId(owner, payee, period, attempt);
    const claim = await read(claimId);
    if (claim?.status !== "rejected") return { claimId, claim };
  }
  throw new Error("this payslip was cancelled too many times");
}

/** A claim as the contract sees it now: one whose approver was removed before it was paid is `requested` again. */
export async function readSealedClaim(client: ChainClient, contract: string, claimId: string): Promise<SealedClaim | null> {
  let v: xdr.ScVal;
  try {
    v = await client.simulate(contract, "claim", [bytesArg(claimId, 32)]);
  } catch (e) {
    if (parseContractErrorCode(String((e as Error).message)) === CLAIM_NOT_FOUND) return null;
    throw e;
  }
  const f = new Map(v.map()!.map((e) => [e.key().sym().toString(), e.val()]));
  const status = STATUSES[f.get("status")!.u32()];
  if (!status) throw new Error("unknown claim status");
  return { payee: Address.fromScVal(f.get("payee")!).toString(), commitment: hex(f.get("commitment")!.bytes()), status };
}

/** The status a `claim` event carries: a bare u32, or a map with a `status` field. */
function eventStatus(v: xdr.ScVal): SealedStatus | undefined {
  if (v.switch().name === "scvU32") return STATUSES[v.u32()];
  const field = v.switch().name === "scvMap" ? v.map()!.find((e) => e.key().switch().name === "scvSymbol" && e.key().sym().toString() === "status") : undefined;
  return field && field.val().switch().name === "scvU32" ? STATUSES[field.val().u32()] : undefined;
}

/**
 * The hash of the transaction that paid a claim, for recording a payment whose answer was lost.
 * `hint` is a hash from an earlier attempt (e.g. from a "confirmation timed out (tx …)" error): it is
 * used if that transaction succeeded. Otherwise the contract's `claim` events are searched over the
 * RPC's retention window (days, not months). Best effort: null when it cannot be found.
 */
export async function sealedPaidTx(client: ChainClient, contract: string, claimId: string, hint?: string | null): Promise<string | null> {
  const server = client.server;
  if (hint && /^[0-9a-f]{64}$/.test(hint)) {
    try {
      if ((await server.getTransaction(hint)).status === "SUCCESS") return hint;
    } catch {}
  }
  try {
    const filters: rpc.Api.EventFilter[] = [
      { type: "contract", contractIds: [contract], topics: [[xdr.ScVal.scvSymbol("claim").toXDR("base64"), bytesArg(claimId, 32).toXDR("base64")]] },
    ];
    const { oldestLedger } = await server.getHealth();
    let page = await server.getEvents({ filters, startLedger: oldestLedger, limit: 100 });
    for (let i = 0; i < 20; i++) {
      const paid = page.events.find((ev) => ev.inSuccessfulContractCall !== false && eventStatus(ev.value) === "paid");
      if (paid) return paid.txHash;
      if (!page.cursor) return null;
      const next = await server.getEvents({ filters, cursor: page.cursor, limit: 100 });
      if (next.cursor === page.cursor && next.events.length === 0) return null; // scanned to the latest ledger
      page = next;
    }
  } catch {}
  return null;
}

export async function isSealedApprover(client: ChainClient, contract: string, address: string): Promise<boolean> {
  return (await client.simulate(contract, "is_approver", [addressArg(address)])).b();
}

/** The sha256 of the code a contract runs, or null for one that is not a wasm. */
export async function contractCode(client: ChainClient, contract: string): Promise<string | null> {
  const entry: rpc.Api.LedgerEntryResult = await client.server.getContractData(contract, xdr.ScVal.scvLedgerKeyContractInstance());
  const code = entry.val.contractData().val().instance().executable();
  return code.switch().name === "contractExecutableWasm" ? hex(code.wasmHash()) : null;
}

/**
 * Check a SealedPay contract someone else deployed: it runs exactly the
 * published code (which has no upgrade function) for this owner and token.
 * `earlier` also allows the earlier builds: only for a company already using one.
 */
export async function verifySealedContract(client: ChainClient, contract: string, expected: { owner: string; token: string; earlier: boolean }): Promise<void> {
  const code = await contractCode(client, contract);
  if (code !== SEALED_PAY_WASM_SHA256 && !(expected.earlier && code && SEALED_PAY_EARLIER_SHA256.includes(code)))
    throw new Error("this contract does not run the published SealedPay code");
  const read = async (fn: string) => Address.fromScVal(await client.simulate(contract, fn, [])).toString();
  const [owner, token] = await Promise.all([read("owner"), read("token")]);
  if (owner !== expected.owner || token !== expected.token) throw new Error("this SealedPay contract belongs to another owner or token");
}

export async function registerSealedContract(client: ChainClient, owner: Signer, contract: string, auditorId: number, data: string): Promise<string> {
  const args = [xdr.ScVal.scvU32(auditorId), xdr.ScVal.fromXDR(data, "base64")];
  return (await client.invoke(contract, "register", args, owner)).hash;
}

export async function setSealedApprover(client: ChainClient, owner: Signer, contract: string, approver: string, allowed: boolean): Promise<string> {
  return (await client.invoke(contract, "set_approver", [addressArg(approver), xdr.ScVal.scvBool(allowed)], owner)).hash;
}

export async function fileClaim(client: ChainClient, payee: Signer, contract: string, claimId: string, commitment: string): Promise<string> {
  const args = [bytesArg(claimId, 32), addressArg(payee.publicKey), bytesArg(commitment, 64)];
  return (await client.invoke(contract, "request", args, payee)).hash;
}

/**
 * Approve a claim after checking, against the chain's own copy, that it holds
 * `amount` for `payee`. A server that shows the approver a false amount or
 * address is caught here, before anything is signed.
 */
export async function approveClaim(
  client: ChainClient,
  approver: Signer,
  contract: string,
  claimId: string,
  shown: { payee: string; amount: bigint; blinding: string },
): Promise<string | null> {
  const claim = await readSealedClaim(client, contract, claimId);
  if (!claim) throw new Error("The employee has not signed this claim yet.");
  if (claim.payee !== shown.payee) throw new Error("This claim pays a different address on chain from the one shown here. Nothing was signed: don't approve it, and check with the employee.");
  if (!opensTo(claim.commitment, shown.amount, shown.blinding)) throw new Error("The amount on chain is not the amount shown here. Nothing was signed: don't approve it, and check with the employee.");
  if (claim.status === "approved") return null;
  const args = [addressArg(approver.publicKey), bytesArg(claimId, 32), bytesArg(claim.commitment, 64)];
  return (await client.invoke(contract, "approve", args, approver)).hash;
}

export async function rejectClaim(client: ChainClient, approver: Signer, contract: string, claimId: string): Promise<string> {
  return (await client.invoke(contract, "reject", [addressArg(approver.publicKey), bytesArg(claimId, 32)], approver)).hash;
}

export interface SealedPayslip {
  claimId: string;
  payee: string;
  commitment: string;
}

/** The owner approves payslips, at most PAYROLL_PART at a time: all of these or, if one is refused, none. */
export async function approvePayroll(client: ChainClient, owner: Signer, contract: string, slips: SealedPayslip[]): Promise<string> {
  const field = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  const args = slips.map((s) => xdr.ScVal.scvMap([field("commitment", bytesArg(s.commitment, 64)), field("id", bytesArg(s.claimId, 32)), field("payee", addressArg(s.payee))]));
  return (await client.invoke(contract, "approve_payroll", [xdr.ScVal.scvVec(args)], owner)).hash;
}

/** The owner takes back payslips and claims that are not paid yet. Those already paid stay paid. */
export async function cancelSealed(client: ChainClient, owner: Signer, contract: string, claimIds: string[]): Promise<string> {
  return (await client.invoke(contract, "cancel", [xdr.ScVal.scvVec(claimIds.map((id) => bytesArg(id, 32)))], owner)).hash;
}

// ----- the server's side -----------------------------------------------------------

/** Builds payments out of the allowance an owner granted to a SealedPay contract. */
export class SealedOperator {
  readonly keys: KeyPair;

  constructor(
    private readonly o: { client: ChainClient; signer: Signer; provers: ProverFactory; contract: string; token: string; secret: bigint },
  ) {
    this.keys = deriveKeys(o.secret, addressToField(o.token));
  }

  /** The contract's public keys and registration proof, for the owner to submit (base64 XDR). */
  async registration(): Promise<string> {
    const w = buildRegisterWitness(this.keys, this.o.contract);
    const { proof } = await this.o.provers("register").prove(w.inputs);
    return encodeRegisterData(w, proof).toXDR("base64");
  }

  /** Is the contract registered on the token under these keys? */
  async registered(): Promise<boolean> {
    const a = await this.o.client.confidentialBalance(this.o.contract);
    return !!a && a.spendingKey.equals(this.keys.Y);
  }

  /** What remains of the allowance `owner` granted to the contract, and its status. */
  async allowance(owner: string) {
    return new SpenderWallet({ client: this.o.client, keys: this.keys, address: this.o.contract }).allowance(owner);
  }

  /** Pay an approved claim. The contract refuses any other amount or payee, and a second payment. */
  async pay(owner: string, claimId: string, payee: string, amount: bigint, blinding: string): Promise<string> {
    const { client, contract, provers, signer } = this.o;
    const allowance = await new SpenderWallet({ client, keys: this.keys, address: contract }).allowanceForProof(owner);
    if (allowance.v < amount) throw new InsufficientBalanceError(amount, allowance.v);
    const [to, from] = await Promise.all([client.confidentialBalance(payee), client.confidentialBalance(owner)]);
    if (!to || !from) throw new Error("the payee or the owner is not registered on the workspace token");
    const [kAudR, kAudS] = await Promise.all([client.auditorKey(to.auditorId), client.auditorKey(from.auditorId)]);
    const w = buildSpenderTransferWitness({
      keys: this.keys,
      allowance: { dvk: allowance.dvk, sigmaA: allowance.sigmaA, v: allowance.v },
      amount,
      pvkRecipient: to.viewingPublicKey,
      kAudR,
      kAudS,
    });
    const { proof } = await provers("spender_transfer").prove(w.inputs);
    const delta = Fp.create(w.recipientView.rTransfer - BigInt("0x" + blinding));
    const args = [bytesArg(claimId, 32), xdr.ScVal.scvBytes(Buffer.from(toBytes32BE(delta))), encodeSpenderTransferData(w, proof)];
    return (await client.invoke(contract, "pay", args, signer)).hash;
  }
}
