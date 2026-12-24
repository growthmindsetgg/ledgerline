/**
 * The adjustable SIP on Stellar testnet: one honest buy through Soroswap, then every refusal in
 * the spec's attack table (docs/SIP-SPEC.md, "Done when"), each shown as a transaction that
 * failed on chain.
 *
 *   pnpm judge:sip                         # against the live site's SIP deployment (default)
 *   pnpm judge:sip --deployment canonical  # or another one made with pnpm sip:setup
 *
 * How a refusal is shown on chain: the call is prepared (simulated and signed) while it would
 * pass, then the attack is applied (a feed moved, the venue told to lie, the plan paused...),
 * then the prepared transaction is submitted. The contract refuses it on chain; the script then
 * asks the contract why, by simulating the same call. Exit code 0 only if the honest buys succeed
 * and every attack is refused. Writes deployments/sip-run.json (hosted) or .local/sip-run-<name>.json.
 *
 * Assets are test assets and prices are simulated. Feed attacks and the lying venue use the
 * separate attack instance (mock venue, two feeds this script controls), never the live feeds.
 *
 * Run this and pnpm judge:invest one after the other, not together: against the same deployment both trade in its
 * Soroswap pools, so one's buys move the price the other is checking.
 */
import { join } from "node:path";
import { Asset, Keypair, Operation, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  faucetPay,
  feedAssetScVal,
  friendbotFund,
  planFromScVal,
  prepareInvoke,
  quoteFromScVal,
  secretSigner,
  sipArgs,
  sipErrorCode,
  sipRead,
  sipReason,
  sipUnits,
  submitOperations,
  termsToScVal,
  type SipTerms,
} from "@ledgerline/core";
import { LOCAL_DIR, REPO_ROOT } from "@ledgerline/core/node";
import { appNameArg, decimalToUnits, invoke, loadApp, loadSip, net, retry, writeJson } from "./sip-lib.ts";

const { u64, u32, i128, addr } = sipArgs;
const UNIT = 10_000_000n;
const WEEK = 604_800;
const FEED_SCALE = 10n ** 14n;

interface Row {
  step: string;
  expected: string;
  result: string;
  pass: boolean;
  tx?: string;
  link?: string;
}
const rows: Row[] = [];
function record(r: Omit<Row, "link">) {
  rows.push({ ...r, link: r.tx ? net.explorerTx(r.tx) : undefined });
  console.log(`  ${r.pass ? "✓" : "✗"} ${r.step}: ${r.result}${r.tx ? `  ${net.explorerTx(r.tx)}` : ""}`);
}

const nowSecs = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const name = appNameArg();
  const { sip: S, secrets } = loadSip(name);
  const { d, issuerSecret } = loadApp(name);
  if (S.underlying.contractId !== d.underlying.contractId) throw new Error("the SIP deployment spends a different tUSDC than this app deployment");
  const t0 = Date.now();
  const server = new rpc.Server(net.rpcUrl);
  const gold = S.assets.find((a) => a.code === "tGOLDTEST")!;
  const goldPrice = decimalToUnits(gold.basePrice, 14);
  const usdc = d.underlying.contractId;
  const [usdcCode, usdcIssuer] = d.underlying.asset.split(":") as [string, string];
  console.log(`SIP judge run against the ${name} deployment\n  SIP ${S.sip} (venue: Soroswap router ${S.venue.router})\n  attack SIP ${S.attack.sip} (mock venue ${S.attack.venue})`);

  const bal = async (token: string, who: string) => BigInt(scValToNative(await sipRead(token, "balance", [addr(who)], net)) as bigint);
  const quote = async (sip: string, id: number) => quoteFromScVal(await sipRead(sip, "quote", [u64(id)], net));
  const plan = async (sip: string, id: number) => planFromScVal(await sipRead(sip, "plan", [u64(id)], net));
  /** Why `execute` would be refused now, from a simulation (no transaction). */
  const executeReason = async (sip: string, id: number): Promise<string> => {
    try {
      await sipRead(sip, "execute", [u64(id)], net);
      return "simulation passes";
    } catch (e) {
      const c = sipErrorCode(e);
      return c === null ? String((e as Error).message).slice(0, 120) : `${sipReason(c)} (contract error #${c})`;
    }
  };

  const fresh = async (label: string) => {
    const kp = Keypair.random();
    await retry("friendbot", () => friendbotFund(kp.publicKey(), net));
    return { label, kp, secret: kp.secret(), address: kp.publicKey() };
  };
  type Person = Awaited<ReturnType<typeof fresh>>;

  /** An employee with public tUSDC (as after Withdraw), a tGOLDTEST trustline and an allowance to `spender`. */
  const employee = async (label: string, spenders: string[]) => {
    const p = await fresh(label);
    await submitOperations(secretSigner(p.secret, net), [Operation.changeTrust({ asset: new Asset(usdcCode, usdcIssuer) }), Operation.changeTrust({ asset: new Asset(gold.code, gold.issuer) })], net);
    await retry("faucet", () => faucetPay(d, secretSigner(issuerSecret, net), p.address, 1_000n * UNIT, net));
    const expiry = (await server.getLatestLedger()).sequence + 120_000; // about 7 days
    for (const s of spenders) await invoke(usdc, "approve", [addr(p.address), addr(s), i128(500n * UNIT), u32(expiry)], p.secret);
    return p;
  };

  const terms = (over: Partial<SipTerms> = {}): SipTerms => ({
    asset: gold.contractId,
    amount: 25n * UNIT,
    periodSecs: WEEK,
    startAt: nowSecs() - 60,
    endAt: nowSecs() + 12 * WEEK,
    maxSlippageBps: 100,
    maxPrice: null,
    stepUpBps: 0,
    maxAmount: 0n,
    ...over,
  });
  const createPlan = async (sip: string, owner: Person, t: SipTerms) => {
    const r = await invoke(sip, "create", [addr(owner.address), termsToScVal(t)], owner.secret);
    return { id: Number(scValToNative(r.returnValue!)), hash: r.hash };
  };

  /** Simulated prices on the live feeds (the judge acts as the keeper here): every asset, base +- 0.1%. */
  const refreshLiveFeeds = async () => {
    const ts = nowSecs() - 20;
    const ids = S.assets.map((a) => feedAssetScVal(a.contractId));
    for (const [feed, secret, bp] of [
      [S.feeds.a.id, secrets.feedA, 9_990n],
      [S.feeds.b.id, secrets.feedB, 10_010n],
    ] as const) {
      const prices = S.assets.map((a) => i128((decimalToUnits(a.basePrice, 14) * bp) / 10_000n));
      await invoke(feed, "set_prices", [xdr.ScVal.scvVec(ids), xdr.ScVal.scvVec(prices), u64(ts)], secret);
    }
  };
  const setAttackFeeds = async (pa: bigint, pb: bigint, ageB = 20) => {
    const asset = feedAssetScVal(S.attack.asset);
    await invoke(S.attack.feeds.a, "set_price", [asset, i128(pa), u64(nowSecs() - 20)], secrets.attackFeedA);
    await invoke(S.attack.feeds.b, "set_price", [asset, i128(pb), u64(nowSecs() - ageB)], secrets.attackFeedB);
  };
  const venueMode = (deliverBps: number, claimBps: number) =>
    invoke(
      S.attack.venue,
      "set_mode",
      [
        xdr.ScVal.scvMap(
          [
            ["claim_bps", u32(claimBps)],
            ["deliver_bps", u32(deliverBps)],
            ["rate_den", i128(goldPrice / FEED_SCALE)],
            ["rate_num", i128(1n)],
          ].map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k as string), val: v as xdr.ScVal })),
        ),
      ],
      secrets.attackAdmin,
    );

  const honest = async () => {
    await setAttackFeeds(goldPrice, goldPrice);
    await venueMode(10_000, 10_000);
  };
  const keeper = { secret: secrets.keeper, address: Keypair.fromSecret(secrets.keeper).publicKey() };
  const second = await fresh("second runner");

  /** Prepare `execute` while it would pass, apply `attack`, submit; the contract must refuse it on chain. */
  const refusedOnChain = async (step: string, expected: string, sip: string, id: number, attack: () => Promise<unknown>, expectCode: number | number[], runner = keeper) => {
    if (sip === S.attack.sip) await honest();
    const prepared = await prepareInvoke(sip, "execute", [u64(id)], secretSigner(runner.secret, net), net);
    await attack();
    const r = await prepared.submit();
    const why = await executeReason(sip, id);
    const codes = Array.isArray(expectCode) ? expectCode : [expectCode];
    const pass = !r.ok && codes.some((c) => why.includes(`#${c})`));
    record({ step, expected, result: r.ok ? "NOT REFUSED: the run went through" : `refused on chain. Why: ${why}`, pass, tx: r.hash });
  };

  // ----- 1. Honest buy through Soroswap ------------------------------------------------
  console.log("\n1. Honest buy on Soroswap testnet (keeper holds only XLM)");
  const ana = await employee("Ana", [S.sip]);
  await refreshLiveFeeds();
  const p1 = await createPlan(S.sip, ana, terms());
  record({ step: "Ana creates a plan: 25 tUSDC of tGOLDTEST every week, 1% slippage", expected: "created", result: `plan ${p1.id}`, pass: true, tx: p1.hash });
  const q1 = await quote(S.sip, p1.id);
  if (!q1.ok) throw new Error(`honest quote refused: ${sipReason(q1.reason)}`);
  const goldBefore = await bal(gold.contractId, ana.address);
  // Two runners prepare the same period's buy at the same state; only one may go through.
  const run1 = await prepareInvoke(S.sip, "execute", [u64(p1.id)], secretSigner(keeper.secret, net), net);
  const run2 = await prepareInvoke(S.sip, "execute", [u64(p1.id)], secretSigner(second.secret, net), net);
  const r1 = await run1.submit();
  const got = (await bal(gold.contractId, ana.address)) - goldBefore;
  const sipLeft = (await bal(usdc, S.sip)) + (await bal(gold.contractId, S.sip));
  record({
    step: "Keeper runs the buy (quote, then execute)",
    expected: "Ana receives at least min_out; nothing stays in the contract",
    result: r1.ok
      ? `Ana received ${sipUnits(got)} tGOLDTEST for 25 tUSDC (min_out ${sipUnits(q1.minOut)}, feed low ${sipUnits(q1.priceLow)}); SIP holds ${sipLeft}`
      : "FAILED",
    pass: r1.ok && got >= q1.minOut && sipLeft === 0n,
    tx: r1.hash,
  });

  // ----- 2. Same period twice ------------------------------------------------------------
  console.log("\n2. A keeper runs the same period twice");
  const r2 = await run2.submit();
  const why2 = await executeReason(S.sip, p1.id);
  record({ step: "Second runner submits the same period's buy", expected: "Refused", result: r2.ok ? "NOT REFUSED" : `refused on chain. Why: ${why2}`, pass: !r2.ok && why2.includes("#6)"), tx: r2.hash });

  // ----- 3. Three missed periods ---------------------------------------------------------
  console.log("\n3. Three missed periods, then a run");
  await refreshLiveFeeds();
  const p3 = await createPlan(S.sip, ana, terms({ startAt: nowSecs() - 3 * WEEK - WEEK / 2 }));
  const runA = await prepareInvoke(S.sip, "execute", [u64(p3.id)], secretSigner(keeper.secret, net), net);
  const runB = await prepareInvoke(S.sip, "execute", [u64(p3.id)], secretSigner(second.secret, net), net);
  const ra = await runA.submit();
  const rb = await runB.submit();
  const pl3 = await plan(S.sip, p3.id);
  record({
    step: "Plan started 3.5 weeks ago, never run; two runs submitted",
    expected: "One buy only",
    result: `first run ${ra.ok ? "bought" : "failed"}; second ${rb.ok ? "ALSO BOUGHT" : "refused"}; plan shows ${pl3.runs} run(s), period ${pl3.lastPeriod}`,
    pass: ra.ok && !rb.ok && pl3.runs === 1 && pl3.lastPeriod === 3,
    tx: ra.hash,
  });
  record({ step: "  the second run of that plan", expected: "Refused", result: rb.ok ? "NOT REFUSED" : `refused on chain. Why: ${await executeReason(S.sip, p3.id)}`, pass: !rb.ok, tx: rb.hash });

  // ----- 4. Feeds and venue (attack instance) ------------------------------------------------
  console.log("\n4. Price feeds and venue attacks (attack instance: mock venue, feeds this script controls)");
  const ravi = await employee("Ravi", [S.attack.sip]);
  await setAttackFeeds(goldPrice, goldPrice);
  await venueMode(10_000, 10_000);
  const pa = await createPlan(S.attack.sip, ravi, terms({ asset: S.attack.asset }));
  record({ step: "Ravi creates a plan on the attack instance", expected: "created", result: `plan ${pa.id}`, pass: true, tx: pa.hash });
  const raviUsdc = await bal(usdc, ravi.address);

  await refusedOnChain("Feed A moves 100 times up", "Refused: feeds disagree", S.attack.sip, pa.id, () => setAttackFeeds(goldPrice * 100n, goldPrice), 10);
  await refusedOnChain("Feed B moves 100 times down", "Refused: feeds disagree", S.attack.sip, pa.id, () => setAttackFeeds(goldPrice, goldPrice / 100n), 10);
  await refusedOnChain("Feed B stops updating (last price 11 minutes old)", "Refused: stale", S.attack.sip, pa.id, () => setAttackFeeds(goldPrice, goldPrice, 660), 9);
  await refusedOnChain("Venue delivers half of what it reports", "Refused, money returned", S.attack.sip, pa.id, () => venueMode(5_000, 10_000), 13);
  await refusedOnChain("Venue delivers nothing", "Refused, money returned", S.attack.sip, pa.id, () => venueMode(0, 10_000), 13);
  const raviAfter = await bal(usdc, ravi.address);
  const raviGold = await bal(gold.contractId, ravi.address);
  record({ step: "Ravi's money after the venue attacks", expected: "Unchanged", result: `tUSDC ${sipUnits(raviUsdc)} before, ${sipUnits(raviAfter)} after; tGOLDTEST ${sipUnits(raviGold)}`, pass: raviAfter === raviUsdc && raviGold === 0n });

  // ----- 5. Pause, cancel, end -----------------------------------------------------------------
  console.log("\n5. Runs after pause, cancel and end_at");
  await honest();
  await refusedOnChain("Keeper runs after Ravi pauses", "Refused", S.attack.sip, pa.id, () => invoke(S.attack.sip, "pause", [u64(pa.id)], ravi.secret), 2);
  const res = await invoke(S.attack.sip, "resume", [u64(pa.id)], ravi.secret);
  const after = await invoke(S.attack.sip, "execute", [u64(pa.id)], keeper.secret);
  record({ step: "Ravi resumes; the keeper's next run buys (honest mock venue)", expected: "Bought", result: `resumed (${res.hash.slice(0, 8)}…), then bought ${sipUnits((await bal(gold.contractId, ravi.address)) - raviGold)} tGOLDTEST`, pass: true, tx: after.hash });
  const pc = await createPlan(S.attack.sip, ravi, terms({ asset: S.attack.asset }));
  await refusedOnChain("Keeper runs after Ravi cancels", "Refused", S.attack.sip, pc.id, () => invoke(S.attack.sip, "cancel", [u64(pc.id)], ravi.secret), 3);
  const endAt = nowSecs() + 45;
  const pe = await createPlan(S.attack.sip, ravi, terms({ asset: S.attack.asset, endAt }));
  await refusedOnChain("Keeper runs after end_at", "Refused", S.attack.sip, pe.id, async () => {
    while (nowSecs() < endAt + 15) await sleep(5_000);
    await setAttackFeeds(goldPrice, goldPrice);
  }, 5);

  // ----- 6. Employer or stranger -----------------------------------------------------------------
  console.log("\n6. The employer or a stranger calls update");
  const evil = terms({ asset: S.attack.asset, amount: 400n * UNIT, maxSlippageBps: 300 });
  for (const who of [await fresh("employer (the company owner)"), await fresh("stranger")]) {
    let result: string;
    let hash: string | undefined;
    let refused = false;
    try {
      const p = await prepareInvoke(S.attack.sip, "update", [u64(pa.id), termsToScVal(evil)], secretSigner(who.secret, net), net);
      const r = await p.submit();
      hash = r.hash;
      refused = !r.ok;
      result = r.ok ? "NOT REFUSED" : "refused on chain: Ravi did not sign";
    } catch (e) {
      refused = true;
      result = `refused before reaching the ledger: ${String((e as Error).message).slice(0, 100)}`;
    }
    const still = (await plan(S.attack.sip, pa.id)).terms.amount;
    record({ step: `${who.label} tries to raise Ravi's amount to 400 tUSDC`, expected: "Refused: not signed by the employee", result: `${result}; amount is still ${sipUnits(still)}`, pass: refused && still === 25n * UNIT, tx: hash });
  }

  // Tidy up: stop Ana's plans on the app's SIP, so the live keeper does not keep buying for throwaway accounts.
  for (const id of [p1.id, p3.id]) {
    await invoke(S.sip, "cancel", [u64(id)], ana.secret).catch((e) => console.warn(`  could not stop plan ${id}: ${String((e as Error).message).slice(0, 80)}`));
  }

  const seconds = Math.round((Date.now() - t0) / 1000);
  const failed = rows.filter((r) => !r.pass);
  const out = {
    ranAt: new Date().toISOString(),
    seconds,
    deployment: name,
    sip: S.sip,
    attackSip: S.attack.sip,
    venue: S.venue.router,
    note: "Test assets and simulated prices on Stellar testnet. Refusals were prepared while the call would pass, then submitted after the attack; the reason is the contract's own error from simulating the same call afterwards.",
    accounts: { keeper: keeper.address, ana: ana.address, ravi: ravi.address },
    passed: failed.length === 0,
    steps: rows,
  };
  writeJson(name === "hosted" ? join(REPO_ROOT, "deployments", "sip-run.json") : join(LOCAL_DIR, `sip-run-${name}.json`), out);
  console.log(`\n${rows.length - failed.length}/${rows.length} checks passed in ${seconds}s. ${rows.filter((r) => r.tx).length} transactions.`);
  if (failed.length) {
    console.error(`FAILED: ${failed.map((f) => f.step).join("; ")}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("\nSIP JUDGE RUN FAILED:", e);
  process.exit(1);
});
