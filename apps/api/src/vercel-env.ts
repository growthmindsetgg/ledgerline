/**
 * Must be the first import of the Vercel entry. On Vercel the only writable
 * directory is /tmp, and bb.js keeps its proving parameters (CRS) under
 * $HOME/.bb-crs. The build ships a copy next to the bundle; seed /tmp from it
 * so cold starts never download it. The SDK's circuit files ship next to the
 * bundle too (the SDK's own path lookup does not survive bundling).
 */
import { cpSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.VERCEL) {
  process.env.HOME = "/tmp";
  const here = dirname(fileURLToPath(import.meta.url));
  process.env.LEDGERLINE_CIRCUITS_DIR = join(here, "circuits");
  process.env.LEDGERLINE_WASM_DIR = join(here, "wasm");
  const shipped = join(here, ".bb-crs");
  if (existsSync(shipped) && !existsSync("/tmp/.bb-crs/bn254_g2.dat")) cpSync(shipped, "/tmp/.bb-crs", { recursive: true });
}
