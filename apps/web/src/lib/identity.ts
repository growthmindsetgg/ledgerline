/**
 * People on this device. Two kinds:
 * - demo: a Stellar testnet keypair kept in this browser's localStorage, so
 *   one judge can play owner, manager, employee and auditor side by side;
 * - wallet: an external Stellar wallet (Freighter, xBull, ...). Only its
 *   address and wallet id are stored; every signature comes from the wallet.
 */
import { assertOurs } from "./confirm";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET, secretSigner, sep53Payload, type Signer } from "@ledgerline/core";
import { forgetKeys } from "./key-vault";
import { WANTED } from "./session-rules";
import { walletSignMessage, walletSigner } from "./wallets";

export interface DemoIdentity {
  kind: "demo";
  name: string;
  publicKey: string;
  secret: string;
}
export interface WalletIdentity {
  kind: "wallet";
  name: string;
  publicKey: string;
  walletId: string;
}
export type Identity = DemoIdentity | WalletIdentity;

const KEY = "ledgerline:identities";
const ACTIVE = "ledgerline:active";

export function listIdentities(): Identity[] {
  try {
    // Entries saved before wallets existed have no kind: they are demo keys.
    return (JSON.parse(localStorage.getItem(KEY) ?? "[]") as Identity[]).map((i) => (i.kind ? i : { ...(i as Omit<DemoIdentity, "kind">), kind: "demo" }));
  } catch {
    return [];
  }
}

export function createIdentity(name: string): DemoIdentity {
  const kp = Keypair.random();
  const id: DemoIdentity = { kind: "demo", name: name.trim(), publicKey: kp.publicKey(), secret: kp.secret() };
  localStorage.setItem(KEY, JSON.stringify([...listIdentities(), id]));
  sessionStorage.removeItem(WANTED); // a link that was waiting for a sign-in can't have been meant for a new person
  return id;
}

/** Remember a connected wallet (address and wallet id only); replaces an earlier entry for the same address. */
export function addWalletIdentity(name: string, publicKey: string, walletId: string): WalletIdentity {
  const id: WalletIdentity = { kind: "wallet", name: name.trim(), publicKey, walletId };
  localStorage.setItem(KEY, JSON.stringify([...listIdentities().filter((i) => i.publicKey !== publicKey), id]));
  return id;
}

/** Signs this person's transactions: the local key for demo accounts, the wallet otherwise. */
export function identitySigner(id: Identity): Signer {
  return id.kind === "demo" ? secretSigner(id.secret, TESTNET) : walletSigner(id.walletId, id.publicKey);
}

export function removeIdentity(publicKey: string): void {
  endSession(publicKey);
  localStorage.setItem(KEY, JSON.stringify(listIdentities().filter((i) => i.publicKey !== publicKey)));
  for (const store of [sessionStorage, localStorage]) if (store.getItem(ACTIVE) === publicKey) store.removeItem(ACTIVE);
  forgetKeys(publicKey);
}

/**
 * Who is using this tab. Kept per tab, so a reload can't turn it into the person chosen in another tab; a new
 * tab opens as the person last chosen anywhere. "" means this tab signed out.
 */
export function activeKey(): string | null {
  const here = sessionStorage.getItem(ACTIVE);
  if (here === "") return null;
  // Without a saved session they signed out in another tab.
  return here && loadToken(here) ? here : localStorage.getItem(ACTIVE);
}
export function setActiveKey(k: string | null): void {
  if (k) {
    sessionStorage.setItem(ACTIVE, k);
    localStorage.setItem(ACTIVE, k);
    return;
  }
  const was = sessionStorage.getItem(ACTIVE) ?? localStorage.getItem(ACTIVE);
  if (!was) return;
  sessionStorage.setItem(ACTIVE, "");
  if (localStorage.getItem(ACTIVE) === was) localStorage.removeItem(ACTIVE); // another tab's person stays the first guess
}

/** Sign a message the SEP-53 way (ed25519 over sha256(prefix || message)); returns the raw signature. */
export async function signMessageRaw(id: Identity, message: string): Promise<Uint8Array> {
  if (id.kind === "wallet") return walletSignMessage(id.walletId, id.publicKey, message);
  return new Uint8Array(Keypair.fromSecret(id.secret).sign(Buffer.from(sep53Payload(new TextEncoder().encode(message)))));
}

/** Sign one of the server's own texts (a sign-in, or an action to confirm), base64 as the API expects. */
export async function signMessage(id: Identity, message: string): Promise<string> {
  return Buffer.from(await signMessageRaw(id, assertOurs(message))).toString("base64");
}

// Per-identity API session tokens.
const tokenKey = (pk: string) => `ledgerline:token:${pk}`;
export const loadToken = (pk: string) => localStorage.getItem(tokenKey(pk));
export const saveToken = (pk: string, t: string | null) => (t ? localStorage.setItem(tokenKey(pk), t) : localStorage.removeItem(tokenKey(pk)));

/** Sign out: the token is gone from this device and stops working on the server. */
export function endSession(pk: string): void {
  const token = loadToken(pk);
  saveToken(pk, null);
  if (token) void fetch("/api/auth/sign-out", { method: "POST", headers: { authorization: `Bearer ${token}` }, keepalive: true }).catch(() => {});
}

// Auditor keys: generated in the owner's browser; handed to the auditor only via the invite link fragment.
// Stored per identity, so other people on this device cannot read it through the app.
const auditorKey = (pk: string, ws: string) => `ledgerline:auditor:${pk}:${ws}`;
export const loadAuditorSecret = (pk: string, ws: string) => localStorage.getItem(auditorKey(pk, ws));
export const saveAuditorSecret = (pk: string, ws: string, hex: string) => localStorage.setItem(auditorKey(pk, ws), hex);

/**
 * Which way someone came in on this device: as a company (create or open one) or as an
 * employee (join with an invite). Only routes the first screens; roles still come from memberships.
 */
export type EntryIntent = "company" | "employee";
const INTENT = "ledgerline:intent";
export const loadIntent = (): EntryIntent => (localStorage.getItem(INTENT) === "employee" ? "employee" : "company");
export const saveIntent = (i: EntryIntent) => localStorage.setItem(INTENT, i);
