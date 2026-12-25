/**
 * ConfidentialWallet: one Stellar account's view of one workspace's
 * confidential token. Wraps the SDK's witness builders, provers, submitters and
 * StateEngine behind money-shaped methods (pay, deposit, withdraw...).
 *
 * Runs in the browser (provers backed by bb.js from /bbjs) and in Node (provers
 * from the SDK's circuit loader). The prover factory is injected so this file
 * stays environment-neutral.
 *
 * Critical-path rules enforced here:
 * - every proof is built from StateEngine.spendableForProof(), which checks the
 *   local opening against the on-chain commitment first (no stale balances);
 * - amounts are bigint base units; negative or zero payments are refused;
 * - balance shortfalls throw InsufficientBalanceError before any proof is made.
 */
import { Asset, Keypair, Operation, StrKey } from "@stellar/stellar-sdk";
import {
  MemoryStore,
  SpenderWallet,
  StateDivergedError,
  StateEngine,
  StateUnverifiedError,
  addressToField,
  buildRegisterWitness,
  buildSetSpenderWitness,
  buildSpenderTransferWitness,
  buildTransferWitness,
  buildWithdrawWitness,
  deriveKeys,
  deriveSk,
  freshState,
  skSigningMessage,
  skSigningPayload,
  submitDeposit,
  submitMerge,
  submitRegister,
  submitRevokeSpender,
  submitSetSpender,
  submitSpenderTransfer,
  submitTransfer,
  submitWithdraw,
  type CircuitProver,
  type AccountState,
  type IndexerClient,
  type KeyPair,
  type Point,
  type Signer,
  type StateStore,
} from "stellar-confidential-token-sdk";
import { TESTNET, type NetworkConfig } from "./network.ts";
import type { Deployments } from "./deployments.ts";
import { spareXlm, sponsoredHold, sponsoredSigner, type FeeSponsor } from "./sponsor.ts";
import { NetworkClient, reportingSigner, rpcServer, secretSigner, submitOperations, type SentTx } from "./tx.ts";

export type CircuitName = "register" | "transfer" | "withdraw" | "set_spender" | "spender_transfer";
export type ProverFactory = (name: CircuitName) => CircuitProver;

/** The per-workspace contracts (deployed through the factory at workspace creation). */
export interface WorkspaceContracts {
  token: string;
  policy: string;
  auditorId: number;
}

export class InsufficientBalanceError extends Error {
  constructor(
    readonly needed: bigint,
    readonly available: bigint,
  ) {
    super(`insufficient confidential balance: need ${needed}, have ${available}`);
    this.name = "InsufficientBalanceError";
  }
}

export interface PreparedAllowancePayment {
  owner: string;
  to: string;
  amount: bigint;
  witness: ReturnType<typeof buildSpenderTransferWitness>;
  proof: Uint8Array;
}

export interface Balances {
  registered: boolean;
  /** Spendable confidential balance (what transfers draw from). */
  spendable: bigint;
  /** Received but not yet merged into spendable. */
  receiving: bigint;
  /** Plain (public) tUSDC balance on the account; null when it has no trustline. */
  publicBalance: bigint | null;
  /**
   * Set when the public balance couldn't be read just now: what to tell the person. `publicBalance` is then
   * the last one read, or null if there was none.
   */
  publicProblem?: string;
}

export interface WalletOptions {
  /** A raw Stellar secret (demo accounts, Node, the API's operators)... */
  secret?: string;
  /** ...or an external wallet: its signer and the confidential keys derived from its signer root. */
  signer?: Signer;
  keys?: KeyPair;
  workspace: WorkspaceContracts;
  deployments: Deployments;
  provers: ProverFactory;
  /** Ledger to start event replay from (workspace creation ledger). */
  fromLedger: number;
  /** Pays this account's network fees and reserves, so it needs no XLM (sponsor.ts). */
  sponsor?: FeeSponsor;
  store?: StateStore;
  /** Events older than the RPC keeps (archive.ts). Without it, a balance can't be rebuilt after about 7 days away. */
  archive?: IndexerClient;
  net?: NetworkConfig;
}

/**
 * Derive the account's confidential secret from its Stellar key, following the
 * SDK's signer-root scheme (a SEP-53 signature over the token + account). The
 * same Stellar key always yields the same confidential keys, so there is no
 * second secret to back up.
 */
export function deriveConfidentialKeys(secret: string, token: string): KeyPair {
  const kp = Keypair.fromSecret(secret);
  const payload = skSigningPayload(token, kp.publicKey());
  const root = kp.sign(Buffer.from(payload));
  // Signer-root obligation: ed25519 signatures are deterministic, so a second
  // signature must be identical; check it rather than trusting one.
  if (!Buffer.from(kp.sign(Buffer.from(payload))).equals(root)) throw new Error("non-deterministic signer root");
  return confidentialKeysFromRoot(new Uint8Array(root), token, kp.publicKey());
}

/**
 * The text an external wallet signs with SEP-53 `signMessage` to produce the
 * signer root. SEP-53 hashes "Stellar Signed Message:\n" + this text, which is
 * exactly the SDK's `skSigningPayload`, so a SEP-53 wallet holding the same key
 * yields the same confidential keys as `deriveConfidentialKeys`.
 */
export function signerRootMessage(token: string, account: string): string {
  return new TextDecoder().decode(skSigningMessage(token, account));
}

/** Confidential keys from a signer root (64-byte ed25519 signature), after verifying it is the account's SEP-53 signature. */
export function confidentialKeysFromRoot(root: Uint8Array, token: string, account: string): KeyPair {
  if (root.length !== 64) throw new Error("signer root must be a 64-byte ed25519 signature");
  if (!Keypair.fromPublicKey(account).verify(Buffer.from(skSigningPayload(token, account)), Buffer.from(root)))
    throw new Error("signer root failed verification: the wallet did not sign the SEP-53 message with this account");
  const { sk, addrF } = deriveSk(root, token, account);
  return deriveKeys(sk, addrF);
}

/** How long to wait for a lagging RPC node: about a second between tries, up to about 15. */
const CATCH_UP_TRIES = 15;
const CATCH_UP_MS = 1000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class ConfidentialWallet {
  readonly address: string;
  /** Signs for this account; with a sponsor, the sponsor pays the fee of what it signs. */
  readonly signer: Signer;
  /** The account's own signature and nothing else. */
  private readonly ownSigner: Signer;
  readonly keys: KeyPair;
  readonly client: NetworkClient;
  readonly engine: StateEngine;
  readonly net: NetworkConfig;
  private readonly opts: WalletOptions;
  private readonly store: StateStore;

  constructor(opts: WalletOptions) {
    this.opts = opts;
    this.net = opts.net ?? TESTNET;
    if (opts.secret) {
      this.ownSigner = secretSigner(opts.secret, this.net);
      this.keys = deriveConfidentialKeys(opts.secret, opts.workspace.token);
    } else if (opts.signer && opts.keys) {
      this.ownSigner = opts.signer;
      this.keys = opts.keys;
    } else throw new Error("ConfidentialWallet needs a secret, or a signer with its confidential keys");
    this.signer = opts.sponsor ? sponsoredSigner(this.ownSigner, opts.sponsor, this.net) : this.ownSigner;
    this.address = this.signer.publicKey;
    this.client = new NetworkClient({
      rpcUrl: this.net.rpcUrl,
      networkPassphrase: this.net.passphrase,
      contracts: {
        token: opts.workspace.token,
        verifier: opts.deployments.verifier,
        auditor: opts.deployments.auditorRegistry,
      },
    });
    this.client.dollar = opts.deployments.underlying.contractId;
    this.store = opts.store ?? new MemoryStore();
    this.engine = new StateEngine({
      client: this.client,
      indexer: opts.archive,
      store: this.store,
      keys: this.keys,
      address: this.address,
      fromLedger: opts.fromLedger,
    });
  }

  private get underlyingAsset(): Asset {
    const [code, issuer] = this.opts.deployments.underlying.asset.split(":") as [string, string];
    return new Asset(code, issuer);
  }

  // ----- staying in step with the network -------------------------------------

  private queue: Promise<unknown> = Promise.resolve();
  private moving = 0;
  /** The last action started. The next one waits for it: two transactions made at the same moment get the same number. */
  private line: Promise<unknown> = Promise.resolve();

  /** True while a payment, allowance change or withdrawal is being made. Background refreshes wait for it. */
  get busy(): boolean {
    return this.moving > 0;
  }

  /**
   * Sync the local balance, at least past `ledger`. The public RPC is several nodes, and the one that
   * answers can be a few seconds behind the one that confirmed our transaction: it then reports the
   * balance from before it, consistently, as if nothing had happened. So wait for the ledger we need,
   * and retry a read that landed between two nodes. One sync at a time: they share the stored state.
   */
  private sync(ledger = 0) {
    const run = async () => {
      let before: AccountState | null = null;
      for (let i = 0; ; i++) {
        try {
          const s = await this.engine.sync();
          if (s.syncedLedger >= ledger || i >= CATCH_UP_TRIES) return s;
        } catch (e) {
          // The stored balance missed a payment that has since left the RPC. The archive has it: start over, once.
          if (e instanceof StateDivergedError && this.opts.archive && !before) {
            before = await this.engine.current();
            await this.store.save(freshState(this.address));
            continue;
          }
          if (!(e instanceof StateUnverifiedError) || i >= CATCH_UP_TRIES) {
            // Starting over didn't help: put back what was stored, since half of it may still be right and usable.
            if (before) await this.store.save(before);
            throw e;
          }
        }
        await sleep(CATCH_UP_MS);
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  /** The ledger a landed transaction is in; 0 when the node asked doesn't say. */
  protected async ledgerOf(hash: string): Promise<number> {
    const res = await rpcServer(this.net).getTransaction(hash).catch(() => null);
    return res && "ledger" in res && typeof res.ledger === "number" ? res.ledger : 0;
  }

  /**
   * After our own transaction landed: sync past its ledger, so the next step sees its effect. A network
   * that is still behind is not a failure of the transaction, so it isn't reported as one.
   */
  private async settle(hash: string): Promise<void> {
    const ledger = await this.ledgerOf(hash);
    try {
      await this.sync(ledger);
    } catch (e) {
      if (!(e instanceof StateUnverifiedError)) throw e;
    }
  }

  /** The spendable opening to prove from, once the network agrees with it. */
  private async openingForProof() {
    for (let i = 0; ; i++) {
      try {
        return await this.engine.spendableForProof();
      } catch (e) {
        if (!(e instanceof StateUnverifiedError) || i >= CATCH_UP_TRIES) throw e;
        await sleep(CATCH_UP_MS);
        await this.sync();
      }
    }
  }

  private async move<T>(fn: () => Promise<T>): Promise<T> {
    this.moving++;
    const mine = this.line.then(fn);
    this.line = mine.catch(() => {});
    try {
      return await mine;
    } finally {
      this.moving--;
    }
  }

  // ----- onboarding ---------------------------------------------------------

  /** Add a trustline for tUSDC so the account can hold and withdraw it. Idempotent. */
  async ensureTrustline(): Promise<string | null> {
    if ((await this.publicBalance()) !== null) return null;
    return this.hold(this.underlyingAsset);
  }

  /** Let the account hold `asset` (a trustline). A sponsor opens the account too if need be. Null when it already can. */
  async hold(asset: Asset): Promise<string | null> {
    const itself = async () => (await submitOperations(this.ownSigner, [Operation.changeTrust({ asset })], this.net)).hash;
    const { sponsor } = this.opts;
    if (!sponsor) return itself();
    const id = `${asset.getCode()}:${asset.getIssuer()}`;
    let declined: unknown;
    const setup = () => sponsor.setup([id]).catch((e) => {
      declined = e;
      throw e;
    });
    try {
      return await sponsoredHold(this.ownSigner, setup, [id], this.net);
    } catch (e) {
      // Only when the sponsor said no, and this account can pay for itself: 0.5 XLM of reserve and the fee.
      const own = e === declined ? await spareXlm(this.address, this.net).catch(() => null) : null;
      if (own && own.spare >= 6_000_000n) return itself();
      throw e;
    }
  }

  /** Register this account on the workspace token under the workspace auditor. Idempotent. */
  async register(): Promise<string | null> {
    if (await this.client.isRegistered(this.address)) return null;
    const w = buildRegisterWitness(this.keys, this.address);
    const { proof } = await this.opts.provers("register").prove(w.inputs);
    const r = await submitRegister(this.client, this.signer, this.address, this.opts.workspace.auditorId, w, proof);
    return r.hash;
  }

  // ----- reads --------------------------------------------------------------

  /**
   * Public tUSDC; null when the account can't hold it yet. Throws when Horizon doesn't say, because taking
   * that for "can't hold it" would send a transaction nobody needs.
   */
  async publicBalance(): Promise<bigint | null> {
    const busy = () => new Error("The Stellar test network is busy. Try again in a minute.");
    const res = await fetch(`${horizonUrl(this.net)}/accounts/${this.address}`, { signal: AbortSignal.timeout(10_000) }).catch((e: unknown) => {
      throw e instanceof Error && e.name === "TimeoutError" ? busy() : e;
    });
    if (res.status === 404) return null;
    // When it is busy it answers with a web page, or with JSON that has no balances in it.
    const acct = (await res.json().catch(() => null)) as { balances?: { asset_code?: string; asset_issuer?: string; balance: string }[] } | null;
    if (!acct?.balances) throw busy();
    const a = this.underlyingAsset;
    const line = acct.balances.find((b) => b.asset_code === a.getCode() && b.asset_issuer === a.getIssuer());
    if (!line) return null;
    const [whole, frac = ""] = line.balance.split(".") as [string, string?];
    return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0").slice(0, 7));
  }

  private lastPublic: bigint | null = null;

  /**
   * Sync from chain events and return decrypted balances (verified against on-chain commitments). The public
   * balance comes from another service: it is read alongside, and when that fails the private ones still count.
   */
  async balances(): Promise<Balances> {
    const reading = this.publicBalance().then(
      (publicBalance) => ({ publicBalance: (this.lastPublic = publicBalance) }),
      () => ({ publicBalance: this.lastPublic, publicProblem: "The Stellar test network is busy, so the public balance may be out of date. Try again in a minute." }),
    );
    const registered = await this.client.isRegistered(this.address);
    if (!registered) return { registered, spendable: 0n, receiving: 0n, ...(await reading) };
    const s = await this.sync();
    return { registered, spendable: s.spendable.v, receiving: s.receiving.v, ...(await reading) };
  }

  /** Auditor key for an auditor id (from the registry). */
  auditorKey(auditorId: number): Promise<Point> {
    return this.client.auditorKey(auditorId);
  }

  // ----- money movement -------------------------------------------------------

  /** Move public tUSDC into this account's confidential balance (public amount), then merge. */
  deposit(amount: bigint): Promise<{ depositTx: string; mergeTx: string }> {
    return this.move(async () => {
      assertPositive(amount);
      const pub = (await this.publicBalance()) ?? 0n;
      if (pub < amount) throw new InsufficientBalanceError(amount, pub);
      const d = await submitDeposit(this.client, this.signer, this.address, this.address, amount);
      const m = await submitMerge(this.client, this.signer, this.address);
      await this.settle(m.hash);
      return { depositTx: d.hash, mergeTx: m.hash };
    });
  }

  /** Fold received funds into the spendable balance (no proof needed). */
  async merge(): Promise<string | null> {
    const b = await this.balances();
    if (b.receiving === 0n) return null;
    const r = await submitMerge(this.client, this.signer, this.address);
    await this.settle(r.hash);
    return r.hash;
  }

  /**
   * Confidential transfer: the amount is hidden on chain; the auditor can decrypt it. `onSigned` runs after
   * signing and before sending, so the payment can be looked up if this never returns; if it throws, nothing is sent.
   */
  pay(to: string, amount: bigint, onSigned?: (tx: SentTx) => void | Promise<void>): Promise<string> {
    return this.move(async () => {
      assertPositive(amount);
      assertAccount(to);
      await this.merge();
      const opening = await this.openingForProof();
      if (opening.v < amount) throw new InsufficientBalanceError(amount, opening.v);
      const recipient = await this.client.confidentialBalance(to);
      if (!recipient) throw new Error(`recipient ${to} is not registered on this workspace token`);
      const mine = await this.client.confidentialBalance(this.address);
      if (!mine) throw new Error("this account is not registered on the workspace token");
      const w = buildTransferWitness({
        keys: this.keys,
        v: opening.v,
        r: opening.r,
        amount,
        pvkB: recipient.viewingPublicKey,
        kAudR: await this.client.auditorKey(recipient.auditorId),
        kAudS: await this.client.auditorKey(mine.auditorId),
      });
      const { proof } = await this.opts.provers("transfer").prove(w.inputs);
      const signer = onSigned ? reportingSigner(this.signer, onSigned, this.net) : this.signer;
      const r = await submitTransfer(this.client, signer, this.address, to, w, proof);
      await this.engine.setSpendable(w.next);
      return r.hash;
    });
  }

  /** Withdraw confidential funds back to public tUSDC. The amount becomes public. */
  withdraw(amount: bigint): Promise<string> {
    return this.move(async () => {
      assertPositive(amount);
      await this.ensureTrustline();
      await this.merge();
      const opening = await this.openingForProof();
      if (opening.v < amount) throw new InsufficientBalanceError(amount, opening.v);
      const mine = await this.client.confidentialBalance(this.address);
      const w = buildWithdrawWitness({
        keys: this.keys,
        v: opening.v,
        r: opening.r,
        amount,
        kAudS: await this.client.auditorKey(mine!.auditorId),
      });
      const { proof } = await this.opts.provers("withdraw").prove(w.inputs);
      const r = await submitWithdraw(this.client, this.signer, this.address, this.address, amount, w, proof);
      await this.engine.setSpendable(w.next);
      return r.hash;
    });
  }

  // ----- capped operator (on-chain allowance) ---------------------------------

  /**
   * Give `spender` a confidential allowance of `amount`, live until
   * `liveUntilLedger`. The chain refuses any spend above it or after expiry.
   * One delegation per (owner, spender): call revokeSpender first to resize.
   */
  setSpender(spender: string, amount: bigint, liveUntilLedger: number): Promise<string> {
    return this.move(async () => {
      assertPositive(amount);
      await this.merge();
      const opening = await this.openingForProof();
      if (opening.v < amount) throw new InsufficientBalanceError(amount, opening.v);
      const spenderAcct = await this.client.confidentialBalance(spender);
      if (!spenderAcct) throw new Error(`spender ${spender} is not registered on this workspace token`);
      const mine = await this.client.confidentialBalance(this.address);
      const w = buildSetSpenderWitness({
        keys: this.keys,
        v: opening.v,
        r: opening.r,
        amount,
        spender,
        yOp: spenderAcct.spendingKey,
        kAudS: await this.client.auditorKey(mine!.auditorId),
      });
      const { proof } = await this.opts.provers("set_spender").prove(w.inputs);
      const r = await submitSetSpender(this.client, this.signer, this.address, spender, liveUntilLedger, w, proof);
      await this.settle(r.hash);
      return r.hash;
    });
  }

  revokeSpender(spender: string): Promise<string> {
    return this.move(async () => {
      const r = await submitRevokeSpender(this.client, this.signer, this.address, spender);
      await this.settle(r.hash);
      return r.hash;
    });
  }

  /** The owner's view of an allowance it granted (null if none). */
  delegation(spender: string) {
    return this.engine.delegation(spender);
  }

  /** As a spender: pay `to` out of `owner`'s allowance. Refused on chain past the cap or expiry. */
  async payFromAllowance(owner: string, to: string, amount: bigint, onSigned?: (tx: SentTx) => void | Promise<void>): Promise<string> {
    return this.submitAllowancePayment(await this.proveAllowancePayment(owner, to, amount), onSigned);
  }

  /**
   * Build (but do not submit) a spender transfer against the allowance as it
   * stands now. Split from submission so callers can show that the contract,
   * not this client, refuses a proof made against a stale allowance.
   */
  async proveAllowancePayment(owner: string, to: string, amount: bigint): Promise<PreparedAllowancePayment> {
    assertPositive(amount);
    assertAccount(to);
    const sw = new SpenderWallet({ client: this.client, keys: this.keys, address: this.address });
    const allowance = await sw.allowanceForProof(owner);
    if (allowance.v < amount) throw new InsufficientBalanceError(amount, allowance.v);
    const recipient = await this.client.confidentialBalance(to);
    if (!recipient) throw new Error(`recipient ${to} is not registered on this workspace token`);
    const ownerAcct = await this.client.confidentialBalance(owner);
    const witness = buildSpenderTransferWitness({
      keys: this.keys,
      allowance: { dvk: allowance.dvk, sigmaA: allowance.sigmaA, v: allowance.v },
      amount,
      pvkRecipient: recipient.viewingPublicKey,
      kAudR: await this.client.auditorKey(recipient.auditorId),
      kAudS: await this.client.auditorKey(ownerAcct!.auditorId),
    });
    const { proof } = await this.opts.provers("spender_transfer").prove(witness.inputs);
    return { owner, to, amount, witness, proof };
  }

  /** `onSigned` runs after signing and before sending, so the caller can note the hash first. */
  async submitAllowancePayment(p: PreparedAllowancePayment, onSigned?: (tx: SentTx) => void | Promise<void>): Promise<string> {
    const signer = onSigned ? reportingSigner(this.signer, onSigned, this.net) : this.signer;
    const r = await submitSpenderTransfer(this.client, signer, this.address, p.owner, p.to, p.witness, p.proof);
    return r.hash;
  }

  /** As a spender: what remains of `owner`'s allowance, and its status. */
  async allowanceFrom(owner: string) {
    const sw = new SpenderWallet({ client: this.client, keys: this.keys, address: this.address });
    return sw.allowance(owner);
  }
}

function assertPositive(amount: bigint): void {
  if (typeof amount !== "bigint" || amount <= 0n) throw new Error("amount must be a positive bigint");
}

function assertAccount(a: string): void {
  if (!StrKey.isValidEd25519PublicKey(a)) throw new Error(`not a Stellar account address: ${a}`);
}

export function horizonUrl(net: NetworkConfig): string {
  return net.name === "testnet" ? "https://horizon-testnet.stellar.org" : "https://horizon.stellar.org";
}
