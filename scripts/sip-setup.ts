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
 *  7. The lending pool (contracts/lend) on the same tUSDC, feeds and assets, with the fixed terms in
 *     LEND_TERMS. The liquidity account supplies tUSDC and takes one well-covered loan, so there is
 *     money to borrow and a rate to earn; it also keeps a stock of every asset, which the keeper
 *     uses to trade the pools back to the simulated price. A second lending pool on the judge's
 *     feeds is for `pnpm judge:invest`.
 * Public ids go to deployments/sip-testnet.json (hosted) or .local/sip-<name>.json. Re-running
 * resumes from .local/sip-<name>-progress.json, so running it again on a deployment made before
 * step 7 existed adds only what is missing. No secret is printed.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Asset, Keypair, Operation, SorobanDataBuilder, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import {
  MAX_INCLUSION_FEE,
  SIP_FEED_DECIMALS,
  faucetPay,
  feedAssetScVal,
  friendbotFund,
  ledgerTime,
  lendBorrow,
  lendSupply,
  marketParamsToScVal,
  secretSigner,
  sendAndWait,
  sipArgs,
  sipRead,
  submitOperations,
  unitsToDecimal,
  type LendMarketParams,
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

/**
 * Lending terms, fixed when the pool is deployed (docs/LEND-SPEC.md, "Limits"). The stock is the
 * strictest: real stock markets close at night and at weekends, so its price can jump past a
 * liquidation point with nobody able to act. `debtCap` is in whole tUSDC, for everyone together.
 */
export const LEND_TERMS: Record<(typeof TEST_ASSETS)[number]["code"], { ltvBps: number; liqBps: number; bonusBps: number; debtCap: bigint }> = {
  tGOLDTEST: { ltvBps: 6_000, liqBps: 7_500, bonusBps: 500, debtCap: 500_000n },
  tSILVERTEST: { ltvBps: 5_000, liqBps: 6_500, bonusBps: 700, debtCap: 250_000n },
  tSTOCKTEST: { ltvBps: 3_500, liqBps: 5_000, bonusBps: 1_000, debtCap: 100_000n },
};
/** The pool lends against a price only up to this many times the asset's base price. */
const MAX_PRICE_TIMES = 5n;
/** The project's own supply to the pool, and its loan against test gold (a quarter of the gold's value). */
const LEND_SEED = 200_000n;
const LEND_SEED_LOAN = 80_000n;
const LEND_SEED_GOLD = 4_000n;
/** What the liquidity account keeps, per asset and in tUSDC, to trade the pools back to the simulated price. */
const MAKER_STOCK_TUSDC = 100_000n;
const MAKER_TUSDC = 150_000n;

const { u32, i128, addr } = sipArgs;

const codeKey = (wasmHash: string) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, "hex") }));

/** Days until an uploaded wasm would be archived, at 5 seconds a ledger. */
async function codeDaysLeft(wasmHash: string): Promise<number> {
  const r = await new rpc.Server(net.rpcUrl).getLedgerEntries(codeKey(wasmHash));
  return (((r.entries[0]?.liveUntilLedgerSeq ?? 0) - r.latestLedger) * 5) / 86_400;
}

/** Extend an uploaded wasm's lifetime to `days` from now. */
async function extendCode(wasmHash: string, days: number, secret: string): Promise<string> {
  const server = new rpc.Server(net.rpcUrl);
  const signer = secretSigner(secret, net);
  const tx = new TransactionBuilder(await server.getAccount(signer.publicKey), { fee: MAX_INCLUSION_FEE, networkPassphrase: net.passphrase })
    .addOperation(Operation.extendFootprintTtl({ extendTo: Math.floor((days * 86_400) / 5) }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly([codeKey(wasmHash)]).build())
    .setTimeout(180)
    .build();
  const signed = TransactionBuilder.fromXDR(await signer.sign((await server.prepareTransaction(tx)).toXDR()), net.passphrase);
  return (await sendAndWait(server, signed, "the extension")).hash;
}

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
  lend?: string;
  lendFunded?: boolean;
  makerStocked?: boolean;
  lendSeeded?: boolean;
  lendLoan?: boolean;
  attackLend?: string;
  txs: { label: string; hash: string }[];
}

async function main() {
  const name = appNameArg();
  const { d, issuerSecret } = loadApp(name);
  console.log(`SIP setup for the ${name} deployment (tUSDC ${d.underlying.contractId})`);

  // 1. Keys, saved before anything is spent.
  let secrets = readJsonIf<SipSecrets>(sipSecretsPath(name));
  if (!secrets && existsSync(sipDeploymentPath(name))) {
    // Fresh keys would deploy everything again and orphan the plans and loans people already have.
    throw new Error(`${sipDeploymentPath(name)} exists but its keys (${sipSecretsPath(name)}) are missing. Restore that file from where this deployment was set up.`);
  }
  if (!secrets) {
    const k = () => Keypair.random().secret();
    secrets = { deployer: k(), assetIssuer: k(), feedA: k(), feedB: k(), keeper: k(), liquidity: k(), attackAdmin: k(), attackFeedA: k(), attackFeedB: k() };
    writeJson(sipSecretsPath(name), secrets);
    console.log(`  new keys saved to ${sipSecretsPath(name)} (gitignored)`);
  }
  const pk = (s: string) => Keypair.fromSecret(s).publicKey();
  const S = secrets;
  const saved = readJsonIf<Progress>(sipProgressPath(name));
  if (!saved && existsSync(sipDeploymentPath(name))) {
    // Without the record of what exists, every step would run again: new contracts, and plans and loans left behind.
    throw new Error(`${sipDeploymentPath(name)} exists but its record (${sipProgressPath(name)}) is missing. Restore that file from where this deployment was set up.`);
  }
  const progress: Progress = saved ?? { txs: [] };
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
  for (const w of ["sip", "sip_mock_feed", "sip_mock_venue", "lend"]) {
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
    // The ledger's clock, not this machine's: a price stamped in the ledger's future is refused.
    const ts = await ledgerTime(net);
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

  // 7. The lending pool, its first supply and loan, and the stock the keeper trades the pools with.
  const lp = secretSigner(S.liquidity, net);
  if (!progress.lendFunded) {
    const hash = await retry("tUSDC payment", () => faucetPay(d, secretSigner(issuerSecret, net), pk(S.liquidity), (LEND_SEED + MAKER_TUSDC) * UNIT, net));
    tx(`pay ${LEND_SEED + MAKER_TUSDC} tUSDC to the liquidity account for lending and pool upkeep`, hash);
    progress.lendFunded = true;
    save();
  }
  if (!progress.makerStocked) {
    const ops = TEST_ASSETS.map((a) => {
      const extra = a.code === "tGOLDTEST" ? LEND_SEED_GOLD * UNIT : 0n;
      return Operation.payment({ destination: pk(S.liquidity), asset: new Asset(a.code, issuer), amount: unitsToDecimal((MAKER_STOCK_TUSDC * UNIT * UNIT) / decimalToUnits(a.basePrice, 7) + extra) });
    });
    const r = await submitOperations(secretSigner(S.assetIssuer, net), ops, net);
    tx("issue test assets to the liquidity account for the loan and pool upkeep", r.hash);
    progress.makerStocked = true;
    save();
  }
  const market = (code: (typeof TEST_ASSETS)[number]["code"]): LendMarketParams => {
    const t = LEND_TERMS[code];
    const price = decimalToUnits(TEST_ASSETS.find((a) => a.code === code)!.basePrice, 7);
    return { asset: progress.assets![code]!, ltvBps: t.ltvBps, liqBps: t.liqBps, bonusBps: t.bonusBps, debtCap: t.debtCap * UNIT, maxPrice: price * MAX_PRICE_TIMES };
  };
  if (!progress.lend) {
    progress.lend = await create(
      "lend",
      [addr(d.underlying.contractId), addr(progress.feeds.a), addr(progress.feeds.b), xdr.ScVal.scvVec(TEST_ASSETS.map((a) => marketParamsToScVal(market(a.code))))],
      "lending pool",
    );
    save();
  }
  // Keep the pool's code on the ledger for about 180 days. Its rent for that long is more than one
  // transaction's fee can hold, so it is extended in steps of 60 days.
  // Rerunning this script later renews it: the lifetime left is read from chain.
  for (const days of [60, 120, 179]) {
    if ((await codeDaysLeft(progress.wasm!.lend!)) > days - 7) continue;
    tx(`keep the lending pool's code for ${days} days`, await retry("extend the code's lifetime", () => extendCode(progress.wasm!.lend!, days, S.deployer)));
    save();
  }
  if (!progress.lendSeeded) {
    const r = await lendSupply(progress.lend, LEND_SEED * UNIT, lp, net);
    tx(`supply ${LEND_SEED} tUSDC to the lending pool`, r.hash);
    progress.lendSeeded = true;
    save();
  }
  if (!progress.lendLoan) {
    await setPrices(progress.feeds.a, S.feedA, "feed A: fresh simulated prices");
    await setPrices(progress.feeds.b, S.feedB, "feed B: fresh simulated prices");
    const r = await lendBorrow(progress.lend, gold, LEND_SEED_GOLD * UNIT, LEND_SEED_LOAN * UNIT, lp, net);
    tx(`borrow ${LEND_SEED_LOAN} tUSDC against ${LEND_SEED_GOLD} tGOLDTEST`, r.hash);
    progress.lendLoan = true;
    save();
  }
  if (!progress.attackLend) {
    progress.attackLend = await create(
      "lend",
      [addr(d.underlying.contractId), addr(progress.attackFeeds.a), addr(progress.attackFeeds.b), xdr.ScVal.scvVec([marketParamsToScVal(market("tGOLDTEST"))])],
      "lending pool attack instance (feeds the judge controls)",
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
    attack: { sip: progress.attackSip, venue: progress.attackVenue, feeds: progress.attackFeeds, asset: gold, lend: progress.attackLend },
    lend: { contractId: progress.lend, seededBy: pk(S.liquidity) },
    wasmHashes: progress.wasm,
    txs: progress.txs,
  };
  writeJson(sipDeploymentPath(name), out);
  console.log(`\nSIP ${out.sip}\nLending pool ${progress.lend}\nwrote ${sipDeploymentPath(name)}`);
}

main().catch((e) => {
  console.error("\nSIP SETUP FAILED:", e);
  process.exit(1);
});
