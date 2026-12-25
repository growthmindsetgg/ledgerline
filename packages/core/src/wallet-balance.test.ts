/**
 * The public balance comes from Horizon, a free public service that is sometimes too busy to answer. The
 * private balance doesn't come from it, so that one must show all the same, and nobody should be shown a
 * programming error. These tests run the real wallet against a Horizon that answers badly, or not at all.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET } from "./network.ts";
import { ConfidentialWallet } from "./wallet.ts";

const TOKEN = "CB7TCRBTTT4M3BFH4PQB6CEKB7SS6MU37UXCF2KQQLT3SFXIHJDEYKNP";
const BUSY = "The Stellar test network is busy. Try again in a minute.";

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
afterEach(() => {
  globalThis.fetch = realFetch;
  AbortSignal.timeout = realTimeout;
});

type Answer = { status: number; body: string };
const limited: Answer = { status: 429, body: JSON.stringify({ title: "Rate Limit Exceeded", status: 429 }) };
const down: Answer = { status: 503, body: "<html><body>503 Service Unavailable</body></html>" };
const noAccount: Answer = { status: 404, body: JSON.stringify({ title: "Resource Missing", status: 404 }) };

class TestWallet extends ConfidentialWallet {
  /** How often it asked to let the account hold tUSDC: each time is a transaction. */
  holds = 0;
  override async hold() {
    this.holds++;
    return "hold";
  }
  protected override async ledgerOf() {
    return 105;
  }
}

/** A wallet with 500 private and 20 received. Horizon gives `horizon.answer`; `sent` lists the transactions made. */
function walletWith(answer: Answer, registered = true) {
  const issuer = Keypair.random().publicKey();
  const w = new TestWallet({
    secret: Keypair.random().secret(),
    workspace: { token: TOKEN, policy: TOKEN, auditorId: 1 },
    deployments: { verifier: TOKEN, auditorRegistry: TOKEN, underlying: { asset: `tUSDC:${issuer}` } } as never,
    provers: (() => assert.fail("no proof expected")) as never,
    fromLedger: 1,
    net: TESTNET,
  });
  const horizon = { answer };
  const sent: string[] = [];
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `${TESTNET.horizonUrl}/accounts/${w.address}`);
    return new Response(horizon.answer.body, { status: horizon.answer.status });
  };
  Object.assign(w.client, {
    isRegistered: async () => registered,
    invoke: async (_contract: string, method: string) => {
      sent.push(method);
      return { hash: method };
    },
  });
  Object.assign(w.engine, {
    sync: async () => ({ syncedLedger: 200, spendable: { v: 500n, r: 0n }, receiving: { v: 20n, r: 0n } }),
  });
  /** What Horizon says about an account with some XLM and, when `units` is given, that much tUSDC. */
  const holding = (units?: string): Answer => ({
    status: 200,
    body: JSON.stringify({
      balances: [{ asset_type: "native", balance: "5.0000000" }, ...(units ? [{ asset_code: "tUSDC", asset_issuer: issuer, balance: units }] : [])],
    }),
  });
  return { w, horizon, sent, holding };
}

test("a busy public service gives a plain sentence, whatever it answers with", async () => {
  const { w, horizon } = walletWith(limited);
  for (const answer of [limited, down, { status: 200, body: "<html>" }, { status: 200, body: "{}" }, { status: 200, body: "null" }]) {
    horizon.answer = answer;
    await assert.rejects(w.publicBalance(), { message: BUSY }, answer.body);
  }
});

test("the private balance shows although the public one can't be read", async () => {
  const { w, horizon } = walletWith(limited);
  for (const answer of [limited, down]) {
    horizon.answer = answer;
    const b = await w.balances();
    assert.deepEqual([b.registered, b.spendable, b.receiving, b.publicBalance], [true, 500n, 20n, null]);
    assert.match(b.publicProblem ?? "", /public balance may be out of date/);
  }
  // How a browser reports it when the busy answer isn't meant for this website. The pages have their own words for that.
  globalThis.fetch = async () => Promise.reject(new TypeError("Failed to fetch"));
  assert.equal((await w.balances()).spendable, 500n);
  await assert.rejects(w.publicBalance(), { message: "Failed to fetch" });

  const fresh = walletWith(down, false);
  const none = await fresh.w.balances();
  assert.equal(none.registered, false);
  assert.ok(none.publicProblem);
});

test("the last public balance stays, marked as possibly old, until the next good answer", async () => {
  const { w, horizon, holding } = walletWith(down);
  horizon.answer = holding("12.5000000");
  assert.deepEqual(await w.balances(), { registered: true, spendable: 500n, receiving: 20n, publicBalance: 125_000_000n });
  horizon.answer = down;
  const old = await w.balances();
  assert.equal(old.publicBalance, 125_000_000n);
  assert.ok(old.publicProblem);
  horizon.answer = holding("3.0000000");
  assert.deepEqual(await w.balances(), { registered: true, spendable: 500n, receiving: 20n, publicBalance: 30_000_000n });
});

test("no account yet, and an account that can't hold tUSDC, are answers and not problems", async () => {
  const { w, horizon, holding } = walletWith(noAccount);
  for (const answer of [noAccount, holding()]) {
    horizon.answer = holding("12.5000000");
    await w.balances();
    horizon.answer = answer;
    const b = await w.balances();
    assert.equal(b.publicBalance, null);
    assert.equal(b.publicProblem, undefined);
  }
});

test("a public service that never answers holds nothing up", async () => {
  const { w } = walletWith(down);
  // The real wait is some seconds; here it is over at once.
  AbortSignal.timeout = () => realTimeout.call(AbortSignal, 20);
  globalThis.fetch = (_url, init) => new Promise((_, no) => init?.signal?.addEventListener("abort", () => no(init.signal!.reason)));
  const within3s = <T>(p: Promise<T>): Promise<T> => {
    let t: NodeJS.Timeout;
    const late = new Promise<never>((_, no) => (t = setTimeout(() => no(new Error("still waiting after 3 seconds")), 3000)));
    return Promise.race([p, late]).finally(() => clearTimeout(t));
  };
  assert.equal((await within3s(w.balances())).spendable, 500n);
  await assert.rejects(within3s(w.publicBalance()), { message: BUSY });
});

test("received money can be collected while the public service is busy", async () => {
  const { w, sent } = walletWith(limited);
  assert.equal(await w.merge(), "merge");
  assert.deepEqual(sent, ["merge"]);
});

test("nothing is sent when the wallet can't tell what the account holds", async () => {
  const { w, horizon, sent, holding } = walletWith(down);
  await assert.rejects(w.ensureTrustline(), { message: BUSY });
  await assert.rejects(w.deposit(10n), { message: BUSY });
  await assert.rejects(w.withdraw(10n), { message: BUSY });
  assert.equal(w.holds, 0);
  assert.deepEqual(sent, []);
  // Once it can tell, all of it works as before.
  horizon.answer = holding();
  assert.equal(await w.ensureTrustline(), "hold");
  horizon.answer = holding("0.0000010");
  assert.equal(await w.ensureTrustline(), null);
  assert.deepEqual(await w.deposit(10n), { depositTx: "deposit", mergeTx: "merge" });
  assert.equal(w.holds, 1);
});
