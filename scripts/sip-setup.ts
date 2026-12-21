/**
 * Set up the adjustable SIP on Stellar testnet for one Ledgerline deployment.
 *
 *   pnpm sip:setup                         # the live site's deployment (.hosted/, default)
 *   pnpm sip:setup --deployment canonical  # or canonical / local
 *
 * Everything it creates is for testing only:
 *  1. New keys (gitignored .local/sip-<name>-secrets.json, written before anything is spent):
 *     a deployer, an issuer of test assets, two feed updaters, an XLM-only keeper, a liquidity
 *     account, and the judge's attack keys. All funded by Friendbot.
 *  2. Three test assets with names that cannot be mistaken for real ones (tGOLDTEST,
 *     tSILVERTEST, tSTOCKTEST), each a classic asset plus its Stellar Asset Contract.
 *  3. Two independent mock SEP-40 feeds (separate updater keys) with simulated prices.
 *  4. Soroswap testnet pools tUSDC/asset, created and funded by the liquidity account. Its tUSDC
 *     comes from the deployment's own tUSDC issuer (the faucet key), in one payment.
 *  5. The SIP contract, fixed to the Soroswap router, the two feeds and the three assets.
 *  6. A second SIP instance for the judge's attacks: a mock venue that can lie and two feeds the
 *     judge controls.
 * Public ids go to deployments/sip-testnet.json (hosted) or .local/sip-<name>.json. Re-running
 * resumes from .local/sip-<name>-progress.json. No secret is printed.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Asset, Keypair, Operation, xdr } from "@stellar/stellar-sdk";
import {
  SIP_FEED_DECIMALS,
  faucetPay,
  feedAssetScVal,
  friendbotFund,
  secretSigner,
  sipArgs,
  sipRead,
  submitOperations,
  unitsToDecimal,
  type SipAsset,
  type SipDeployment,
  type SipSecrets,
} from "@ledgerline/core";
import { REPO_ROOT } from "@ledgerline/core/node";
import { appNameArg, decimalToUnits, invoke, loadApp, net, readJsonIf, retry, sipDeploymentPath, sipProgressPath, sipSecretsPath, writeJson } from "./sip-lib.ts";

/** Soroswap testnet, checked against https://raw.githubusercontent.com/soroswap/core/main/public/testnet.contracts.json on 21 Dec 2026. */
export const SOROSWAP_TESTNET = {
  router: "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD",
  factory: "CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY",
  source: "https://raw.githubusercontent.com/soroswap/core/main/public/testnet.contracts.json",
};

/** Test assets. Prices are simulated around `basePrice`; pools hold `poolTusdc` tUSDC each. */
export const TEST_ASSETS = [
  { code: "tGOLDTEST", name: "Test gold", basePrice: "80" },
  { code: "tSILVERTEST", name: "Test silver", basePrice: "2.5" },
  { code: "tSTOCKTEST", name: "Test stock (made-up company)", basePrice: "25" },
] as const;
const POOL_TUSDC = 400_000n;
const UNIT = 10_000_000n;
const PRICE_SCALE = 10n ** BigInt(SIP_FEED_DECIMALS);

const { u32, i128, addr } = sipArgs;


interface Progress {
  assets?: Record<string, string>; // code -> SAC id
  lpTrust?: boolean;
  lpAssetsFunded?: boolean;
  lpTusdcFunded?: boolean;
  wasm?: Record<string, string>; // name -> hash hex
  feeds?: { a: string; b: string };
  pricesSet?: boolean;
  pools?: Record<string, string>; // code -> pair
  sip?: string;
  attackFeeds?: { a: string; b: string };
  attackVenue?: string;
  attackVenueFunded?: boolean;
  attackSip?: string;
  txs: { label: string; hash: string }[];
}

async function main() {
  const name = appNameArg();
  const { d, issuerSecret } = loadApp(name);
  console.log(`SIP setup for the ${name} deployment (tUSDC ${d.underlying.contractId})`);

  // 1. Keys, saved before anything is spent.
  let secrets = readJsonIf<SipSecrets>(sipSecretsPath(name));
  if (!secrets) {
    const k = () => Keypair.random().secret();
    secrets = { deployer: k(), assetIssuer: k(), feedA: k(), feedB: k(), keeper: k(), liquidity: k(), attackAdmin: k(), attackFeedA: k(), attackFeedB: k() };
    writeJson(sipSecretsPath(name), secrets);
    console.log(`  new keys saved to ${sipSecretsPath(name)} (gitignored)`);
  }
  const pk = (s: string) => Keypair.fromSecret(s).publicKey();
  const S = secrets;
  const progress: Progress = readJsonIf<Progress>(sipProgressPath(name)) ?? { txs: [] };
  const save = () => writeJson(sipProgressPath(name), progress);
  const tx = (label: string, hash: string) => {
    progress.txs.push({ label, hash });
    console.log(`  ✓ ${label}  ${net.explorerTx(hash)}`);
  };

  for (const s of Object.values(S)) await retry("friendbot", () => friendbotFund(pk(s), net));
  console.log("  accounts funded with test XLM");

  // 2. Test assets: a SAC for each classic asset.
  progress.assets ??= {};
  const issuer = pk(S.assetIssuer);
  for (const a of TEST_ASSETS) {
    if (progress.assets[a.code]) continue;
    const asset = new Asset(a.code, issuer);
    const id = asset.contractId(net.passphrase);
    try {
      const r = await submitOperations(secretSigner(S.assetIssuer, net), [Operation.createStellarAssetContract({ asset })], net);
      tx(`${a.code} SAC deploy`, r.hash);
    } catch (e) {
      if (!/exist/i.test(String(e))) throw e;
    }
    progress.assets[a.code] = id;
    save();
  }

  // Liquidity account: trustlines, test assets from their issuer, tUSDC from the deployment's issuer.
  const [usdcCode, usdcIssuer] = d.underlying.asset.split(":") as [string, string];
  if (!progress.lpTrust) {
    const r = await submitOperations(
      secretSigner(S.liquidity, net),
      [new Asset(usdcCode, usdcIssuer), ...TEST_ASSETS.map((a) => new Asset(a.code, issuer))].map((asset) => Operation.changeTrust({ asset })),
      net,
    );
    tx("liquidity account trustlines", r.hash);
    progress.lpTrust = true;
    save();
  }
  if (!progress.lpAssetsFunded) {
    const ops = TEST_ASSETS.map((a) =>
      Operation.payment({ destination: pk(S.liquidity), asset: new Asset(a.code, issuer), amount: unitsToDecimal((POOL_TUSDC * UNIT * UNIT) / decimalToUnits(a.basePrice, 7)) }),
    );
    const r = await submitOperations(secretSigner(S.assetIssuer, net), ops, net);
    tx("issue test assets to the liquidity account", r.hash);
    progress.lpAssetsFunded = true;
    save();
  }
  if (!progress.lpTusdcFunded) {
    // One payment from the faucet key (it shares its sequence number with the live faucet, so retry).
    const hash = await retry("tUSDC payment", () =>
      faucetPay(d, secretSigner(issuerSecret, net), pk(S.liquidity), POOL_TUSDC * BigInt(TEST_ASSETS.length) * UNIT, net),
    );
    tx(`pay ${POOL_TUSDC * BigInt(TEST_ASSETS.length)} tUSDC to the liquidity account`, hash);
    progress.lpTusdcFunded = true;
    save();
  }

  // 3. Wasm and the two feeds.
  progress.wasm ??= {};
  const wasmDir = join(REPO_ROOT, "contracts", "wasm");
  for (const w of ["sip", "sip_mock_feed", "sip_mock_venue"]) {
    if (progress.wasm[w]) continue;
    const wasm = readFileSync(join(wasmDir, `${w}.wasm`));
    const r = await submitOperations(secretSigner(S.deployer, net), [Operation.uploadContractWasm({ wasm })], net);
    const hash = Buffer.from(r.returnValue!.bytes()).toString("hex");
    if (hash !== createHash("sha256").update(wasm).digest("hex")) throw new Error(`${w}: on-chain hash differs from the local file`);
    tx(`upload ${w}`, r.hash);
    progress.wasm[w] = hash;
    save();
  }
  const create = async (wasm: string, args: xdr.ScVal[], label: string): Promise<string> => {
    const r = await submitOperations(
      secretSigner(S.deployer, net),
      [
        Operation.createCustomContract({
          address: new Address(pk(S.deployer)),
          wasmHash: Buffer.from(progress.wasm![wasm]!, "hex"),
          constructorArgs: args,
          salt: randomBytes(32),
        }),
      ],
      net,
    );
    const id = Address.fromScVal(r.returnValue!).toString();
    tx(`create ${label} ${id}`, r.hash);
    return id;
  };
  const base = feedAssetScVal(d.underlying.contractId);
  if (!progress.feeds) {
    const a = await create("sip_mock_feed", [addr(pk(S.feedA)), base, u32(SIP_FEED_DECIMALS)], "feed A");
    const b = await create("sip_mock_feed", [addr(pk(S.feedB)), base, u32(SIP_FEED_DECIMALS)], "feed B");
    progress.feeds = { a, b };
    save();
  }
  const assetIds = TEST_ASSETS.map((a) => progress.assets![a.code]!);
  const setPrices = async (feed: string, secret: string, label: string) => {
    const ts = Math.floor(Date.now() / 1000) - 20;
    const prices = TEST_ASSETS.map((a) => i128(decimalToUnits(a.basePrice, SIP_FEED_DECIMALS)));
    const r = await invoke(feed, "set_prices", [xdr.ScVal.scvVec(assetIds.map(feedAssetScVal)), xdr.ScVal.scvVec(prices), sipArgs.u64(ts)], secret);
    tx(label, r.hash);
  };
  if (!progress.pricesSet) {
    await setPrices(progress.feeds.a, S.feedA, "feed A: first simulated prices");
    await setPrices(progress.feeds.b, S.feedB, "feed B: first simulated prices");
    progress.pricesSet = true;
    save();
  }

  // 4. Soroswap pools.
  progress.pools ??= {};
  for (const a of TEST_ASSETS) {
    if (progress.pools[a.code]) continue;
    const id = progress.assets[a.code]!;
    const assetAmount = (POOL_TUSDC * UNIT * UNIT) / decimalToUnits(a.basePrice, 7);
    const deadline = sipArgs.u64(Math.floor(Date.now() / 1000) + 600);
    const r = await retry(`add liquidity ${a.code}`, () =>
      invoke(
        SOROSWAP_TESTNET.router,
        "add_liquidity",
        [addr(d.underlying.contractId), addr(id), i128(POOL_TUSDC * UNIT), i128(assetAmount), i128(0n), i128(0n), addr(pk(S.liquidity)), deadline],
        S.liquidity,
      ),
    );
    tx(`Soroswap pool tUSDC/${a.code}: ${POOL_TUSDC} tUSDC + ${unitsToDecimal(assetAmount)} ${a.code}`, r.hash);
    const pair = Address.fromScVal(await sipRead(SOROSWAP_TESTNET.router, "router_pair_for", [addr(d.underlying.contractId), addr(id)], net)).toString();
    progress.pools[a.code] = pair;
    save();
  }

  // 5. The SIP contract, fixed to the Soroswap router.
  if (!progress.sip) {
    progress.sip = await create(
      "sip",
      [addr(SOROSWAP_TESTNET.router), addr(d.underlying.contractId), addr(progress.feeds.a), addr(progress.feeds.b), xdr.ScVal.scvVec(assetIds.map(addr))],
      "SIP (Soroswap venue)",
    );
    save();
  }

  // 6. The judge's attack instance: mock venue + two feeds the judge controls, tGOLDTEST only.
  const gold = progress.assets.tGOLDTEST!;
  if (!progress.attackFeeds) {
    const a = await create("sip_mock_feed", [addr(pk(S.attackFeedA)), base, u32(SIP_FEED_DECIMALS)], "attack feed A");
    const b = await create("sip_mock_feed", [addr(pk(S.attackFeedB)), base, u32(SIP_FEED_DECIMALS)], "attack feed B");
    progress.attackFeeds = { a, b };
    save();
  }
  if (!progress.attackVenue) {
    progress.attackVenue = await create("sip_mock_venue", [addr(pk(S.attackAdmin))], "mock venue (test only)");
    save();
  }
  if (!progress.attackVenueFunded) {
    const r = await invoke(gold, "mint", [addr(progress.attackVenue), i128(10_000n * UNIT)], S.assetIssuer);
    tx("mint 10,000 tGOLDTEST to the mock venue", r.hash);
    progress.attackVenueFunded = true;
    save();
  }
  if (!progress.attackSip) {
    progress.attackSip = await create(
      "sip",
      [addr(progress.attackVenue), addr(d.underlying.contractId), addr(progress.attackFeeds.a), addr(progress.attackFeeds.b), xdr.ScVal.scvVec([addr(gold)])],
      "SIP attack instance (mock venue)",
    );
    save();
  }

  const assets: SipAsset[] = TEST_ASSETS.map((a) => ({ code: a.code, issuer, contractId: progress.assets![a.code]!, name: a.name, basePrice: a.basePrice, decimals: 7 }));
  const out: SipDeployment = {
    network: "testnet",
    deployedAt: new Date().toISOString(),
    appDeployment: name,
    underlying: { asset: d.underlying.asset, contractId: d.underlying.contractId },
    sip: progress.sip,
    venue: { kind: "soroswap", ...SOROSWAP_TESTNET },
    feeds: { a: { id: progress.feeds.a, updater: pk(S.feedA) }, b: { id: progress.feeds.b, updater: pk(S.feedB) } },
    assets,
    pools: TEST_ASSETS.map((a) => ({ asset: a.code, pair: progress.pools![a.code]! })),
    keeper: pk(S.keeper),
    liquidityProvider: pk(S.liquidity),
    attack: { sip: progress.attackSip, venue: progress.attackVenue, feeds: progress.attackFeeds, asset: gold },
    wasmHashes: progress.wasm,
    txs: progress.txs,
  };
  writeJson(sipDeploymentPath(name), out);
  console.log(`\nSIP ${out.sip}\nwrote ${sipDeploymentPath(name)}`);
}

main().catch((e) => {
  console.error("\nSIP SETUP FAILED:", e);
  process.exit(1);
});
