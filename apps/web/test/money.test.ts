/** Where money is and when it moved, on Treasury and My wallet. A wrong answer here makes somebody pay twice. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { depositMoved, inTurn, paidOn, untilPublic } from "../src/lib/money.ts";

const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("a second action of the same account waits for the first, also when the first fails", async () => {
  const wallet = { address: "GA", busy: false };
  const log: string[] = [];
  const first = inTurn(wallet, async () => {
    log.push("first starts");
    await later(20);
    log.push("first ends");
    throw new Error("declined");
  });
  const waits: boolean[] = [];
  // The same account in another company is another wallet object, but the network counts them together.
  const second = inTurn({ address: "GA", busy: false }, async () => log.push("second"), (w) => waits.push(w));
  const third = inTurn(wallet, async () => log.push("third"));
  await assert.rejects(first, /declined/);
  await Promise.all([second, third]);
  assert.deepEqual(log, ["first starts", "first ends", "second", "third"]);
  assert.deepEqual(waits, [true, false]);
});

test("other accounts don't wait, and nobody waits once the line is empty", async () => {
  let release!: () => void;
  const held = inTurn({ address: "GB", busy: false }, () => new Promise<void>((r) => (release = r)));
  const waits: boolean[] = [];
  assert.equal(await inTurn({ address: "GC", busy: false }, async () => 7, (w) => waits.push(w)), 7);
  release();
  await held;
  await inTurn({ address: "GB", busy: false }, async () => {}, (w) => waits.push(w));
  assert.deepEqual(waits, []);
});

test("an action waits for a payment another page is making", async () => {
  const wallet = { address: "GD", busy: true };
  let ran = false;
  const p = inTurn(wallet, async () => {
    ran = true;
  });
  await later(20);
  assert.equal(ran, false);
  wallet.busy = false;
  await p;
  assert.equal(ran, true);
});

test("two transactions with one number are explained, other errors are left as they are", async () => {
  const wallet = { address: "GE", busy: false };
  await assert.rejects(inTurn(wallet, async () => { throw new Error('send withdraw rejected: "txBadSeq"'); }), (e: Error) => !/txBadSeq/.test(e.message) && /Try again/.test(e.message));
  const own = new RangeError("mine");
  await assert.rejects(inTurn(wallet, async () => { throw own; }), (e) => e === own);
});

test("after Add funds failed, the balances say where the money is", () => {
  const before = { spendable: 50n, receiving: 0n, publicBalance: 100n };
  assert.equal(depositMoved(before, before, 60n), "no");
  assert.equal(depositMoved(before, { spendable: 50n, receiving: 60n, publicBalance: 40n }, 60n), "yes");
  // The public side shows it first, or the private side does.
  assert.equal(depositMoved(before, { ...before, publicBalance: 40n }, 60n), "yes");
  assert.equal(depositMoved(before, { ...before, receiving: 60n }, 60n), "unknown", "it may also be a teammate's payment");
  assert.equal(depositMoved(before, { ...before, receiving: 5n }, 60n), "no", "a small payment that came in is not this money");
});

test("the public balance is waited for, through failed and old answers, but not forever", async () => {
  const answers: (bigint | null | Error)[] = [100n, new Error("offline"), null, 160n, 999n];
  let asked = 0;
  const wallet = {
    async publicBalance() {
      const a = answers[asked++]!;
      if (a instanceof Error) throw a;
      return a;
    },
  };
  await untilPublic(wallet, (now) => now >= 160n, 0);
  assert.equal(asked, 4);
  let tries = 0;
  await untilPublic({ publicBalance: async () => (tries++, 100n) }, () => false, 0);
  assert.equal(tries, 8);
});

test("pay is dated by when it was paid, and unpaid pay has no date", () => {
  const slip = { created_at: "2026-11-28T09:00:00.000Z", paid_at: "2026-12-02T09:00:00.000Z" };
  assert.equal(paidOn({ ...slip, status: "paid" }), slip.paid_at);
  assert.equal(paidOn({ created_at: slip.created_at, status: "paid" }), slip.created_at, "a server that doesn't say when");
  for (const status of ["pending", "paying", "failed"]) assert.equal(paidOn({ ...slip, status }), null);
});
