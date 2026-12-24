/**
 * The job that closes unsafe loans, against a stand-in pool that follows contracts/lend's own rules (same rounding,
 * same refusals). The real contract is covered by `cargo test -p lend`, and the two together by `pnpm judge:invest`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
const { closingAmount, loanHealth, sumLoans } = await import("@ledgerline/core");
const { closeUnsafeLoans, loansTick, MIN_DEBT } = await import("./loans.ts");
const { openDb } = await import("./db.ts");
type LoanChain = import("./loans.ts").LoanChain;
type LoanId = import("@ledgerline/core").LoanId;

const U = 10_000_000n;
const BPS = 10_000n;
const WAD = 10n ** 18n;
const up = (a: bigint, b: bigint) => (a + b - 1n) / b;
const MARKETS = [
  { asset: "GOLD", ltvBps: 6000, liqBps: 7500, bonusBps: 500, debtCap: 500_000n * U, maxPrice: 400n * U },
  { asset: "STOCK", ltvBps: 3500, liqBps: 5000, bonusBps: 1000, debtCap: 100_000n * U, maxPrice: 125n * U },
];
const POOL = { lend: "POOL", payer: "PAYER", assets: [{ contractId: "GOLD", code: "tGOLDTEST", name: "Test gold" }, { contractId: "STOCK", code: "tSTOCKTEST", name: "Test stock" }] };

/** contracts/lend, `liquidate` and `account`, with interest standing still. */
class StandIn implements LoanChain {
  loans = new Map<string, { owner: string; asset: string; collateral: bigint; debt: bigint }>();
  events: { ledger: number; owner: string; asset: string }[] = [];
  ledger = 100;
  prices: Record<string, bigint> = { GOLD: 80n * U, STOCK: 25n * U };
  problem: Record<string, string | null> = {};
  money = 1_000_000n * U;
  got: Record<string, bigint> = { GOLD: 0n, STOCK: 0n };
  repaid = 0n;
  writtenOff = 0n;
  closings: { owner: string; asset: string; paid: bigint; seized: bigint; value: bigint }[] = [];
  /** Runs just before a closing lands: what can change between looking and acting. */
  before: (id: LoanId) => void = () => {};

  borrow(owner: string, asset: string, collateral: bigint, debt: bigint, seen = true) {
    this.loans.set(`${owner}:${asset}`, { owner, asset, collateral, debt });
    if (seen) this.events.push({ ledger: ++this.ledger, owner, asset });
  }
  of(owner: string, asset: string) {
    return this.loans.get(`${owner}:${asset}`)!;
  }
  value(l: { asset: string; collateral: bigint }) {
    return (l.collateral * this.prices[l.asset]!) / U;
  }
  safe(l: { asset: string; collateral: bigint; debt: bigint }) {
    return l.debt <= (this.value(l) * BigInt(MARKETS.find((m) => m.asset === l.asset)!.liqBps)) / BPS;
  }

  async find(from: number | null) {
    return { found: this.events.filter((e) => e.ledger >= (from ?? 0)).map(({ owner, asset }) => ({ owner, asset })), next: this.ledger + 1 };
  }
  async book(ids: LoanId[]) {
    const all = [...this.loans.values()];
    const totals = MARKETS.map((m) => ({ asset: m.asset, scaledDebt: all.filter((l) => l.asset === m.asset).reduce((s, l) => s + l.debt, 0n) }));
    const stored = ids.map((i) => this.loans.get(`${i.owner}:${i.asset}`)).map((l) => (l ? { collateral: l.collateral, scaled_debt: l.debt } : null));
    return { pool: { markets: MARKETS } as never, ...sumLoans(ids, stored, totals, { value: WAD, accruedAt: 0, borrowRateBps: 600, now: 0 }) };
  }
  async price(asset: string) {
    const p = this.prices[asset]!;
    return { low: p, high: p, problem: this.problem[asset] ?? null };
  }
  /** Loans looked at one by one, which is what takes time on the network. */
  looks: string[] = [];
  async loan(id: LoanId) {
    this.looks.push(id.owner);
    const l = this.loans.get(`${id.owner}:${id.asset}`);
    if (!l) return null;
    const value = this.value(l);
    const liqLimit = (value * BigInt(MARKETS.find((m) => m.asset === l.asset)!.liqBps)) / BPS;
    return { asset: l.asset, collateral: l.collateral, debt: l.debt, price: this.problem[l.asset] ? 0n : this.prices[l.asset]!, value, liqLimit } as never;
  }
  async cash() {
    return this.money;
  }
  async close(id: LoanId, amount: bigint) {
    this.before(id);
    const l = this.of(id.owner, id.asset);
    const refuse = (code: number) => new Error(`simulate liquidate failed: HostError: Error(Contract, #${code})`);
    if (amount > this.money) throw refuse(10);
    if (l.debt === 0n) throw refuse(814);
    if (this.problem[l.asset]) throw refuse(805);
    if (this.safe(l)) throw refuse(815);
    const m = MARKETS.find((x) => x.asset === l.asset)!;
    const price = this.prices[l.asset]!;
    const covered = up(this.value(l) * BPS, BPS + BigInt(m.bonusBps));
    const seizeFor = (paid: bigint) => {
      const s = (paid * (BPS + BigInt(m.bonusBps)) * U) / (BPS * price);
      return s < l.collateral ? s : l.collateral;
    };
    let paid: bigint;
    let seized: bigint;
    if (covered < l.debt) [paid, seized] = amount >= covered ? [covered, l.collateral] : [amount, seizeFor(amount)];
    else {
      const most = l.debt <= 100n * U ? l.debt : up(l.debt, 2n);
      paid = amount < most ? amount : most;
      seized = seizeFor(paid);
    }
    l.debt -= paid;
    l.collateral -= seized;
    if (l.collateral === 0n) {
      this.writtenOff += l.debt;
      l.debt = 0n;
    }
    this.money -= paid;
    this.repaid += paid;
    this.got[l.asset]! += seized;
    this.closings.push({ ...id, paid, seized, value: (seized * price) / U });
    return { hash: `tx${this.closings.length}`, paid, seized };
  }
}

const setup = () => {
  const db = openDb(":memory:");
  const chain = new StandIn();
  return { db, chain, round: (clock?: () => number) => closeUnsafeLoans(db, POOL, chain, clock) };
};

test("loans: a safe loan is left alone, and an unsafe one is closed until it is safe again", async () => {
  const { chain, round } = setup();
  chain.borrow("ana", "GOLD", 10n * U, 480n * U); // 60% of 800
  chain.borrow("ben", "GOLD", 10n * U, 200n * U);
  assert.deepEqual(await round(), { open: 2, closed: [], errors: [] });

  chain.prices.GOLD = 60n * U; // ana: 480 owed, limit 450
  const r = await round();
  assert.deepEqual([r.open, r.closed.length, r.errors.length], [2, 1, 0]);
  assert.ok(chain.safe(chain.of("ana", "GOLD")));
  assert.equal(chain.of("ana", "GOLD").debt, 240n * U, "half, not all of it");
  assert.equal(chain.of("ben", "GOLD").debt, 200n * U);
  assert.ok(chain.closings[0]!.value > chain.closings[0]!.paid, "worth more than it cost");
  assert.equal((await round()).closed.length, 0, "nothing left to do");
});

test("loans: the moment the contract calls a loan unsafe, it is closed; one unit before, it is not", async () => {
  const { chain, round } = setup();
  chain.borrow("edge", "GOLD", 10n * U, 600n * U); // exactly 75% of 800
  assert.deepEqual((await round()).closed, []);
  chain.of("edge", "GOLD").debt += 1n;
  assert.equal((await round()).closed.length, 1);
});

test("loans: a crash past the collateral is settled at once, and only the shortfall is written off", async () => {
  const { chain, round } = setup();
  chain.borrow("ana", "STOCK", 100n * U, 875n * U);
  chain.prices.STOCK = 5n * U; // 500 of stock for 875 owed
  await round();
  assert.deepEqual([chain.of("ana", "STOCK").debt, chain.of("ana", "STOCK").collateral], [0n, 0n]);
  assert.equal(chain.closings.length, 1);
  assert.equal(chain.repaid + chain.writtenOff, 875n * U);
  assert.equal(chain.repaid, up(500n * U * BPS, 11_000n), "everything the collateral pays for");
});

test("loans: the largest unsafe loan goes first, and tUSDC running out is reported", async () => {
  const { chain, round } = setup();
  chain.borrow("small", "GOLD", 1n * U, 70n * U);
  chain.borrow("large", "GOLD", 100n * U, 7_000n * U);
  chain.money = 1_000n * U;
  const r = await round();
  assert.equal(chain.closings[0]!.owner, "large");
  assert.equal(chain.closings[0]!.paid, 1_000n * U, "all it had");
  assert.equal(chain.money, 0n);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]!, /not enough tUSDC/);
  // More money arrives: the rest follows.
  chain.money = 100_000n * U;
  assert.deepEqual((await round()).errors, []);
  assert.ok([...chain.loans.values()].every((l) => chain.safe(l)));
});

test("loans: one that can't be closed doesn't keep the others from it", async () => {
  const { chain, round } = setup();
  chain.borrow("stuck", "GOLD", 100n * U, 7_000n * U);
  chain.borrow("next", "GOLD", 10n * U, 700n * U);
  chain.before = (id) => {
    if (id.owner === "stuck") throw new Error("the network timed out");
  };
  const r = await round();
  assert.match(r.errors.join(), /stuck.*timed out/);
  assert.ok(chain.safe(chain.of("next", "GOLD")));
});

test("loans: repaid, closed by someone else or recovered in between is no problem", async () => {
  for (const change of [
    (c: StandIn) => void (c.of("ana", "GOLD").debt = 0n),
    (c: StandIn) => void (c.of("ana", "GOLD").debt = 100n * U),
    (c: StandIn) => void (c.prices.GOLD = 80n * U),
  ]) {
    const { chain, round } = setup();
    chain.borrow("ana", "GOLD", 10n * U, 480n * U);
    chain.prices.GOLD = 60n * U;
    chain.before = () => change(chain);
    const r = await round();
    assert.deepEqual([r.closed, r.errors, chain.repaid], [[], [], 0n]);
  }
});

test("loans: a price that can't be used stops that asset only, and is reported once", async () => {
  const { chain, round } = setup();
  chain.borrow("a", "GOLD", 10n * U, 700n * U);
  chain.borrow("b", "GOLD", 10n * U, 700n * U);
  chain.borrow("c", "STOCK", 100n * U, 1_500n * U);
  chain.problem.GOLD = "The two price sources disagree right now";
  const r = await round();
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]!, /tGOLDTEST: no usable price/);
  assert.deepEqual(new Set(chain.closings.map((x) => x.owner)), new Set(["c"]));
  assert.ok(chain.looks.every((o) => o === "c"));
});

test("loans: debt that no known loan explains is reported, not ignored", async () => {
  const { chain, round } = setup();
  chain.borrow("known", "GOLD", 10n * U, 100n * U);
  chain.borrow("missed", "GOLD", 10n * U, 700n * U, false);
  const r = await round();
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]!, /tGOLDTEST: 700.00 tUSDC of loans can't be found/);
  // They borrow again, so the pool's events name them.
  chain.borrow("missed", "GOLD", 10n * U, 700n * U);
  assert.deepEqual((await round()).errors, []);
  assert.ok(chain.safe(chain.of("missed", "GOLD")));
});

test("loans: a loan opened while the job was reading is found in the same round", async () => {
  const { chain, round } = setup();
  chain.borrow("first", "GOLD", 10n * U, 100n * U);
  const book = chain.book.bind(chain);
  let calls = 0;
  chain.book = async (ids) => {
    if (calls++ === 0) chain.borrow("late", "GOLD", 10n * U, 700n * U);
    return book(ids);
  };
  const r = await round();
  assert.deepEqual([r.errors, r.open], [[], 2]);
  assert.ok(chain.safe(chain.of("late", "GOLD")));
});

test("loans: known borrowers are still watched when the events can't be read", async () => {
  const { chain, round } = setup();
  chain.borrow("ana", "GOLD", 10n * U, 480n * U);
  await round();
  chain.find = async () => {
    throw new Error("events are down");
  };
  chain.prices.GOLD = 60n * U;
  const r = await round();
  assert.match(r.errors.join(), /events are down/);
  assert.equal(r.closed.length, 1);
});

test("loans: the scan never goes backwards, and nothing owed is stored", async () => {
  const { db, chain, round } = setup();
  chain.borrow("ana", "GOLD", 10n * U, 480n * U);
  await round();
  const next = () => (db.prepare("SELECT next_ledger AS n FROM lend_scans").get() as { n: number }).n;
  const at = next();
  chain.find = async () => ({ found: [], next: at - 50 });
  await round();
  assert.equal(next(), at);
  assert.deepEqual(db.prepare("SELECT * FROM lend_borrowers").all().map((r) => Object.keys(r as object)), [["lend", "owner", "asset"]]);
});

test("loans: dust is left alone, so a crowd of tiny loans can't use up the round", async () => {
  const { chain, round } = setup();
  for (let i = 0; i < 300; i++) chain.borrow(`dust${i}`, "GOLD", 1n, MIN_DEBT - 1n);
  chain.borrow("real", "GOLD", 10n * U, 700n * U);
  const r = await round();
  assert.deepEqual([r.open, r.errors.length], [301, 0]);
  assert.ok(chain.looks.every((o) => o === "real"));
  assert.ok(chain.closings.length > 0 && chain.closings.every((c) => c.owner === "real") && chain.safe(chain.of("real", "GOLD")));
});

test("loans: one that hardly gets safer with each closing takes turns with the others", async () => {
  const { chain, round } = setup();
  chain.borrow("edge", "GOLD", 1_000n * U, 76_100n * U); // 80,000 of gold just covers this and the 5% bonus
  chain.borrow("other", "GOLD", 100n * U, 6_100n * U);
  assert.deepEqual((await round()).errors, []);
  assert.ok(chain.closings.length > 6 && [...chain.loans.values()].every((l) => chain.safe(l)));
  assert.ok(chain.closings.findIndex((c) => c.owner === "other") <= 3);
});

test("loans: a round stops in time and says what is left", async () => {
  const { chain, round } = setup();
  for (let i = 0; i < 10; i++) chain.borrow(`p${i}`, "GOLD", 10n * U, 700n * U + BigInt(i));
  let t = 0;
  chain.before = () => void (t += 30_000);
  const r = await round(() => t);
  assert.match(r.errors.join(), /out of time with \d loans left/);
  assert.ok(chain.closings.length < 10);
  t = 0;
  for (let i = 0; i < 5; i++) await round(() => 0);
  assert.ok([...chain.loans.values()].every((l) => chain.safe(l)));
});

test("loans: only the borrower is told, without amounts, and not every round", async () => {
  const { db, chain, round } = setup();
  const t = new Date().toISOString();
  for (const u of ["ana", "boss"]) db.prepare("INSERT INTO users (id, stellar_address, display_name, created_at) VALUES (?, ?, ?, ?)").run(u, `G${u}`, u, t);
  db.exec("PRAGMA foreign_keys = OFF");
  for (const [u, role] of [["boss", "owner"], ["ana", "employee"]]) db.prepare("INSERT INTO memberships (workspace_id, user_id, role, status, created_at) VALUES ('w1', ?, ?, 'active', ?)").run(u!, role!, t);
  const sent = () => db.prepare("SELECT user_id, message FROM notifications ORDER BY rowid").all() as { user_id: string; message: string }[];

  chain.borrow("Gana", "GOLD", 10n * U, 480n * U);
  await round();
  assert.equal(sent().length, 0, "health 1.25");
  chain.prices.GOLD = 68n * U; // health 1.06
  await round();
  await round();
  assert.equal(sent().length, 1);
  assert.match(sent()[0]!.message, /close to its limit/);
  chain.prices.GOLD = 645n * U / 10n; // health 1.0078: looked at, still safe
  assert.equal((await round()).closed.length, 0);
  chain.prices.GOLD = 60n * U;
  await round();
  assert.equal(sent().length, 2);
  assert.match(sent()[1]!.message, /was closed/);
  assert.ok(sent().every((n) => n.user_id === "ana" && !/\d/.test(n.message)));
});

test("loans: nothing runs without the pool or its keys", async () => {
  const db = openDb(":memory:");
  assert.match((await loansTick(db, "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC")).skipped!, /no lending pool/);
});

test("loans: random prices, loans and failures, 300 rounds a run", async () => {
  let seed = Number(process.env.ATTACK_SEED ?? 1);
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let closings = 0;
  let writeOffs = 0;
  for (let run = 0; run < 20; run++) {
    const { chain, round } = setup();
    chain.money = 50_000_000n * U;
    for (let step = 0; step < 300; step++) {
      for (let k = rand(3); k > 0; k--) {
        const m = MARKETS[rand(2)]!;
        const owner = `p${rand(40)}`;
        const l = chain.loans.get(`${owner}:${m.asset}`);
        if (l && l.debt > 0n) {
          // Repay some, or all.
          l.debt -= rand(4) === 0 ? l.debt : (l.debt * BigInt(rand(100))) / 100n;
        } else {
          const collateral = BigInt(1 + rand(2_000_000_000)) * BigInt(1 + rand(50));
          chain.borrow(owner, m.asset, collateral, (chain.value({ asset: m.asset, collateral }) * BigInt(1 + rand(m.ltvBps))) / BPS);
        }
      }
      // Mostly small moves, sometimes a crash or a jump.
      const a = MARKETS[rand(2)]!.asset;
      const move = rand(12) === 0 ? 20 + rand(150) : 93 + rand(15);
      const next = (chain.prices[a]! * BigInt(move)) / 100n;
      if (next > U / 100n && next < 100_000n * U) chain.prices[a] = next;
      chain.problem[a] = rand(15) === 0 ? "Prices are out of date right now" : null;
      let failing = rand(10) === 0;
      chain.before = () => {
        if (failing && !(failing = false)) throw new Error("timed out");
      };

      const was = [...chain.loans.values()].map((l) => ({ ...l, safe: chain.safe(l) }));
      const n = chain.closings.length;
      const r = await round();
      for (const w of was) {
        const l = chain.of(w.owner, w.asset);
        if (w.safe) assert.deepEqual([l.debt, l.collateral], [w.debt, w.collateral], `a safe loan was touched (run ${run}, step ${step})`);
        else if (l.debt >= MIN_DEBT && !chain.problem[l.asset] && r.errors.length === 0) assert.ok(chain.safe(l), `an unsafe loan was left (run ${run}, step ${step})`);
      }
      for (const c of chain.closings.slice(n)) assert.ok(c.value + 2n + chain.prices[c.asset]! / U >= c.paid, "paid more than it was worth");
      closings += chain.closings.length - n;
    }
    if (chain.writtenOff > 0n) writeOffs++;
  }
  assert.ok(closings > 1_000 && writeOffs > 5, `the runs reached too little: ${closings} closings, ${writeOffs} with a loss`);
});

test("loans: interest is never guessed too low, and the offer always covers what the contract may take", () => {
  const id = [{ owner: "a", asset: "GOLD" }];
  const { loans, unexplained } = sumLoans(id, [{ collateral: U, scaled_debt: 1_000n * U }], [{ asset: "GOLD", scaledDebt: 1_000n * U }], { value: WAD, accruedAt: 0, borrowRateBps: 600, now: 31_536_000 });
  assert.deepEqual(unexplained, []);
  assert.ok(loans[0]!.debt >= 1_060n * U && loans[0]!.debt < 1_061n * U);
  assert.equal(loanHealth({ collateral: 10n * U, debt: 600n * U }, 80n * U, 7500), BPS);
  const m = { bonusBps: 500 };
  const all = 10n ** 18n;
  assert.ok(closingAmount({ debt: 100n * U, value: 130n * U }, m, all) >= 100n * U, "a small loan in one go");
  assert.ok(closingAmount({ debt: 1_000n * U, value: 1_300n * U }, m, all) >= 500n * U);
  assert.ok(closingAmount({ debt: 1_000n * U, value: 1_000n * U }, m, all) >= up(1_000n * U * BPS, 10_500n));
  assert.equal(closingAmount({ debt: 1_000n * U, value: 1_300n * U }, m, 7n), 7n);
});
