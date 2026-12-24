/** The plain-text rendering of a specimen document (no file system, so the API can import it too). */
import { BANNER, type Doc } from "./cases.ts";

export function renderTxt(d: Doc): string {
  if (d.unreadable) return `${d.ocrNoise ?? ""}\n${BANNER}\n`;
  if (d.pages) return renderPages(d).map((p) => p.join("\n")).join("\n") + "\n";
  const row = (l: string, r: string) => `${l.padEnd(46)}${r.padStart(14)}`;
  return [
    ...(d.titleFirst ? [d.title, d.vendor, BANNER, d.address] : [d.vendor, BANNER, d.address, d.title]),
    `Invoice ID: ${d.invoiceId}`,
    ...(d.dateLine ? [d.dateLine] : []),
    ...(d.headerExtra ?? []),
    `Bill to: ${d.billTo}`,
    "",
    row("Item", "Amount"),
    ...d.items.map((i) => row(i.desc, i.amount)),
    ...(d.hidden ?? []),
    "",
    ...d.totals.map(([l, v]) => row(l, v)),
    ...(d.footer?.length ? ["", ...d.footer] : []),
    "",
    `[Code 128 barcode: ${d.invoiceId}]`,
    BANNER,
    "",
  ].join("\n");
}

/** The pages of a hand-laid-out document, each with the banner under its first line and at its foot. */
export function renderPages(d: Doc): string[][] {
  return (d.pages ?? []).map(([first = "", ...rest]) => [first, BANNER, ...rest, "", BANNER]);
}
