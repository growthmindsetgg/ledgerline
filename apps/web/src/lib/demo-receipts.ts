/**
 * The receipts the guided demo offers to paste; docs/DEMO.md prints the same ones. The coffee receipt has to list
 * everything it totals: Claude's reading of the lines is added up, and a gap sends the claim to a person instead of paying it.
 */
export const DEMO_RECEIPTS = [
  { label: "coffee receipt", text: "Blue Bottle Coffee\nDate: 2026-12-15\n2x Latte 11.00\nCroissant 7.40\nTOTAL $18.40" },
  {
    label: "hotel folio",
    text: "Hilton Garden Inn Austin Downtown\nArrival 2026-12-09  Departure 2026-12-11\nRoom 2 nights @ 179.00\nTaxes and fees 42.96\nDate: 2026-12-11\nTOTAL DUE $400.96",
  },
] as const;
