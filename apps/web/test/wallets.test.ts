import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Asset, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { signedBy } from "../src/lib/wallets";

const payment = (from: Keypair, network: string) =>
  new TransactionBuilder(new Account(from.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: network })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .setTimeout(60)
    .build();

test("a transaction counts as signed only by the asked account, on testnet", () => {
  const me = Keypair.random();
  const other = Keypair.random();

  const mine = payment(me, Networks.TESTNET);
  assert.equal(signedBy(me.publicKey(), mine.toXDR()), false, "nobody signed yet");
  mine.sign(me);
  assert.equal(signedBy(me.publicKey(), mine.toXDR()), true);

  const theirs = payment(me, Networks.TESTNET);
  theirs.sign(other);
  assert.equal(signedBy(me.publicKey(), theirs.toXDR()), false, "the wallet had another account open");
  theirs.sign(me);
  assert.equal(signedBy(me.publicKey(), theirs.toXDR()), true, "one more signature does no harm");

  const mainnet = payment(me, Networks.PUBLIC);
  mainnet.sign(me);
  assert.equal(signedBy(me.publicKey(), mainnet.toXDR()), false, "signed for another network");

  assert.equal(signedBy(me.publicKey(), "not a transaction"), false);
});
