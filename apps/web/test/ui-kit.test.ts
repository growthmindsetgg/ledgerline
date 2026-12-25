import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InsufficientBalanceError } from "@ledgerline/core";
import { Notice, Sealed, Tabs, humanError, tabForKey, tabPanel, txHashIn } from "../src/components/ui";

const HASH = "ab".repeat(32);
const unconfirmed = new Error(`Withdraw: confirmation timed out (tx ${HASH})`);

test("the arrow keys go round the tabs, Home and End go to the ends", () => {
  assert.equal(tabForKey("ArrowRight", 0, 3), 1);
  assert.equal(tabForKey("ArrowRight", 2, 3), 0);
  assert.equal(tabForKey("ArrowLeft", 0, 3), 2);
  assert.equal(tabForKey("Home", 2, 3), 0);
  assert.equal(tabForKey("End", 0, 3), 2);
  assert.equal(tabForKey("Tab", 0, 3), null);
  assert.equal(tabForKey("Enter", 0, 3), null);
});

const tabs = (panel?: string) =>
  renderToStaticMarkup(h(Tabs, { value: "all", onChange: () => {}, label: "Claims", panel, items: [{ id: "review", label: "Needs review" }, { id: "all", label: "All" }] })).match(/<button[^>]*>/g)!;

test("only the selected tab is a stop for the Tab key", () => {
  const [review, all] = tabs();
  assert.match(review!, /aria-selected="false"/);
  assert.match(review!, /tabindex="-1"/i);
  assert.match(all!, /aria-selected="true"/);
  assert.match(all!, /tabindex="0"/i);
});

test("a tab names its panel only when the page says it has one", () => {
  assert.doesNotMatch(tabs().join(""), /aria-controls| id=/);
  const [review, all] = tabs("claims");
  // Only one panel is on the page at a time, so the other tab has nothing to point to.
  assert.doesNotMatch(review!, /aria-controls/);
  assert.match(all!, /aria-controls="claims"/);
  const panel = tabPanel("claims", "all");
  assert.equal(panel.id, "claims");
  assert.match(all!, new RegExp(` id="${panel["aria-labelledby"]}"`));
});

test("an unconfirmed transaction: the words need no link, and the link can be shown", () => {
  const text = humanError(unconfirmed);
  assert.match(text, /may still go through/);
  assert.doesNotMatch(text, /link/);
  assert.equal(txHashIn(unconfirmed), HASH);
  assert.match(renderToStaticMarkup(h(Notice, { tone: "error", tx: txHashIn(unconfirmed) }, text)), new RegExp(`href="[^"]*${HASH}"`));
  assert.doesNotMatch(renderToStaticMarkup(h(Notice, { tone: "error", tx: null }, text)), /<a /);
});

test("a short balance does not send an employee to Treasury, which they can't open", () => {
  const text = humanError(new InsufficientBalanceError(50_000_000n, 10_000_000n));
  assert.match(text, /Not enough in the private balance/);
  assert.doesNotMatch(text, /Treasury/);
});

test("the sealed amount says who can read it, the server included", () => {
  const html = renderToStaticMarkup(h(Sealed, {}));
  for (const who of ["the person paid", "the owner and managers", "the auditor", "the Ledgerline server"]) assert.ok(html.includes(who), who);
});

test("a sealed balance can say that fewer people can read it", () => {
  const html = renderToStaticMarkup(h(Sealed, { label: "reading…", title: "Private. Only you and your auditor can see this amount." }));
  assert.match(html, /title="Private\. Only you and your auditor can see this amount\."/);
  assert.doesNotMatch(html, /managers|server/);
});
