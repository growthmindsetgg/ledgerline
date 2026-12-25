/**
 * Tamper-evident audit log: each event's hash commits to the previous hash.
 *
 *   hash_0 = sha256(GENESIS || canonical(event_0))
 *   hash_n = sha256(hash_{n-1} || canonical(event_n))
 *
 * The API anchors (seq, hash) on chain via the AuditAnchor contract. A verifier
 * replays the events, recomputes the chain and compares with the anchor.
 */
import { hash } from "@stellar/stellar-sdk";

export const AUDIT_GENESIS = "0".repeat(64);

export interface AuditEventBody {
  seq: number;
  workspaceId: string;
  actor: string;
  action: string;
  subject: string;
  data: unknown;
  at: string; // ISO timestamp
}

/** Deterministic JSON: object keys sorted recursively; bigint as decimal string. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) out[k] = sortKeys((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

/** Not async, so it also works inside a database transaction. A damaged `prevHash` gives a hash that won't match, not an error. */
export function chainHash(prevHash: string, event: AuditEventBody): string {
  return hash(Buffer.from(prevHash + canonicalJson(event))).toString("hex");
}
