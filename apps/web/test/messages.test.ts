/** When to ask the server again, and who is told what about a claim that isn't paid. No network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError, api } from "../src/lib/api.ts";
import { claimPayProblem } from "../src/lib/pay-problem.ts";
import { loadErrorKind } from "../src/lib/session-rules.ts";
import { humanError } from "../src/components/ui.tsx";

test("no answer, and a connection that drops halfway, both count as the server being away", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("Failed to fetch");
  });
  assert.equal(loadErrorKind(await api("/api/me").catch((e: unknown) => e)), "unreachable");
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) })));
  assert.equal(loadErrorKind(await api("/api/me").catch((e: unknown) => e)), "unreachable");
});

test("a busy network is named as such, and our own limit keeps its own words", () => {
  const busy = "The Stellar test network is busy. Try again in a moment.";
  assert.equal(humanError(new Error("simulate balance failed: preflight queue full; retry later")), busy);
  assert.equal(humanError(new Error("Request failed with status code 429")), busy);
  const ours = "Too many requests, try again in 5 minutes.";
  assert.equal(humanError(new ApiError(ours, 429)), ours);
});

test("too little set aside is said in words, however the server put it, and never with the amount", () => {
  for (const tail of ["doesn't cover this payment", "has 87.50 left", "is too small for this payment"])
    assert.equal(humanError(`the expense operator's allowance ${tail}; grant a larger allowance on the Treasury page`), "Not enough money is set aside for automatic payments. The owner can set more aside on Treasury.");
});

test("only the owner is sent to Treasury or told how much is left", () => {
  const old = "the expense operator's allowance has 87.50 left; grant a larger allowance on the Treasury page";
  assert.match(claimPayProblem(old, { role: "owner", mine: true })!, /87\.50.*Set more aside on Treasury/);
  const manager = claimPayProblem(old, { role: "manager", mine: false })!;
  assert.match(manager, /The owner can set money aside/);
  assert.doesNotMatch(manager, /87|Treasury/);
  for (const role of ["manager", "employee"] as const)
    assert.equal(claimPayProblem(old, { role, mine: true }), "Waiting for your company to set money aside. It's paid by itself after that.");
});

test("a company still being set up, and a failure that isn't about money set aside", () => {
  const failed = "expense operator not ready (failed: friendbot)";
  assert.match(claimPayProblem(failed, { role: "owner", mine: false })!, /didn't finish/);
  assert.match(claimPayProblem(failed, { role: "employee", mine: true })!, /still being set up/);
  assert.match(claimPayProblem("expense operator not ready (pending)", { role: "owner", mine: false })!, /still being set up/);
  assert.equal(claimPayProblem("The network was too busy.", { role: "owner", mine: false }), null);
});

test("nobody is told that a claim is paid by itself when only a person can pay it", () => {
  const reasons = ["operator has no allowance", "operator's allowance has expired", "operator's allowance is too small for this payment", "operator not ready (failed: friendbot)", "operator not ready (pending)"];
  for (const role of ["owner", "manager", "employee"] as const)
    for (const mine of [true, false])
      for (const why of reasons) {
        const said = (byHand: boolean) => claimPayProblem(`the expense ${why}`, { role, mine, byHand })!;
        assert.match(said(false), /paid by itself/);
        assert.doesNotMatch(said(true), /by itself/);
        assert.match(said(true), role === "owner" ? /then pay (it|this) on Expenses\.$|You can pay this after that\.$/ : /The owner can pay (it|this) after that\.$|Then you can pay it here\.$/);
      }
});

test("a payment that failed for another reason: whoever can pay it reads why, the claimant only that it failed", () => {
  const mine = claimPayProblem("fetch failed", { role: "employee", mine: true })!;
  assert.match(mine, /didn't go through\. The owner can pay it again/);
  assert.equal(claimPayProblem("fetch failed", { role: "manager", mine: true }), mine);
  assert.equal(claimPayProblem("fetch failed", { role: "manager", mine: false }), null);
  assert.equal(claimPayProblem("fetch failed", { role: "owner", mine: true }), null);
});
