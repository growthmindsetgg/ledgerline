/** Saving company tokens' events (event-archive.ts) against a pretend RPC that pages and forgets like the public one. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { openDb, now } = await import("./db.ts");
const { encrypt } = await import("./crypto.ts");
const { buildApp } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
const { archiveTick, readArchive } = await import("./event-archive.ts");

const contract = () => StrKey.encodeContract(randomBytes(32));
type Row = { token: string; ledger: number };
const cursorAt = (ledger: number) => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000000`;

/** Keeps `oldest`..`latest`, returns at most `perPage` events and scans at most `span` ledgers a request. */
function fakeRpc(rows: Row[], state: { oldest: number; latest: number }, { perPage = 1000, span = 10_000 } = {}) {
  const requests: unknown[] = [];
  const all = rows.map((r, i) => ({
    id: `${((BigInt(r.ledger) << 32n) | 4096n).toString().padStart(19, "0")}-${String(i).padStart(10, "0")}`,
    ledger: r.ledger,
    txHash: "ab".repeat(32),
    contractId: r.token,
    topic: [nativeToScVal("merge", { type: "symbol" })],
    value: xdr.ScVal.scvVoid(),
  }));
  return {
    requests,
    getHealth: async () => ({ status: "healthy", latestLedger: state.latest, oldestLedger: state.oldest, ledgerRetentionWindow: 0 }),
    getEvents: async (q: { filters: { contractIds: string[] }[]; startLedger?: number; cursor?: string }) => {
      requests.push(q);
      assert.ok(q.filters.length <= 5 && q.filters.every((f) => f.contractIds.length <= 5), "within the RPC's filter limits");
      if (q.startLedger !== undefined) assert.ok(q.startLedger >= state.oldest, "asked for a ledger the RPC has dropped");
      const start = q.startLedger ?? Number(BigInt(q.cursor!.split("-")[0]!) >> 32n);
      const end = Math.min(start + span, state.latest);
      const want = new Set(q.filters.flatMap((f) => f.contractIds));
      const hits = all.filter((e) => want.has(e.contractId) && e.ledger >= start && e.ledger <= end && (!q.cursor || e.id > q.cursor) && e.ledger >= state.oldest);
      const events = hits.slice(0, perPage);
      return { events, latestLedger: state.latest, cursor: events.length === perPage ? events.at(-1)!.id : cursorAt(end) };
    },
  };
}
const run = (db: ReturnType<typeof openDb>, rpc: ReturnType<typeof fakeRpc>) => archiveTick(db, rpc as never);

function company(db: ReturnType<typeof openDb>, fromLedger: number): string {
  const token = contract();
  const id = `ws_${randomBytes(4).toString("hex")}`;
  const user = `usr_${id}`;
  db.prepare("INSERT INTO users (id, stellar_address, display_name, created_at) VALUES (?, ?, 'Olivia', ?)").run(user, Keypair.random().publicKey(), now());
  const k = encrypt("x");
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at)
     VALUES (?, 'Acme', ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
  ).run(id, user, token, contract(), fromLedger, k, k, k, now());
  return token;
}
const ledgers = (db: ReturnType<typeof openDb>, token: string) => readArchive(db, token, { startLedger: 0, endLedger: 1e9 })!.events.map((e) => e.ledger);

test("saves every event of every company token once, over many pages", async () => {
  const db = openDb(":memory:");
  const tokens = Array.from({ length: 27 }, () => company(db, 1000)); // more than one request can name
  const rows = [1000, 1001, 1001, 1001, 15_000, 29_000].flatMap((ledger) => [{ token: tokens[0]!, ledger }, { token: tokens[26]!, ledger }]);
  const net = { oldest: 500, latest: 30_000 };
  await run(db, fakeRpc([...rows, { token: contract(), ledger: 1500 }], net, { perPage: 2 }));
  for (const t of [tokens[0]!, tokens[26]!]) assert.deepEqual(ledgers(db, t), [1000, 1001, 1001, 1001, 15_000, 29_000]);
  assert.deepEqual(ledgers(db, tokens[1]!), []);
  const p = readArchive(db, tokens[0]!, { startLedger: 0, endLedger: 1e9 })!;
  assert.equal(p.fromLedger, 1000);
  assert.equal(p.syncedLedger, 29_999);
  const again = fakeRpc(rows, net);
  assert.equal(await run(db, again), 0);
  assert.equal(again.requests.length, 0, "nothing is due straight away");
});

test("events stay readable after the network drops them, and a gap is admitted", async () => {
  const db = openDb(":memory:");
  const token = company(db, 1000);
  const rows = [2000, 40_000, 200_000, 390_000].map((ledger) => ({ token, ledger }));
  await run(db, fakeRpc(rows.slice(0, 1), { oldest: 500, latest: 30_000 }));
  await run(db, fakeRpc(rows, { oldest: 25_000, latest: 60_000 }));
  assert.deepEqual(ledgers(db, token), [2000, 40_000]);
  assert.equal(readArchive(db, token, { startLedger: 0, endLedger: 1e9 })!.fromLedger, 1000, "unbroken so far");
  // Nothing ran for longer than the network remembers: ledger 200,000 is gone.
  await run(db, fakeRpc(rows, { oldest: 300_000, latest: 400_000 }));
  const p = readArchive(db, token, { startLedger: 0, endLedger: 1e9 })!;
  assert.deepEqual(p.events.map((e) => e.ledger), [2000, 40_000, 390_000]);
  assert.equal(p.fromLedger, 300_020);
});

test("a run cut off partway keeps its progress and never claims more than it saved", async () => {
  const db = openDb(":memory:");
  const token = company(db, 1000);
  const rows = [2000, 12_000, 25_000].map((ledger) => ({ token, ledger }));
  const net = { oldest: 500, latest: 30_000 };
  const rpc = fakeRpc(rows, net);
  let n = 0;
  const flaky = { ...rpc, getEvents: async (q: never) => { if (n++ === 1) throw new Error("rate limited"); return rpc.getEvents(q); } };
  await assert.rejects(archiveTick(db, flaky as never), /rate limited/);
  assert.equal(readArchive(db, token, { startLedger: 0, endLedger: 1e9 })!.syncedLedger, 10_999);
  await run(db, rpc);
  assert.deepEqual(ledgers(db, token), [2000, 12_000, 25_000]);
});

test("GET /api/chain/events pages through a company token and refuses anything else", async () => {
  const db = openDb(":memory:");
  const app = withWallets(buildApp(db));
  const token = company(db, 1000);
  await run(db, fakeRpc([2000, 2001, 2002].map((ledger) => ({ token, ledger })), { oldest: 500, latest: 30_000 }));
  const get = async (path: string) => {
    const res = await app.request(`/api/chain/events/${path}`);
    return { status: res.status, json: (await res.json()) as { events: { ledger: number; id: string }[]; next: string | null; error?: string } };
  };
  const r = await get(`${token}?startLedger=2001&endLedger=2002`);
  assert.equal(r.status, 200, r.json.error);
  assert.deepEqual(r.json.events.map((e) => e.ledger), [2001, 2002]);
  assert.deepEqual((await get(`${token}?startLedger=0&endLedger=9999&after=${r.json.events[0]!.id}`)).json.events.map((e) => e.ledger), [2002]);
  assert.equal((await get(`${contract()}?startLedger=0&endLedger=9`)).status, 404);
  assert.equal((await get(`${token}?startLedger=x&endLedger=9`)).status, 400);
  const first = readArchive(db, token, { startLedger: 0, endLedger: 9999 }, 2)!;
  assert.deepEqual(first.events.map((e) => e.ledger), [2000, 2001]);
  assert.equal(first.next, first.events[1]!.id);
});
