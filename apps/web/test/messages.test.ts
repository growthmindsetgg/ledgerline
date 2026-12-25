/** When to ask the server again, and who is told what about a claim that isn't paid. No network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError, api, apiFile, serverAway } from "../src/lib/api.ts";
import { claimPayProblem } from "../src/lib/pay-problem.ts";
import { humanError } from "../src/components/ui.tsx";

test("only no answer and server errors count as the server being away", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("Failed to fetch");
  });
  assert.equal(serverAway(await api("/api/me").catch((e: unknown) => e)), true);
  assert.equal(serverAway(new ApiError("down", 502)), true);
  assert.equal(serverAway(new ApiError("not yours", 403)), false);
  assert.equal(serverAway(new ApiError("unreadable", 200)), false);
  assert.equal(serverAway(new Error("You declined the request in Freighter.")), false);
  assert.equal(serverAway(new TypeError("x is not a function")), false);
});

test("a connection that drops halfway through an answer counts as the server being away", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) })));
  assert.equal(serverAway(await api("/api/me").catch((e: unknown) => e)), true);
  assert.equal(serverAway(await apiFile("/api/receipt").catch((e: unknown) => e)), true);
});

test("a busy network is named as such, and our own limit keeps its own words", () => {
  const busy = "The Stellar test network is busy. Try again in a moment.";
  assert.equal(humanError(new Error("simulate balance failed: preflight queue full; retry later")), busy);
  assert.equal(humanError(new Error("Request failed with status code 429")), busy);
  const ours = "Too many requests, try again in 5 minutes.";
  assert.equal(humanError(new ApiError(ours, 429)), ours);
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

test("a payment that failed for another reason: whoever can pay it reads why, the claimant only that it failed", () => {
  const mine = claimPayProblem("fetch failed", { role: "employee", mine: true })!;
  assert.match(mine, /didn't go through\. The owner can pay it again/);
  assert.equal(claimPayProblem("fetch failed", { role: "manager", mine: true }), mine);
  assert.equal(claimPayProblem("fetch failed", { role: "manager", mine: false }), null);
  assert.equal(claimPayProblem("fetch failed", { role: "owner", mine: true }), null);
});

test("a payment that is tried again by itself, and one the owner made that failed", () => {
  for (const role of ["owner", "manager", "employee"] as const)
    assert.match(claimPayProblem("trying again (2): fetch failed", { role, mine: role === "employee" })!, /tried again by itself/);
  const failed = "the owner's payment didn't go through";
  assert.match(claimPayProblem(failed, { role: "owner", mine: false })!, /^Your payment didn't go through\. You can/);
  for (const role of ["manager", "employee"] as const) assert.match(claimPayProblem(failed, { role, mine: false })!, /^The owner's payment didn't go through\. They can/);
});
