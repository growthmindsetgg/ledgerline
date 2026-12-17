/**
 * Local identities ("people on this device"). Each is a Stellar keypair kept
 * in this browser's localStorage, so one judge can play owner, manager,
 * employee and auditor side by side. Testnet only: a production build would
 * use a wallet (SEP-53 signMessage) and never hold raw secrets in storage.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { sep53Payload } from "@ledgerline/core";

export interface Identity {
  name: string;
  publicKey: string;
  secret: string;
}

const KEY = "ledgerline:identities";
const ACTIVE = "ledgerline:active";

export function listIdentities(): Identity[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as Identity[];
  } catch {
    return [];
  }
}

export function createIdentity(name: string): Identity {
  const kp = Keypair.random();
  const id = { name: name.trim(), publicKey: kp.publicKey(), secret: kp.secret() };
  localStorage.setItem(KEY, JSON.stringify([...listIdentities(), id]));
  return id;
}

export function removeIdentity(publicKey: string): void {
  localStorage.setItem(KEY, JSON.stringify(listIdentities().filter((i) => i.publicKey !== publicKey)));
  if (activeKey() === publicKey) localStorage.removeItem(ACTIVE);
}

export const activeKey = () => localStorage.getItem(ACTIVE);
export const setActiveKey = (k: string | null) => (k ? localStorage.setItem(ACTIVE, k) : localStorage.removeItem(ACTIVE));

/** Sign a sign-in message the SEP-53 way: ed25519 over sha256(prefix || message). */
export function signMessage(id: Identity, message: string): string {
  const sig = Keypair.fromSecret(id.secret).sign(Buffer.from(sep53Payload(new TextEncoder().encode(message))));
  return Buffer.from(sig).toString("base64");
}

// Per-identity API session tokens.
const tokenKey = (pk: string) => `ledgerline:token:${pk}`;
export const loadToken = (pk: string) => localStorage.getItem(tokenKey(pk));
export const saveToken = (pk: string, t: string | null) => (t ? localStorage.setItem(tokenKey(pk), t) : localStorage.removeItem(tokenKey(pk)));

// Auditor keys: generated in the owner's browser; handed to the auditor only via the invite link fragment.
// Stored per identity, so other people on this device cannot read it through the app.
const auditorKey = (pk: string, ws: string) => `ledgerline:auditor:${pk}:${ws}`;
export const loadAuditorSecret = (pk: string, ws: string) => localStorage.getItem(auditorKey(pk, ws));
export const saveAuditorSecret = (pk: string, ws: string, hex: string) => localStorage.setItem(auditorKey(pk, ws), hex);
