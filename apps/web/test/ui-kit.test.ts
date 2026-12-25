import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InsufficientBalanceError } from "@ledgerline/core";
import { MemoryRouter } from "react-router-dom";
import {
  Address, AmountInput, BalanceFigure, Button, Card, CardLink, Field, Input, Notice, PageHeader, RowEnd, Sealed, Status, Tabs,
  changedKeys, humanError, tabForKey, tabPanel, txHashIn, useAction, withToast,
} from "../src/components/ui";
import { needsApproval, unconfirmedAuditor } from "../src/lib/members";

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

test("a busy button keeps the focus and says it is busy; a disabled one is really disabled", () => {
  const busy = renderToStaticMarkup(h(Button, { busy: true }, "Withdraw"));
  assert.match(busy, /aria-disabled="true"/);
  assert.doesNotMatch(busy, / disabled=/);
  assert.match(renderToStaticMarkup(h(Button, { disabled: true }, "Withdraw")), / disabled=""/);
});

test("a second press while the first is running sends nothing", async () => {
  let calls = 0;
  let finish = () => {};
  let run!: () => Promise<string | undefined>;
  const Probe = () => {
    run = useAction(() => {
      calls++;
      return new Promise<string>((ok) => (finish = () => ok("sent")));
    }).run;
    return null;
  };
  renderToStaticMarkup(h(Probe));
  const first = run();
  assert.equal(await run(), undefined);
  assert.equal(calls, 1);
  finish();
  assert.equal(await first, "sent");
  const again = run();
  finish();
  assert.equal(await again, "sent");
  assert.equal(calls, 2);
});

test("a field's label, hint and error belong to its input", () => {
  const html = renderToStaticMarkup(h(Field, { label: "Amount", hint: "In tUSDC", error: "Enter an amount", children: h(AmountInput, {}) }));
  const id = /<label[^>]* for="([^"]+)"/.exec(html)?.[1];
  assert.ok(id);
  const input = /<input[^>]*>/.exec(html)![0];
  assert.ok(input.includes(`id="${id}"`));
  assert.match(input, /aria-invalid="true"/);
  for (const d of /aria-describedby="([^"]+)"/.exec(input)![1]!.split(" ")) assert.ok(html.includes(`id="${d}"`), d);
});

test("a field with several inputs is a named group", () => {
  const html = renderToStaticMarkup(h(Field, { label: "Dates", children: h("div", null, h(Input, { "aria-label": "From" }), h(Input, { "aria-label": "To" })) }));
  const by = /role="group"[^>]*aria-labelledby="([^"]+)"|aria-labelledby="([^"]+)"[^>]*role="group"/.exec(html);
  assert.ok(by);
  assert.ok(html.includes(`id="${by[1] ?? by[2]}"`));
});

test("a card is flat unless it is the raised one, and the light starts again each time", () => {
  assert.match(renderToStaticMarkup(h(Card, null, "x")), /class="pane /);
  const raised = (shine: number) => renderToStaticMarkup(h(Card, { raised: true, shine }, "x"));
  assert.match(raised(0), /class="surface /);
  assert.doesNotMatch(raised(0), /data-shine/);
  assert.match(raised(1), /data-shine="a"/);
  assert.match(raised(2), /data-shine="b"/);
  assert.match(raised(3), /data-shine="a"/);
});

test("a settled status is plain words, one that needs something is a pill", () => {
  assert.doesNotMatch(renderToStaticMarkup(h(Status, { status: "paid" })), /pill-dot/);
  assert.match(renderToStaticMarkup(h(Status, { status: "failed" })), /pill-dot/);
});

test("an address is read out whole and shown in groups of four", () => {
  const a = "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW";
  const html = renderToStaticMarkup(h(Address, { value: a }));
  assert.ok(html.includes(`<span class="sr-only">${a}</span>`));
  assert.ok(html.includes("<span>GABC</span><span>DEFG</span>"));
});

test("a balance is read out as one figure, and a sealed one says why", () => {
  assert.match(renderToStaticMarkup(h(BalanceFigure, { units: 12_345_600_000n })), /<span class="sr-only">1,234\.56 tUSDC<\/span>/);
  const sealed = renderToStaticMarkup(h(BalanceFigure, { units: null, state: "Sealed: decrypting" }));
  assert.match(sealed, /<span class="sr-only">Sealed: decrypting<\/span>/);
  assert.match(sealed, /text-seal/);
});

test("the main button of a page comes last", () => {
  const html = renderToStaticMarkup(h(PageHeader, { title: "Treasury", actions: h("button", null, "Withdraw"), primary: h("button", null, "Add funds") }));
  assert.ok(html.indexOf("Withdraw") < html.indexOf("Add funds"));
});

test("a row ends in one slot, and its buttons carry the row's name", () => {
  const more = renderToStaticMarkup(h(RowEnd, { name: "Maya", menu: [{ label: "Offboard", onSelect: () => {} }], onToggle: () => {} }));
  assert.equal(more.match(/<button/g)!.length, 1);
  assert.match(more, /aria-label="[^"]*Maya[^"]*"/);
  assert.match(renderToStaticMarkup(h(RowEnd, { name: "Maya", open: true, controls: "row-1", onToggle: () => {} })), /aria-label="Details for Maya" aria-expanded="true" aria-controls="row-1"/);
  assert.doesNotMatch(renderToStaticMarkup(h(RowEnd, { name: "Maya" })), /<button/);
});

test("a card link is a real link", () => {
  assert.match(renderToStaticMarkup(h(MemoryRouter, null, h(CardLink, { to: "/treasury", children: "Open treasury" }))), /<a [^>]*href="\/treasury"/);
});

test("only new and changed rows are marked", () => {
  const before = new Map([["1", "pending"], ["2", "paid"], ["3", "paid"]]);
  assert.deepEqual([...changedKeys(before, new Map([["1", "approved"], ["2", "paid"], ["4", "pending"]]))], ["1", "4"]);
});

test("three messages at most, and an error is the last to go", () => {
  const t = (id: number, tone: string) => ({ id, tone });
  const ids = (xs: { id: number }[]) => xs.map((x) => x.id);
  assert.deepEqual(ids(withToast([t(1, "error"), t(2, "ok")], t(3, "ok"))), [1, 2, 3]);
  assert.deepEqual(ids(withToast([t(1, "error"), t(2, "ok"), t(3, "ok")], t(4, "ok"))), [1, 3, 4]);
  assert.deepEqual(ids(withToast([t(1, "error"), t(2, "error"), t(3, "error")], t(4, "ok"))), [2, 3, 4]);
});

test("a wallet waits for approval only when it is not the one that was approved", () => {
  const m = { status: "active", role: "employee", onchain_status: "pending", approved_address: null, stellar_address: "GA" };
  assert.equal(needsApproval(m), true);
  assert.equal(needsApproval({ ...m, approved_address: "GA" }), false);
  assert.equal(needsApproval({ ...m, role: "auditor" }), false);
  assert.equal(needsApproval({ ...m, onchain_status: "active" }), false);
  assert.equal(unconfirmedAuditor({ ...m, role: "auditor", awaiting_owner: 1 }), true);
  assert.equal(unconfirmedAuditor({ ...m, role: "auditor", awaiting_owner: 0 }), false);
});

test("a newer message about the same thing takes the older one's place, even an error", () => {
  const old = { id: 1, tone: "error", about: "claim-a" };
  const other = { id: 2, tone: "error", about: "claim-b" };
  assert.deepEqual(withToast([old, other], { id: 3, tone: "ok", about: "claim-a" }).map((t) => t.id), [2, 3]);
  assert.deepEqual(withToast([old, other], { id: 3, tone: "ok" } as typeof old).map((t) => t.id), [1, 2, 3]);
});
