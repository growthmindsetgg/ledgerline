/** What a company's fee account will and won't sign, and what a person's device will and won't sign for it. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Asset, Contract, FeeBumpTransaction, Keypair, Networks, Operation, SorobanDataBuilder, StrKey, Transaction, TransactionBuilder, xdr, type rpc } from "@stellar/stellar-sdk";
import { SPONSOR_MAX_FEE, assertSponsoredSetup, buildSponsoredSetup, sponsorRefusal, sponsoredSigner, wrapInFeeBump } from "./sponsor.ts";
import { MAX_INCLUSION_FEE, secretSigner, sendAndWait } from "./tx.ts";

const ana = Keypair.random();
const sponsor = Keypair.random();
const stranger = Keypair.random();
const contractId = () => StrKey.encodeContract(Keypair.random().rawPublicKey());
const token = contractId();
const usd = new Asset("tUSDC", Keypair.random().publicKey());
const USD = `${usd.getCode()}:${usd.getIssuer()}`;
const now = Math.floor(Date.now() / 1000);
const rules = { address: ana.publicKey(), contracts: new Set([token]), assets: new Set([USD]), now };

type Opts = { source?: Keypair; signers?: Keypair[]; seconds?: number; resourceFee?: string; network?: string };
function tx(ops: xdr.Operation[], o: Opts = {}): Transaction {
  const b = new TransactionBuilder(new Account((o.source ?? ana).publicKey(), "1"), { fee: MAX_INCLUSION_FEE, networkPassphrase: Networks.TESTNET });
  for (const op of ops) b.addOperation(op);
  if (o.resourceFee) b.setSorobanData(new SorobanDataBuilder().setResourceFee(o.resourceFee).build());
  const t = b.setTimeout(o.seconds ?? 180).build();
  for (const s of o.signers ?? [o.source ?? ana]) t.sign(s);
  return t;
}
const call = (id = token, source?: string) => {
  const op = new Contract(id).call("merge");
  return source ? Operation.invokeHostFunction({ func: op.body().invokeHostFunctionOp().hostFunction(), auth: [], source }) : op;
};
const pay = (asset: Asset) => Operation.payment({ destination: stranger.publicKey(), asset, amount: "1" });

test("covers a person's own call to a company contract, dollar transfer and trustline", () => {
  assert.equal(sponsorRefusal(tx([call()]), rules), null);
  assert.equal(sponsorRefusal(tx([pay(usd)]), rules), null);
  assert.equal(sponsorRefusal(tx([Operation.changeTrust({ asset: usd })]), rules), null);
});

test("refuses everything else", () => {
  const other = new Asset("tUSDC", stranger.publicKey()); // same code, another issuer
  const wasm = Operation.uploadContractWasm({ wasm: Buffer.from([0, 1]) });
  const cases: [string, Transaction | FeeBumpTransaction, RegExp][] = [
    ["someone else's transaction", tx([call()], { source: stranger }), /only your own/],
    ["the sponsor as the source", tx([call()], { source: sponsor, signers: [ana] }), /only your own/],
    ["an action on another account's behalf", tx([call(token, sponsor.publicKey())]), /only your own/],
    ["another contract", tx([call(contractId())]), /contract isn't one/],
    ["uploading code", tx([wasm]), /only calls to the company's contracts/],
    ["sending XLM", tx([pay(Asset.native())]), /asset isn't one/],
    ["a look-alike asset", tx([pay(other)]), /asset isn't one/],
    ["a trustline for a look-alike", tx([Operation.changeTrust({ asset: other })]), /asset isn't one/],
    ["two actions", tx([pay(usd), pay(usd)]), /one action at a time/],
    ["opening accounts", tx([Operation.createAccount({ destination: stranger.publicKey(), startingBalance: "1" })]), /kind of transaction/],
    ["changing who controls the account", tx([Operation.setOptions({ masterWeight: 0 })]), /kind of transaction/],
    ["closing the account", tx([Operation.accountMerge({ destination: stranger.publicKey() })]), /kind of transaction/],
    ["no signature", tx([call()], { signers: [] }), /isn't signed by your account/],
    ["someone else's signature", tx([call()], { signers: [stranger] }), /isn't signed by your account/],
    ["an extra signature", tx([call()], { signers: [ana, stranger] }), /isn't signed by your account/],
    ["no expiry", tx([call()], { seconds: 0 }), /expire within/],
    ["an expiry far away", tx([call()], { seconds: 3600 }), /expire within/],
    ["one already paid for", wrapInFeeBump(tx([call()]), stranger.publicKey()), /already has someone/],
  ];
  for (const [name, t, why] of cases) assert.match(sponsorRefusal(t, rules) ?? "covered!", why, name);
  // Signed for another network: the signature doesn't hold on this one.
  const elsewhere = new TransactionBuilder(new Account(ana.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.PUBLIC }).addOperation(call()).setTimeout(60).build();
  elsewhere.sign(ana);
  assert.match(sponsorRefusal(TransactionBuilder.fromXDR(elsewhere.toXDR(), Networks.TESTNET), rules) ?? "covered!", /isn't signed/);
});

test("the fee bump keeps what was signed, and stops at the limit", () => {
  const t = tx([call()], { resourceFee: "3000000" });
  const bump = wrapInFeeBump(t, sponsor.publicKey());
  assert.equal(bump.feeSource, sponsor.publicKey());
  assert.equal(bump.innerTransaction.hash().toString("hex"), t.hash().toString("hex"));
  assert.ok(BigInt(bump.fee) <= SPONSOR_MAX_FEE);
  assert.throws(() => wrapInFeeBump(tx([call()], { resourceFee: String(SPONSOR_MAX_FEE) }), sponsor.publicKey()), /above the limit/);
});

const setupOf = (ops: xdr.Operation[], source = sponsor) => tx(ops, { source }).toXDR();
const begin = Operation.beginSponsoringFutureReserves({ sponsoredId: ana.publicKey() });
const create = Operation.createAccount({ destination: ana.publicKey(), startingBalance: "0" });
const trust = Operation.changeTrust({ asset: usd, source: ana.publicKey() });
const end = Operation.endSponsoringFutureReserves({ source: ana.publicKey() });

test("a person signs a setup only if it does nothing but open their account and trustlines", () => {
  const ok = buildSponsoredSetup(sponsor.publicKey(), "5", ana.publicKey(), { account: true, assets: [USD] });
  assert.equal(ok.sequence, "6");
  assert.doesNotThrow(() => assertSponsoredSetup(ok.toXDR(), ana.publicKey(), [USD]));
  assert.doesNotThrow(() => assertSponsoredSetup(setupOf([begin, trust, end]), ana.publicKey(), [USD]));
  const a = { source: ana.publicKey() };
  const evil: [string, string][] = [
    ["moves their dollars", setupOf([begin, create, Operation.payment({ destination: sponsor.publicKey(), asset: usd, amount: "5", ...a }), end])],
    ["adds a signer", setupOf([begin, Operation.setOptions({ signer: { ed25519PublicKey: stranger.publicKey(), weight: 1 }, ...a }), end])],
    ["closes the account", setupOf([begin, Operation.accountMerge({ destination: sponsor.publicKey(), ...a }), end])],
    ["removes the trustline", setupOf([begin, Operation.changeTrust({ asset: usd, limit: "0", ...a }), end])],
    ["trusts an asset nobody asked for", setupOf([begin, Operation.changeTrust({ asset: new Asset("SCAM", stranger.publicKey()), ...a }), end])],
    ["opens someone else's account", setupOf([begin, Operation.createAccount({ destination: stranger.publicKey(), startingBalance: "0" }), end])],
    ["has them sponsor someone", setupOf([Operation.beginSponsoringFutureReserves({ sponsoredId: stranger.publicKey(), ...a }), create, end])],
    ["leaves the sponsorship open", setupOf([begin, create, trust])],
    ["comes from their own account", setupOf([begin, trust, end], ana)],
    ["is empty", setupOf([begin, end])],
    ["is a fee bump", wrapInFeeBump(tx([begin, trust, end], { source: sponsor }), sponsor.publicKey()).toXDR()],
  ];
  for (const [name, x] of evil) assert.throws(() => assertSponsoredSetup(x, ana.publicKey(), [USD]), /isn't what was asked for/, name);
});

test("a covered signature is the sponsor's; without cover, XLM pays or the reason is shown", async () => {
  const own = secretSigner(ana.secret());
  const unsigned = tx([call()], { signers: [] }).toXDR();
  const cover = async (x: string) => {
    const b = wrapInFeeBump(TransactionBuilder.fromXDR(x, Networks.TESTNET) as Transaction, sponsor.publicKey());
    b.sign(sponsor);
    return b.toXDR();
  };
  const refuse = async () => {
    throw new Error("limit reached");
  };
  const read = (x: string) => TransactionBuilder.fromXDR(x, Networks.TESTNET);
  assert.ok(read(await sponsoredSigner(own, { cover }).sign(unsigned)) instanceof FeeBumpTransaction);
  const rich = async () => ({ spare: 100_000_000n, sequence: "1" });
  const broke = async () => ({ spare: 0n, sequence: "1" });
  const offline = async () => {
    throw new Error("offline");
  };
  const paidAlone = read(await sponsoredSigner(own, { cover: refuse }, undefined, rich).sign(unsigned));
  assert.ok(paidAlone instanceof Transaction && paidAlone.signatures.length === 1);
  for (const spare of [broke, async () => null, offline])
    await assert.rejects(sponsoredSigner(own, { cover: refuse }, undefined, spare).sign(unsigned), /couldn't cover the network fee: limit reached/);
});

test("a covered transaction that fails says why, as one paid alone does", async () => {
  const inner = new xdr.InnerTransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.InnerTransactionResultResult.txFailed([xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentNoTrust()))]),
    ext: new xdr.InnerTransactionResultExt(0),
  });
  const resultXdr = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("200"),
    result: xdr.TransactionResultResult.txFeeBumpInnerFailed(new xdr.InnerTransactionResultPair({ transactionHash: Buffer.alloc(32), result: inner })),
    ext: new xdr.TransactionResultExt(0),
  });
  const bump = wrapInFeeBump(tx([pay(usd)]), sponsor.publicKey());
  const landed = { sendTransaction: async () => ({ status: "PENDING", hash: "ab" }), getTransaction: async () => ({ status: "FAILED", resultXdr }) };
  await assert.rejects(sendAndWait(landed as unknown as rpc.Server, bump, "payment"), /paymentNoTrust/);
  const refused = { sendTransaction: async () => ({ status: "ERROR", hash: "ab", errorResult: resultXdr }) };
  await assert.rejects(sendAndWait(refused as unknown as rpc.Server, bump, "payment"), /rejected: "txFailed"/);
});
