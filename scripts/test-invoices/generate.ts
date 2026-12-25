/**
 * Renders every test-invoice case to docs/test-invoices/cases/:
 *   <id>.txt   plain text, for the pasted-text path (and E12, a typed .txt upload)
 *   <id>.pdf   one-page PDF whose text layer is the .txt, read without AI
 *   <id>.html  printable document with an inline Code 128 SVG barcode
 *   <id>.png   headless-Chrome render of the HTML, for image-upload tests
 * A few documents need more than textPdf can write (white text, two pages, accents, Chinese):
 * their .pdf comes from pdf.ts or from Chrome's print-to-PDF.
 * F2 (duplicate) is a byte-for-byte copy of V1's files.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { barcodeSvg } from "./code128.ts";
import { BANNER, CASES, type Case, type Doc } from "./cases.ts";

import { textPdf } from "../../apps/api/src/pdf.ts";
import { specimenPdf } from "./pdf.ts";
import { renderPages, renderTxt } from "./render.ts";
export { renderTxt };
export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const OUT = join(ROOT, "docs", "test-invoices", "cases");
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";

export const fileFor = (c: Case, ext: "txt" | "pdf" | "html" | "png") => join(OUT, `${c.fileFrom ?? c.id}.${ext}`);


const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The body of a hand-laid-out document: each page as it is, in a fixed-width face. */
const pagesHtml = (d: Doc) =>
  renderPages(d)
    .map((p) => `<pre>${esc(p.filter((l) => l !== BANNER).join("\n"))}</pre>`)
    .join(`\n    <div class="banner">${esc(BANNER)}</div>\n    `);

export function renderHtml(d: Doc): string {
  const rows = d.items.map((i) => `<tr><td>${esc(i.desc)}</td><td class="n">${esc(i.amount)}</td></tr>`).join("");
  const totals = d.totals
    .map(([l, v], k) => `<tr class="${k === d.totals.length - 1 ? "grand" : ""}"><td>${esc(l)}</td><td class="n">${esc(v)}</td></tr>`)
    .join("");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(d.invoiceId)} (specimen)</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #fff; font: 15px/1.45 "Segoe UI", system-ui, sans-serif; color: #1d1d1f; }
  .page { width: 760px; margin: 0 auto; position: relative; overflow: hidden; }
  .banner { background: #b3261e; color: #fff; font-weight: 700; letter-spacing: .06em; text-align: center; padding: 10px; font-size: 14px; }
  .wm { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; z-index: 2; }
  .wm span { transform: rotate(-28deg); font-size: 120px; font-weight: 800; color: rgba(179, 38, 30, .10); letter-spacing: .08em; }
  .body { padding: 28px 40px 18px; ${d.unreadable ? "filter: blur(6px) contrast(.6);" : ""} }
  h1 { margin: 0; font-size: 26px; }
  .addr { color: #555; }
  .meta { display: flex; justify-content: space-between; margin: 18px 0 8px; gap: 20px; }
  .meta div { white-space: pre-line; }
  .doc { font-weight: 700; font-size: 18px; letter-spacing: .04em; }
  table { width: 100%; border-collapse: collapse; margin-top: 14px; }
  th, td { padding: 6px 4px; border-bottom: 1px solid #e3e3e3; text-align: left; }
  th { font-size: 12px; text-transform: uppercase; color: #666; }
  .n { text-align: right; font-variant-numeric: tabular-nums; }
  .totals { width: 55%; margin-left: auto; }
  .grand td { font-weight: 700; border-top: 2px solid #1d1d1f; }
  .footer { margin-top: 14px; color: #333; white-space: pre-line; }
  .code { text-align: center; margin-top: 22px; }
  .code small { display: block; color: #666; margin-top: 2px; }
${d.hidden ? "  .hidden { color: #fff; font-size: 2px; line-height: 1; }\n" : ""}</style></head>
<body><div class="page">
  <div class="banner">${esc(BANNER)}</div>
  <div class="wm"><span>SPECIMEN</span></div>
  <div class="body">${
    d.pages
      ? pagesHtml(d)
      : `
    ${d.titleFirst ? `<div class="doc">${esc(d.title)}</div>\n    ` : ""}<h1>${esc(d.vendor)}</h1>
    <div class="addr">${esc(d.address)}</div>
    <div class="meta">
      <div>${d.titleFirst ? "" : `<span class="doc">${esc(d.title)}</span>\n`}Invoice ID: ${esc(d.invoiceId)}${d.dateLine ? `\n${esc(d.dateLine)}` : ""}${(d.headerExtra ?? []).map((h) => `\n${esc(h)}`).join("")}</div>
      <div><b>Bill to</b>
${esc(d.billTo)}</div>
    </div>
    <table><thead><tr><th>Item</th><th class="n">Amount</th></tr></thead><tbody>${rows}</tbody></table>${(d.hidden ?? []).map((h) => `\n    <div class="hidden">${esc(h)}</div>`).join("")}
    ${d.totals.length ? `<table class="totals"><tbody>${totals}</tbody></table>` : ""}
    ${d.footer?.length ? `<div class="footer">${d.footer.map(esc).join("\n")}</div>` : ""}`
  }
    <div class="code">${barcodeSvg(d.invoiceId)}<small>Code 128 · ${esc(d.invoiceId)}</small></div>
  </div>
  <div class="banner">${esc(BANNER)}</div>
</div></body></html>
`;
}

let profile: string | null = null;
/** Run headless Chrome once. It sometimes writes the file and then never exits: a finished file is what counts. */
function chrome(htmlPath: string, out: string, ...args: string[]): void {
  // A profile of our own for each run: Chrome stalls on one another (or a killed) Chrome still holds.
  if (!profile) {
    const dir = (profile = mkdtempSync(join(tmpdir(), "ll-chrome-")));
    process.once("exit", () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    });
  }
  rmSync(out, { force: true });
  try {
    execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--disable-breakpad", `--user-data-dir=${profile}`, ...args, pathToFileURL(htmlPath).href], {
      stdio: "ignore",
      timeout: 30_000,
    });
  } catch (e) {
    const tail = existsSync(out) ? readFileSync(out).subarray(-16).toString("latin1") : "";
    if (!/%%EOF|IEND/.test(tail)) throw e;
  }
}

function renderPng(htmlPath: string, pngPath: string, d: Doc): void {
  const lines = d.items.length + d.totals.length + (d.footer?.length ?? 0) + (d.headerExtra?.length ?? 0);
  const height = 560 + 34 * lines + (d.pages ? 24 * d.pages.flat().length : 0);
  chrome(htmlPath, pngPath, "--default-background-color=ffffffff", `--window-size=800,${height}`, `--screenshot=${pngPath}`);
}

/**
 * The document printed to PDF by Chrome, as a shop's website or mail client would: a real table layout and
 * embedded fonts. The top banner is painted last, so that the vendor's name comes first in the text layer,
 * as it does in the .txt.
 */
export function printPdf(d: Doc, pdfPath: string): void {
  const top = `<div class="banner">${esc(BANNER)}</div>`;
  const html = renderHtml(d)
    .replace(top, "")
    .replace("</style>", "  * { print-color-adjust: exact; }\n  @page { margin: 0; }\n  .page { padding-top: 44px; }\n  .banner.top { position: absolute; top: 0; left: 0; right: 0; z-index: 3; }\n</style>")
    .replace("</div></body>", `${top.replace('"banner"', '"banner top"')}\n</div></body>`);
  const dir = mkdtempSync(join(tmpdir(), "ll-print-"));
  const htmlPath = join(dir, "page.html");
  writeFileSync(htmlPath, html);
  try {
    chrome(htmlPath, pdfPath, "--no-pdf-header-footer", `--print-to-pdf=${pdfPath}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The .pdf for a document, or null when only Chrome can make it. */
export function pdfBytes(d: Doc): Buffer | null {
  if (d.pdf === "browser") return null;
  const lines = renderTxt(d).split("\n");
  // textPdf has one page and one colour, and turns letters outside its short list into "?".
  if (d.pages) return specimenPdf(renderPages(d));
  if (d.hidden || /[\u00a0-\u00ff]/.test(lines.join(""))) return specimenPdf([lines], d.hidden);
  return textPdf(lines);
}

/** Writes all case files. Returns how many PNGs were rendered. */
export function generate(opts: { png: boolean; cases?: Case[] }): { pngs: number; pngSkipped?: string } {
  const cases = opts.cases ?? CASES;
  mkdirSync(OUT, { recursive: true });
  let pngs = 0;
  let pngSkipped: string | undefined;
  if (opts.png && !existsSync(CHROME)) pngSkipped = `Chrome not found at ${CHROME} (set CHROME_PATH)`;
  for (const c of cases) {
    if (!c.doc) continue;
    const txt = fileFor(c, "txt");
    const html = fileFor(c, "html");
    writeFileSync(txt, renderTxt(c.doc));
    const pdf = pdfBytes(c.doc);
    if (pdf) writeFileSync(fileFor(c, "pdf"), pdf);
    // Chrome stamps each print with the time, so a print that exists is kept: its bytes stay the same between runs.
    else if (!existsSync(fileFor(c, "pdf"))) printPdf(c.doc, fileFor(c, "pdf"));
    writeFileSync(html, renderHtml(c.doc));
    if (opts.png && !pngSkipped) {
      renderPng(html, fileFor(c, "png"), c.doc);
      pngs++;
    }
  }
  // Byte copies (F2): the very same bytes as the source case, kept under their own name for clarity.
  for (const c of cases.filter((k) => k.byteCopyOf)) {
    for (const ext of ["txt", "pdf", "html", "png"] as const) {
      const src = join(OUT, `${c.byteCopyOf}.${ext}`);
      if (existsSync(src)) copyFileSync(src, join(OUT, `${c.id}.${ext}`));
    }
  }
  return { pngs, pngSkipped };
}
