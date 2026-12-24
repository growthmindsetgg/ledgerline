/**
 * Keeps every company token's events, which the public RPC forgets after about 7 days. Without them a
 * private balance can't be rebuilt on a new device or after a week away, and the auditor can't look
 * further back (see packages/core/src/archive.ts, which reads them).
 *
 * Only public chain data is stored: amounts in these events are encrypted on chain, and stay so here.
 */
import { EventArchive, rpcServer, type ArchivePage, type ArchivedEvent } from "@ledgerline/core";
import type { rpc } from "@stellar/stellar-sdk";
import type { DB } from "./db.ts";
import { recordJob } from "./jobs.ts";

/** The RPC takes 5 filters of 5 contracts in one request. */
const TOKENS_PER_REQUEST = 25;
const PAGE = 1000;
/** Tokens saved up to within this many ledgers of the newest (about 25 minutes) can wait for a later tick. */
const FRESH_ENOUGH = 300;
/** Kept clear of the oldest ledger the RPC holds, which moves while we page. */
const EDGE = 20;

type Rpc = Pick<rpc.Server, "getHealth" | "getEvents">;
type TokenRow = { token: string; from_ledger: number; synced_ledger: number | null };

const ledgerOf = (cursor: string) => Number(BigInt(cursor.split("-")[0]!) >> 32n);

/** Save what is new for every company token. Progress is kept page by page, so a cut-off run resumes. */
export async function archiveTick(db: DB, server: Rpc = rpcServer(), budgetMs = 60_000): Promise<number> {
  const until = Date.now() + budgetMs;
  const { latestLedger, oldestLedger } = await server.getHealth();
  const due = (
    db
      .prepare(
        `SELECT w.token_contract AS token, MIN(w.from_ledger) AS from_ledger, s.synced_ledger
         FROM workspaces w LEFT JOIN event_archive_state s ON s.token = w.token_contract
         GROUP BY w.token_contract, s.synced_ledger`,
      )
      .all() as unknown as TokenRow[]
  )
    .map((t) => ({ token: t.token, start: Math.max((t.synced_ledger ?? t.from_ledger - 1) + 1, oldestLedger + EDGE) }))
    .filter((t) => t.start < latestLedger - FRESH_ENOUGH)
    .sort((a, b) => a.start - b.start); // tokens at the same point share a request
  let saved = 0;
  for (let i = 0; i < due.length; i += TOKENS_PER_REQUEST) {
    const batch = due.slice(i, i + TOKENS_PER_REQUEST);
    const filters: rpc.Api.EventFilter[] = [];
    for (let j = 0; j < batch.length; j += 5) filters.push({ type: "contract", contractIds: batch.slice(j, j + 5).map((t) => t.token) });
    let cursor: string | undefined;
    for (;;) {
      if (Date.now() > until) return saved;
      const page: rpc.Api.GetEventsResponse = await server.getEvents(
        cursor ? { filters, cursor, limit: PAGE } : { filters, startLedger: batch[0]!.start, limit: PAGE },
      );
      saved += saveEvents(db, page.events);
      const done = !page.cursor || page.cursor === cursor || ledgerOf(page.cursor) >= page.latestLedger;
      // The page may end partway through the cursor's ledger, so only the ledgers before it are complete.
      const upTo = page.cursor ? ledgerOf(page.cursor) - 1 : page.latestLedger - 1;
      markSynced(db, batch.filter((t) => t.start <= upTo), upTo);
      if (done) break;
      cursor = page.cursor;
    }
  }
  return saved;
}

function saveEvents(db: DB, events: rpc.Api.EventResponse[]): number {
  let saved = 0;
  for (let i = 0; i < events.length; i += 50) {
    const rows = events.slice(i, i + 50);
    const r = db
      .prepare(`INSERT OR IGNORE INTO chain_events (token, id, ledger, tx_hash, topic, value) VALUES ${rows.map(() => "(?,?,?,?,?,?)").join(",")}`)
      .run(
        ...rows.flatMap((e) => [
          String(e.contractId),
          e.id,
          e.ledger,
          e.txHash,
          JSON.stringify(e.topic.map((t) => t.toXDR("base64"))),
          e.value.toXDR("base64"),
        ]),
      );
    saved += Number(r.changes);
  }
  return saved;
}

/** `from_ledger` moves only when saving restarts past a gap (nothing ran for a week), so what lies after it is unbroken. */
function markSynced(db: DB, tokens: { token: string; start: number }[], ledger: number): void {
  if (!tokens.length) return;
  db.prepare(
    `INSERT INTO event_archive_state (token, from_ledger, synced_ledger) VALUES ${tokens.map(() => "(?,?,?)").join(",")}
     ON CONFLICT(token) DO UPDATE SET
       from_ledger = CASE WHEN excluded.from_ledger > synced_ledger + 1 THEN excluded.from_ledger ELSE from_ledger END,
       synced_ledger = MAX(synced_ledger, excluded.synced_ledger)`,
  ).run(...tokens.flatMap((t) => [t.token, t.start, ledger]));
}

/** One page of a company token's saved events, oldest first; null for a contract that isn't one. */
export function readArchive(db: DB, token: string, q: { startLedger: number; endLedger: number; after?: string }, limit = PAGE): ArchivePage | null {
  if (!db.prepare("SELECT 1 FROM workspaces WHERE token_contract = ? LIMIT 1").get(token)) return null;
  const state = db.prepare("SELECT from_ledger, synced_ledger FROM event_archive_state WHERE token = ?").get(token) as
    | { from_ledger: number; synced_ledger: number }
    | undefined;
  const rows = db
    .prepare("SELECT id, ledger, tx_hash, topic, value FROM chain_events WHERE token = ? AND ledger BETWEEN ? AND ? AND id > ? ORDER BY id LIMIT ?")
    .all(token, q.startLedger, q.endLedger, q.after ?? "", limit) as { id: string; ledger: number; tx_hash: string; topic: string; value: string }[];
  const events: ArchivedEvent[] = rows.map((r) => ({ id: r.id, ledger: r.ledger, txHash: r.tx_hash, topic: JSON.parse(r.topic) as string[], value: r.value }));
  return { events, next: rows.length === limit ? rows.at(-1)!.id : null, fromLedger: state?.from_ledger ?? 0, syncedLedger: state?.synced_ledger ?? 0 };
}

/** The archive for wallets this server runs itself. */
export const archiveOf = (db: DB) =>
  new EventArchive(async (token, q) => {
    const page = readArchive(db, token, q);
    if (!page) throw new Error("No company uses this token");
    return page;
  });

/** Background job for the long-running Node server. (On Vercel the anchor cron does the same.) */
export function startArchiveJob(db: DB, everyMs = 5 * 60_000): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await recordJob(db, "archive", () => archiveTick(db));
    } catch (e) {
      console.error("[archive]", (e as Error).message);
    } finally {
      busy = false;
    }
  };
  void tick();
  const h = setInterval(tick, everyMs);
  return () => clearInterval(h);
}
