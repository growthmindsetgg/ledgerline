import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./paths.ts";
import { SEALED_PAY_WASM_SHA256, opensTo, sealAmount, sealWith } from "./sealed.ts";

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

test("the committed wasm is the one owners verify on chain", () => {
  const wasm = readFileSync(join(REPO_ROOT, "contracts", "wasm", "sealed_pay.wasm"));
  assert.equal(createHash("sha256").update(wasm).digest("hex"), SEALED_PAY_WASM_SHA256);
});
