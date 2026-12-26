import { test } from "node:test";
import assert from "node:assert/strict";
import { PAYMENT_PROOF_MAX_BYTES, parsePaymentProof, tokenProblem, type PaymentProofFile } from "./payment-proof.ts";
import type { Deployments } from "./deployments.ts";

const G = `G${"A".repeat(55)}`;
const C = (c: string) => `C${c.repeat(55)}`;
const HASH = "ab".repeat(32);
const good: PaymentProofFile = {
  format: "ledgerline-payment-proof/1",
  network: "testnet",
  token: C("A"),
  claim: { from: C("B"), to: G, amount: "360000000", txHash: HASH },
  disclosureSecret: "0x1f",
  nu: "42",
  bundle: { circuitId: "disclose_recipient", refE: { ledger: 123, id: `123-${HASH}-0-1`, txHash: HASH }, proof: "0xabcd", rDisc: { x: "0x1", y: "2" }, vTildeDisc: "0x3" },
};
const edited = (change: (f: any) => void) => {
  const f = structuredClone(good);
  change(f);
  return JSON.stringify(f);
};

test("a well-formed payment proof is read as it was written", () => {
  assert.deepEqual(parsePaymentProof(JSON.stringify(good)), good);
});

test("anything else is refused before any proof work", () => {
  const bad: [string, string][] = [
    ["not JSON", "hello"],
    ["null", "null"],
    ["a list", "[]"],
    ["too big", " ".repeat(PAYMENT_PROOF_MAX_BYTES) + JSON.stringify(good)],
    ["another format", edited((f) => (f.format = "x"))],
    ["another network", edited((f) => (f.network = "public"))],
    ["a token that isn't an address", edited((f) => (f.token = "../x"))],
    ["a negative amount", edited((f) => (f.claim.amount = "-1"))],
    ["an amount as a number", edited((f) => (f.claim.amount = 5))],
    ["the sender's kind of proof", edited((f) => (f.bundle.circuitId = "disclose_sender"))],
    ["two different transactions", edited((f) => (f.bundle.refE.txHash = "cd".repeat(32)))],
    ["no proof", edited((f) => delete f.bundle.proof)],
    ["no bundle", edited((f) => delete f.bundle)],
    ["a ledger that isn't a number", edited((f) => (f.bundle.refE.ledger = "1e9"))],
  ];
  for (const [what, text] of bad) assert.throws(() => parsePaymentProof(text), /isn't a Ledgerline payment proof/, what);
});

test("a token is Ledgerline's only when its code, dollar, verifier and auditor list all match", () => {
  const d = { wasmHashes: { compliant_token: "code" }, underlying: { contractId: "dollar" }, verifier: "v", auditorRegistry: "a" } as unknown as Deployments;
  const real = { wasm: "code", underlying: "dollar", verifier: "v", auditor: "a" };
  assert.equal(tokenProblem(real, d), null);
  assert.match(tokenProblem({ ...real, wasm: "other" }, d)!, /token contract/);
  assert.match(tokenProblem({ ...real, underlying: undefined }, d)!, /tUSDC/);
  assert.match(tokenProblem({ ...real, verifier: "x" }, d)!, /proof checker/);
  // The right addresses under the wrong names.
  assert.match(tokenProblem({ ...real, verifier: "a", auditor: "v" }, d)!, /proof checker/);
});
