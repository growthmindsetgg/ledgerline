/**
 * The receipt files behind claims, so a reviewer can look at what they approve.
 * Encrypted at rest like amounts (crypto.ts). Only real receipt files are kept
 * (a photo, scan or PDF, decided from the bytes); pasted text is not.
 */
import { decryptBytes, encryptBytes } from "./crypto.ts";
import { now, type DB } from "./db.ts";
import { sniffMime } from "./pdf.ts";
import { membersWithRole, notify } from "./util.ts";

const UNCLAIMED_MS = 24 * 60 * 60_000;
/** Per company: about 500 shrunk photos. Past it, claims work as before but their files aren't kept. */
const MAX_COMPANY_BYTES = 200 * 1024 * 1024;
/** Per person, of files no claim uses yet: without it one person could fill the company's space in a few minutes. */
const MAX_UNCLAIMED_BYTES = 40 * 1024 * 1024;

/** From here on the owner is told that the space is running out. */
const NEARLY_FULL = 0.9;

/** Once a day at most, however many receipts arrive. */
function warnOwner(db: DB, wsId: string, message: string): void {
  const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  if (db.prepare("SELECT 1 FROM notifications WHERE workspace_id = ? AND kind = 'storage' AND message = ? AND created_at > ?").get(wsId, message, since)) return;
  notify(db, wsId, membersWithRole(db, wsId, "owner"), "storage", message, "/expenses");
}

/**
 * Keeps a just-uploaded file. A file that can't be kept never stops a claim: the reviewer is told there is none.
 * False only when there is no space left for it.
 */
export function keepReceipt(db: DB, wsId: string, uploadId: string, bytes: Buffer, maxBytes = MAX_COMPANY_BYTES, maxUnclaimed = MAX_UNCLAIMED_BYTES): boolean {
  const mime = sniffMime(bytes);
  if (!mime) return true;
  try {
    db.prepare("DELETE FROM receipt_files WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.upload_id = receipt_files.upload_id)").run(
      new Date(Date.now() - UNCLAIMED_MS).toISOString(),
    );
    const { unclaimed } = db
      .prepare(
        `SELECT COALESCE(SUM(f.size), 0) AS unclaimed FROM receipt_files f JOIN uploads u ON u.id = f.upload_id
         WHERE f.workspace_id = ? AND u.user_id = (SELECT user_id FROM uploads WHERE id = ?)
         AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.upload_id = f.upload_id)`,
      )
      .get(wsId, uploadId) as { unclaimed: number };
    if (Number(unclaimed) + bytes.length > maxUnclaimed) return false;
    const { used } = db.prepare("SELECT COALESCE(SUM(size), 0) AS used FROM receipt_files WHERE workspace_id = ?").get(wsId) as { used: number };
    const after = Number(used) + bytes.length;
    if (after > maxBytes) {
      warnOwner(db, wsId, "Receipt storage is full. New receipts are read but not kept, so reviewers can't open them");
      return false;
    }
    db.prepare("INSERT INTO receipt_files (upload_id, workspace_id, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(uploadId, wsId, mime, bytes.length, encryptBytes(bytes), now());
    if (after > maxBytes * NEARLY_FULL) warnOwner(db, wsId, "Receipt storage is almost full. Once it is, new receipts won't be kept");
  } catch (e) {
    console.error("[receipts] a file wasn't kept:", e instanceof Error ? e.message : e);
  }
  return true;
}

export function readReceipt(db: DB, wsId: string, uploadId: string): { mime: string; bytes: Buffer } | null {
  const r = db.prepare("SELECT mime, data FROM receipt_files WHERE upload_id = ? AND workspace_id = ?").get(uploadId, wsId) as { mime: string; data: Uint8Array } | undefined;
  return r ? { mime: r.mime, bytes: decryptBytes(r.data) } : null;
}
