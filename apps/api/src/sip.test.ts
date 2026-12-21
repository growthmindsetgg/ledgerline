/**
 * SIP keeper pieces that need no network: the simulated feed prices stay inside the contract's
 * limits, the right SIP deployment is picked for a tUSDC, the keeper stays off without its keys,
 * and the module list describes the SIP that exists. On-chain paths are covered by pnpm judge:sip.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
const { basePriceUnits, cacheRun, keeperKeys, nextSimulatedPrice, rescheduleFromQuote, sipDeploymentFor } = await import("./sip.ts");
const { openDb } = await import("./db.ts");
const { buildApp } = await import("./app.ts");
const hosted = (await import("../../../deployments/sip-testnet.json", { with: { type: "json" } })).default;

test("simulated prices stay within 0.3% of base, so two feeds never differ by more than 1%", () => {
  const base = basePriceUnits("80");
  assert.equal(base, 80n * 10n ** 14n);
  assert.equal(basePriceUnits("2.5"), 25n * 10n ** 13n);
  let a: bigint | null = null;
  let b: bigint | null = null;
  let seed = 1;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 20_000; i++) {
    a = nextSimulatedPrice(a, base, rand);
    b = nextSimulatedPrice(b, base, rand);
    for (const p of [a, b]) assert.ok(p * 1000n >= base * 997n && p * 1000n <= base * 1003n, `price ${p} left the band`);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    assert.ok((hi - lo) * 10_000n <= 100n * lo, "feeds would disagree");
  }
  // Even from a wild starting point, the next price is back inside the band.
  const wild = nextSimulatedPrice(base * 3n, base, () => 1);
  assert.ok(wild * 1000n <= base * 1003n);
});

test("the SIP deployment is chosen by the tUSDC it spends", () => {
  assert.equal(sipDeploymentFor(hosted.underlying.contractId)?.sip, hosted.sip);
  assert.equal(sipDeploymentFor("CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"), null);
});

test("the keeper is off without its keys, and refuses keys that don't match the deployment", () => {
  const prev = process.env.VERCEL;
  process.env.VERCEL = "1"; // no .local fallback
  try {
    delete process.env.LEDGERLINE_SIP_KEEPER_SECRET;
    assert.equal(keeperKeys(hosted as never), null);
    for (const n of ["LEDGERLINE_SIP_KEEPER_SECRET", "LEDGERLINE_SIP_FEED_A_SECRET", "LEDGERLINE_SIP_FEED_B_SECRET"]) process.env[n] = Keypair.random().secret();
    assert.equal(keeperKeys(hosted as never), null);
    process.env.LEDGERLINE_SIP_KEEPER_SECRET = "not a key";
    assert.equal(keeperKeys(hosted as never), null);
  } finally {
    delete process.env.LEDGERLINE_SIP_KEEPER_SECRET;
    delete process.env.LEDGERLINE_SIP_FEED_A_SECRET;
    delete process.env.LEDGERLINE_SIP_FEED_B_SECRET;
    if (prev === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prev;
  }
});

test("GET /api/modules describes the SIP on testnet, not a savings stub", async () => {
  const app = buildApp(openDb(":memory:"));
  const mods = (await (await app.request("/api/modules")).json()) as { key: string; status: string; note: string }[];
  const sip = mods.find((m) => m.key === "sip")!;
  assert.equal(sip.status, "testnet");
  assert.match(sip.note, /simulated prices/);
  assert.match(sip.note, /public/);
});

test("the SIP cache tables exist", () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO sip_plans (sip, plan_id, owner) VALUES ('C', 1, 'G')").run();
  // A schedule change renumbers periods, so two buys of one plan can both be "period 0": both are kept.
  cacheRun(db, "C", { planId: 1, owner: "G", period: 0, tx: "h1", amountIn: 1n, amountOut: 1n, at: "t1" });
  cacheRun(db, "C", { planId: 1, owner: "G", period: 0, tx: "h2", amountIn: 1n, amountOut: 1n, at: "t2" });
  cacheRun(db, "C", { planId: 1, owner: "G", period: 0, tx: "h2", amountIn: 1n, amountOut: 1n, at: "t2" });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sip_runs").get() as { n: number }).n, 2);
});

test("an owner's change reschedules the keeper's next look", () => {
  const db = openDb(":memory:");
  const q = { ok: false, reason: 6, period: 0, amount: 1n, minOut: 0n, priceLow: 0n, priceHigh: 0n, nextRunAt: 2_000_000_000 };
  rescheduleFromQuote(db, "C", 9, "G", "active", q as never);
  const row = () => db.prepare("SELECT status, next_run_at FROM sip_plans WHERE plan_id = 9").get() as { status: string; next_run_at: number };
  assert.deepEqual({ ...row() }, { status: "active", next_run_at: 2_000_000_000 });
  rescheduleFromQuote(db, "C", 9, "G", "active", { ...q, ok: true, reason: 0 } as never);
  assert.ok(row().next_run_at <= Date.now() / 1000);
  rescheduleFromQuote(db, "C", 9, "G", "paused", { ...q, reason: 2 } as never);
  assert.equal(row().status, "paused");
});
