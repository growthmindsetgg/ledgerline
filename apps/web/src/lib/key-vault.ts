/**
 * Keeps a wallet user's confidential keys for this tab across a reload, so refreshing a page
 * doesn't ask the wallet to sign again.
 *
 * What is stored: the secret spending scalar, encrypted with AES-GCM, in sessionStorage (this tab only,
 * gone when the tab closes). The AES key is non-extractable and lives in IndexedDB, so neither store
 * is enough alone and copying sessionStorage out reveals nothing. Entries last 12 hours and are
 * dropped on sign-out and when the person is forgotten on this device.
 *
 * What it can't do: these keys read this person's amounts and build proofs. Every transaction still
 * needs the Stellar signature, which only the wallet can make. Script running in the page could use
 * the keys while they are here, as it could when they were in memory only.
 *
 * Every failure here (private mode, no IndexedDB, quota) means "not remembered": the app asks the
 * wallet to sign, as before.
 */
import { deserializeKeys, serializeKeys, type KeyPair, type SerializedKeyPair } from "@ledgerline/core";

const DB = "ledgerline-vault";
const STORE = "keys";
const PREFIX = "ledgerline:vault:";
const MAX_AGE_MS = 12 * 3_600_000;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error("key storage is blocked"));
  });
}

async function withStore<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

/** This browser's wrapping key, made on first use. `add` keeps the first one if two tabs race. */
async function wrappingKey(create: boolean): Promise<CryptoKey | null> {
  const get = () => withStore<CryptoKey | undefined>("readonly", (s) => s.get("wrap") as IDBRequest<CryptoKey | undefined>);
  const have = await get();
  if (have || !create) return have ?? null;
  const made = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await withStore("readwrite", (s) => s.add(made, "wrap")).catch(() => {});
  return (await get()) ?? null;
}

const entry = (address: string, token: string) => `${PREFIX}${address}:${token}`;
const aad = (address: string, token: string) => new TextEncoder().encode(`${address}:${token}`);
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function rememberKeys(address: string, token: string, keys: KeyPair): Promise<void> {
  try {
    const key = await wrappingKey(true);
    if (!key) return;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify(serializeKeys(keys)));
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(address, token) }, key, plain));
    sessionStorage.setItem(entry(address, token), JSON.stringify({ at: Date.now(), iv: b64(iv), data: b64(data) }));
  } catch {
    /* not remembered: the wallet is asked again after a reload */
  }
}

/** The keys kept for this account and token in this tab, or null. */
export async function recallKeys(address: string, token: string): Promise<KeyPair | null> {
  const name = entry(address, token);
  try {
    const raw = sessionStorage.getItem(name);
    if (!raw) return null;
    const { at, iv, data } = JSON.parse(raw) as { at: number; iv: string; data: string };
    const key = Date.now() - at < MAX_AGE_MS ? await wrappingKey(false) : null;
    if (!key) {
      sessionStorage.removeItem(name);
      return null;
    }
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: aad(address, token) }, key, unb64(data));
    return deserializeKeys(JSON.parse(new TextDecoder().decode(plain)) as SerializedKeyPair);
  } catch {
    try {
      sessionStorage.removeItem(name);
    } catch {
      /* storage unavailable */
    }
    return null;
  }
}

/** Drop the kept keys: one person's, or everyone's in this tab. */
export function forgetKeys(address?: string): void {
  try {
    const start = address ? `${PREFIX}${address}:` : PREFIX;
    for (const k of Object.keys(sessionStorage)) if (k.startsWith(start)) sessionStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
}
