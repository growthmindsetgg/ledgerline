/** The auditor key: only the company's own key is stored, and a lost answer while the company is saved doesn't lose it. */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { generateAuditorKey } from "@ledgerline/core";
import { ApiError } from "../src/lib/api";
import { auditorKeyFile, auditorKeyText, findAuditorKey, readAuditorKey, restoreAuditorKey, saveCompany } from "../src/lib/auditor-key";
import { loadAuditorSecret } from "../src/lib/identity";

class FakeStorage {
  items = new Map<string, string>();
  getItem(k: string) { return this.items.get(k) ?? null; }
  setItem(k: string, v: string) { this.items.set(k, String(v)); }
  removeItem(k: string) { this.items.delete(k); }
}
let store: FakeStorage;
beforeEach(() => {
  store = new FakeStorage();
  Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true, writable: true });
});

const PK = "GOWNER";
const { secret, publicKey } = generateAuditorKey();
const hex = secret.toString(16);
const ws = { id: "ws_1", contracts: { token: "CTOKEN", policy: "CPOLICY", auditorId: 7 }, deployments: {} } as unknown as Parameters<typeof restoreAuditorKey>[1];
const registered = async () => publicKey;

test("the company's own key is accepted, however it was saved", async () => {
  const pasted = [hex, `  0x${hex.toUpperCase()}\n`, auditorKeyText(hex), auditorKeyFile("Northwind Studio", hex), `https://ledgerline.example/join/abc#k=${hex}`];
  for (const text of pasted) {
    store.items.clear();
    await restoreAuditorKey(PK, ws, text, registered);
    assert.equal(BigInt(`0x${loadAuditorSecret(PK, ws.id)}`), secret);
  }
});

test("a key that starts with zeros survives being copied and pasted", () => {
  const short = "ab".repeat(30);
  assert.equal(auditorKeyText(short).length, 64);
  assert.equal(BigInt(`0x${readAuditorKey(auditorKeyFile("A", short))}`), BigInt(`0x${short}`));
});

test("a wrong or damaged key is refused, not stored and not repeated in the error", async () => {
  const other = generateAuditorKey().secret.toString(16);
  const full = auditorKeyText(hex);
  const flipped = (full.endsWith("0") ? "1" : "0");
  const cases: [string, RegExp][] = [
    [other, /isn't the one for this company/],
    [full.slice(0, -1) + flipped, /isn't the one for this company/],
    [full.slice(0, -4), /isn't the one for this company/],
    ["0".repeat(64), /isn't the one for this company/],
    [`${full}ab`, /isn't an auditor key/],
    [`${full.slice(0, 20)}zz${full.slice(22)}`, /isn't an auditor key/],
    ["", /isn't an auditor key/],
  ];
  for (const [text, message] of cases) {
    await assert.rejects(restoreAuditorKey(PK, ws, text, registered), (e: Error) => message.test(e.message) && !(text && e.message.includes(text)));
    assert.equal(store.items.size, 0);
  }
});

test("a wrong key leaves the stored one alone", async () => {
  await restoreAuditorKey(PK, ws, hex, registered);
  await assert.rejects(restoreAuditorKey(PK, ws, generateAuditorKey().secret.toString(16), registered));
  assert.equal(BigInt(`0x${loadAuditorSecret(PK, ws.id)}`), secret);
});

test("when Stellar can't be asked, nothing is stored and the error says so", async () => {
  await assert.rejects(restoreAuditorKey(PK, ws, hex, async () => { throw new TypeError("Failed to fetch"); }), /Couldn't check the key with Stellar/);
  assert.equal(store.items.size, 0);
});

test("the key is there before the company is saved, stays after a lost answer and moves to the company id", async () => {
  let kept = 0;
  const lost = async (): Promise<{ id: string }> => {
    kept = [...store.items.values()].filter((v) => v === hex).length;
    throw new ApiError("The Ledgerline server didn't answer.", 502);
  };
  await assert.rejects(saveCompany(PK, "CTOKEN", hex, lost), /didn't answer/);
  assert.equal(kept, 1);
  assert.deepEqual([...store.items.values()], [hex]);
  assert.equal(loadAuditorSecret(PK, ws.id), null);

  assert.deepEqual(await saveCompany(PK, "CTOKEN", hex, async () => ({ id: ws.id })), { id: ws.id });
  assert.equal(loadAuditorSecret(PK, ws.id), hex);
  assert.equal(store.items.size, 1); // moved, not copied
});

test("a company whose answer never arrived still finds its key, for its owner only", async () => {
  await assert.rejects(saveCompany(PK, "CTOKEN", hex, async () => { throw new TypeError("Failed to fetch"); }));
  assert.equal(findAuditorKey("GOTHER", ws), null);
  assert.equal(findAuditorKey(PK, { id: "ws_2", contracts: { token: "COTHER" } }), null);
  assert.equal(findAuditorKey(PK, ws), hex);
  assert.equal(loadAuditorSecret(PK, ws.id), hex);
  assert.equal(store.items.size, 1);
});
