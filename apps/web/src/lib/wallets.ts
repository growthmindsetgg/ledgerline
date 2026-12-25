/**
 * External Stellar wallets, through the Stellar Wallets Kit's per-wallet
 * modules (each loaded only when used). Ledgerline needs two things from a
 * wallet:
 *
 * - signTransaction, for every on-chain action (fits the core `Signer`);
 * - SEP-53 signMessage, for sign-in and for the confidential keys. Those keys
 *   come from the wallet's signature over a fixed message ("signer root"), so
 *   the signature must verify against the account and be deterministic.
 *
 * Wallets whose module cannot sign messages (Rabet, Ledger, Trezor, Albedo)
 * or that only talk to us through a popup (blocked by the cross-origin
 * isolation the in-browser prover needs) are not offered.
 */
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { decodeWalletSignature, sep53Payload, type Signer } from "@ledgerline/core";

interface KitModule {
  productId: string;
  productName: string;
  productIcon: string;
  productUrl: string;
  isAvailable(): Promise<boolean>;
  getAddress(params?: { path?: string }): Promise<{ address: string }>;
  signTransaction(xdr: string, opts: { networkPassphrase?: string; address?: string }): Promise<{ signedTxXdr: string }>;
  signMessage(message: string, opts: { networkPassphrase?: string; address?: string }): Promise<{ signedMessage: string }>;
  getNetwork?(): Promise<{ network: string; networkPassphrase: string }>;
}

export interface WalletOption {
  id: string;
  name: string;
  /** Install or info page. */
  url: string;
  /** Short note shown under the name. */
  note: string;
  /** Logo URL (served with CORS, so it loads under cross-origin isolation with crossOrigin="anonymous"). */
  icon?: string;
  load: () => Promise<KitModule>;
  /** Extra availability check on top of the module's own. */
  available?: () => boolean;
}

type W = Window & { xBullSDK?: unknown };

export const WALLETS: WalletOption[] = [
  {
    id: "varial",
    icon: "https://stellar.creit.tech/wallet-icons/varial.png",
    name: "Freighter (Varial)",
    url: "https://www.freighter.app/",
    note: "Browser extension by SDF. Set its network to Testnet.",
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/varial")).VarialModule() as unknown as KitModule,
  },
  {
    id: "xbull",
    icon: "https://stellar.creit.tech/wallet-icons/xbull.png",
    name: "xBull",
    url: "https://wallet.xbull.app/",
    note: "Browser extension. Set its network to Testnet.",
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/xbull")).xBullModule() as unknown as KitModule,
    // Without the extension xBull falls back to a popup, which cross-origin isolation blocks.
    available: () => typeof window !== "undefined" && !!(window as W).xBullSDK,
  },
  {
    id: "hana",
    icon: "https://stellar.creit.tech/wallet-icons/hana.png",
    name: "Hana",
    url: "https://www.hanawallet.io/",
    note: "Browser extension.",
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/hana")).HanaModule() as unknown as KitModule,
  },
  {
    id: "lobstr",
    icon: "https://stellar.creit.tech/wallet-icons/lobstr.png",
    name: "LOBSTR",
    url: "https://lobstr.co/signer-extension/",
    note: "Signer extension. Testnet support depends on the wallet.",
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/lobstr")).LobstrModule() as unknown as KitModule,
  },
  {
    id: "klever",
    icon: "https://stellar.creit.tech/wallet-icons/klever.png",
    name: "Klever",
    url: "https://klever.io/",
    note: "Browser extension.",
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/klever")).KleverModule() as unknown as KitModule,
  },
  {
    id: "onekey",
    name: "OneKey",
    url: "https://onekey.so/",
    note: "Browser extension.",
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/onekey")).OneKeyModule() as unknown as KitModule,
  },
  {
    id: "bitget",
    icon: "https://stellar.creit.tech/wallet-icons/bitget.png",
    name: "Bitget Wallet",
    url: "https://web3.bitget.com/",
    note: "Browser extension.",
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/bitget")).BitgetModule() as unknown as KitModule,
  },
];

const DEV_WALLET_ID = "dev-wallet";
const devSecretKey = (pk: string) => `ledgerline:dev-wallet:${pk}`;

/**
 * Development only: a wallet backed by a local keypair that answers exactly
 * like a SEP-53 extension (base64 signatures, signed XDR). It exercises the
 * wallet code path (decode, verify, sign-twice, on-chain key check) without an
 * extension. Never offered in production builds.
 */
function devWallet(): KitModule {
  const kpFor = (address?: string) => {
    const s = address ? localStorage.getItem(devSecretKey(address)) : null;
    if (!s) throw new Error("dev wallet: unknown address");
    return Keypair.fromSecret(s);
  };
  return {
    productId: DEV_WALLET_ID,
    productName: "Test wallet (dev only)",
    productIcon: "",
    productUrl: "",
    isAvailable: async () => true,
    async getAddress() {
      const kp = Keypair.random();
      localStorage.setItem(devSecretKey(kp.publicKey()), kp.secret());
      return { address: kp.publicKey() };
    },
    async signTransaction(xdr, opts) {
      const tx = TransactionBuilder.fromXDR(xdr, opts.networkPassphrase ?? Networks.TESTNET);
      tx.sign(kpFor(opts.address));
      return { signedTxXdr: tx.toXDR() };
    },
    async signMessage(message, opts) {
      const sig = kpFor(opts.address).sign(Buffer.from(sep53Payload(new TextEncoder().encode(message))));
      return { signedMessage: Buffer.from(sig).toString("base64") };
    },
  };
}

export function walletOptions(): WalletOption[] {
  if (!import.meta.env.DEV) return WALLETS;
  return [...WALLETS, { id: DEV_WALLET_ID, name: "Test wallet (dev only)", url: "", note: "A local key behind the wallet interface, for testing.", load: async () => devWallet() }];
}

const loaded = new Map<string, Promise<KitModule>>();
function moduleFor(id: string): Promise<KitModule> {
  const opt = walletOptions().find((w) => w.id === id);
  if (!opt) return Promise.reject(new Error(`Unknown wallet "${id}"`));
  let p = loaded.get(id);
  if (!p) {
    p = opt.load();
    loaded.set(id, p);
    p.catch(() => loaded.delete(id));
  }
  return p;
}

/** Which wallets look installed in this browser (each check capped at 1.5 s). */
export async function detectWallets(): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  await Promise.all(
    walletOptions().map(async (w) => {
      if (w.available && !w.available()) return void (out[w.id] = false);
      try {
        const m = await moduleFor(w.id);
        out[w.id] = await Promise.race([m.isAvailable(), new Promise<boolean>((r) => setTimeout(() => r(false), 1500))]);
      } catch {
        out[w.id] = false;
      }
    }),
  );
  return out;
}

const messageOf = (e: unknown) =>
  typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e);

/**
 * The kit asks the extension whether it is there before every request ("X is not connected" /
 * "X is not installed"), and freighter-api gives up on that question after 2 s. An extension
 * whose background worker is asleep, or that was just updated, can miss it although it was
 * detected a moment earlier. The check throws before anything is sent to the wallet, so a retry
 * can never ask the person twice.
 */
const NOT_REACHED = /is not (connected|installed)/i;
const WAKE_ATTEMPTS = 3;

async function withWallet<T>(m: KitModule, request: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (e) {
      if (attempt >= WAKE_ATTEMPTS || !NOT_REACHED.test(messageOf(e))) throw e;
      await m.isAvailable().catch(() => false); // a second knock usually wakes the extension
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
}

/** Kit modules reject with objects like { code, message }; turn them into readable errors. */
function walletError(e: unknown, walletName: string): Error {
  const msg = messageOf(e);
  if (/reject|denied|declin|cancel/i.test(msg)) return new Error(`You declined the request in ${walletName}.`);
  // The kit's words when the wallet's window was closed, or never unlocked, before an address was shared.
  if (/request access first/i.test(msg))
    return new Error(`${walletName} didn't share your address. Choose Connect again, then unlock the wallet and approve the request in its window.`);
  if (NOT_REACHED.test(msg))
    return new Error(`${walletName} isn't answering. Open the extension and unlock it, check it has an account set to Testnet, then reload this page and try again.`);
  return new Error(`${walletName}: ${msg}`);
}

const nameOf = (id: string) => walletOptions().find((w) => w.id === id)?.name ?? id;

export async function connectWallet(id: string): Promise<string> {
  const m = await moduleFor(id);
  try {
    const { address } = await withWallet(m, () => m.getAddress());
    if (!address || !/^G[A-Z2-7]{55}$/.test(address)) throw new Error("the wallet returned no Stellar address");
    await checkTestnet(m, nameOf(id));
    return address;
  } catch (e) {
    if (e instanceof WrongNetworkError) throw e;
    throw walletError(e, nameOf(id));
  }
}

export class WrongNetworkError extends Error {}

/**
 * Ledgerline runs on Stellar testnet. A wallet set to Mainnet would connect and then fail at the
 * first signature, so ask the wallet which network it is on and say how to fix it up front.
 * Wallets that cannot report their network are let through; signing still names the testnet.
 */
async function checkTestnet(m: KitModule, walletName: string) {
  if (!m.getNetwork) return;
  let passphrase: string | undefined;
  try {
    passphrase = (await m.getNetwork()).networkPassphrase;
  } catch {
    return;
  }
  if (passphrase && passphrase !== Networks.TESTNET)
    throw new WrongNetworkError(`${walletName} is set to ${passphrase === Networks.PUBLIC ? "Mainnet" : "another network"}. Switch it to Testnet in the wallet's settings, then connect again.`);
}

/** SEP-53 signMessage, decoded to the raw signature and verified against the address. */
export async function walletSignMessage(id: string, address: string, message: string): Promise<Uint8Array> {
  const m = await moduleFor(id);
  let encoded: string;
  try {
    encoded = (await withWallet(m, () => m.signMessage(message, { address, networkPassphrase: Networks.TESTNET }))).signedMessage;
  } catch (e) {
    throw walletError(e, nameOf(id));
  }
  const sig = decodeWalletSignature(encoded);
  const digest = Buffer.from(sep53Payload(new TextEncoder().encode(message)));
  if (!Keypair.fromPublicKey(address).verify(digest, Buffer.from(sig)))
    throw new Error(`${nameOf(id)} signed with another account, or in a way Ledgerline can't read. Switch it to ${shortKey(address)} and try again. If it already shows that account, use Freighter or a demo account.`);
  return sig;
}

const shortKey = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;

/** Whether this transaction carries a testnet signature made by `address` itself. */
export function signedBy(address: string, signedXdr: string): boolean {
  try {
    const tx = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET);
    const key = Keypair.fromPublicKey(address);
    return tx.signatures.some((s) => key.verify(tx.hash(), s.signature()));
  } catch {
    return false;
  }
}

/** A core `Signer` that asks the wallet to sign each transaction. */
export function walletSigner(id: string, address: string): Signer {
  return {
    publicKey: address,
    async sign(txXdr: string) {
      const m = await moduleFor(id);
      let signed: string | undefined;
      try {
        signed = (await withWallet(m, () => m.signTransaction(txXdr, { address, networkPassphrase: Networks.TESTNET }))).signedTxXdr;
      } catch (e) {
        throw walletError(e, nameOf(id));
      }
      // Freighter answers with neither a signature nor an error when its window goes away before anyone approved.
      if (!signed) throw new Error(`${nameOf(id)} closed without signing, so nothing was sent. Try again, then unlock the wallet and approve the request in its window.`);
      // Some wallets sign with whichever account they have open, whatever address they were asked for.
      if (!signedBy(address, signed))
        throw new Error(`${nameOf(id)} signed with another account or network, so nothing was sent. Switch it to ${shortKey(address)}, on Testnet, and try again.`);
      return signed;
    },
  };
}
