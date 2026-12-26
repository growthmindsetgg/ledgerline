/**
 * Background jobs that must pick themselves up again and say what really happened: a log stamp whose answer was lost,
 * a stamp place taken by somebody else's key, a recurring-buy plan nobody opened in the app, and rounds that did
 * nothing or left payments failed. Nothing leaves this machine: the contracts and Horizon are stand-ins that follow
 * the rules of contracts/audit-anchor and contracts/sip.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Address, Keypair, StrKey, nativeToScVal, rpc, scValToNative, xdr, type Operation, type Transaction } from "@stellar/stellar-sdk";
import { NetworkClient, TxFailedError } from "@ledgerline/core";
import "./made-up-deployment.ts";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { openDb, now } = await import("./db.ts");
const { encrypt } = await import("./crypto.ts");
const { anchorStreamId, anchorTick, anchorWorkspace, appendAudit, verifyAudit } = await import("./audit.ts");
const { jobStatuses, recordJob } = await import("./jobs.ts");
const { rescheduleFromQuote, sipTick } = await import("./sip.ts");
const { loansTick } = await import("./loans.ts");
type DB = import("./db.ts").DB;

const app = JSON.parse(process.env.LEDGERLINE_DEPLOYMENT!) as { auditAnchor: string; underlying: { asset: string; contractId: string } };
const nowSecs = () => Math.floor(Date.now() / 1000);

// ----- the network --------------------------------------------------------------------------

/** The stamp contract: who may stamp each log, and its newest stamp. */
const streams = new Map<string, { writer: string; last: { seq: bigint; head: Buffer; ledger: number } | null }>();
interface Landed {
  what: string;
  hash: string;
  ledger: number;
  source_account: string;
  /** Horizon lists a transaction under every account it touches, not only the one that sent it. */
  touches: string;
}
const landed: Landed[] = [];
const net = {
  ledger: 5_000,
  /** The next call with this name lands, but its answer never comes back. */
  loseAnswerTo: null as string | null,
  horizonUp: true,
  sent: [] as string[],
  read: [] as string[],
};
const land = (what: string, from: string, touches = from) => {
  const t = { what, hash: randomBytes(32).toString("hex"), ledger: net.ledger, source_account: from, touches };
  landed.push(t);
  return t.hash;
};

NetworkClient.prototype.invoke = async function (_contract, method, args, signer) {
  net.sent.push(method);
  const refuse = (code: number) => new Error(`simulate ${method} failed: HostError: Error(Contract, #${code})`);
  const id = args[0]!.bytes().toString("hex");
  const s = streams.get(id);
  net.ledger++;
  if (method === "register") {
    if (s) throw refuse(1);
    streams.set(id, { writer: scValToNative(args[1]!) as string, last: null });
  } else {
    if (!s) throw refuse(2);
    if (s.writer !== signer.publicKey) throw new Error("only the stream's own key may stamp it");
    const seq = scValToNative(args[1]!) as bigint;
    if (s.last && seq <= s.last.seq) throw refuse(3);
    s.last = { seq, head: Buffer.from(args[2]!.bytes()), ledger: net.ledger };
  }
  land("payment", Keypair.random().publicKey(), signer.publicKey); // a stranger pays this account in the same ledger, ahead of us
  const hash = land(method, signer.publicKey);
  if (net.loseAnswerTo === method) {
    net.loseAnswerTo = null;
    throw new TxFailedError(`${method} confirmation timed out (tx ${hash})`, hash);
  }
  return { hash, status: "SUCCESS" };
};

globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const account = /^\/accounts\/(\w+)\/transactions$/.exec(url.pathname)?.[1];
  assert.ok(account, `nobody should ask for ${url}`);
  if (!net.horizonUp) return new Response("<html>Service Unavailable</html>", { status: 503 });
  // A transaction's place in Horizon's list: its ledger, then its turn in that ledger.
  const place = (t: Landed) => (BigInt(t.ledger) << 32n) + BigInt(landed.filter((x) => x.ledger === t.ledger).indexOf(t) + 1) * 4096n;
  const after = BigInt(url.searchParams.get("cursor") ?? 0);
  const records = landed.filter((t) => t.touches === account && place(t) > after).slice(0, Number(url.searchParams.get("limit") ?? 10));
  return Response.json({ _embedded: { records } });
}) as typeof fetch;

/** The recurring-buy contract: plans 1 to `count`, none of them due yet. */
const plans = { count: 0, unreadable: new Set<number>(), read: [] as number[], quoted: [] as number[] };
const ownerOf = (id: number) => `owner-of-${id}`;
const planAnswer = (id: number) =>
  nativeToScVal({
    id, owner: ownerOf(id), status: 0, last_period: null, skip_period: null, runs: 0, total_in: 0, total_out: 0, last_run_at: 0, created_at: 1,
    terms: { asset: "GOLD", amount: 1, period_secs: 604_800, start_at: 1, end_at: 2, max_slippage_bps: 100, max_price: null, step_up_bps: 0, max_amount: 1 },
  });
const notYet = () => nativeToScVal({ ok: false, reason: 4, period: 0, amount: 1, min_out: 0, price_low: 0, price_high: 0, next_run_at: nowSecs() + 86_400 });

const answer = (retval: xdr.ScVal) => ({ result: { auth: [], retval } });
const refused = (code: number) => ({ error: `HostError: Error(Contract, #${code})` });
rpc.Server.prototype.getLatestLedger = (async () => ({ sequence: net.ledger, closeTime: String(nowSecs()) })) as never;
/** The recurring buys' events the RPC still has, and the ledgers it was asked from. */
const buys = { events: [] as { ledger: number; txHash: string; topic: xdr.ScVal[]; value: xdr.ScVal }[], from: [] as number[] };
rpc.Server.prototype.getEvents = (async (q: { startLedger: number; endLedger: number }) => {
  buys.from.push(q.startLedger);
  return { events: buys.events.filter((e) => e.ledger >= q.startLedger && e.ledger < q.endLedger).map((e) => ({ ...e, ledgerClosedAt: "2026-12-20T09:00:00Z" })) };
}) as never;
rpc.Server.prototype.simulateTransaction = (async (tx: Transaction) => {
  const call = (tx.operations[0] as Operation.InvokeHostFunction).func.invokeContract();
  const method = call.functionName().toString();
  const args = call.args();
  net.read.push(method);
  if (Address.fromScAddress(call.contractAddress()).toString() === app.auditAnchor) {
    const s = streams.get(args[0]!.bytes().toString("hex"));
    if (method === "writer") return s ? answer(new Address(s.writer).toScVal()) : refused(2);
    const types = { seq: ["symbol", "u64"], head: ["symbol", "bytes"], ledger: ["symbol", "u32"] };
    return answer(s?.last ? nativeToScVal(s.last, { type: types }) : xdr.ScVal.scvVoid());
  }
  if (method === "plan_count") return answer(nativeToScVal(plans.count, { type: "u64" }));
  const id = Number(scValToNative(args[0]!));
  (method === "plan" ? plans.read : plans.quoted).push(id);
  if (method === "plan") return plans.unreadable.has(id) ? { error: "HostError: Error(Storage, ExceededLimit)" } : answer(planAnswer(id));
  return answer(notYet());
}) as never;

// ----- the log stamps -----------------------------------------------------------------------

/** A company whose log has one event that isn't stamped yet. */
function company(db: DB, id: string) {
  const key = Keypair.random();
  const k = encrypt(key.secret());
  db.prepare("INSERT OR IGNORE INTO users (id, stellar_address, display_name, created_at) VALUES ('olivia', ?, 'Olivia', ?)").run(Keypair.random().publicKey(), now());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, anchor_writer_secret_enc, created_at)
     VALUES (?, 'Acme', 'olivia', 'CTOKEN', 'CPOLICY', 1, 1, ?, ?, ?, ?, ?)`,
  ).run(id, k, k, k, k, now());
  appendAudit(db, id, "tester", "test.event", id);
  return { id, key: key.publicKey(), stream: anchorStreamId(id).toString("hex") };
}
const stampOf = (db: DB, ws: string) =>
  (db.prepare("SELECT anchored_tx FROM audit_events WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1").get(ws) as { anchored_tx: string | null }).anchored_tx;
/** The transaction that really was this key's last stamp. */
const lastStampBy = (key: string) => landed.filter((t) => t.what === "anchor" && t.source_account === key).at(-1)!.hash;
const anchorRound = (db: DB) => recordJob(db, "anchor", () => anchorTick(db), (r) => r.errors);
const job = (db: DB, name: string) => jobStatuses(db).find((j) => j.name === name)!;

test("stamps: when the answer to a company's registration is lost, the next round goes on from there", async () => {
  const db = openDb(":memory:");
  const c = company(db, "ws_lost_registration");
  net.sent = [];
  net.loseAnswerTo = "register";
  assert.deepEqual(await anchorTick(db), { anchored: 0, errors: 1 });
  assert.equal(streams.get(c.stream)!.writer, c.key, "it did land");

  assert.deepEqual(await anchorTick(db), { anchored: 1, errors: 0 });
  assert.equal(stampOf(db, c.id), lastStampBy(c.key));
  appendAudit(db, c.id, "tester", "test.event", c.id);
  assert.deepEqual(await anchorTick(db), { anchored: 1, errors: 0 });
  assert.deepEqual(net.sent, ["register", "anchor", "anchor"], "registered once");
});

test("stamps: when the answer to a stamp is lost, that stamp is recorded, with its own transaction", async () => {
  const db = openDb(":memory:");
  const c = company(db, "ws_lost_stamp");
  net.loseAnswerTo = "anchor";
  assert.deepEqual(await anchorTick(db), { anchored: 0, errors: 1 });
  // The same key pays people too, so its newest transaction is not the stamp.
  for (let i = 0; i < 12; i++) {
    net.ledger++;
    land("payment", c.key);
  }

  net.horizonUp = false;
  assert.deepEqual(await anchorTick(db), { anchored: 0, errors: 1 }, "nobody to ask which transaction it was: still a problem, not a made-up stamp");
  assert.equal(stampOf(db, c.id), null);
  net.horizonUp = true;
  assert.deepEqual(await anchorTick(db), { anchored: 1, errors: 0 });
  assert.equal(stampOf(db, c.id), lastStampBy(c.key));
  assert.deepEqual(await anchorTick(db), { anchored: 0, errors: 0 }, "nothing left to do");
});

test("stamps: the job and the Stamp button at the same moment both come back with the one stamp", async () => {
  const db = openDb(":memory:");
  const c = company(db, "ws_both");
  assert.deepEqual(await Promise.all([anchorWorkspace(db, c.id), anchorWorkspace(db, c.id)]), [lastStampBy(c.key), lastStampBy(c.key)]);
  assert.equal(landed.filter((t) => t.source_account === c.key).length, 2, "one registration, one stamp");
});

test("stamps: another stamp on chain, for the same row or a later one, is never taken for ours", async () => {
  const db = openDb(":memory:");
  const same = company(db, "ws_other_text");
  const later = company(db, "ws_later_row");
  streams.set(same.stream, { writer: same.key, last: { seq: 1n, head: randomBytes(32), ledger: 1 } });
  streams.set(later.stream, { writer: later.key, last: { seq: 2n, head: Buffer.from(verifyAudit(db, later.id).head, "hex"), ledger: 1 } });
  // This is what a rewritten log looks like: it has to stay a problem in every round.
  for (let round = 0; round < 3; round++) assert.deepEqual(await anchorTick(db), { anchored: 0, errors: 2 });
  assert.deepEqual([stampOf(db, same.id), stampOf(db, later.id)], [null, null]);
});

test("stamps: a log rewritten below its last stamp is not stamped again, although its own hashes add up", async () => {
  const db = openDb(":memory:");
  const c = company(db, "ws_rewritten");
  assert.deepEqual(await anchorTick(db), { anchored: 1, errors: 0 });
  // Somebody with the database replaces the stamped entry and works out its hash again.
  db.prepare("DELETE FROM audit_events WHERE workspace_id = ?").run(c.id);
  appendAudit(db, c.id, "tester", "test.other", c.id);
  appendAudit(db, c.id, "tester", "test.event", c.id);
  assert.equal(verifyAudit(db, c.id).ok, true);
  net.sent = [];
  await assert.rejects(anchorWorkspace(db, c.id), (e: Error & { status?: number }) => e.status === 409 && /no longer matches its last stamp/.test(e.message));
  assert.deepEqual(net.sent, []);
  assert.equal(stampOf(db, c.id), null);
});

test("stamps: a log whose place another key took is tried once, then named on Testing tools while everything else goes on", async () => {
  const db = openDb(":memory:");
  const fine = company(db, "ws_fine");
  const taken = company(db, "ws_taken");
  const takeover = (stream: string) => streams.set(stream, { writer: Keypair.random().publicKey(), last: null });
  takeover(taken.stream);
  assert.deepEqual(await anchorRound(db), { anchored: 1, errors: 1 });
  assert.equal(job(db, "anchor").problems, 1);

  Object.assign(net, { sent: [], read: [] });
  appendAudit(db, fine.id, "tester", "test.event", fine.id);
  appendAudit(db, taken.id, "tester", "test.event", taken.id);
  assert.deepEqual(await anchorRound(db), { anchored: 1, errors: 0 });
  assert.deepEqual([net.sent, net.read], [["anchor"], ["latest"]], "only the other company's stamp: nothing is asked or sent for the taken one");
  assert.deepEqual([job(db, "anchor").ok, job(db, "anchor").note], [true, "1 log can't be stamped: another key holds its place"]);

  // Its log goes on as before, and the Stamp button says what is wrong.
  assert.deepEqual([verifyAudit(db, taken.id).ok, stampOf(db, taken.id)], [true, null]);
  await assert.rejects(anchorWorkspace(db, taken.id), (e: Error & { status?: number }) => e.status === 409 && /can't be stamped.*another key/.test(e.message));

  takeover(company(db, "ws_taken_too").stream);
  await anchorRound(db);
  assert.equal(job(db, "anchor").note, null, "a new problem isn't covered up by the old one");
  assert.equal(job(db, "anchor").problems, 1);
  await anchorRound(db);
  assert.equal(job(db, "anchor").note, "2 logs can't be stamped: another key holds their place");
});

// ----- recurring buys -----------------------------------------------------------------------

const keeper = Keypair.random();
const feedA = Keypair.random();
const feedB = Keypair.random();
const liquidity = Keypair.random();
const contract = () => StrKey.encodeContract(randomBytes(32));
const sip = {
  appDeployment: "made-up",
  sip: contract(),
  keeper: keeper.publicKey(),
  liquidityProvider: liquidity.publicKey(),
  feeds: { a: { id: contract(), updater: feedA.publicKey() }, b: { id: contract(), updater: feedB.publicKey() } },
  underlying: app.underlying,
  assets: [],
  pools: [],
  venue: {},
};
const SECRETS = {
  LEDGERLINE_SIP_KEEPER_SECRET: keeper.secret(),
  LEDGERLINE_SIP_FEED_A_SECRET: feedA.secret(),
  LEDGERLINE_SIP_FEED_B_SECRET: feedB.secret(),
  LEDGERLINE_SIP_LIQUIDITY_SECRET: liquidity.secret(),
};
/** What the site is set up with: which recurring-buy deployment, and whether it has the keys. */
function setUp(deployment: object | null, withKeys: boolean) {
  for (const [name, secret] of Object.entries(SECRETS)) {
    if (withKeys) process.env[name] = secret;
    else delete process.env[name];
  }
  if (deployment) process.env.LEDGERLINE_SIP_DEPLOYMENT = JSON.stringify(deployment);
  else delete process.env.LEDGERLINE_SIP_DEPLOYMENT;
}
const sipRound = (db: DB) => sipTick(db, app.underlying.contractId);
const known = (db: DB) => (db.prepare("SELECT plan_id FROM sip_plans WHERE sip = ? ORDER BY plan_id").all(sip.sip) as { plan_id: number }[]).map((r) => r.plan_id);
/** What the Invest page does when somebody opens it: it notes their own plans and nobody else's. */
const opensInvest = (db: DB, id: number, nextRunAt = nowSecs() + 86_400) =>
  rescheduleFromQuote(db, sip.sip, id, ownerOf(id), "active", { ok: false, reason: 4, nextRunAt } as never);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

test("recurring buys: a plan is found although a later one was noted first by the Invest page", async () => {
  setUp(sip, true);
  Object.assign(plans, { count: 8, read: [], quoted: [] });
  const db = openDb(":memory:");
  const soon = nowSecs() + 50_000;
  for (const id of [1, 2, 3, 4, 5, 6, 8]) opensInvest(db, id, soon);

  const r = await sipRound(db);
  assert.deepEqual([r.skipped, r.errors], [undefined, []]);
  assert.deepEqual(known(db), upTo(8));
  assert.deepEqual([plans.read, plans.quoted], [[7], [7]], "found, looked at in the same round, and the others left alone");
  const dates = db.prepare("SELECT DISTINCT next_run_at AS at FROM sip_plans WHERE plan_id != 7").all() as { at: number }[];
  assert.deepEqual(dates.map((d) => d.at), [soon], "the dates the others wait for did not move");
  await sipRound(db);
  assert.deepEqual(plans.read, [7], "and never read again");
});

test("recurring buys: on a new database the first person to open Invest hides nobody's older plan", async () => {
  setUp(sip, true);
  Object.assign(plans, { count: 120, read: [], quoted: [] });
  const db = openDb(":memory:");
  opensInvest(db, 120);
  await sipRound(db);
  assert.ok(plans.read.length <= 50, "a few at a time, so a round never takes too long");
  for (let round = 0; round < 3; round++) await sipRound(db);
  assert.deepEqual(known(db), upTo(120));
  assert.equal(plans.read.length, 119, "each read once");
});

test("recurring buys: an old plan that can't be read now holds up no new one, and is found later", async () => {
  setUp(sip, true);
  Object.assign(plans, { count: 5, unreadable: new Set([2]), read: [], quoted: [] });
  const db = openDb(":memory:");
  const r = await sipRound(db);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]!, /^sync: /);
  plans.count = 6;
  await sipRound(db);
  assert.ok(known(db).includes(6), "the new plan");
  plans.unreadable.clear();
  await sipRound(db);
  assert.deepEqual(known(db), upTo(6));
});

test("recurring buys: a buy made by another runner is in the history, and later rounds go on from there", async () => {
  setUp(sip, true);
  Object.assign(plans, { count: 1, read: [], quoted: [] });
  const db = openDb(":memory:");
  opensInvest(db, 1, nowSecs() + 50_000);
  const owner = Keypair.random().publicKey();
  const value = nativeToScVal({ id: 1n, period: 3n, amount_in: 20_000_000n, amount_out: 5n }, { type: { id: ["symbol", "u64"], period: ["symbol", "u64"], amount_in: ["symbol", "i128"], amount_out: ["symbol", "i128"] } } as never);
  buys.events = [{ ledger: Math.max(1, net.ledger - 10), txHash: "a".repeat(64), topic: [xdr.ScVal.scvSymbol("sip_bought"), Address.fromString(owner).toScVal()], value }];
  buys.from = [];
  try {
    assert.deepEqual((await sipRound(db)).errors, []);
    const rows = db.prepare("SELECT owner, plan_id, period, amount_in FROM sip_runs").all() as { owner: string; plan_id: number }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.owner, owner);
    const first = buys.from[0]!;
    await sipRound(db);
    assert.ok(buys.from.at(-1)! >= Math.max(first, net.ledger - 5), "not from the start again");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sip_runs").get() as { n: number }).n, 1);
  } finally {
    buys.events = [];
  }
});

// ----- what Testing tools says --------------------------------------------------------------

const LONG_AGO = "2026-12-01T09:00:00.000Z";
const setLastOk = (db: DB) => db.prepare("UPDATE job_runs SET last_ok_at = ?").run(LONG_AGO);

test("Testing tools: a round that did nothing says why, and is not the last OK one", async () => {
  Object.assign(plans, { count: 0, read: [], quoted: [] });
  const db = openDb(":memory:");
  const round = async () => {
    await recordJob(db, "sip", () => sipRound(db), (r) => r.errors.length);
    await recordJob(db, "loans", () => loansTick(db, app.underlying.contractId), (r) => r.errors.length);
    return (["sip", "loans"] as const).map((name) => [job(db, name).ok, job(db, name).problems, job(db, name).note, job(db, name).lastOkAt === LONG_AGO]);
  };
  const lend = { ...sip, lend: { lend: contract(), payer: "nobody" } };
  await recordJob(db, "sip", async () => {});
  await recordJob(db, "loans", async () => {});
  setLastOk(db);

  setUp(lend, false);
  const noKeys = [true, 0, "Skipped: its keys are missing", true];
  assert.deepEqual(await round(), [noKeys, noKeys]);
  setUp(null, true);
  const notSetUp = [true, 0, "Skipped: it isn't set up on this site", true];
  assert.deepEqual(await round(), [notSetUp, notSetUp]);

  // The recurring buys work again; there is still no lending pool.
  setUp(sip, true);
  assert.deepEqual(await round(), [[true, 0, null, false], notSetUp]);
});

test("Testing tools: failed salary payments stay on the payroll job until they are paid", async () => {
  const db = openDb(":memory:");
  db.exec("PRAGMA foreign_keys = OFF"); // payslips of people who aren't in this small database
  const run = (id: string, method: string) =>
    db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, method, created_by, created_at) VALUES (?, 'ws', 'December', 'partial', ?, 'olivia', ?)").run(id, method, now());
  const payslip = (id: string, runId: string, status: string, hoursAgo = 0) =>
    db
      .prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, status, paying_since) VALUES (?, ?, ?, 'G', 'x', ?, ?)")
      .run(id, runId, id, status, new Date(Date.now() - hoursAgo * 3_600_000).toISOString());
  const paid = (id: string) => db.prepare("UPDATE payroll_items SET status = 'paid' WHERE id = ?").run(id);
  const round = async () => {
    await recordJob(db, "payroll", async () => {});
    const j = job(db, "payroll");
    return [j.ok, j.problems, j.note, j.lastOkAt === LONG_AGO];
  };
  run("by-server", "operator");
  payslip("paid", "by-server", "paid");
  payslip("waiting", "by-server", "pending");
  payslip("last-week", "by-server", "failed", 24 * 7); // given up on: it doesn't stay for ever
  assert.deepEqual(await round(), [true, 0, null, false]);

  setLastOk(db);
  payslip("ana", "by-server", "failed");
  payslip("ben", "by-server", "failed", 20);
  const two = [true, 2, "2 payments failed in the last day", true];
  assert.deepEqual(await round(), two);
  assert.deepEqual(await round(), two, "a minute later it still says so");
  // The owner pays Ana from the treasury, which marks the whole run as signed by the owner. Ben is still not paid.
  db.prepare("UPDATE payroll_runs SET method = 'owner_signed' WHERE id = 'by-server'").run();
  paid("ana");
  assert.deepEqual(await round(), [true, 1, "1 payment failed in the last day", true]);
  paid("ben");
  assert.deepEqual(await round(), [true, 0, null, false]);

  // Counting them must never be what stops people from being paid.
  const broken = { prepare() { throw new Error("database is locked"); } } as unknown as DB;
  assert.equal(await recordJob(broken, "payroll", async () => "everyone paid"), "everyone paid");
});
