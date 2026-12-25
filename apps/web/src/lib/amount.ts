/**
 * A typed amount as the plain decimal the API and the contracts accept, or what is wrong with it. Empty is "" and no
 * error, and value is "" whenever there is an error, so a wrong text can never be sent.
 *
 * A comma is only read as a thousands mark where it can be nothing else: the last group has three digits ("1,250.00",
 * the way the app prints amounts, or "1,25,000"). "2,50" is how much of the world writes two and a half, so it is
 * refused rather than read as 250. Signs, exponents and spaces are refused too, never dropped.
 */
export function parseAmountInput(text: string): { value: string; error: string | null } {
  const t = text.trim();
  if (t === "" || t === ".") return { value: "", error: null };
  const digits = /^[\d.,]+$/.test(t);
  if (digits && t.includes(",") && !/^\d{1,3}(,\d{2,3})*,\d{3}(\.\d*)?$/.test(t)) return { value: "", error: "Use a point for decimals, like 12.50." };
  const plain = digits ? t.replace(/,/g, "") : t;
  if (!/^\d*\.?\d*$/.test(plain)) return { value: "", error: "Enter a plain amount, like 250 or 12.50." };
  const [whole = "", frac = ""] = plain.split(".");
  if (frac.length > 7) return { value: "", error: "Use at most 7 decimal places." };
  return { value: `${whole || "0"}${frac ? `.${frac}` : ""}`, error: null };
}

/** Units as an editable decimal without trailing zeros: 12500000n is "1.25". */
export function editable(units: bigint): string {
  const s = units.toString().padStart(8, "0");
  return `${s.slice(0, -7)}.${s.slice(-7)}`.replace(/\.?0+$/, "");
}
