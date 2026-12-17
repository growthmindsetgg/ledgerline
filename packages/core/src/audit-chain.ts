/**
 * Tamper-evident audit log: each event's hash commits to the previous hash.
 *
 *   hash_0 = sha256(GENESIS || canonical(event_0))
 *   hash_n = sha256(hash_{n-1} || canonical(event_n))
 *
 * The API anchors (seq, hash) on chain via the AuditAnchor contract. A verifier
 * replays the events, recomputes the chain and compares with the anchor.
 */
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

async function sha256Hex(data: string): Promise<string> {
  const bytes = new TextEncoder().encode(data);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function chainHash(prevHash: string, event: AuditEventBody): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(prevHash)) throw new Error("prevHash must be 64 hex chars");
  return sha256Hex(prevHash + canonicalJson(event));
}

export interface AuditVerifyResult {
  ok: boolean;
  head: string;
  brokenAtSeq?: number;
}

/** Recompute a chain of (event, storedHash) pairs. Returns where it breaks, if anywhere. */
export async function verifyAuditChain(
  rows: { event: AuditEventBody; hash: string }[],
): Promise<AuditVerifyResult> {
  let prev = AUDIT_GENESIS;
  for (const row of rows) {
    const h = await chainHash(prev, row.event);
    if (h !== row.hash) return { ok: false, head: prev, brokenAtSeq: row.event.seq };
    prev = h;
  }
  return { ok: true, head: prev };
}
