/**
 * Sponsored network fees: a company account that holds only XLM pays the fees and reserves of its people, so
 * nobody needs XLM to be paid. Two ways, both without giving anyone the sponsor's XLM:
 * - fees: the person signs as usual, then the sponsor wraps the signed transaction in a fee bump. It can't change
 *   what they signed;
 * - setup: the sponsor opens the account (starting balance 0) and its trustlines with the reserves in its own name.
 *
 * What the sponsor will sign is decided here, on the transaction itself, never on what the caller says about it.
 */
import { Account, Address, Asset, FeeBumpTransaction, Keypair, Operation, StrKey, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Signer } from "stellar-confidential-token-sdk";
import { TESTNET, type NetworkConfig } from "./network.ts";
import { MAX_INCLUSION_FEE, rpcServer, sendAndWait } from "./tx.ts";

const XLM = 10_000_000n;
/** The most one sponsored transaction may offer. A private payment, the dearest, costs about 0.3 XLM. */
export const SPONSOR_MAX_FEE = 2n * XLM;
/** A signed transaction the sponsor covers must expire this soon, so none is kept for later. */
export const SPONSOR_MAX_AGE_SECS = 10 * 60;
/** How long a person has to sign an account setup. */
export const SETUP_SECS = 120;
const SETUP_FEE = "100000"; // per operation, stroops
const HALF_XLM = 5_000_000n; // the base reserve

/** What a person's wallet uses to have its company pay. The browser talks to the API; tests can do it directly. */
export interface FeeSponsor {
  /** Wrap a signed transaction so the sponsor pays its fee. Rejects with the reason when it won't. */
  cover(signedXdr: string): Promise<string>;
  /**
   * A setup transaction for the caller's account and these assets ("CODE:ISSUER"), signed by the sponsor and waiting
   * for the caller's signature. null when there is nothing left to set up.
   */
  setup(assets: string[]): Promise<string | null>;
}

export interface SponsorRules {
  /** The only account whose transactions are covered. */
  address: string;
  /** Contracts it may call directly. */
  contracts: ReadonlySet<string>;
  /** Assets ("CODE:ISSUER") it may send, or change its trustline for. */
  assets: ReadonlySet<string>;
  /** Unix seconds. */
  now: number;
}

const assetId = (a: Asset) => `${a.getCode()}:${a.getIssuer()}`;
const toAsset = (id: string) => new Asset(...(id.split(":") as [string, string]));

/** Why the sponsor won't pay for this transaction, or null when it will. */
export function sponsorRefusal(tx: Transaction | FeeBumpTransaction, rules: SponsorRules): string | null {
  if (tx instanceof FeeBumpTransaction) return "this transaction already has someone paying its fee";
  if (tx.source !== rules.address) return "only your own transactions are covered";
  const until = Number(tx.timeBounds?.maxTime ?? 0);
  if (!until || until > rules.now + SPONSOR_MAX_AGE_SECS) return "the transaction must expire within 10 minutes";
  if (tx.operations.length !== 1) return "only one action at a time is covered";
  const op = tx.operations[0]!;
  if (op.source && op.source !== rules.address) return "only your own transactions are covered";
  const signer = Keypair.fromPublicKey(rules.address);
  if (tx.signatures.length !== 1 || !signer.verify(tx.hash(), tx.signatures[0]!.signature())) return "the transaction isn't signed by your account";
  switch (op.type) {
    case "invokeHostFunction": {
      if (op.func.switch() !== xdr.HostFunctionType.hostFunctionTypeInvokeContract()) return "only calls to the company's contracts are covered";
      const called = Address.fromScAddress(op.func.invokeContract().contractAddress()).toString();
      return rules.contracts.has(called) ? null : "that contract isn't one your company covers";
    }
    case "payment":
      return !op.asset.isNative() && rules.assets.has(assetId(op.asset)) ? null : "that asset isn't one your company covers";
    case "changeTrust":
      return op.line instanceof Asset && !op.line.isNative() && rules.assets.has(assetId(op.line)) ? null : "that asset isn't one your company covers";
    default:
      return "that kind of transaction isn't covered";
  }
}

/** The fee bump around a transaction that passed `sponsorRefusal`, unsigned. Throws when it offers more than the limit. */
export function wrapInFeeBump(tx: Transaction, sponsor: string, net: NetworkConfig = TESTNET): FeeBumpTransaction {
  const bump = TransactionBuilder.buildFeeBumpTransaction(sponsor, MAX_INCLUSION_FEE, tx, net.passphrase);
  if (BigInt(bump.fee) > SPONSOR_MAX_FEE) throw new Error("this transaction's fee is above the limit your company covers");
  return bump;
}

export interface SetupNeeds {
  /** The account doesn't exist yet. */
  account: boolean;
  /** Of the assets asked about, those it can't hold yet. */
  assets: string[];
}

const accountKey = (address: string) => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }));

/** What an account still lacks, read from the ledger itself (Horizon trails it by seconds). */
export async function setupNeeds(address: string, assets: string[], net: NetworkConfig = TESTNET): Promise<SetupNeeds> {
  const accountId = Keypair.fromPublicKey(address).xdrAccountId();
  const lines = assets.map((a) => xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: toAsset(a).toTrustLineXDRObject() })));
  const { entries } = await rpcServer(net).getLedgerEntries(accountKey(address), ...lines);
  const have = new Set(entries.map((e) => e.key.toXDR("base64")));
  return { account: !have.has(accountKey(address).toXDR("base64")), assets: assets.filter((_, i) => !have.has(lines[i]!.toXDR("base64"))) };
}

/** An account's XLM beyond what the network locks as reserve, in stroops, and its sequence number. null: no account. */
export async function spareXlm(address: string, net: NetworkConfig = TESTNET): Promise<{ spare: bigint; sequence: string } | null> {
  const { entries } = await rpcServer(net).getLedgerEntries(accountKey(address));
  if (!entries[0]) return null;
  const a = entries[0].val.account();
  const v1 = a.ext().switch() === 1 ? a.ext().v1() : null;
  const v2 = v1 && v1.ext().switch() === 2 ? v1.ext().v2() : null;
  const locked = BigInt(2 + a.numSubEntries() + (v2?.numSponsoring() ?? 0) - (v2?.numSponsored() ?? 0)) * HALF_XLM;
  const spare = BigInt(a.balance().toString()) - locked - BigInt(v1?.liabilities().selling().toString() ?? 0);
  return { spare: spare > 0n ? spare : 0n, sequence: a.seqNum().toString() };
}

/** Open `member`'s account and trustlines on the sponsor's reserves. Needs both signatures; unsigned here. */
export function buildSponsoredSetup(sponsor: string, sequence: string, member: string, needs: SetupNeeds, net: NetworkConfig = TESTNET): Transaction {
  const b = new TransactionBuilder(new Account(sponsor, sequence), { fee: SETUP_FEE, networkPassphrase: net.passphrase }).setTimeout(SETUP_SECS);
  b.addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: member }));
  if (needs.account) b.addOperation(Operation.createAccount({ destination: member, startingBalance: "0" }));
  for (const a of needs.assets) b.addOperation(Operation.changeTrust({ asset: toAsset(a), source: member }));
  b.addOperation(Operation.endSponsoringFutureReserves({ source: member }));
  return b.build();
}

/**
 * Before a person signs a setup the server built: it may only open their account and let it hold the assets they asked
 * for. Their signature would authorize any other operation in there too, so anything else is refused.
 */
export function assertSponsoredSetup(setupXdr: string, member: string, assets: string[], net: NetworkConfig = TESTNET): void {
  const bad = () => new Error("The setup the server sent isn't what was asked for, so it wasn't signed.");
  const tx = TransactionBuilder.fromXDR(setupXdr, net.passphrase);
  if (tx instanceof FeeBumpTransaction || tx.source === member || !StrKey.isValidEd25519PublicKey(tx.source)) throw bad();
  const [first, last] = [tx.operations[0], tx.operations.at(-1)];
  // The sponsor opens it, for this person; this person closes it. The other way round would have them pay for someone else.
  if (first?.type !== "beginSponsoringFutureReserves" || first.source || first.sponsoredId !== member) throw bad();
  if (last?.type !== "endSponsoringFutureReserves" || last.source !== member || tx.operations.length < 3) throw bad();
  for (const op of tx.operations.slice(1, -1)) {
    if (op.type === "createAccount" && !op.source && op.destination === member) continue;
    if (op.type === "changeTrust" && op.source === member && op.line instanceof Asset && assets.includes(assetId(op.line)) && Number(op.limit) > 0) continue;
    throw bad();
  }
}

/** Resolves once another transaction has used `tx`'s sequence number, so `tx` can no longer land (or already did). */
async function passedOver(tx: Transaction, net: NetworkConfig, stopped: () => boolean): Promise<void> {
  while (!stopped()) {
    await new Promise((r) => setTimeout(r, 2000));
    const now = await spareXlm(tx.source, net).catch(() => null);
    if (!now || BigInt(now.sequence) < BigInt(tx.sequence)) continue;
    await new Promise((r) => setTimeout(r, 4000)); // it may be this very one: leave its own result time to arrive
    return;
  }
}

/**
 * Let `signer`'s account hold `assets`, opening the account first if it doesn't exist, all on the sponsor's reserves.
 * Returns null when it already can. `signer` signs the setup itself, so pass the person's own signer, not a sponsored one.
 */
export async function sponsoredHold(signer: Signer, setupFor: () => Promise<string | null>, assets: string[], net: NetworkConfig = TESTNET): Promise<string | null> {
  for (let left = 3; ; left--) {
    const setupXdr = await setupFor();
    if (!setupXdr) return null;
    assertSponsoredSetup(setupXdr, signer.publicKey, assets, net);
    const signed = TransactionBuilder.fromXDR(await signer.sign(setupXdr), net.passphrase) as Transaction;
    let over = false;
    const sent = sendAndWait(rpcServer(net), signed, "account setup").then(
      (r) => r.hash,
      (e: unknown) => {
        if (left && e instanceof Error && e.message.includes("txBadSeq")) return null;
        throw e;
      },
    );
    sent.catch(() => {}); // when it was passed over, nobody is left waiting for its failure
    const hash = await Promise.race([sent, passedOver(signed, net, () => over).then(() => null)]).finally(() => (over = true));
    if (hash) return hash;
    // A colleague's setup went first. Asking again is safe: it returns null if this one landed after all.
    if (!left) throw new Error("Several people are joining at once and yours didn't get through. Try again.");
  }
}

/**
 * The same signer, with the company paying the fee. When the sponsor won't or can't, someone who holds XLM pays their
 * own fee as before; only someone who can't is told why.
 */
export function sponsoredSigner(signer: Signer, sponsor: Pick<FeeSponsor, "cover">, net: NetworkConfig = TESTNET, spare: typeof spareXlm = spareXlm): Signer {
  return {
    ...signer,
    publicKey: signer.publicKey,
    async sign(txXdr: string) {
      const signed = await signer.sign(txXdr);
      try {
        return await sponsor.cover(signed);
      } catch (e) {
        const tx = TransactionBuilder.fromXDR(signed, net.passphrase);
        const own = await spare(signer.publicKey, net).catch(() => null);
        if (own && own.spare >= BigInt(tx.fee)) return signed;
        throw new Error(`Your company couldn't cover the network fee: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  };
}
