/**
 * The receipt files behind claims, so a reviewer can look at what they approve.
 * Encrypted at rest like amounts (crypto.ts). Only real receipt files are kept
 * (a photo, scan or PDF, decided from the bytes); pasted text is not.
 */
import { decryptBytes, encryptBytes } from "./crypto.ts";
import { now, type DB } from "./db.ts";
import { sniffMime } from "./pdf.ts";

const UNCLAIMED_MS = 24 * 60 * 60_000;
/** Per company: about 500 shrunk photos. Past it, claims work as before but their files aren't kept. */
const MAX_COMPANY_BYTES = 200 * 1024 * 1024;

/** Keeps a just-uploaded file. A file that can't be kept never stops a claim: the reviewer is told there is none. */
export function keepReceipt(db: DB, wsId: string, uploadId: string, bytes: Buffer, maxBytes = MAX_COMPANY_BYTES): void {
  const mime = sniffMime(bytes);
  if (!mime) return;
  try {
    db.prepare("DELETE FROM receipt_files WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.upload_id = receipt_files.upload_id)").run(
      new Date(Date.now() - UNCLAIMED_MS).toISOString(),
    );
    const { used } = db.prepare("SELECT COALESCE(SUM(size), 0) AS used FROM receipt_files WHERE workspace_id = ?").get(wsId) as { used: number };
    if (Number(used) + bytes.length > maxBytes) return;
    db.prepare("INSERT INTO receipt_files (upload_id, workspace_id, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(uploadId, wsId, mime, bytes.length, encryptBytes(bytes), now());
  } catch (e) {
    console.error("[receipts] a file wasn't kept:", e instanceof Error ? e.message : e);
  }
}

export function readReceipt(db: DB, wsId: string, uploadId: string): { mime: string; bytes: Buffer } | null {
  const r = db.prepare("SELECT mime, data FROM receipt_files WHERE upload_id = ? AND workspace_id = ?").get(uploadId, wsId) as { mime: string; data: Uint8Array } | undefined;
  return r ? { mime: r.mime, bytes: decryptBytes(r.data) } : null;
}
