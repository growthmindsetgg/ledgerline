import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./paths.ts";
import { Address, xdr } from "@stellar/stellar-sdk";
import type { ChainClient } from "stellar-confidential-token-sdk";
import { SEALED_PAY_EARLIER_SHA256, SEALED_PAY_WASM_SHA256, newClaimId, opensTo, sealAmount, sealWith, verifySealedContract } from "./sealed.ts";

test("a sealed amount opens only to that amount and blinding", () => {
  const s = sealAmount(425_000_000n);
  assert.ok(opensTo(s.commitment, 425_000_000n, s.blinding));
  assert.ok(!opensTo(s.commitment, 425_000_001n, s.blinding));
  assert.ok(!opensTo(s.commitment, 425_000_000n, sealAmount(1n).blinding));
  assert.ok(!opensTo("00".repeat(64), 425_000_000n, s.blinding));
  assert.ok(!opensTo("not hex", 425_000_000n, s.blinding));
});

test("the same amount seals differently each time", () => {
  assert.notEqual(sealAmount(1n).commitment, sealAmount(1n).commitment);
});

test("a zero, oversized or malformed blinding factor is refused", () => {
  for (const bad of ["00".repeat(32), "ff".repeat(32), "abcd", ""]) assert.throws(() => sealWith(1n, bad));
});

test("a claim id starts with its payee's tag, as the contract checks it", () => {
  // The same address and tag as payee_tag_matches_the_app in contracts/sealed-pay/src/test.rs.
  const payee = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57";
  const [a, b] = [newClaimId(payee), newClaimId(payee)];
  for (const id of [a, b]) assert.match(id, /^58625b2dc0bca464a0bf16cb6292e923[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

test("a company keeps an earlier contract it already uses, but nobody starts on one", async () => {
  const [owner, token] = ["GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57", "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM"];
  const running = (code: string) => {
    const executable = xdr.ContractExecutable.contractExecutableWasm(Buffer.from(code, "hex"));
    const val = { contractData: () => ({ val: () => ({ instance: () => ({ executable: () => executable }) }) }) };
    const read = async (_: string, fn: string) => new Address(fn === "owner" ? owner : token).toScVal();
    return { server: { getContractData: async () => ({ val }) }, simulate: read } as unknown as ChainClient;
  };
  const check = (code: string, earlier: boolean, who = owner) => verifySealedContract(running(code), token, { owner: who, token, earlier });
  for (const earlier of [true, false]) await check(SEALED_PAY_WASM_SHA256, earlier);
  await assert.rejects(check(SEALED_PAY_WASM_SHA256, true, token), /another owner/);
  for (const old of SEALED_PAY_EARLIER_SHA256) {
    await check(old, true);
    await assert.rejects(check(old, false), /published/);
  }
  await assert.rejects(check("ab".repeat(32), true), /published/);
  assert.ok(!SEALED_PAY_EARLIER_SHA256.includes(SEALED_PAY_WASM_SHA256));
});

test("the committed wasm is the one owners verify on chain", () => {
  const wasm = readFileSync(join(REPO_ROOT, "contracts", "wasm", "sealed_pay.wasm"));
  assert.equal(createHash("sha256").update(wasm).digest("hex"), SEALED_PAY_WASM_SHA256);
});
