/**
 * Wallet signatures arrive in different encodings: SEP-53 does not fix one,
 * SEP-43 says hex, Freighter/Varial and WalletConnect return base64. Decode
 * either into the raw 64-byte ed25519 signature; callers then verify it.
 */
export function decodeWalletSignature(encoded: string): Uint8Array {
  const t = encoded.trim();
  const hex = t.replace(/^0x/i, "");
  if (/^[0-9a-fA-F]{128}$/.test(hex)) return Uint8Array.from(Buffer.from(hex, "hex"));
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) {
    const b = Buffer.from(t.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (b.length === 64) return Uint8Array.from(b);
  }
  throw new Error("The wallet returned a signature Ledgerline can't read (expected a 64-byte ed25519 signature, hex or base64).");
}
