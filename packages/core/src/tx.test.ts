/** Sending on a busy or flaky network: `sendAndWait` never gives up early, and says "nothing was sent" only when that is certain. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, xdr, type rpc } from "@stellar/stellar-sdk";
import { MAX_INCLUSION_FEE, NetworkClient, TxFailedError, sendAndWait, whenNotBusy } from "./tx.ts";

const kp = Keypair.random();
const signed = (seconds: number) => {
  const tx = new TransactionBuilder(new Account(kp.publicKey(), "1"), { fee: MAX_INCLUSION_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .setTimeout(seconds)
    .build();
  tx.sign(kp);
  return tx;
};
const now = () => Math.floor(Date.now() / 1000);
/** Answers `send` and `get` calls from two scripts; the last entry repeats. */
function network(send: string[], get: (() => unknown)[]) {
  const calls = { send: 0, get: 0 };
  const pick = <T>(xs: T[], i: number) => xs[Math.min(i, xs.length - 1)]!;
  const server = {
    sendTransaction: async (tx: { hash(): Buffer }) => ({ status: pick(send, calls.send++), hash: tx.hash().toString("hex") }),
    getTransaction: async () => pick(get, calls.get++)(),
  } as unknown as rpc.Server;
  return { server, calls };
}
const missing = (ledgerTime = now()) => ({ status: "NOT_FOUND", latestLedgerCloseTime: String(ledgerTime) });
const offline = () => {
  throw new Error("fetch failed");
};

test("a transaction the node had no room for is offered again until it lands", async () => {
  const n = network(["TRY_AGAIN_LATER", "TRY_AGAIN_LATER", "PENDING"], [() => missing(), () => missing(), () => ({ status: "SUCCESS" })]);
  const tx = signed(180);
  assert.equal((await sendAndWait(n.server, tx)).hash, tx.hash().toString("hex"));
  assert.equal(n.calls.send, 3);
});

test("an unanswered question is asked again, not taken for a failure", async () => {
  const n = network(["PENDING"], [offline, offline, () => ({ status: "SUCCESS" })]);
  await sendAndWait(n.server, signed(180));
  assert.equal(n.calls.get, 3);
});

test("once a ledger has closed past the time limit, it says nothing was sent, with no hash to chase", async () => {
  const n = network(["PENDING"], [() => missing(), () => missing(now() + 1_000)]);
  await assert.rejects(sendAndWait(n.server, signed(180), "faucet"), (e: TxFailedError) => /Nothing was sent/.test(e.message) && !/[0-9a-f]{64}/.test(e.message) && e.hash === undefined);
});

test("a transaction that landed and failed names the reason and its hash", async () => {
  const op = xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentNoTrust()));
  const resultXdr = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txFailed([op]),
    ext: new xdr.TransactionResultExt(0),
  });
  const n = network(["PENDING"], [() => ({ status: "FAILED", resultXdr })]);
  const tx = signed(180);
  await assert.rejects(sendAndWait(n.server, tx), (e: TxFailedError) => e.message === `transaction failed on-chain: paymentNoTrust (tx ${tx.hash().toString("hex")})`);
});

const BUSY = "simulate get_spender_delegation failed: preflight queue full; retry later";

test("a question the network is too busy for is asked twice more; any other failure is passed on at once", async () => {
  /** What comes of it when these are the answers, and how often it was asked. */
  const ask = async (...answers: string[]) => {
    let n = 0;
    const answer = async () => {
      const a = answers[n++]!;
      if (a !== "ok") throw new Error(a);
      return a;
    };
    return [await whenNotBusy(answer).catch((e: Error) => e.message), n];
  };
  const refused = "simulate withdraw failed: HostError: Error(Contract, #12)";
  assert.deepEqual(
    await Promise.all([ask(BUSY, "ok"), ask("Request failed with status code 503", "Request failed with status code 429", "ok"), ask(BUSY, BUSY, BUSY, "ok"), ask(refused, "ok"), ask("fetch failed", "ok")]),
    [["ok", 2], ["ok", 3], [BUSY, 3], [refused, 1], ["fetch failed", 1]],
  );
});

test("reading a contract gets past a busy moment, and a contract that says no isn't asked again", async () => {
  const client = new NetworkClient({ rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, tokenContract: "", verifierContract: "", auditorContract: "" } as never);
  const contract = StrKey.encodeContract(Buffer.alloc(32, 1));
  const read = async (...answers: unknown[]) => {
    let n = 0;
    client.server = {
      getAccount: async () => new Account(kp.publicKey(), "1"),
      simulateTransaction: async () => answers[n++],
    } as unknown as rpc.Server;
    return [await client.simulate(contract, "balance", []).then((v) => v.u32(), (e: Error) => e.message), n];
  };
  assert.deepEqual(await read({ error: "preflight queue full; retry later", latestLedger: 4 }, { result: { retval: xdr.ScVal.scvU32(7) }, latestLedger: 5 }), [7, 2]);
  assert.deepEqual(await read({ error: "HostError: Error(Contract, #12)", latestLedger: 6 }), ["simulate balance failed: HostError: Error(Contract, #12)", 1]);
});

test("the network is offered more than the bare minimum", () => {
  assert.ok(Number(signed(180).fee) >= 100_000);
});
