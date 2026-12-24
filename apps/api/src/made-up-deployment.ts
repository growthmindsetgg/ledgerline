/** For tests only, imported before anything else: a made-up deployment, so the server never looks for (or deploys) a real one. */
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

const issuer = Keypair.random();
const contract = () => StrKey.encodeContract(randomBytes(32));
Object.assign(process.env, {
  LEDGERLINE_DEPLOYER_SECRET: Keypair.random().secret(),
  LEDGERLINE_ISSUER_SECRET: issuer.secret(),
  LEDGERLINE_DEPLOYMENT: JSON.stringify({
    network: "testnet",
    deployedAt: "2026-12-01T00:00:00.000Z",
    ozStellarContracts: "test",
    underlying: { asset: `tUSDC:${issuer.publicKey()}`, contractId: contract(), issuer: issuer.publicKey() },
    verifier: contract(),
    auditorRegistry: contract(),
    factory: contract(),
    auditAnchor: contract(),
    wasmHashes: {},
    txs: [],
  }),
});
