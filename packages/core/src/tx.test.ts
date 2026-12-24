/** Sending on a busy or flaky network: `sendAndWait` never gives up early, and says "nothing was sent" only when that is certain. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder, xdr, type rpc } from "@stellar/stellar-sdk";
import { MAX_INCLUSION_FEE, TxFailedError, sendAndWait } from "./tx.ts";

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

test("the network is offered more than the bare minimum", () => {
  assert.ok(Number(signed(180).fee) >= 100_000);
});
