/**
 * PDF text without AI.
 *
 * readPdfText: the text layer of a digital PDF (most e-receipts and invoices have
 * one), read by pdf.js (via unpdf, its serverless build). It returns null for a
 * scanned PDF with no text layer, a broken file, or a file that is not a PDF.
 * The text layer includes text a viewer cannot see (white or tiny text), so a
 * hidden instruction aimed at an AI is caught by the same deterministic checks.
 *
 * textPdf: writes a one-page PDF whose text layer is the given lines. Used for the
 * specimen invoices (Admin's invoice check, the test suite) and in tests.
 */
import { extractText, getDocumentProxy } from "unpdf";

const MAX_PAGES = 10;
const MAX_CHARS = 20_000;

/** The PDF header, at the very start (after optional whitespace). */
export const isPdf = (bytes: Buffer) => /^\s{0,16}%PDF-/.test(bytes.toString("latin1", 0, 32));

/**
 * opened: pdf.js could parse the file as a PDF. text: its text layer, or null for a scan with no
 * usable text layer (or a file that did not open).
 */
export async function readPdfText(bytes: Buffer): Promise<{ opened: boolean; text: string | null }> {
  if (!isPdf(bytes)) return { opened: false, text: null };
  try {
    const doc = await getDocumentProxy(new Uint8Array(bytes));
    if (doc.numPages > MAX_PAGES) return { opened: true, text: null };
    const { text } = await extractText(doc, { mergePages: false });
    const joined = (Array.isArray(text) ? text : [text]).join("\n").replace(/[ \t]+\n/g, "\n").trim().slice(0, MAX_CHARS);
    // Fewer than a handful of letters or digits: a scan with no usable text layer.
    return { opened: true, text: (joined.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 8 ? joined : null };
  } catch {
    return { opened: false, text: null };
  }
}

// WinAnsi bytes for the few non-ASCII characters receipts commonly use.
const WIN_ANSI: Record<string, number> = { "€": 0x80, "£": 0xa3, "¥": 0xa5, "·": 0xb7, "×": 0xd7, "–": 0x96, "—": 0x97, "’": 0x92, "‘": 0x91, "“": 0x93, "”": 0x94, "•": 0x95, "é": 0xe9, "è": 0xe8, "ü": 0xfc, "ö": 0xf6, "ä": 0xe4, "ñ": 0xf1 };

function pdfString(s: string): string {
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    const byte = code < 0x7f && code >= 0x20 ? code : (WIN_ANSI[ch] ?? 0x3f);
    const c = String.fromCharCode(byte);
    out += c === "(" || c === ")" || c === "\\" ? `\\${c}` : byte > 0x7e ? `\\${byte.toString(8).padStart(3, "0")}` : c;
  }
  return `(${out})`;
}

export function textPdf(lines: string[]): Buffer {
  const size = 10;
  const lead = 14;
  const height = Math.max(792, 72 + lines.length * lead);
  const ops = lines.map((l, i) => `BT /F1 ${size} Tf 48 ${height - 48 - i * lead} Td ${pdfString(l)} Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${height}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(ops, "latin1")} >>\nstream\n${ops}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

export type ReceiptMime = "application/pdf" | "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** What the bytes really are, whatever the browser or the file name claims; null for anything else (typed text included). */
export function sniffMime(b: Buffer): ReceiptMime | null {
  if (isPdf(b)) return "application/pdf";
  if (b.length >= 8 && b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/**
 * A receipt FILE is a photo, scan or PDF of the original. Typed text (pasted, or uploaded as a .txt) is
 * as easy to forge as anything else typed, so it never counts as a receipt file. Decided from the bytes.
 */
export const isReceiptFile = (mime: string | null | undefined) => mime === "application/pdf" || !!mime?.startsWith("image/");
