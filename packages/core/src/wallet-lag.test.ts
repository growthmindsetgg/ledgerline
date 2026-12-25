/**
 * Changing an operator allowance = revoke, then grant. The public RPC is several nodes, and the one
 * that answers after the revoke can still be before it: the revoked money would then be missing from
 * the balance, and a new allowance that needs it refused as "not enough". Seen as possible in the code,
 * not observed on testnet. These tests run the real wallet against a mocked engine whose node is behind.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { StateUnverifiedError } from "stellar-confidential-token-sdk";
import { TESTNET } from "./network.ts";
import { ConfidentialWallet, deriveConfidentialKeys } from "./wallet.ts";

const TOKEN = "CB7TCRBTTT4M3BFH4PQB6CEKB7SS6MU37UXCF2KQQLT3SFXIHJDEYKNP";

class TestWallet extends ConfidentialWallet {
  protected override async ledgerOf() {
    return 105; // the revoke landed in ledger 105
  }
  /** What `revokeSpender` runs once its transaction has landed. */
  landed() {
    return (this as unknown as { settle(hash: string): Promise<void> }).settle("tx");
  }
}

function walletWith(sync: () => Promise<{ syncedLedger: number; v: bigint }>) {
  const kp = Keypair.random();
  const w = new TestWallet({
    secret: kp.secret(),
    workspace: { token: TOKEN, policy: TOKEN, auditorId: 1 },
    deployments: { verifier: TOKEN, auditorRegistry: TOKEN, underlying: { asset: `tUSDC:${kp.publicKey()}` } } as never,
    provers: (() => assert.fail("no proof expected")) as never,
    fromLedger: 1,
    net: TESTNET,
  });
  let seen = 0n;
  Object.assign(w.engine, {
    sync: async () => {
      const s = await sync();
      seen = s.v;
      return { syncedLedger: s.syncedLedger, spendable: { v: s.v, r: 0n }, receiving: { v: 0n, r: 0n } };
    },
  });
  assert.ok(deriveConfidentialKeys(kp.secret(), TOKEN));
  return { w, spendable: () => seen };
}

test("after a revoke, the wallet waits for a node that has it, so the returned money counts", async () => {
  const answers = [{ syncedLedger: 103, v: 350n }, { syncedLedger: 104, v: 350n }, { syncedLedger: 105, v: 650n }];
  let i = 0;
  const { w, spendable } = walletWith(async () => answers[Math.min(i++, 2)]!);
  await w.landed();
  assert.equal(spendable(), 650n);
  assert.equal(i, 3);
});

test("a read that lands between two nodes is retried, not reported as a failed revoke", async () => {
  let i = 0;
  const { w, spendable } = walletWith(async () => {
    if (i++ === 0) throw new StateUnverifiedError("G", 104, 105, "retry");
    return { syncedLedger: 106, v: 650n };
  });
  await w.landed();
  assert.equal(spendable(), 650n);
});

test("syncs never overlap: they share the stored state", async () => {
  let running = 0;
  let most = 0;
  const { w } = walletWith(async () => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    return { syncedLedger: 200, v: 1n };
  });
  await Promise.all([w.landed(), w.landed(), w.landed()]);
  assert.equal(most, 1);
});

test("two actions started at the same moment run one after the other, also when the first one fails", async () => {
  const { w } = walletWith(async () => ({ syncedLedger: 105, v: 0n }));
  const move = <T>(fn: () => Promise<T>) => (w as unknown as { move(fn: () => Promise<T>): Promise<T> }).move(fn);
  const seen: string[] = [];
  const action = (name: string, fails = false) =>
    move(async () => {
      seen.push(`${name} starts`);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(`${name} ends`);
      if (fails) throw new Error("refused");
    });
  const first = action("first", true);
  const second = action("second");
  assert.equal(w.busy, true);
  await assert.rejects(first, /refused/);
  await second;
  assert.deepEqual(seen, ["first starts", "first ends", "second starts", "second ends"]);
  assert.equal(w.busy, false);
});
