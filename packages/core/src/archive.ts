/**
 * Payment history older than the public RPC keeps (about 7 days).
 *
 * A private balance is rebuilt from the token's events. The API saves every company token's events
 * (public chain data) as they happen; this reads them back in the shape the SDK expects from its
 * optional indexer, so a wallet opened after a week away, or on a new device, still adds up.
 *
 * The archive is not trusted for balances: the SDK checks the rebuilt balance against the commitment on
 * chain, and refuses to use one that doesn't match. For the auditor view it is the source of older rows.
 */
import { xdr } from "@stellar/stellar-sdk";
import { IndexerClient, fetchEvents, type ChainClient, type ConfidentialEvent, type EventRef } from "stellar-confidential-token-sdk";

/** One contract event as the RPC returned it, with its XDR in base64. */
export interface ArchivedEvent {
  /** The RPC's event id. Zero-padded, so text order is chain order. */
  id: string;
  ledger: number;
  txHash: string;
  topic: string[];
  value: string;
}

export interface ArchivePage {
  events: ArchivedEvent[];
  /** Pass back as `after` for the next page; null on the last one. */
  next: string | null;
  /** Every event from this ledger up to and including `syncedLedger` has been saved. */
  fromLedger: number;
  syncedLedger: number;
}

export type ArchiveReader = (token: string, q: { startLedger: number; endLedger: number; after?: string }) => Promise<ArchivePage>;

export class EventArchive extends IndexerClient {
  private readonly read: ArchiveReader;
  /**
   * Set when a read asked for ledgers from before the saved history starts: the first ledger it does have.
   * The next read through the same archive replaces it: to show it to somebody, use an archive made for that one read.
   */
  missingBefore: number | null = null;

  constructor(read: ArchiveReader) {
    super({ baseUrl: "https://archive.invalid" }); // never fetched: every method that would is replaced below
    this.read = read;
  }

  override async health(): Promise<never> {
    throw new Error("the event archive has no health endpoint");
  }

  override async fetchEvents(opts: { contractId: string; startLedger?: number; endLedger?: number }) {
    const endLedger = opts.endLedger ?? Number.MAX_SAFE_INTEGER;
    const rows: ArchivedEvent[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.read(opts.contractId, { startLedger: opts.startLedger ?? 1, endLedger, after });
      // A hole between the archive and the RPC would silently lose a payment, so fail and let the next try succeed.
      if (opts.endLedger !== undefined && page.syncedLedger < opts.endLedger)
        throw new Error("The saved payment history hasn't caught up yet. Try again in a few minutes.");
      this.missingBefore = page.fromLedger > (opts.startLedger ?? 1) ? page.fromLedger : null;
      rows.push(...page.events);
      if (!page.next || page.next === after) break;
      after = page.next;
    }
    return { events: await parseArchived(opts.contractId, rows), cursor: undefined, latestLedger: endLedger };
  }

  override async resolveEventRef(contractId: string, ref: EventRef): Promise<ConfidentialEvent | null> {
    const { events } = await this.fetchEvents({ contractId, startLedger: ref.ledger, endLedger: ref.ledger });
    return events.find((e) => e.cursor === ref.id && e.txHash === ref.txHash) ?? null;
  }
}

/** Saved rows through the SDK's own RPC decoder, so both sources read an event the same way. */
export async function parseArchived(token: string, rows: ArchivedEvent[]): Promise<ConfidentialEvent[]> {
  const events = rows.map((r) => ({
    id: r.id,
    ledger: r.ledger,
    txHash: r.txHash,
    topic: r.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
    value: xdr.ScVal.fromXDR(r.value, "base64"),
  }));
  const saved = { cfg: { contracts: { token } }, server: { getEvents: async () => ({ events, latestLedger: 0 }) } };
  return (await fetchEvents(saved as unknown as ChainClient, { startLedger: 1 })).events;
}

/** Reads the archive over the API: `getPage` fetches a path and returns its JSON. */
export const archiveOverHttp = (getPage: (path: string) => Promise<ArchivePage>) =>
  new EventArchive((token, q) =>
    getPage(`/api/chain/events/${token}?startLedger=${q.startLedger}&endLedger=${q.endLedger}${q.after ? `&after=${encodeURIComponent(q.after)}` : ""}`),
  );
