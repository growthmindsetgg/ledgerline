/** Waiting for the second signature: what the owner's page does with each answer. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { askSecondPerson, companyIn, confirmationParts, waitingNow, whoIs } from "../src/lib/co-sign.ts";
import { confirmation } from "../src/lib/confirm.ts";

const later = () => new Date(Date.now() + 60_000).toISOString();
/** A server that gives `answers` one after the other. */
function server(answers: unknown[], expiresAt = later()) {
  const calls: string[] = [];
  const call = async (path: string, opts?: { method?: string; body?: unknown }) => {
    calls.push(`${opts?.method ?? (opts?.body ? "POST" : "GET")} ${path}`);
    if (opts?.body) return { id: "r1", expiresAt, people: ["Ben"] };
    if (opts?.method) return {};
    const a = answers.length > 1 ? answers.shift() : answers[0];
    if (a instanceof Error) throw a;
    return a;
  };
  return { calls, call: call as never };
}
const open = { status: "open", address: null, signature: null };
const ask = { kind: "transaction", payload: "xdr" } as const;

test("the page waits, through a lost answer, until the second person has signed", async () => {
  const s = server([open, new Error("offline"), { status: "signed", address: "GBEN", signature: "c2ln" }]);
  const p = askSecondPerson("w1", ask, s.call, 1);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(waitingNow().map((w) => w.people), [["Ben"]]);
  assert.deepEqual(await p, { address: "GBEN", signature: "c2ln" });
  assert.equal(waitingNow().length, 0);
  assert.equal(s.calls[0], "POST /api/workspaces/w1/co-sign/requests");
});

test("no signature: the page says why and that nothing was sent", async () => {
  for (const [answer, words] of [["declined", /said no/], ["cancelled", /Cancelled/], ["expired", /in time/]] as const)
    await assert.rejects(askSecondPerson("w1", ask, server([{ ...open, status: answer }]).call, 1), (e: Error) => words.test(e.message) && /Nothing was sent/.test(e.message));
  await assert.rejects(askSecondPerson("w1", ask, server([open], new Date(Date.now() - 1).toISOString()).call, 1), /in time/);
  assert.equal(waitingNow().length, 0);
});

test("cancelling ends the request on the server too, at once", async () => {
  const s = server([open]);
  const p = askSecondPerson("w1", ask, s.call, 60_000);
  await new Promise((r) => setTimeout(r, 5));
  waitingNow()[0]!.cancel();
  await assert.rejects(p, /Cancelled/);
  assert.ok(s.calls.includes("POST /api/workspaces/w1/co-sign/requests/r1/stop"));
});

test("a confirmation is signed twice only when the server says the owner needs two", async () => {
  const second = async (m: string, s: string) => `${s}+${m}`;
  const sign = async () => "own";
  const base = { "x-confirm-nonce": "n", "x-confirm-signature": "own" };
  assert.deepEqual(await confirmation(428, { confirm: { nonce: "n", message: "m", cosign: true } }, sign, second), { ...base, "x-confirm-cosignature": "own+m" });
  assert.deepEqual(await confirmation(428, { confirm: { nonce: "n", message: "m" } }, sign, second), base);
});

test("the company comes from the address, the action and website from the text", () => {
  assert.equal(companyIn("/api/workspaces/abc-1/members?x=1"), "abc-1");
  assert.equal(companyIn("/api/me"), null);
  assert.deepEqual(confirmationParts("Confirm in Ledgerline\nwebsite: a.example\ncompany: X\naction: remove Ben\naccount: G"), { action: "remove Ben", website: "a.example" });
});

test("the company's own paying accounts are named to the second person, and a stranger never is", () => {
  const who = whoIs({ payrollOperator: "GPAY", expenseOperator: "GEXP" }, { GBEN: "Ben" });
  assert.match(who("GPAY")!, /pays payroll by itself/);
  assert.match(who("GEXP")!, /pays expenses by itself/);
  assert.equal(who("GBEN"), "Ben");
  assert.equal(who("GSTRANGER"), null);
  assert.equal(who("toString"), null);
});
