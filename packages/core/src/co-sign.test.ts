/** Two-person signing: what the account is set to, whose signatures count, and what the second person is told. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Address, Asset, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { CO_SIGN_SECONDS, coSignedSigner, coSignerOps, describeTransaction, needsOne, needsTwo, ownersConfirmation, ownersTransaction, signatureBy, type SigningRules } from "./co-sign.ts";
import { validFor } from "./tx.ts";

const [owner, ben, cy, thief] = [0, 1, 2, 3].map(() => Keypair.random()) as [Keypair, Keypair, Keypair, Keypair];
const [money, sealed, elsewhere] = [1, 2, 3].map((n) => StrKey.encodeContract(Buffer.alloc(32, n))) as [string, string, string];
const fresh: SigningRules = { master: 1, low: 0, medium: 0, high: 0, signers: [] };
const on = (...keys: Keypair[]): SigningRules => ({ master: 1, low: 2, medium: 2, high: 2, signers: keys.map((k) => ({ key: k.publicKey(), weight: 1 })) });
const build = (ops: xdr.Operation[], from = owner) => {
  const b = new TransactionBuilder(new Account(from.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET }).setTimeout(300);
  for (const o of ops) b.addOperation(o);
  return b.build();
};
const signed = (ops: xdr.Operation[], by: Keypair[] = [owner], from = owner) => {
  const tx = build(ops, from);
  for (const k of by) tx.sign(k);
  return tx;
};
const say = (ops: xdr.Operation[]) => describeTransaction(build(ops), { [money]: "money", [sealed]: "sealed" }, (a) => (a === ben.publicKey() ? "Ben" : null));
const addr = (k: Keypair) => nativeToScVal(k.publicKey(), { type: "address" });
const invoke = (contract: string, method: string, ...args: xdr.ScVal[]) => new Contract(contract).call(method, ...args);

test("only the owner with one co-signer counts as two people", () => {
  assert.ok(needsOne(fresh) && !needsTwo(fresh));
  assert.ok(needsTwo(on(ben)) && needsTwo(on(ben, cy)) && !needsOne(on(ben)));
  for (const weak of [{ low: 1 }, { medium: 1 }, { high: 1 }, { master: 2 }, { master: 0 }, { signers: [{ key: ben.publicKey(), weight: 2 }] }, { signers: [{ key: "aabb", weight: 1 }] }])
    assert.ok(!needsTwo({ ...on(ben), ...weak }), JSON.stringify(weak));
  assert.ok(!needsTwo(on(ben, cy, thief)));
  assert.ok(!needsOne({ ...fresh, high: 2 }));
});

test("the settings to turn it on, change a person and turn it off", () => {
  const does = (r: SigningRules, next: Keypair[]) => build(coSignerOps(r, next.map((k) => k.publicKey()))).operations.map((o) => (o.type === "setOptions" ? ((o.signer as { weight: number } | undefined)?.weight ?? `need ${o.lowThreshold}${o.medThreshold}${o.highThreshold}`) : o.type));
  assert.deepEqual(does(fresh, [ben]), [1, "need 222"]);
  assert.deepEqual(does(fresh, [ben, cy]), [1, 1, "need 222"]);
  assert.deepEqual(does(on(ben), [cy]), [1, "need 222", 0]);
  assert.deepEqual(does(on(ben, cy), []), ["need 000", 0, 0]);
  assert.throws(() => coSignerOps(fresh, [ben.publicKey(), ben.publicKey()]), /different people/);
  assert.throws(() => coSignerOps(fresh, ["nobody"]), /isn't a Stellar address/);
});

test("only the owner's own signed transaction is handed to a co-signer", () => {
  const op = coSignerOps(fresh, [ben.publicKey()]);
  assert.equal(ownersTransaction(signed(op).toXDR(), owner.publicKey()).source, owner.publicKey());
  assert.throws(() => ownersTransaction(signed(op, []).toXDR(), owner.publicKey()), /hasn't signed/);
  assert.throws(() => ownersTransaction(signed(op, [thief]).toXDR(), owner.publicKey()), /hasn't signed/);
  assert.throws(() => ownersTransaction(signed(op, [ben], ben).toXDR(), owner.publicKey()), /isn't from the owner's wallet/);
  assert.throws(() => ownersTransaction(signed([Operation.setOptions({ masterWeight: 0, source: ben.publicKey() })]).toXDR(), owner.publicKey()), /another account/);
  assert.throws(() => ownersTransaction("rubbish", owner.publicKey()), /isn't a Stellar transaction/);
});

test("both signatures go on, and a wrong second one sends nothing", async () => {
  const own = { publicKey: owner.publicKey(), sign: async (x: string) => { const t = TransactionBuilder.fromXDR(x, Networks.TESTNET); t.sign(owner); return t.toXDR(); } };
  const by = (k: Keypair, address = k.publicKey()) => coSignedSigner(own, async (x) => ({ address, signature: k.sign(TransactionBuilder.fromXDR(x, Networks.TESTNET).hash()).toString("base64") }));
  const ops = [invoke(money, "merge", addr(owner))];
  const tx = ownersTransaction(await by(ben).sign(build(ops).toXDR()), owner.publicKey());
  assert.equal(tx.signatures.length, 2);
  assert.ok(signatureBy(tx, ben.publicKey()) && signatureBy(tx, owner.publicKey()) && !signatureBy(tx, cy.publicKey()));
  await assert.rejects(by(thief, ben.publicKey()).sign(build(ops).toXDR()), /doesn't fit/);
  await assert.rejects(by(owner).sign(build(ops).toXDR()), /doesn't fit/);
  assert.equal(validFor(by(ben), 180), CO_SIGN_SECONDS);
  assert.equal(validFor(own, 180), 180);
});

test("the second person reads what it does from the transaction", () => {
  assert.deepEqual(say([invoke(sealed, "approve_payroll", xdr.ScVal.scvVec([nativeToScVal(1), nativeToScVal(2)]))]), { does: ["Approve 2 payslips. The amounts are private: ask the owner what they are"], warnings: [] });
  assert.match(say([invoke(sealed, "set_approver", addr(ben), xdr.ScVal.scvBool(true))]).does[0]!, /^Let Ben \(G.{3}….{4}\) approve claims$/);
  const out = say([invoke(money, "withdraw", addr(owner), addr(thief), nativeToScVal(12_500_000_000n, { type: "i128" }))]);
  assert.equal(out.does[0], `Take 1,250.00 tUSDC out of the private balance, to ${thief.publicKey()}`);
  assert.match(out.warnings[0]!, /isn't anybody in this company/);
  assert.match(say([invoke(money, "transfer_admin", addr(ben))]).warnings[0]!, /never asks an owner for this/);
  assert.match(say([invoke(elsewhere, "merge", addr(owner))]).warnings[0]!, /doesn't know/);
  assert.match(say([Operation.payment({ destination: thief.publicKey(), asset: Asset.native(), amount: "5" })]).warnings[0]!, /isn't anybody/);
  assert.match(say([Operation.accountMerge({ destination: ben.publicKey() })]).warnings[0]!, /can't say in words/);
  const off = say(coSignerOps(on(ben), []));
  assert.deepEqual(off.does, ["Turn two-person signing off, so the owner's wallet needs one signature again", "Stop Ben signing with the owner"]);
  assert.equal(off.warnings.length, 1);
  assert.match(say(coSignerOps(on(ben), [thief.publicKey()])).warnings[0]!, /isn't anybody/);
});

test("what a call approves beside itself is told too", () => {
  const args = (c: string, fn: string, ...a: xdr.ScVal[]) => new xdr.InvokeContractArgs({ contractAddress: new Address(c).toScAddress(), functionName: fn, args: a });
  const root = args(money, "merge", addr(owner));
  const node = (a: xdr.InvokeContractArgs, subInvocations: xdr.SorobanAuthorizedInvocation[] = []) => new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(a), subInvocations });
  const auth = [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: node(root, [node(args(elsewhere, "transfer", addr(owner), addr(thief)))]) })];
  const told = say([Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(root), auth })]);
  assert.equal(told.does.length, 2);
  assert.match(told.does[1]!, /^This also includes: call "transfer" on an unknown contract/);
  assert.equal(told.warnings.length, 1);
});

test("a co-signer signs an owner's confirmation and no other text", () => {
  const text = (account: string) => `Confirm in Ledgerline\nwebsite: x\naction: Pay\naccount: ${account}\nnonce: 1`;
  assert.ok(ownersConfirmation(text(owner.publicKey()), owner.publicKey()));
  assert.ok(!ownersConfirmation(text(ben.publicKey()), owner.publicKey()));
  assert.ok(!ownersConfirmation(`${text(owner.publicKey())}\naccount: ${ben.publicKey()}`, owner.publicKey()));
  assert.ok(!ownersConfirmation(`Sign in\naccount: ${owner.publicKey()}`, owner.publicKey()));
});
