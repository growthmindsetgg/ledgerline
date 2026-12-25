/**
 * Append-only, hash-chained audit log per workspace. Each event's hash covers
 * the previous hash, so editing or deleting any row breaks verification from
 * that row on. The latest head is periodically anchored on chain
 * (AuditAnchor contract), so the server cannot rewrite history it has anchored.
 *
 * Audit bodies never contain a salary, a payment or a claim's amount; they
 * reference the encrypted records and on-chain tx hashes. Amounts stay readable
 * to the auditor through the confidential token's auditor channel. The one
 * exception is on purpose: changed policy limits are logged in full.
 */
import { createHash } from "node:crypto";
import { Address, Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { HTTPException } from "hono/http-exception";
import { AUDIT_GENESIS, NetworkClient, TESTNET, canonicalJson, chainHash, secretSigner, sipErrorCode, sipRead, type AuditEventBody } from "@ledgerline/core";
import { enqueueAlert } from "./alerts.ts";
import { chainContext, withLock } from "./chain.ts";
import { decrypt, scrubAmounts } from "./crypto.ts";
import { now, type DB } from "./db.ts";
import { recordJob } from "./jobs.ts";

/**
 * Words people type and payment errors can quote amounts, and an entry can't be changed later, so they are masked first.
 * People also write "500" for an amount, so what they type loses every number: the claim keeps the full text, encrypted.
 */
const masked = (key: string, v: unknown): unknown => {
  if (typeof v !== "string") return v;
  if (key === "note" || key === "reason") return scrubAmounts(v).replace(/\p{Nd}+([.,]\p{Nd}+)*/gu, "[number hidden]");
  return key === "error" ? scrubAmounts(v) : v;
};

export function appendAudit(
  db: DB,
  workspaceId: string,
  actor: string,
  action: string,
  subject: string,
  data: Record<string, unknown> = {},
): AuditEventBody & { hash: string } {
  data = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, masked(k, v)]));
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
  const hash = chainHash(last?.hash ?? AUDIT_GENESIS, body);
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

/** Recompute the chain; returns the first broken seq, or null if intact. */
export function verifyAudit(db: DB, workspaceId: string): { ok: boolean; brokenAt: number | null; head: string } {
  let prev = AUDIT_GENESIS;
  for (const r of listAudit(db, workspaceId)) {
    if (chainHash(prev, r.body) !== r.hash) return { ok: false, brokenAt: r.seq, head: prev };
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
    if (chainHash(prev, JSON.parse(r.body_json)) !== r.hash) return { ok: false, brokenAt: r.seq, checked: rows.length };
    prev = r.hash;
  }
  return { ok: true, brokenAt: null, checked: rows.length };
}

/**
 * `anchor_registered` once another key holds this log's place in the contract (0: not registered yet, 1: ours). Anybody
 * who knows a workspace's id can take it first, and nothing frees it again, so the job stops trying and Testing tools
 * says so (jobs.ts).
 */
const TAKEN = 2;
const taken = () =>
  new HTTPException(409, { message: "This company's log can't be stamped on Stellar: another key holds its place in the stamp contract. The log itself still works." });

/** Workspaces whose newest event isn't anchored yet, except those that never can be. */
export function unanchoredWorkspaces(db: DB): string[] {
  const rows = db
    .prepare(
      `SELECT w.id FROM workspaces w
       JOIN audit_events e ON e.workspace_id = w.id AND e.seq = (SELECT MAX(seq) FROM audit_events WHERE workspace_id = w.id)
       WHERE w.anchor_writer_secret_enc IS NOT NULL AND e.anchored_tx IS NULL AND w.anchor_registered != ${TAKEN}`,
    )
    .all() as { id: string }[];
  return rows.map((r) => r.id);
}

/** The 32-byte stream id used on chain: sha256(workspace id). */
export const anchorStreamId = (workspaceId: string) => createHash("sha256").update(workspaceId).digest();

/** Who may stamp this stream on chain; null when nobody has registered it yet. */
async function streamWriter(contract: string, stream: xdr.ScVal): Promise<string | null> {
  try {
    return scValToNative(await sipRead(contract, "writer", [stream])) as string;
  } catch (e) {
    if (sipErrorCode(e) === 2) return null; // NotRegistered
    throw e;
  }
}

/**
 * The transaction that stamped exactly this head, for when its answer was lost; null when the newest stamp is another
 * one. The contract keeps the ledger, not the transaction: Horizon lists what this key, which sends at most one
 * transaction per ledger, did in it.
 */
async function landedStamp(contract: string, stream: xdr.ScVal, writer: string, head: { seq: number; hash: string }): Promise<string | null> {
  const last = scValToNative(await sipRead(contract, "latest", [stream])) as { seq: bigint; head: Uint8Array; ledger: number } | null;
  if (!last || Number(last.seq) !== head.seq || Buffer.from(last.head).toString("hex") !== head.hash) return null;
  const before = (BigInt(last.ledger) << 32n) - 1n; // where Horizon's list stands just before that ledger
  const res = await fetch(`${TESTNET.horizonUrl}/accounts/${writer}/transactions?order=asc&limit=10&cursor=${before}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`the last stamp landed, but Horizon can't say in which transaction: ${res.status}`);
  const page = (await res.json()) as { _embedded: { records: { hash: string; ledger: number; source_account: string }[] } };
  return page._embedded.records.find((t) => t.ledger === last.ledger && t.source_account === writer)?.hash ?? null;
}

/**
 * The newest stamp on chain has to be one of this log's own rows, unchanged. Checking the rows alone can't tell: somebody
 * who can write to the database can work out every hash again, and a new stamp on top would make that log look right.
 */
async function matchLastStamp(db: DB, workspaceId: string, contract: string, stream: xdr.ScVal): Promise<void> {
  const last = scValToNative(await sipRead(contract, "latest", [stream])) as { seq: bigint; head: Uint8Array } | null;
  if (!last) return;
  const row = db.prepare("SELECT hash FROM audit_events WHERE workspace_id = ? AND seq = ?").get(workspaceId, Number(last.seq)) as { hash: string } | undefined;
  if (row?.hash !== Buffer.from(last.head).toString("hex")) {
    throw new HTTPException(409, { message: `This company's log no longer matches its last stamp on Stellar (entry ${last.seq}), so it isn't stamped again.` });
  }
}

/**
 * Anchor the current head of one workspace's log. The writer is a per-workspace
 * key held by the server (registered once as the stream's only writer).
 */
export async function anchorWorkspace(db: DB, workspaceId: string): Promise<string | null> {
  const ws = db
    .prepare("SELECT anchor_writer_secret_enc, anchor_registered FROM workspaces WHERE id = ?")
    .get(workspaceId) as { anchor_writer_secret_enc: string | null; anchor_registered: number } | undefined;
  if (!ws?.anchor_writer_secret_enc) return null;
  if (ws.anchor_registered === TAKEN) throw taken();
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
      // Asked first: an earlier registration can have landed although its answer was lost.
      const writer = await streamWriter(ctx.d.auditAnchor, stream);
      if (!writer) await client.invoke(ctx.d.auditAnchor, "register", [stream, new Address(Keypair.fromSecret(secret).publicKey()).toScVal()], signer);
      const ours = !writer || writer === signer.publicKey;
      db.prepare("UPDATE workspaces SET anchor_registered = ? WHERE id = ?").run(ours ? 1 : TAKEN, workspaceId);
      if (!ours) throw taken();
    }
    await matchLastStamp(db, workspaceId, ctx.d.auditAnchor, stream);
    let hash: string | null;
    try {
      const r = await client.invoke(
        ctx.d.auditAnchor,
        "anchor",
        [stream, xdr.ScVal.scvU64(new xdr.Uint64(BigInt(head.seq))), xdr.ScVal.scvBytes(Buffer.from(head.hash, "hex"))],
        signer,
      );
      hash = r.hash;
    } catch (e) {
      // SeqNotIncreasing: this very stamp can be there already, its answer lost. Any other one means the log was changed.
      hash = sipErrorCode(e) === 3 ? await landedStamp(ctx.d.auditAnchor, stream, signer.publicKey, head) : null;
      if (!hash) throw e;
    }
    db.prepare("UPDATE audit_events SET anchored_tx = ? WHERE workspace_id = ? AND seq = ?").run(hash, workspaceId, head.seq);
    return hash;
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
