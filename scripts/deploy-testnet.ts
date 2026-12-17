/**
 * Deploy Ledgerline's shared on-chain infrastructure to Stellar testnet.
 *
 *   pnpm deploy:testnet              # private copy in .local/ (gitignored)
 *   pnpm deploy:testnet --canonical  # maintainers: rewrite deployments/testnet.json
 *
 * You rarely need this by hand: `pnpm judge` and the API call
 * ensureLocalDeployment(), which deploys into .local/ on first run.
 * No Rust needed: wasms are prebuilt in contracts/wasm (see its README).
 */
import { deployShared } from "@ledgerline/core/node";

deployShared({ target: process.argv.includes("--canonical") ? "canonical" : "local" }).catch((e) => {
  console.error(e);
  process.exit(1);
});
