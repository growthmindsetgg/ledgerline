/** Payment history older than the RPC keeps: decoding, paging, and rebuilding a balance that missed something. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { MemoryStore, StateDivergedError, freshState } from "stellar-confidential-token-sdk";
import { EventArchive, archiveOverHttp, type ArchivePage, type ArchivedEvent } from "./archive.ts";
import { TESTNET } from "./network.ts";
import { ConfidentialWallet } from "./wallet.ts";

const TOKEN = "CB7TCRBTTT4M3BFH4PQB6CEKB7SS6MU37UXCF2KQQLT3SFXIHJDEYKNP";
const me = Keypair.random();

/** A `merge` event as the RPC returns it: topics [name, account], no data. */
const merge = (ledger: number, n = 1): ArchivedEvent => ({
  id: `${((BigInt(ledger) << 32n) | 4096n).toString().padStart(19, "0")}-${String(n).padStart(10, "0")}`,
  ledger,
  txHash: "ab".repeat(32),
  topic: [nativeToScVal("merge", { type: "symbol" }), new Address(me.publicKey()).toScVal()].map((v) => v.toXDR("base64")),
  value: xdr.ScVal.scvMap([]).toXDR("base64"),
});
const page = (p: Partial<ArchivePage>): ArchivePage => ({ events: [], next: null, fromLedger: 1, syncedLedger: 1000, ...p });

test("saved events come back decoded, in order, across pages", async () => {
  const asked: (string | undefined)[] = [];
  const archive = new EventArchive(async (token, q) => {
    assert.equal(token, TOKEN);
    asked.push(q.after);
    return q.after ? page({ events: [merge(30)] }) : page({ events: [merge(10), merge(20)], next: merge(20).id });
  });
  const { events } = await archive.fetchEvents({ contractId: TOKEN, startLedger: 5, endLedger: 100 });
  assert.deepEqual(asked, [undefined, merge(20).id]);
  assert.deepEqual(events.map((e) => [e.type, e.ledger]), [["merge", 10], ["merge", 20], ["merge", 30]]);
  assert.equal(archive.missingBefore, null);
});

test("an archive that hasn't caught up fails the read instead of leaving a hole", async () => {
  const archive = new EventArchive(async () => page({ syncedLedger: 99 }));
  await assert.rejects(archive.fetchEvents({ contractId: TOKEN, startLedger: 5, endLedger: 100 }), /hasn't caught up/);
});

test("history that starts late is returned, and says so", async () => {
  const archive = new EventArchive(async () => page({ fromLedger: 50, events: [merge(60)] }));
  assert.equal((await archive.fetchEvents({ contractId: TOKEN, startLedger: 5, endLedger: 100 })).events.length, 1);
  assert.equal(archive.missingBefore, 50);
});

test("over HTTP it asks for the ledgers it needs", async () => {
  const paths: string[] = [];
  const archive = archiveOverHttp(async (p) => (paths.push(p), page({})));
  await archive.fetchEvents({ contractId: TOKEN, startLedger: 5, endLedger: 100 });
  assert.deepEqual(paths, [`/api/chain/events/${TOKEN}?startLedger=5&endLedger=100`]);
});

function wallet(sync: (n: number) => Promise<unknown>, archive?: EventArchive) {
  const store = new MemoryStore();
  const w = new ConfidentialWallet({
    secret: me.secret(),
    workspace: { token: TOKEN, policy: TOKEN, auditorId: 1 },
    deployments: { verifier: TOKEN, auditorRegistry: TOKEN, underlying: { asset: `tUSDC:${me.publicKey()}` } } as never,
    provers: (() => assert.fail("no proof expected")) as never,
    fromLedger: 1,
    net: TESTNET,
    store,
    archive,
  });
  let n = 0;
  Object.assign(w.engine, { sync: () => sync(n++) });
  return { store, run: () => (w as unknown as { sync(): Promise<unknown> }).sync(), calls: () => n };
}
const stale = { ...freshState(me.publicKey()), spendable: { v: 700n, r: 3n }, syncedLedger: 40 };
const diverged = () => new StateDivergedError({ spendableOk: true, receivingOk: false } as never, stale);
const archive = new EventArchive(async () => page({}));

test("a stored balance that missed a payment is rebuilt from the start, once", async () => {
  const w = wallet(async (n) => {
    if (n === 0) throw diverged();
    assert.equal((await w.store.load(me.publicKey()))?.syncedLedger, 0, "started over");
    return { syncedLedger: 90 };
  }, archive);
  await w.store.save(stale);
  assert.deepEqual(await w.run(), { syncedLedger: 90 });
  assert.equal(w.calls(), 2);
});

test("if starting over doesn't help, the stored balance is put back and the error shown", async () => {
  const w = wallet(async () => { throw diverged(); }, archive);
  await w.store.save(stale);
  await assert.rejects(w.run(), StateDivergedError);
  assert.equal(w.calls(), 2);
  assert.equal((await w.store.load(me.publicKey()))?.spendable.v, 700n);
});

test("without an archive nothing is thrown away", async () => {
  const w = wallet(async () => { throw diverged(); });
  await w.store.save(stale);
  await assert.rejects(w.run(), StateDivergedError);
  assert.equal(w.calls(), 1);
});
