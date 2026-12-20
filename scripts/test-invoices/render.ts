/** The plain-text rendering of a specimen document (no file system, so the API can import it too). */
import { BANNER, type Doc } from "./cases.ts";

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
