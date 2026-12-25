/** Signing in: what is tried again, what an error is called, which link and company open, and who a tab belongs to. */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../src/lib/api.ts";
import { companyToOpen, loadErrorKind, oneStop, sturdy, wantedPath, WalletSignError } from "../src/lib/session-rules.ts";

class FakeStorage {
  private items = new Map<string, string>();
  getItem(k: string) { return this.items.get(k) ?? null; }
  setItem(k: string, v: string) { this.items.set(k, String(v)); }
  removeItem(k: string) { this.items.delete(k); }
}
const put = (name: "localStorage" | "sessionStorage", store: FakeStorage) => Object.defineProperty(globalThis, name, { value: store, configurable: true, writable: true });
/** A tab: its own sessionStorage over the localStorage all tabs share. */
const openTab = () => new FakeStorage();
const inTab = (tab: FakeStorage) => put("sessionStorage", tab);
beforeEach(() => {
  put("localStorage", new FakeStorage());
  inTab(openTab());
});
const { activeKey, createIdentity, listIdentities, removeIdentity, saveToken, setActiveKey } = await import("../src/lib/identity.ts");

/** How often `sturdy` asks when every answer is this error. */
async function asks(e: Error): Promise<number> {
  let n = 0;
  await assert.rejects(sturdy(async () => { n++; throw e; }, [0, 0]), e);
  return n;
}

test("a wallet that declined is asked once; only a missing answer is tried again", async () => {
  assert.equal(await asks(new WalletSignError("You declined the request in Freighter.")), 1);
  assert.equal(await asks(new ApiError("session expired; sign in again", 401)), 1);
  assert.equal(await asks(new ApiError("The Ledgerline server didn't answer.", 502)), 3);
  assert.equal(await asks(new TypeError("Failed to fetch")), 3);
});

test("an error says whose side it was on", () => {
  assert.equal(loadErrorKind(new WalletSignError("You declined the request in Freighter.")), "wallet");
  assert.equal(loadErrorKind(new ApiError("signature does not match this account", 401)), "refused");
  assert.equal(loadErrorKind(new ApiError("server error", 500)), "unreachable");
  assert.equal(loadErrorKind(new TypeError("Failed to fetch")), "unreachable");
});

test("a message ends in exactly one full stop", () => {
  assert.equal(oneStop("Failed to fetch"), "Failed to fetch.");
  assert.equal(oneStop("You declined the request in Freighter. "), "You declined the request in Freighter.");
  assert.equal(oneStop("Is the wallet open?"), "Is the wallet open?");
});

test("only this app's own pages are opened after signing in", () => {
  const pages = ["/people", "/expenses"];
  assert.equal(wantedPath("/people?company=a&approve=b", pages), "/people?company=a&approve=b");
  assert.equal(wantedPath("/Expenses/?claim=abc", pages), "/Expenses/?claim=abc");
  for (const bad of [null, "", "/", "/nowhere", "//evil.example/people", "https://evil.example/people", "/\\evil.example", "/people/../x", "//people"]) assert.equal(wantedPath(bad, pages), null, String(bad));
});

test("the company they had open is opened again, and one they are no longer in is reported", () => {
  const two = [{ workspace_id: "a" }, { workspace_id: "b" }];
  assert.deepEqual(companyToOpen(two, "b"), { open: "b", closed: false });
  assert.deepEqual(companyToOpen(two, null), { open: "a", closed: false });
  assert.deepEqual(companyToOpen(two, "gone"), { open: "a", closed: true });
  assert.deepEqual(companyToOpen([], "gone"), { open: null, closed: true });
  assert.deepEqual(companyToOpen([], null), { open: null, closed: false });
});

/** Choose a person and sign them in, as the session does. */
const use = (pk: string) => {
  setActiveKey(pk);
  saveToken(pk, `token of ${pk}`);
};

test("each tab keeps its own person; a new tab opens as the last one used", () => {
  const [one, two] = [openTab(), openTab()];
  inTab(one);
  use("ANNA");
  inTab(two);
  use("BEN");
  inTab(one);
  assert.equal(activeKey(), "ANNA");
  inTab(openTab());
  assert.equal(activeKey(), "BEN");
});

test("a person written to localStorage before the page loads is the one a fresh tab opens as", () => {
  localStorage.setItem("ledgerline:active", "ANNA");
  assert.equal(activeKey(), "ANNA");
});

test("signing out holds for this tab and leaves another tab's person alone", () => {
  const [one, two] = [openTab(), openTab()];
  inTab(one);
  use("ANNA");
  inTab(two);
  use("BEN");
  inTab(one);
  saveToken("ANNA", null);
  setActiveKey(null);
  assert.equal(activeKey(), null);
  inTab(two);
  assert.equal(activeKey(), "BEN");
});

test("signing out in one tab isn't undone by reloading another tab with the same person", () => {
  const [one, two] = [openTab(), openTab()];
  for (const t of [one, two]) {
    inTab(t);
    use("ANNA");
  }
  saveToken("ANNA", null);
  setActiveKey(null);
  inTab(one);
  assert.equal(activeKey(), null);
});

test("a forgotten person is not opened again", () => {
  const { publicKey } = createIdentity("Anna");
  setActiveKey(publicKey);
  removeIdentity(publicKey);
  assert.equal(activeKey(), null);
  assert.deepEqual(listIdentities(), []);
});
