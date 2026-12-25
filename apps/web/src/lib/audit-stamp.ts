/**
 * The tamper check. The server's word isn't enough here: whoever can change the log can also recalculate every
 * fingerprint in it. So this browser works the fingerprints out itself and compares them with the last stamp,
 * which it reads from the AuditAnchor contract on Stellar, not from Ledgerline.
 */
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { AUDIT_GENESIS, chainHash, sipRead, type AuditEventBody } from "@ledgerline/core";

export interface LogEntry {
  seq: number;
  hash: string;
  body: AuditEventBody;
  /** The transaction that stamped this entry, as Ledgerline's own record has it. */
  anchoredTx?: string | null;
}

/** The newest entry's number and fingerprint at the time of the stamp. The contract keeps only the last stamp. */
export interface Stamp {
  seq: number;
  head: string;
}

export type LogCheck =
  /** Entries 1 to `seq` are what was stamped; `after` newer ones aren't stamped yet. */
  | { state: "matches"; seq: number; after: number }
  /** The entry with the stamped number isn't the one that was stamped, or isn't there. */
  | { state: "stamp-differs" | "stamped-missing"; seq: number }
  /** The log contradicts itself, stamp or not. */
  | { state: "changed" | "missing"; seq: number }
  /** The log says this entry was stamped, but the contract has no stamp for the company. */
  | { state: "stamp-gone"; seq: number }
  /** The entries agree with each other, and there was nothing outside the log to compare them with. */
  | { state: "no-stamp" | "unreachable" };

/** Compare a company's log (in any order) with its stamp: null = never stamped, "unreachable" = couldn't be read. */
export async function checkLog(workspaceId: string, log: LogEntry[], stamp: Stamp | null | "unreachable"): Promise<LogCheck> {
  const entries = [...log].sort((a, b) => a.seq - b.seq);
  let prev = AUDIT_GENESIS;
  let stamped: string | undefined;
  for (const [i, e] of entries.entries()) {
    const seq = i + 1;
    if (e.seq !== seq) return { state: "missing", seq };
    const hash = await chainHash(prev, e.body);
    // The number and the company are part of what was fingerprinted, so they have to be the ones on screen.
    if (hash !== e.hash || e.body.seq !== seq || e.body.workspaceId !== workspaceId) return { state: "changed", seq };
    if (stamp && stamp !== "unreachable" && seq === stamp.seq) stamped = hash;
    prev = hash;
  }
  if (stamp === "unreachable") return { state: "unreachable" };
  if (!stamp) {
    const said = entries.filter((e) => e.anchoredTx).at(-1);
    return said ? { state: "stamp-gone", seq: said.seq } : { state: "no-stamp" };
  }
  if (!stamped) return { state: "stamped-missing", seq: stamp.seq };
  if (stamped !== stamp.head) return { state: "stamp-differs", seq: stamp.seq };
  return { state: "matches", seq: stamp.seq, after: entries.length - stamp.seq };
}

/**
 * Whether to offer a new stamp. The contract keeps only the newest one, so stamping a log that failed the check, or
 * that couldn't be compared, would replace the only thing that shows it was changed.
 */
export const mayStamp = (c: LogCheck) => c.state === "matches" || c.state === "no-stamp" || c.state === "stamp-gone";

/** What the contract's `latest` answers: nothing for a company without a stamp. */
export function stampFrom(answer: xdr.ScVal): Stamp | null {
  const v = scValToNative(answer) as { seq: bigint; head: Uint8Array } | null;
  return v ? { seq: Number(v.seq), head: Buffer.from(v.head).toString("hex") } : null;
}

/** Read a company's last stamp. No key and no signature needed; the contract knows companies by a hash of their id. */
export async function readStamp(contract: string, workspaceId: string): Promise<Stamp | null> {
  const stream = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(workspaceId));
  // Without a limit, a connection that hangs would leave the check waiting for ever.
  const late = new Promise<never>((_, no) => setTimeout(() => no(new Error("Stellar didn't answer in 15 seconds")), 15_000));
  return stampFrom(await Promise.race([sipRead(contract, "latest", [xdr.ScVal.scvBytes(Buffer.from(stream))]), late]));
}

/** The whole check. `newer` loads the log again, for a stamp made after the log on screen was loaded. */
export async function checkWithStellar(
  workspaceId: string,
  log: LogEntry[],
  read: () => Promise<Stamp | null>,
  newer: () => Promise<LogEntry[]>,
): Promise<LogCheck> {
  const stamp = await read().catch((e: unknown) => {
    console.error(e);
    return "unreachable" as const;
  });
  // Nothing is called missing before the newest log has been looked at.
  if (stamp && stamp !== "unreachable" && !log.some((e) => e.seq >= stamp.seq)) log = await newer();
  return checkLog(workspaceId, log, stamp);
}
