/** The first five minutes: a bad answer from the host reads as a sentence, a lost answer never makes a second pay run, and a run outlives its page. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SetupSteps, stepRunner, todo, type Step } from "../src/components/setup-steps";
import { ApiError } from "../src/lib/api";
import { kept } from "../src/lib/kept";
import { listIdentities } from "../src/lib/identity";
import { demoPerson, payslipFor, readAnswer, type PayRun } from "../src/lib/starting";

const res = (status: number, statusText = "") => ({ ok: status < 400, status, statusText });
const HTML = "<!doctype html><title>Bad gateway</title>";

test("an answer that isn't JSON is an error in words, with its status", () => {
  const cases: [ReturnType<typeof res>, string, RegExp][] = [
    [res(502, "Bad Gateway"), HTML, /^The Ledgerline server didn't answer\. Wait a moment and try again\.$/],
    [res(500), "", /^The Ledgerline server didn't answer/],
    [res(404, "Not Found"), HTML, /^404 Not Found$/],
    [res(200), HTML, /couldn't read/],
    [res(409), '{"error":"item is paid"}', /^item is paid$/],
  ];
  for (const [r, text, says] of cases) assert.throws(() => readAnswer(r, text), (e) => e instanceof ApiError && e.status === r.status && says.test(e.message), `${r.status} ${text}`);
});

test("a good answer comes through, an empty one as null", () => {
  assert.deepEqual(readAnswer(res(200), '{"id":"a"}'), { id: "a" });
  assert.equal(readAnswer(res(204), ""), null);
});

test("the pay run an earlier try made is found by the person's address", () => {
  const item = (id: string, recipient_address: string) => ({ id, recipient_address, amount: "2500000000" });
  const bonus: PayRun = { id: "b", kind: "bonus", items: [item("b1", "GANA")] };
  const others: PayRun = { id: "o", kind: "regular", items: [item("o1", "GOLIVIA")] };
  const regular: PayRun = { id: "r", kind: "regular", items: [item("r1", "GOLIVIA"), item("r2", "GANA")] };
  const old: PayRun = { ...regular, id: "old", kind: null };
  const found = (runId: string) => ({ runId, itemId: "r2", amount: "2500000000" });
  assert.deepEqual(payslipFor([bonus, others, regular], "GANA"), found("r"));
  assert.deepEqual(payslipFor([old], "GANA"), found("old"));
  assert.equal(payslipFor([bonus, others], "GANA"), null);
  assert.equal(payslipFor([], "GANA"), null);
});

test("steps kept outside a page go on after it stops looking", async () => {
  const run = kept<Step[]>(todo([{ label: "One" }, { label: "Two" }]));
  let seen = 0;
  const leave = run.watch(() => seen++);
  const step = stepRunner(run.set);
  assert.equal(await step(0, async () => "tx1", (r) => r), "tx1");
  assert.equal(seen, 2);
  leave();
  await assert.rejects(step(1, () => Promise.reject(new Error("no"))));
  assert.equal(seen, 2);
  assert.deepEqual(run.get().map((s) => [s.state, s.tx]), [["done", "tx1"], ["error", undefined]]);
});

test("a wallet's lost request ends with what the page around it can do", () => {
  const steps: Step[] = [{ label: "Sign", asks: true, state: "doing" }];
  const html = (walletAsks: boolean) => renderToStaticMarkup(h(SetupSteps, { phases: [{ label: "P", steps }], steps, walletAsks, gone: "Choose Try again." }));
  assert.match(html(true), /Can&#x27;t see the request\?.*Choose Try again\./);
  assert.doesNotMatch(html(false), /Choose Try again\./);
});

test("pressing again after a failed demo sign-in is the same person, under the name typed now", () => {
  const items = new Map<string, string>();
  const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) };
  for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(globalThis, name, { value: store, configurable: true, writable: true });
  const saved = () => listIdentities().map((i) => [i.publicKey, i.name]);

  const first = demoPerson(null, "Ana");
  assert.equal(demoPerson(first, "Ana"), first);
  assert.deepEqual(saved(), [[first, "Ana"]]);
  const key = JSON.stringify(listIdentities().map((i) => i.kind === "demo" && i.secret));
  assert.equal(demoPerson(first, "Ana Lima"), first);
  assert.deepEqual(saved(), [[first, "Ana Lima"]]);
  assert.equal(JSON.stringify(listIdentities().map((i) => i.kind === "demo" && i.secret)), key);

  // Removed from this device in between: a new person, not a sign-in for nobody.
  items.clear();
  const next = demoPerson(first, "Ana");
  assert.notEqual(next, first);
  assert.deepEqual(saved(), [[next, "Ana"]]);
});
