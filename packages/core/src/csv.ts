import { formatAmount } from "./amounts.ts";

/**
 * One CSV cell. Names and vendors are typed by people, and a spreadsheet runs a cell starting with = + - @
 * as a formula when the file is opened, so those get a leading apostrophe (shown as plain text). Numbers don't.
 */
export function csvCell(s: string): string {
  const safe = /^\s*[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** An amount with every decimal it has (pay can have seven), and at least two: 20.00, 1000.5678901. */
export const exactAmount = (units: bigint) => formatAmount(units, 7).replace(/,/g, "").replace(/(\.\d\d\d*?)0+$/, "$1");
