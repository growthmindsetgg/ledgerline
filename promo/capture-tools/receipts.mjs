/**
 * Writes the two test receipts of the film, with made-up businesses, as PDFs with real text the app can read.
 *
 *   node promo/capture-tools/receipts.mjs
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { textPdf } from "../../apps/api/src/pdf.ts";
import { CAPTURE } from "./lib.mjs";

/** Approved automatically: the sums add up and it is under the owner's limit. */
export const A = join(CAPTURE, "receipts", "receipt-a.pdf");
/** Goes to the owner: the items come to 15.00 but the total says 45.00. */
export const B = join(CAPTURE, "receipts", "receipt-b.pdf");

const LINES = {
  [A]: `Fennimore Noodle Kitchen
14 Larkspur Row, Specimen City
TEST RECEIPT
Receipt no: 1042
Date: 2026-12-18

Miso soup        7.50
Udon with prawn 21.00
Jasmine tea      6.50

Subtotal        35.00
Tax              2.80
Total          $37.80

Paid by card. Thank you.`,
  [B]: `Dunmore Burger Bar
8 Larkspur Row, Specimen City
TEST RECEIPT
Receipt no: 2217
Date: 2026-12-18

Bean burger      9.00
Lemonade         6.00

Total          $45.00

Paid by card. Thank you.`,
};

if (import.meta.main) {
  mkdirSync(join(CAPTURE, "receipts"), { recursive: true });
  for (const [file, text] of Object.entries(LINES)) {
    writeFileSync(file, textPdf(text.split("\n")));
    console.log(file);
  }
}
