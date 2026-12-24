/** Contracts nobody pays to keep are archived, and then every payment is refused: they must be found and renewed one at a time. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Keypair, SorobanDataBuilder, Transaction, type rpc, type xdr } from "@stellar/stellar-sdk";
import { RENEW_TO_DAYS, balanceKey, codeKey, entryLives, instanceKey, investKeys, keepAlive, sharedKeys } from "./keepalive.ts";
import { loadDeployments } from "./paths.ts";
import hostedSip from "../../../deployments/sip-testnet.json" with { type: "json" };
import type { SipDeployment } from "./sip.ts";
import { secretSigner } from "./tx.ts";

const NOW = 6_000_000;
const DAY = 17_280;
const key = (n: number) => codeKey(n.toString(16).padStart(64, "0"));
const id = (k: xdr.LedgerKey) => k.toXDR("base64");

/** An RPC holding `until` (entry → expiry ledger); records every footprint it is sent. `refuse` rejects one entry. */
function network(until: Map<string, number | undefined>, refuse?: xdr.LedgerKey) {
  const sent: { op: string; keys: string[]; extendTo?: number }[] = [];
  const asked: number[] = [];
  const server = {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      asked.push(keys.length);
      return { latestLedger: NOW, entries: keys.filter((k) => until.has(id(k))).map((k) => ({ key: k, liveUntilLedgerSeq: until.get(id(k)) })) };
    },
    getAccount: async (a: string) => new Account(a, "1"),
    prepareTransaction: async (tx: Transaction) => tx,
    sendTransaction: async (tx: Transaction) => {
      const data = new SorobanDataBuilder(tx.toEnvelope().v1().tx().ext().sorobanData());
      const keys = [...data.getReadOnly(), ...data.getReadWrite()].map(id);
      if (refuse && keys.includes(id(refuse))) return { status: "ERROR", hash: "" };
      const op = tx.operations[0]! as { type: string; extendTo?: number };
      sent.push({ op: op.type, keys, extendTo: op.extendTo });
      return { status: "PENDING", hash: `h${sent.length}` };
    },
    getTransaction: async () => ({ status: "SUCCESS" }),
  } as unknown as rpc.Server;
  return { server, sent, asked };
}
const signer = secretSigner(Keypair.random().secret());

test("archived entries come first, then those about to expire; healthy ones and unknown ones are left alone", async () => {
  const [ok, soon, zero, past, unknown] = [1, 2, 3, 4, 5].map(key) as [xdr.LedgerKey, xdr.LedgerKey, xdr.LedgerKey, xdr.LedgerKey, xdr.LedgerKey];
  const n = network(new Map([[id(ok), NOW + 60 * DAY], [id(soon), NOW + 5 * DAY], [id(zero), 0], [id(past), NOW - 1]]));
  const lives = await entryLives(n.server, [ok, soon, zero, past, unknown]);
  assert.deepEqual(lives.map((l) => l.state), ["archived", "archived", "expiring", "ok"]);
  assert.equal(lives[2]!.daysLeft, 5);
});

test("each entry gets transactions of its own: restored if archived, then kept for months", async () => {
  const [archived, soon] = [key(1), key(2)];
  const n = network(new Map([[id(archived), 0], [id(soon), NOW + DAY]]));
  let turns = 0;
  const r = await keepAlive(signer, [archived, soon], { server: n.server, turn: (work) => (turns++, work()) });
  const extendTo = RENEW_TO_DAYS * DAY;
  assert.deepEqual(n.sent, [
    { op: "restoreFootprint", keys: [id(archived)], extendTo: undefined },
    { op: "extendFootprintTtl", keys: [id(archived)], extendTo },
    { op: "extendFootprintTtl", keys: [id(soon)], extendTo },
  ]);
  assert.deepEqual([r.restored.length, r.extended.length, r.left, turns], [1, 2, 0, 2]);
});

test("one entry the network refuses does not cost the others their turn", async () => {
  const n = network(new Map([[id(key(1)), 0], [id(key(2)), NOW + DAY]]), key(1));
  const r = await keepAlive(signer, [key(1), key(2)], { server: n.server });
  assert.deepEqual([r.errors.length, r.extended.length, r.left], [1, 1, 1]);
});

test("nothing is sent when nothing is due, or when the time is up", async () => {
  const fine = network(new Map([[id(key(1)), NOW + 60 * DAY]]));
  assert.equal((await keepAlive(signer, [key(1)], { server: fine.server })).left, 0);
  const late = network(new Map([[id(key(1)), 0]]));
  assert.equal((await keepAlive(signer, [key(1)], { server: late.server, budgetMs: -1 })).left, 1);
  assert.equal(fine.sent.length + late.sent.length, 0);
});

test("more entries than one request may ask for are asked in parts", async () => {
  const n = network(new Map());
  await entryLives(n.server, Array.from({ length: 450 }, (_, i) => key(i + 1)));
  assert.deepEqual(n.asked, [200, 200, 50]);
});

test("the live deployment's code and contracts are all covered, with a company's own added once", () => {
  const d = loadDeployments("hosted-testnet");
  const base = sharedKeys(d).length;
  assert.equal(base, Object.keys(d.wasmHashes).length + 5);
  assert.equal(sharedKeys(d, [d.verifier, "CB7TCR", d.factory]).length, base);
});

test("so is everything the Invest screen uses on the live site: plans, lending, feeds, exchange, assets, pools", () => {
  const sip = hostedSip as unknown as SipDeployment;
  const lend = sip.lend!.contractId;
  const keys = new Set(investKeys(sip).map(id));
  for (const c of [sip.sip, lend, sip.feeds.a.id, sip.feeds.b.id, sip.venue.router, ...sip.assets.map((a) => a.contractId), ...sip.pools.map((p) => p.pair)])
    assert.ok(keys.has(id(instanceKey(c))), c);
  assert.ok(keys.has(id(codeKey(sip.wasmHashes.lend!))));
  for (const h of [lend, sip.pools[0]!.pair]) assert.ok(keys.has(id(balanceKey(sip.underlying.contractId, h))));
  assert.ok(investKeys({ ...sip, lend: undefined }).length > 0, "a deployment without lending still works");
});
