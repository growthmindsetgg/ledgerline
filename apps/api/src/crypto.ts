/**
 * At-rest encryption for sensitive columns (salaries, expense amounts, operator
 * keys). AES-256-GCM with a server key from LEDGERLINE_DATA_KEY or, if unset,
 * a key generated once into .secrets/data-key (gitignored).
 *
 * Format: base64(iv[12] || tag[16] || ciphertext).
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

/** Money helpers: amounts are bigint base units stored as encrypted decimal strings. */
export const encAmount = (v: bigint) => encrypt(v.toString());
export const decAmount = (blob: string) => BigInt(decrypt(blob));
