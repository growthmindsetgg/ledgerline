/**
 * Token amounts are integers in the token's smallest unit (stroops-style).
 * USDC and XLM SACs both use 7 decimals on Stellar. All money math stays in
 * bigint; formatting is the only place decimals appear.
 */
export const TOKEN_DECIMALS = 7;
const SCALE = 10n ** BigInt(TOKEN_DECIMALS);

/** Parse a user-entered decimal string ("1250.5") into base units. Rejects anything ambiguous. */
export function parseAmount(input: string): bigint {
  const s = input.trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid amount: "${input}"`);
  const [whole, frac = ""] = s.split(".") as [string, string?];
  if (frac.length > TOKEN_DECIMALS) throw new Error(`too many decimals (max ${TOKEN_DECIMALS}): "${input}"`);
  return BigInt(whole) * SCALE + BigInt(frac.padEnd(TOKEN_DECIMALS, "0"));
}

/** Format base units as a fixed 2-decimal display string, truncating (never rounding up money). */
export function formatAmount(units: bigint, decimals = 2): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / SCALE;
  const frac = (abs % SCALE).toString().padStart(TOKEN_DECIMALS, "0").slice(0, decimals);
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${wholeStr}${decimals > 0 ? "." + frac : ""}`;
}
