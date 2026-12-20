/**
 * Minimal Code 128 (code set B) encoder for the test-invoice suite. No
 * dependencies: it maps printable ASCII (32..126) to symbol values, adds the
 * Start B symbol, the mod-103 checksum and the Stop symbol, and renders the
 * bar/space widths as an inline SVG.
 *
 * selfCheck() validates the pattern table (11 modules per symbol, 13 for Stop,
 * even bar-module count, all distinct) and round-trips every encoding through
 * a decoder. It is not an independent scanner: see docs/test-invoices/README.md.
 */

/** Bar/space widths for symbol values 0..106 (bar first). 103-105 are Start A/B/C, 106 is Stop. */
export const PATTERNS: readonly string[] = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
];
const START_B = 104;
const STOP = 106;

/** Symbol values for `text` in code set B: [Start B, ...data, checksum, Stop]. */
export function encodeValues(text: string): number[] {
  const data = [...text].map((ch) => {
    const code = ch.charCodeAt(0);
    if (code < 32 || code > 126) throw new Error(`Code 128B cannot encode ${JSON.stringify(ch)}`);
    return code - 32;
  });
  const checksum = data.reduce((sum, v, i) => sum + v * (i + 1), START_B) % 103;
  return [START_B, ...data, checksum, STOP];
}

/** Module widths for the whole symbol, alternating bar/space, bar first. */
export function encodeWidths(text: string): number[] {
  return encodeValues(text).flatMap((v) => [...PATTERNS[v]!].map(Number));
}

/** Decode a width sequence produced by encodeWidths (checks Start B, checksum and Stop). */
export function decodeWidths(widths: number[]): string {
  const lookup = new Map(PATTERNS.map((p, i) => [p, i]));
  const values: number[] = [];
  let i = 0;
  while (i < widths.length) {
    const len = widths.length - i === 7 ? 7 : 6;
    const v = lookup.get(widths.slice(i, i + len).join(""));
    if (v === undefined) throw new Error(`unknown symbol at element ${i}`);
    values.push(v);
    i += len;
  }
  if (values[0] !== START_B || values.at(-1) !== STOP) throw new Error("missing Start B or Stop");
  const data = values.slice(1, -2);
  const checksum = data.reduce((sum, v, k) => sum + v * (k + 1), START_B) % 103;
  if (checksum !== values.at(-2)) throw new Error("checksum mismatch");
  return String.fromCharCode(...data.map((v) => v + 32));
}

/** Throws if the pattern table or the encode/decode round trip is wrong. */
export function selfCheck(samples: string[]): void {
  if (PATTERNS.length !== 107) throw new Error("pattern table must have 107 entries");
  if (new Set(PATTERNS).size !== 107) throw new Error("pattern table has duplicates");
  PATTERNS.forEach((p, v) => {
    const w = [...p].map(Number);
    const modules = w.reduce((a, b) => a + b, 0);
    if (modules !== (v === STOP ? 13 : 11)) throw new Error(`symbol ${v} has ${modules} modules`);
    const bars = w.filter((_, k) => k % 2 === 0).reduce((a, b) => a + b, 0);
    if (bars % 2 !== 0) throw new Error(`symbol ${v} has an odd bar-module count`);
  });
  for (const s of samples) {
    const back = decodeWidths(encodeWidths(s));
    if (back !== s) throw new Error(`round trip failed: ${s} -> ${back}`);
  }
}

/** Inline SVG barcode with a 10-module quiet zone and the human-readable text underneath. */
export function barcodeSvg(text: string, opts: { module?: number; height?: number } = {}): string {
  const m = opts.module ?? 2;
  const h = opts.height ?? 64;
  const quiet = 10 * m;
  const widths = encodeWidths(text);
  let x = quiet;
  const rects: string[] = [];
  widths.forEach((w, k) => {
    if (k % 2 === 0) rects.push(`<rect x="${x}" y="0" width="${w * m}" height="${h}"/>`);
    x += w * m;
  });
  const total = x + quiet;
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${h + 22}" viewBox="0 0 ${total} ${h + 22}" role="img" aria-label="Code 128 barcode ${esc}">` +
    `<rect width="${total}" height="${h + 22}" fill="#fff"/><g fill="#000">${rects.join("")}</g>` +
    `<text x="${total / 2}" y="${h + 17}" text-anchor="middle" font-family="ui-monospace, Consolas, monospace" font-size="14">${esc}</text></svg>`
  );
}
