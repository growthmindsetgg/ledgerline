/**
 * Restores archived testnet contracts and pays to keep them for 90 days: `pnpm keep:contracts`.
 * The hosted site does this for itself every hour (apps/api/src/keepalive.ts); this is for the shared copy
 * behind `pnpm judge` and local development, and for doing it now. Extra contract ids may be passed.
 * Uses a new testnet account from the public faucet, so it needs no keys.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET, entryLives, friendbotFund, keepAlive, rpcServer, secretSigner, sharedKeys } from "@ledgerline/core";
import { loadDeployments } from "@ledgerline/core/node";

const extra = process.argv.slice(2);
const server = rpcServer(TESTNET);
let failed = false;
// Each deployment has its own paying account, so both can go at once.
await Promise.all(["hosted-testnet", "testnet"].map(async (name) => {
  const d = loadDeployments(name);
  const keys = sharedKeys(d, name === "hosted-testnet" ? extra : []);
  const kp = Keypair.random();
  await friendbotFund(kp.publicKey());
  const r = await keepAlive(secretSigner(kp.secret()), keys);
  const lives = await entryLives(server, keys);
  console.log(`${name}: restored ${r.restored.length}, extended ${r.extended.length}; shortest now ${Math.floor(Math.min(...lives.map((l) => l.daysLeft)))} days`);
  for (const h of [...r.restored, ...r.extended]) console.log(`  ${TESTNET.explorerTx(h)}`);
  for (const e of r.errors) console.error(`  failed: ${e}`);
  if (r.errors.length) failed = true;
}));
if (failed) process.exitCode = 1;
