/**
 * At-rest encryption for sensitive columns (salaries, expense amounts, the texts
 * that quote them, operator keys). AES-256-GCM with a server key from
 * LEDGERLINE_DATA_KEY or, if unset, a key generated once into .secrets/data-key
 * (gitignored).
 *
 * Format: base64(iv[12] || tag[16] || ciphertext).
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  mkdirSync(join(REPO_ROOT, ".secrets"), { recursive: true });
  try {
    // Only where there is none yet: of two servers starting together, the second reads the first one's key.
    writeFileSync(p, randomBytes(32).toString("base64"), { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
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
  /** Its own label, so that a request copied over someone's salary doesn't open there. */
  payRequest: (e: { workspace_id: string; user_id: string; stellar_address: string }) => `pay-request|${e.workspace_id}|${e.user_id}|${e.stellar_address}`,
  companyPolicy: (p: { workspace_id: string; version: number }) => `company-policy|${p.workspace_id}|${p.version}`,
  payslip: (i: { id: string; employee_id: string; recipient_address: string }) => `payslip|${i.id}|${i.employee_id}|${i.recipient_address}`,
  payReason: (i: { id: string }) => `pay-reason|${i.id}`,
  deduction: (d: { id: string; employee_id: string }, which: "amount" | "reason") => `deduction-${which}|${d.id}|${d.employee_id}`,
  claim: (e: { id: string; employee_user_id: string }) => `claim|${e.id}|${e.employee_user_id}`,
  /** What the server read on the claim's receipt. */
  reading: (e: { id: string }) => `reading|${e.id}`,
  limit: (p: { workspace_id: string; category: string }, which: "claim" | "month" | "receipt" | "auto") => `limit|${p.workspace_id}|${p.category}|${which}`,
  autoMonth: (w: { id: string }) => `auto-month|${w.id}`,
  ownerOver: (w: { id: string }) => `owner-over|${w.id}`,
  newShopOver: (w: { id: string }) => `new-shop-over|${w.id}`,
  /** Spending caps, of a role and of one person. */
  roleCap: (r: { id: string }, which: "week" | "month") => `role-cap|${r.id}|${which}`,
  personCap: (m: { workspace_id: string; user_id: string }, which: "week" | "month") => `person-cap|${m.workspace_id}|${m.user_id}|${which}`,
  subscription: (s: { id: string }) => `subscription|${s.id}`,
  /** Texts that quote amounts: what was read on an uploaded receipt, and a claim's checks, purpose and decision. */
  upload: (u: { id: string }) => `upload|${u.id}`,
  claimText: (e: { id: string }, which: "checks" | "description" | "reason") => `claim-${which}|${e.id}`,
};

/** Marks an amount sealed to its row. Older ones are sealed when the database is opened (db.ts). */
export const SEALED = "v2:";

/** Encrypted, and opens only for the row it was written for. */
export function encText(plain: string, belongsTo: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k(), iv).setAAD(Buffer.from(belongsTo));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return SEALED + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}

function unseal(blob: string, belongsTo: string, refusal: string): string {
  try {
    if (!blob.startsWith(SEALED)) throw new Error("not sealed to its row");
    const buf = Buffer.from(blob.slice(SEALED.length), "base64");
    const d = createDecipheriv("aes-256-gcm", k(), buf.subarray(0, 12)).setAAD(Buffer.from(belongsTo));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
  } catch (e) {
    console.error(`[amount] ${belongsTo.split("|").slice(0, 2).join(" ")}: ${e instanceof Error ? e.message : e}`);
    throw new HTTPException(409, { message: refusal });
  }
}

export const decText = (blob: string, belongsTo: string) =>
  unseal(blob, belongsTo, "A claim's details in the database were changed outside Ledgerline, so they can't be shown. Restore the database.");

/** Money: bigint base units, stored as encrypted decimal strings. */
export const encAmount = (v: bigint, belongsTo: string) => encText(v.toString(), belongsTo);
export const decAmount = (blob: string, belongsTo: string) =>
  BigInt(unseal(blob, belongsTo, "An amount in the database was changed outside Ledgerline, so it can't be used. Nothing was paid. Restore the database or enter the amount again."));

/** Masks anything that looks like a money figure, in the texts that stay readable: payment errors, the log, alerts. */
export function scrubAmounts(s: string): string {
  return s
    .replace(/[$€£¥]\s?\d[\d,]*(\.\d+)?/g, "[amount hidden]")
    .replace(/\b\d[\d,]*(\.\d+)?\s?(t?USDC|USD|XLM|EUR|GBP)\b/gi, "[amount hidden]")
    .replace(/\b\d{1,3}(,\d{3})+(\.\d+)?\b/g, "[amount hidden]")
    .replace(/\b\d+\.\d{2,7}\b/g, "[amount hidden]")
    // The wallet's own words, in the token's smallest unit (InsufficientBalanceError).
    .replace(/\bneed \d+, have \d+/g, "need [amount hidden], have [amount hidden]");
}

/**
 * What the sessions table keeps in place of a sign-in token. Reading the table signs nobody in, and without the server
 * key nobody can write a session of their own.
 */
export const sessionKey = (token: string) => createHmac("sha256", k()).update(`session|${token}`).digest("base64url");
