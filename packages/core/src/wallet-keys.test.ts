/**
 * External wallets: a SEP-53 `signMessage` over `signerRootMessage` must give
 * exactly the confidential keys a raw secret gives, whatever encoding the
 * wallet returns, and a signature from any other key must be refused.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { sep53Payload } from "stellar-confidential-token-sdk";
import { confidentialKeysFromRoot, deriveConfidentialKeys, signerRootMessage } from "./wallet.ts";
import { decodeWalletSignature } from "./signature.ts";

const TOKEN = "CB7TCRBTTT4M3BFH4PQB6CEKB7SS6MU37UXCF2KQQLT3SFXIHJDEYKNP";

/** What a SEP-53 wallet does with signMessage(text). */
const walletSign = (kp: Keypair, text: string) => kp.sign(Buffer.from(sep53Payload(new TextEncoder().encode(text))));

test("wallet signMessage reproduces the keys derived from the secret (base64 and hex)", () => {
  const kp = Keypair.random();
  const expected = deriveConfidentialKeys(kp.secret(), TOKEN);
  const sig = walletSign(kp, signerRootMessage(TOKEN, kp.publicKey()));
  for (const encoded of [sig.toString("base64"), sig.toString("hex"), "0x" + sig.toString("hex")]) {
    const keys = confidentialKeysFromRoot(decodeWalletSignature(encoded), TOKEN, kp.publicKey());
    assert.deepEqual(keys, expected);
  }
});

test("a root signed by another key, or over another message, is refused", () => {
  const kp = Keypair.random();
  const other = Keypair.random();
  const message = signerRootMessage(TOKEN, kp.publicKey());
  assert.throws(() => confidentialKeysFromRoot(new Uint8Array(walletSign(other, message)), TOKEN, kp.publicKey()), /failed verification/);
  assert.throws(() => confidentialKeysFromRoot(new Uint8Array(walletSign(kp, message + "x")), TOKEN, kp.publicKey()), /failed verification/);
  // A non-SEP-53 wallet that signs the raw text instead of the prefixed hash is refused too.
  assert.throws(() => confidentialKeysFromRoot(new Uint8Array(kp.sign(Buffer.from(message))), TOKEN, kp.publicKey()), /failed verification/);
});

test("signature decoding rejects anything that is not 64 bytes", () => {
  assert.throws(() => decodeWalletSignature("abcd"), /can't read/);
  assert.throws(() => decodeWalletSignature(Buffer.alloc(63).toString("base64")), /can't read/);
});
