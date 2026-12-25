/** What the app signs for its server: only the server's own two texts, and never the message that opens a private balance. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { signerRootMessage } from "@ledgerline/core";
import { assertOurs, confirmation } from "../src/lib/confirm.ts";

test("a server can't get the signature that opens a private balance", () => {
  const root = signerRootMessage("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM", "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
  assert.throws(() => assertOurs(root), /nothing was signed/);
  for (const text of ["", "Sign in to Ledgerline Pro\n", ` Confirm in Ledgerline\n`, `x\nConfirm in Ledgerline\n${root}`]) assert.throws(() => assertOurs(text), /nothing was signed/, text);
  for (const text of ["Sign in to Ledgerline\nwebsite: x", "Confirm in Ledgerline\nwebsite: x"]) assert.equal(assertOurs(text), text);
});

test("only a 428 that says what to sign is answered with a signature", async () => {
  const signed: string[] = [];
  const sign = async (m: string) => (signed.push(m), "sig");
  const ask = { confirm: { nonce: "n1", message: "Confirm in Ledgerline\n…" } };
  assert.deepEqual(await confirmation(428, ask, sign), { "x-confirm-nonce": "n1", "x-confirm-signature": "sig" });
  for (const [status, answer] of [[200, ask], [403, ask], [428, {}], [428, null], [428, { confirm: { nonce: 1, message: "m" } }]] as const) assert.equal(await confirmation(status, answer, sign), null);
  assert.equal(signed.length, 1);
  await assert.rejects(confirmation(428, ask, () => Promise.reject(new Error("declined"))), /declined/);
});
