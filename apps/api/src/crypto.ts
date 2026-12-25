/**
 * At-rest encryption for sensitive columns (salaries, expense amounts, operator
 * keys). AES-256-GCM with a server key from LEDGERLINE_DATA_KEY or, if unset,
 * a key generated once into .secrets/data-key (gitignored).
 *
 * Format: base64(iv[12] || tag[16] || ciphertext).
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HTTPException } from "hono/http-exception";
import { REPO_ROOT } from "@ledgerline/core/node";

function loadKey(): Buffer {
  const env = process.env.LEDGERLINE_DATA_KEY;
  if (env) {
    const k = Buffer.from(env, "base64");
    if (k.length !== 32) throw new Error("LEDGERLINE_DATA_KEY must be 32 bytes, base64");
    return k;
  }
  const p = join(REPO_ROOT, ".secrets", "data-key");
  if (!existsSync(p)) {
    mkdirSync(join(REPO_ROOT, ".secrets"), { recursive: true });
    writeFileSync(p, randomBytes(32).toString("base64"));
  }
  return Buffer.from(readFileSync(p, "utf8").trim(), "base64");
}

let key: Buffer | null = null;
const k = () => (key ??= loadKey());

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k(), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}

export function decrypt(blob: string): string {
  const buf = Buffer.from(blob, "base64");
  const d = createDecipheriv("aes-256-gcm", k(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}

/** The same, for a file: iv || tag || ciphertext, as bytes. */
export function encryptBytes(plain: Uint8Array): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k(), iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function decryptBytes(blob: Uint8Array): Buffer {
  const buf = Buffer.from(blob);
  const d = createDecipheriv("aes-256-gcm", k(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
}

/**
 * What an amount belongs to. It is sealed into the ciphertext, so an amount copied onto another row, or a row pointed
 * at someone else, no longer opens. A payslip names its payee: changing who it pays makes it unpayable.
 */
export const of = {
  salary: (e: { workspace_id: string; user_id: string; stellar_address: string }) => `salary|${e.workspace_id}|${e.user_id}|${e.stellar_address}`,
  payslip: (i: { id: string; employee_id: string; recipient_address: string }) => `payslip|${i.id}|${i.employee_id}|${i.recipient_address}`,
  claim: (e: { id: string; employee_user_id: string }) => `claim|${e.id}|${e.employee_user_id}`,
  /** Why a claim passed, waits or was turned down, in words. */
  why: (e: { id: string; employee_user_id: string }) => `why|${e.id}|${e.employee_user_id}`,
  /** What the server read on the claim's receipt. */
  reading: (e: { id: string }) => `reading|${e.id}`,
  /** Everything that was read from an uploaded receipt, before anyone claims it. */
  upload: (u: { id: string; user_id: string }) => `upload|${u.id}|${u.user_id}`,
  limit: (p: { workspace_id: string; category: string }, which: "claim" | "month" | "receipt" | "auto") => `limit|${p.workspace_id}|${p.category}|${which}`,
  autoMonth: (w: { id: string }) => `auto-month|${w.id}`,
  subscription: (s: { id: string }) => `subscription|${s.id}`,
};

/** Marks a value sealed to its row. Older ones are sealed when the database is opened (db.ts). */
export const SEALED = "v2:";

function seal(plain: string, belongsTo: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k(), iv).setAAD(Buffer.from(belongsTo));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return SEALED + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}

function unseal(blob: string, belongsTo: string): string {
  if (!blob.startsWith(SEALED)) throw new Error("not sealed to its row");
  const buf = Buffer.from(blob.slice(SEALED.length), "base64");
  const d = createDecipheriv("aes-256-gcm", k(), buf.subarray(0, 12)).setAAD(Buffer.from(belongsTo));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}

const logUnopened = (belongsTo: string, e: unknown) => console.error(`[sealed] ${belongsTo.split("|").slice(0, 2).join(" ")}: ${e instanceof Error ? e.message : e}`);

/** Money: bigint base units, stored as encrypted decimal strings that open only for the row they were written for. */
export const encAmount = (v: bigint, belongsTo: string): string => seal(v.toString(), belongsTo);

export function decAmount(blob: string, belongsTo: string): bigint {
  try {
    return BigInt(unseal(blob, belongsTo));
  } catch (e) {
    logUnopened(belongsTo, e);
    throw new HTTPException(409, { message: "An amount in the database was changed outside Ledgerline, so it can't be used. Nothing was paid. Restore the database or enter the amount again." });
  }
}

/**
 * Words that quote amounts, such as "month total 212.40 within 600.00". They are shown and never paid from, so unlike an
 * amount, one that can't be opened doesn't stop the page, and one written before they were sealed is shown as it is.
 */
export const encText = seal;

export function decText(stored: string, belongsTo: string): string {
  if (!stored.startsWith(SEALED)) return stored;
  try {
    return unseal(stored, belongsTo);
  } catch (e) {
    logUnopened(belongsTo, e);
    return "This note was changed outside Ledgerline, so it can't be shown.";
  }
}

/**
 * What was read from an uploaded receipt, or null if it isn't what the server wrote for that upload. It decides whether a
 * claim needs a person, so unlike the words above, one that isn't sealed is not taken as it is.
 */
export function decReading(stored: string, belongsTo: string): string | null {
  try {
    return unseal(stored, belongsTo);
  } catch (e) {
    logUnopened(belongsTo, e);
    return null;
  }
}

/** A claim's policy checks as stored: which rules passed stays readable, what they say about its amount doesn't. */
export const encChecks = (checks: { detail: string }[], belongsTo: string): string => JSON.stringify(checks.map((c) => ({ ...c, detail: encText(c.detail, belongsTo) })));
export const decChecks = (stored: string, belongsTo: string) => (JSON.parse(stored) as { detail: string }[]).map((c) => ({ ...c, detail: decText(c.detail, belongsTo) }));

/**
 * What the sessions table keeps in place of a sign-in token. Reading the table signs nobody in, and without the server
 * key nobody can write a session of their own.
 */
export const sessionKey = (token: string) => createHmac("sha256", k()).update(`session|${token}`).digest("base64url");
