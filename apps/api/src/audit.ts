/**
 * Append-only, hash-chained audit log per workspace. Each event's hash covers
 * the previous hash, so editing or deleting any row breaks verification from
 * that row on. The latest head is periodically anchored on chain
 * (AuditAnchor contract), so the server cannot rewrite history it has anchored.
 *
 * Audit bodies never contain plaintext amounts; they reference the encrypted
 * records and on-chain tx hashes. Amounts stay readable to the auditor through
 * the confidential token's auditor channel.
 */
import { createHash } from "node:crypto";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { AUDIT_GENESIS, NetworkClient, TESTNET, canonicalJson, secretSigner, type AuditEventBody } from "@ledgerline/core";
import { enqueueAlert } from "./alerts.ts";
import { chainContext, withLock } from "./chain.ts";
import { decrypt } from "./crypto.ts";
import { now, type DB } from "./db.ts";
import { recordJob } from "./jobs.ts";

function hashEvent(prev: string, body: AuditEventBody): string {
  // Same construction as core's chainHash (sha256(prev || canonical(body))), synchronous for SQLite transactions.
  return createHash("sha256").update(prev).update(canonicalJson(body)).digest("hex");
}

export function appendAudit(
  db: DB,
  workspaceId: string,
  actor: string,
  action: string,
  subject: string,
  data: Record<string, unknown> = {},
): AuditEventBody & { hash: string } {
  // Read-head-then-insert races when several server instances append at once; the
  // (workspace_id, seq) primary key turns the race into a conflict, so retry on a fresh head.
  for (let attempt = 1; ; attempt++) {
    try {
      const ev = appendOnce(db, workspaceId, actor, action, subject, data);
      // Email/Telegram alert, queued in the same transaction as the event (alerts.ts). Never throws.
      enqueueAlert(db, { workspaceId, actor, action, subject, data });
      return ev;
    } catch (e) {
      if (attempt >= 5 || !/UNIQUE|PRIMARY KEY|constraint/i.test(String((e as Error).message))) throw e;
    }
  }
}

function appendOnce(
  db: DB,
  workspaceId: string,
  actor: string,
  action: string,
  subject: string,
  data: Record<string, unknown>,
): AuditEventBody & { hash: string } {
  const last = db
    .prepare("SELECT seq, hash FROM audit_events WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1")
    .get(workspaceId) as { seq: number; hash: string } | undefined;
  const body: AuditEventBody = { seq: (last?.seq ?? 0) + 1, workspaceId, actor, action, subject, data, at: now() };
  const hash = hashEvent(last?.hash ?? AUDIT_GENESIS, body);
  db.prepare("INSERT INTO audit_events (workspace_id, seq, body_json, hash) VALUES (?, ?, ?, ?)").run(
    workspaceId,
    body.seq,
    canonicalJson(body),
    hash,
  );
  return { ...body, hash };
}

export interface AuditRow {
  seq: number;
  body: AuditEventBody;
  hash: string;
  anchoredTx: string | null;
}

export function listAudit(db: DB, workspaceId: string): AuditRow[] {
  const rows = db
    .prepare("SELECT seq, body_json, hash, anchored_tx FROM audit_events WHERE workspace_id = ? ORDER BY seq")
    .all(workspaceId) as { seq: number; body_json: string; hash: string; anchored_tx: string | null }[];
  return rows.map((r) => ({ seq: r.seq, body: JSON.parse(r.body_json), hash: r.hash, anchoredTx: r.anchored_tx }));
}

/**
 * An entry as it may be shown. The reason of a failed payment used to say how much was set aside or what the company
 * held, and managers and auditors read this log. The stored text stays as it is, because the hash covers it.
 */
export function withoutAmounts(row: AuditRow): AuditRow {
  const data = row.body.data as { error?: unknown } | null;
  if (typeof data?.error !== "string") return row;
  const error = /private balance.*is available|insufficient confidential balance/i.test(data.error)
    ? "the company's private balance doesn't cover this payment"
    : data.error.replace(/ operator's allowance has .* left; /, " operator's allowance doesn't cover this payment; ");
  return { ...row, body: { ...row.body, data: { ...data, error } } };
}

/** Recompute the chain; returns the first broken seq, or null if intact. */
export function verifyAudit(db: DB, workspaceId: string): { ok: boolean; brokenAt: number | null; head: string } {
  let prev = AUDIT_GENESIS;
  for (const r of listAudit(db, workspaceId)) {
    if (hashEvent(prev, r.body) !== r.hash) return { ok: false, brokenAt: r.seq, head: prev };
    prev = r.hash;
  }
  return { ok: true, brokenAt: null, head: prev };
}

/**
 * Recompute only what was added since the last anchor. The anchor job runs every few minutes for every company,
 * and everything up to the last anchored hash is already fixed on chain: verifyAudit (the Audit page) checks that part.
 */
export function verifySinceAnchor(db: DB, workspaceId: string): { ok: boolean; brokenAt: number | null; checked: number } {
  const last = db
    .prepare("SELECT seq, hash FROM audit_events WHERE workspace_id = ? AND anchored_tx IS NOT NULL ORDER BY seq DESC LIMIT 1")
    .get(workspaceId) as { seq: number; hash: string } | undefined;
  const rows = db
    .prepare("SELECT seq, body_json, hash FROM audit_events WHERE workspace_id = ? AND seq > ? ORDER BY seq")
    .all(workspaceId, last?.seq ?? 0) as { seq: number; body_json: string; hash: string }[];
  let prev = last?.hash ?? AUDIT_GENESIS;
  for (const r of rows) {
    if (hashEvent(prev, JSON.parse(r.body_json)) !== r.hash) return { ok: false, brokenAt: r.seq, checked: rows.length };
    prev = r.hash;
  }
  return { ok: true, brokenAt: null, checked: rows.length };
}

/** Workspaces whose newest event isn't anchored yet. */
export function unanchoredWorkspaces(db: DB): string[] {
  const rows = db
    .prepare(
      `SELECT w.id FROM workspaces w
       JOIN audit_events e ON e.workspace_id = w.id AND e.seq = (SELECT MAX(seq) FROM audit_events WHERE workspace_id = w.id)
       WHERE w.anchor_writer_secret_enc IS NOT NULL AND e.anchored_tx IS NULL`,
    )
    .all() as { id: string }[];
  return rows.map((r) => r.id);
}

/** The 32-byte stream id used on chain: sha256(workspace id). */
export const anchorStreamId = (workspaceId: string) => createHash("sha256").update(workspaceId).digest();

/**
 * Anchor the current head of one workspace's log. The writer is a per-workspace
 * key held by the server (registered once as the stream's only writer).
 */
export async function anchorWorkspace(db: DB, workspaceId: string): Promise<string | null> {
  const ws = db
    .prepare("SELECT anchor_writer_secret_enc, anchor_registered FROM workspaces WHERE id = ?")
    .get(workspaceId) as { anchor_writer_secret_enc: string | null; anchor_registered: number } | undefined;
  if (!ws?.anchor_writer_secret_enc) return null;
  const head = db
    .prepare("SELECT seq, hash, anchored_tx FROM audit_events WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1")
    .get(workspaceId) as { seq: number; hash: string; anchored_tx: string | null } | undefined;
  if (!head || head.anchored_tx) return null;
  const v = verifySinceAnchor(db, workspaceId);
  if (!v.ok) throw new Error(`audit chain broken at seq ${v.brokenAt}; refusing to anchor`);

  const ctx = await chainContext();
  const secret = decrypt(ws.anchor_writer_secret_enc);
  const signer = secretSigner(secret, TESTNET);
  const client = new NetworkClient({
    rpcUrl: TESTNET.rpcUrl,
    networkPassphrase: TESTNET.passphrase,
    contracts: { token: "", verifier: ctx.d.verifier, auditor: ctx.d.auditorRegistry },
  });
  const stream = xdr.ScVal.scvBytes(anchorStreamId(workspaceId));
  return withLock(signer.publicKey, async () => {
    if (!ws.anchor_registered) {
      await client.invoke(ctx.d.auditAnchor, "register", [stream, new Address(Keypair.fromSecret(secret).publicKey()).toScVal()], signer);
      db.prepare("UPDATE workspaces SET anchor_registered = 1 WHERE id = ?").run(workspaceId);
    }
    const r = await client.invoke(
      ctx.d.auditAnchor,
      "anchor",
      [stream, xdr.ScVal.scvU64(new xdr.Uint64(BigInt(head.seq))), xdr.ScVal.scvBytes(Buffer.from(head.hash, "hex"))],
      signer,
    );
    db.prepare("UPDATE audit_events SET anchored_tx = ? WHERE workspace_id = ? AND seq = ?").run(r.hash, workspaceId, head.seq);
    return r.hash;
  });
}

/** Anchor every workspace with unanchored events (a Vercel cron calls this every 5 minutes). */
export async function anchorTick(db: DB): Promise<{ anchored: number; errors: number }> {
  const done = { anchored: 0, errors: 0 };
  for (const id of unanchoredWorkspaces(db)) {
    try {
      const tx = await anchorWorkspace(db, id);
      if (!tx) continue;
      done.anchored++;
      console.log(`[anchor] ${id} → ${tx}`);
    } catch (e) {
      done.errors++;
      console.error(`[anchor] ${id}:`, (e as Error).message);
    }
  }
  return done;
}

/** Background job for the long-running Node server. */
export function startAnchorJob(db: DB, everyMs = 5 * 60_000): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await recordJob(db, "anchor", () => anchorTick(db), (r) => r.errors);
    } catch (e) {
      console.error("[anchor]", (e as Error).message);
    } finally {
      busy = false;
    }
  };
  const h = setInterval(tick, everyMs);
  return () => clearInterval(h);
}
