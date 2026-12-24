/**
 * Is this an iPhone photo (HEIC/HEIF)? Read from the bytes, since phones and browsers often send no type for it.
 * Neither the receipt reader nor most browsers can open one, so it has to become a JPEG before it is a receipt.
 */
const BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]);

export function isHeic(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const text = (from: number) => String.fromCharCode(...bytes.subarray(from, from + 4));
  return text(4) === "ftyp" && BRANDS.has(text(8));
}
