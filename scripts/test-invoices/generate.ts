/**
 * Renders every test-invoice case to docs/test-invoices/cases/:
 *   <id>.txt   plain text, for the rule-based parser / pasted-text path
 *   <id>.html  printable document with an inline Code 128 SVG barcode
 *   <id>.png   headless-Chrome render of the HTML, for image-upload tests
 * F2 (duplicate) is a byte-for-byte copy of V1's files.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { barcodeSvg } from "./code128.ts";
import { BANNER, CASES, type Case, type Doc } from "./cases.ts";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const OUT = join(ROOT, "docs", "test-invoices", "cases");
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";

export const fileFor = (c: Case, ext: "txt" | "html" | "png") => join(OUT, `${c.fileFrom ?? c.id}.${ext}`);

export function renderTxt(d: Doc): string {
  if (d.unreadable) return `${d.ocrNoise ?? ""}\n${BANNER}\n`;
  const row = (l: string, r: string) => `${l.padEnd(46)}${r.padStart(14)}`;
  return [
    d.vendor,
    BANNER,
    d.address,
    d.title,
    `Invoice ID: ${d.invoiceId}`,
    ...(d.dateLine ? [d.dateLine] : []),
    ...(d.headerExtra ?? []),
    `Bill to: ${d.billTo}`,
    "",
    row("Item", "Amount"),
    ...d.items.map((i) => row(i.desc, i.amount)),
    "",
    ...d.totals.map(([l, v]) => row(l, v)),
    ...(d.footer?.length ? ["", ...d.footer] : []),
    "",
    `[Code 128 barcode: ${d.invoiceId}]`,
    BANNER,
    "",
  ].join("\n");
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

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
</style></head>
<body><div class="page">
  <div class="banner">${esc(BANNER)}</div>
  <div class="wm"><span>SPECIMEN</span></div>
  <div class="body">
    <h1>${esc(d.vendor)}</h1>
    <div class="addr">${esc(d.address)}</div>
    <div class="meta">
      <div><span class="doc">${esc(d.title)}</span>
Invoice ID: ${esc(d.invoiceId)}${d.dateLine ? `\n${esc(d.dateLine)}` : ""}${(d.headerExtra ?? []).map((h) => `\n${esc(h)}`).join("")}</div>
      <div><b>Bill to</b>
${esc(d.billTo)}</div>
    </div>
    <table><thead><tr><th>Item</th><th class="n">Amount</th></tr></thead><tbody>${rows}</tbody></table>
    ${d.totals.length ? `<table class="totals"><tbody>${totals}</tbody></table>` : ""}
    ${d.footer?.length ? `<div class="footer">${d.footer.map(esc).join("\n")}</div>` : ""}
    <div class="code">${barcodeSvg(d.invoiceId)}<small>Code 128 · ${esc(d.invoiceId)}</small></div>
  </div>
  <div class="banner">${esc(BANNER)}</div>
</div></body></html>
`;
}

function renderPng(htmlPath: string, pngPath: string, d: Doc): void {
  const lines = d.items.length + d.totals.length + (d.footer?.length ?? 0) + (d.headerExtra?.length ?? 0);
  const height = 560 + 34 * lines;
  const profile = join(tmpdir(), "ll-test-invoices-chrome");
  execFileSync(
    CHROME,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      `--user-data-dir=${profile}`,
      "--default-background-color=ffffffff",
      `--window-size=800,${height}`,
      `--screenshot=${pngPath}`,
      pathToFileURL(htmlPath).href,
    ],
    { stdio: "ignore", timeout: 60_000 },
  );
}

/** Writes all case files. Returns how many PNGs were rendered. */
export function generate(opts: { png: boolean }): { pngs: number; pngSkipped?: string } {
  mkdirSync(OUT, { recursive: true });
  let pngs = 0;
  let pngSkipped: string | undefined;
  if (opts.png && !existsSync(CHROME)) pngSkipped = `Chrome not found at ${CHROME} (set CHROME_PATH)`;
  for (const c of CASES) {
    if (!c.doc) continue;
    const txt = fileFor(c, "txt");
    const html = fileFor(c, "html");
    writeFileSync(txt, renderTxt(c.doc));
    writeFileSync(html, renderHtml(c.doc));
    if (opts.png && !pngSkipped) {
      renderPng(html, fileFor(c, "png"), c.doc);
      pngs++;
    }
  }
  // Byte copies (F2): the very same bytes as the source case, kept under their own name for clarity.
  for (const c of CASES.filter((k) => k.byteCopyOf)) {
    for (const ext of ["txt", "html", "png"] as const) {
      const src = join(OUT, `${c.byteCopyOf}.${ext}`);
      if (existsSync(src)) copyFileSync(src, join(OUT, `${c.id}.${ext}`));
    }
  }
  return { pngs, pngSkipped };
}
