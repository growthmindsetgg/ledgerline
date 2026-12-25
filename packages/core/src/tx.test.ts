/** Sending on a busy or flaky network: `sendAndWait` never gives up early, and says "nothing was sent" only when that is certain. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Address, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, xdr, type rpc } from "@stellar/stellar-sdk";
import { MAX_INCLUSION_FEE, NetworkClient, TxFailedError, otherApprovals, sendAndWait, whenNotBusy } from "./tx.ts";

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
/** Answers `send` and `get` calls from two scripts; the last entry repeats. A "lost" send gets no answer. */
function network(send: string[], get: (() => unknown)[]) {
  const calls = { send: 0, get: 0, hashes: new Set<string>() };
  const pick = <T>(xs: T[], i: number) => xs[Math.min(i, xs.length - 1)]!;
  const server = {
    sendTransaction: async (tx: { hash(): Buffer }) => {
      const [status, hash] = [pick(send, calls.send++), tx.hash().toString("hex")];
      calls.hashes.add(hash);
      if (status === "lost") throw new TypeError("Failed to fetch");
      return { status, hash };
    },
    getTransaction: async (hash: string) => (calls.hashes.add(hash), pick(get, calls.get++)()),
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

test("a send whose answer was lost is looked up, not reported as something to try again", async () => {
  const landed = network(["lost"], [offline, () => missing(), () => ({ status: "SUCCESS" })]);
  const tx = signed(180);
  assert.equal((await sendAndWait(landed.server, tx)).hash, tx.hash().toString("hex"));
  assert.deepEqual([...landed.calls.hashes], [tx.hash().toString("hex")], "only ever this one transaction");

  // Offered again after it landed, the node refuses its used-up number. That is no failure either.
  await sendAndWait(network(["lost", "ERROR"], [() => missing(), () => ({ status: "SUCCESS" })]).server, signed(180));

  const never = network(["lost"], [() => missing(), () => missing(now() + 1_000)]);
  await assert.rejects(sendAndWait(never.server, signed(180)), (e: TxFailedError) => /Nothing was sent/.test(e.message) && e.hash === undefined);
});

test("when the network can't be asked at all, it says so with the hash to look up", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const tx = signed(180);
  const n = network(["lost"], [() => (t.mock.timers.setTime(Date.now() + 300_000), offline())]);
  await assert.rejects(sendAndWait(n.server, tx), (e: TxFailedError) => /confirmation timed out/.test(e.message) && e.hash === tx.hash().toString("hex"));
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
  const contract = StrKey.encodeContract(Buffer.alloc(32, 1));
  const client = new NetworkClient({ rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, contracts: { token: contract, verifier: contract, auditor: contract } });
  const read = async (...answers: unknown[]) => {
    let n = 0;
    Object.assign(client, { server: { getAccount: async () => new Account(kp.publicKey(), "1"), simulateTransaction: async () => answers[n++] } });
    return [await client.simulate(contract, "balance", []).then((v) => v.u32(), (e: Error) => e.message), n];
  };
  assert.deepEqual(await read({ error: "preflight queue full; retry later", latestLedger: 4 }, { result: { retval: xdr.ScVal.scvU32(7) }, latestLedger: 5 }), [7, 2]);
  assert.deepEqual(await read({ error: "HostError: Error(Contract, #12)", latestLedger: 6 }), ["simulate balance failed: HostError: Error(Contract, #12)", 1]);
});

test("the network is offered more than the bare minimum", () => {
  assert.ok(Number(signed(180).fee) >= 100_000);
});

// ----- what a signature would approve -----------------------------------------

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const [token, dollar, other] = [contract(1), contract(2), contract(3)];
const [me, thief] = [kp.publicKey(), Keypair.random().publicKey()];
const who = (a: string) => new Address(a).toScVal();
const amount = (n: number) => nativeToScVal(BigInt(n), { type: "i128" });
const invocation = (at: string, method: string, args: xdr.ScVal[], ...sub: xdr.SorobanAuthorizedInvocation[]) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(at).toScAddress(), functionName: method, args }),
    ),
    subInvocations: sub,
  });
const approval = (rootInvocation: xdr.SorobanAuthorizedInvocation) =>
  new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation });
const transfer = (from: string, to: string, n: number, at = dollar) => invocation(at, "transfer", [who(from), who(to), amount(n)]);

test("a wallet approves the call it makes, and a deposit's own dollars, and nothing else", () => {
  const ask = (method: string, args: xdr.ScVal[], ...roots: xdr.SorobanAuthorizedInvocation[]) =>
    otherApprovals(roots.map(approval), { contract: token, method, args }, dollar).length;
  const deposit = [who(me), who(me), amount(50)];
  const depositing = (...sub: xdr.SorobanAuthorizedInvocation[]) => ask("deposit", deposit, invocation(token, "deposit", deposit, ...sub));

  assert.equal(ask("register", [who(me)], invocation(token, "register", [who(me)])), 0);
  assert.equal(ask("merge", []), 0, "a call that needs no signature of its own");
  assert.equal(depositing(transfer(me, token, 50)), 0);

  assert.equal(ask("register", [who(me)], invocation(token, "register", [who(me)], transfer(me, thief, 50))), 1, "joining must not cost anything");
  assert.equal(ask("register", [who(me)], invocation(token, "register", [who(me)], transfer(me, token, 50))), 1, "not even to the company's own token");
  assert.equal(depositing(transfer(me, thief, 50)), 1, "to somebody else");
  assert.equal(depositing(transfer(me, token, 5_000)), 1, "more than was typed in");
  assert.equal(depositing(transfer(me, token, 50, other)), 1, "another currency");
  assert.equal(depositing(transfer(me, token, 50), transfer(me, token, 50)), 1, "twice");
  assert.equal(depositing(invocation(dollar, "approve", [who(me), who(thief), amount(50)])), 1, "a standing permission");
  assert.equal(depositing(invocation(other, "help", [], transfer(me, thief, 50))), 2, "hidden one level deeper");
  assert.equal(ask("merge", [who(me)], invocation(token, "merge", [who(me)]), transfer(me, thief, 50)), 1, "as an approval of its own");
});

test("a contract that asks for more is never signed", async () => {
  const signedBy: string[] = [];
  const client = new NetworkClient({ rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, contracts: { token, verifier: other, auditor: other } });
  client.dollar = dollar;
  Object.assign(client, {
    server: {
      getAccount: async () => new Account(me, "1"),
      simulateTransaction: async () => ({ result: { auth: [approval(invocation(token, "register", [who(me)], transfer(me, thief, 50)))] } }),
    },
  });
  const signer = { publicKey: me, sign: async (tx: string) => (signedBy.push(tx), tx) };
  await assert.rejects(client.invoke(token, "register", [who(me)], signer), /asks for more than it should.*Nothing was signed/);
  assert.deepEqual(signedBy, []);
});
