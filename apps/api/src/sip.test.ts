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
const { basePriceUnits, cacheRun, eachDuePlan, keeperKeys, newsFor, nextSimulatedPrice, nextLedger, refusalOf, rescheduleFromQuote, sipDeploymentFor, tellPlanOwner } = await import("./sip.ts");
const { openDb } = await import("./db.ts");
const { errMsg } = await import("./util.ts");
const { buildApp } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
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

test("an error reads as its own words, also when it is the plain object the Stellar RPC client throws", () => {
  assert.equal(errMsg({ code: -32603, message: "ledger range not found" }), "ledger range not found");
  assert.equal(errMsg(new Error("simulate quote failed: HostError\nEvent log: a long list")), "simulate quote failed: HostError");
  assert.equal(errMsg("fetch failed"), "fetch failed");
  assert.equal(errMsg(null), "null");
  assert.equal(errMsg(undefined), "undefined");
  assert.equal(errMsg(new Error("x".repeat(500))).length, 300);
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
  const app = withWallets(buildApp(openDb(":memory:")));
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

test("a plan's owner is told what they can fix, once a week, without amounts, and nobody else is", () => {
  assert.deepEqual([14, 15, 16].map(newsFor), ["limit", "funds", "asset"]);
  assert.deepEqual([0, 2, 4, 6, 7, 8, 11].map(newsFor), Array(7).fill(null), "nothing to do about these");

  const db = openDb(":memory:");
  const t = new Date().toISOString();
  for (const u of ["ana", "boss"]) db.prepare("INSERT INTO users (id, stellar_address, display_name, created_at) VALUES (?, ?, ?, ?)").run(u, `G${u}`, u, t);
  db.exec("PRAGMA foreign_keys = OFF");
  const join = db.prepare("INSERT INTO memberships (workspace_id, user_id, role, status, created_at) VALUES (?, ?, ?, ?, ?)");
  join.run("w1", "boss", "owner", "active", t);
  join.run("w1", "ana", "employee", "active", t);
  join.run("w2", "ana", "employee", "offboarded", t);
  const sent = () => (db.prepare("SELECT workspace_id, user_id, message, link FROM notifications ORDER BY created_at").all() as { workspace_id: string; user_id: string; message: string; link: string }[]).map((n) => ({ ...n }));

  tellPlanOwner(db, "Gana", "funds");
  tellPlanOwner(db, "Gana", "funds");
  tellPlanOwner(db, "Gstranger", "funds");
  assert.deepEqual(sent().map((n) => [n.workspace_id, n.user_id, n.link]), [["w1", "ana", "/invest"]]);
  assert.doesNotMatch(sent()[0]!.message, /\d/);
  tellPlanOwner(db, "Gana", "ended");
  assert.equal(sent().length, 2, "different news is sent");
  db.prepare("UPDATE notifications SET created_at = ?").run(new Date(Date.now() - 8 * 86_400_000).toISOString());
  tellPlanOwner(db, "Gana", "funds");
  assert.equal(sent().length, 3, "still true a week later");
});

test("plans that can't be checked never keep other plans from their buys", async () => {
  const db = openDb(":memory:");
  // 60 broken plans have waited longest; plan 100 is a normal one that is due.
  const add = db.prepare("INSERT INTO sip_plans (sip, plan_id, owner, checked_at) VALUES ('C', ?, 'G', ?)");
  for (let id = 1; id <= 60; id++) add.run(id, "2026-01-01T00:00:00.000Z");
  add.run(100, "2026-01-02T00:00:00.000Z");
  const seen: number[] = [];
  const round = (why: string) =>
    eachDuePlan(db, "C", async (p) => {
      seen.push(p.plan_id);
      if (p.plan_id <= 60) throw new Error(why);
      db.prepare("UPDATE sip_plans SET next_run_at = 99999999999, checked_at = ? WHERE plan_id = ?").run(new Date().toISOString(), p.plan_id);
    });

  // The network was down for a moment: every plan stays due, but the normal one gets its turn in the second round.
  assert.equal((await round("fetch failed")).errors.length, 40);
  await round("fetch failed");
  assert.ok(seen.includes(100), "the broken plans blocked the line");
  // The contract can't work them out: asked once each, then left alone for an hour.
  await round("simulate quote failed: HostError");
  await round("simulate quote failed: HostError");
  assert.equal((await round("simulate quote failed: HostError")).checked, 0);
});

test("a plan that starts in a billion years doesn't stop the keeper's rounds", async () => {
  const db = openDb(":memory:");
  rescheduleFromQuote(db, "C", 1, "G", "active", { ok: false, reason: 4, period: 0, amount: 0n, minOut: 0n, priceLow: 0n, priceHigh: 0n, nextRunAt: 2 ** 60 });
  db.prepare("INSERT INTO sip_plans (sip, plan_id, owner) VALUES ('C', 2, 'G')").run();
  const seen: number[] = [];
  await eachDuePlan(db, "C", async (p) => void seen.push(p.plan_id));
  assert.ok(seen.includes(2));
  const { n } = db.prepare("SELECT next_run_at AS n FROM sip_plans WHERE plan_id = 1").get() as { n: number };
  assert.equal(n, 4_102_444_800);
});

test("a round starts no plan after its time is up, and leaves it due", async () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO sip_plans (sip, plan_id, owner) VALUES ('C', 1, 'G')").run();
  assert.equal((await eachDuePlan(db, "C", async () => assert.fail("too late"), Date.now() - 1)).checked, 0);
  assert.equal((await eachDuePlan(db, "C", async () => {})).checked, 1);
});

test("plans that aren't due never take the turn of plans that are", async () => {
  const db = openDb(":memory:");
  const add = db.prepare("INSERT INTO sip_plans (sip, plan_id, owner, next_run_at, checked_at) VALUES ('C', ?, 'G', ?, ?)");
  for (let id = 1; id <= 60; id++) add.run(id, 99_999_999_999, "2026-01-01T00:00:00.000Z");
  add.run(100, 1, "2026-01-02T00:00:00.000Z");
  const seen: number[] = [];
  await eachDuePlan(db, "C", async (p) => void seen.push(p.plan_id));
  assert.equal(seen[0], 100);
  assert.equal(seen.length, 11);
});

test("a buy that failed on the way is a problem of the round; the contract's own refusal is a reason", () => {
  assert.equal(refusalOf(new Error("simulate execute failed: HostError: Error(Contract, #13)")), 13);
  assert.throws(() => refusalOf(new Error("fetch failed")), /fetch failed/);
});

test("reading buys from events continues in the ledger a full page stopped in", () => {
  assert.equal(nextLedger(100, 199, [120, 150], 200), 200);
  assert.equal(nextLedger(100, 199, [120, 150], 2), 150);
  assert.equal(nextLedger(100, 199, [100, 100], 2), 101, "never stuck");
});
