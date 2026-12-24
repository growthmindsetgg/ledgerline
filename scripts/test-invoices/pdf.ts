/**
 * PDFs the API's own textPdf (apps/api/src/pdf.ts) cannot write: several pages, white-on-white
 * lines, and every Latin-1 letter. Same look, plus the banner drawn in red and the SPECIMEN watermark.
 * Other scripts (Chinese, Hindi, ...) are printed by Chrome instead: see generate.ts.
 */
import { BANNER } from "./cases.ts";

// WinAnsi is Latin-1 plus these.
const WIN_ANSI: Record<string, number> = { "€": 0x80, "–": 0x96, "—": 0x97, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95 };

function pdfString(s: string): string {
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    const byte = (code >= 0x20 && code < 0x7f) || (code >= 0xa0 && code <= 0xff) ? code : WIN_ANSI[ch];
    if (byte === undefined) throw new Error(`specimenPdf cannot write "${ch}" (U+${code.toString(16)}); use pdf: "browser"`);
    out += "()\\".includes(ch) ? `\\${ch}` : byte > 0x7e ? `\\${byte.toString(8).padStart(3, "0")}` : ch;
  }
  return `(${out})`;
}

export function specimenPdf(pages: string[][], hidden: string[] = []): Buffer {
  const [size, lead] = [10, 14];
  const height = 792;
  const white = new Set(hidden);
  const streams = pages.map((lines) => {
    const text = lines.map((l, i) => {
      const colour = white.has(l) ? "1 1 1 rg" : l === BANNER ? "0.7 0.15 0.12 rg" : "0 0 0 rg";
      return `BT ${colour} /F1 ${size} Tf 48 ${height - 48 - i * lead} Td ${pdfString(l)} Tj ET`;
    });
    // Drawn last, so it comes after the receipt in the text layer.
    return [...text, `BT 0.96 0.88 0.88 rg /F1 84 Tf 0.87 0.5 -0.5 0.87 120 220 Tm (SPECIMEN) Tj ET`].join("\n");
  });
  const font = 3 + pages.length * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    ...streams.flatMap((s, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${height}] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`,
      `<< /Length ${s.length} >>\nstream\n${s}\nendstream`,
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}
