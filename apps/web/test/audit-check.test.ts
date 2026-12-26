import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Contract, rpc, xdr } from "@stellar/stellar-sdk";
import { AUDIT_GENESIS, canonicalJson, type AuditEventBody } from "@ledgerline/core";
import { checkedCsv, paidTwiceIn, recordsByTx, type BookRow } from "../src/lib/audit-books";
import { checkLog, checkWithStellar, mayStamp, readStamp, stampFrom, type LogEntry } from "../src/lib/audit-stamp";

const WS = "ws_1";
const body = (seq: number, action = "claim.approved", workspaceId = WS): AuditEventBody => ({ seq, workspaceId, actor: "Ana", action, subject: `s${seq}`, data: { note: "ok" }, at: "2026-12-01T00:00:00.000Z" });

/** Fingerprint these entries one after the other, the way the server does; newest first, as the API sends them. */
function logOf(bodies: AuditEventBody[]): LogEntry[] {
  let prev = AUDIT_GENESIS;
  return bodies
    .map((b) => ({ seq: b.seq, body: b, hash: (prev = createHash("sha256").update(prev + canonicalJson(b)).digest("hex")) }))
    .reverse();
}
const honest = logOf([1, 2, 3, 4, 5].map((n) => body(n)));
const stampOf = (log: LogEntry[], seq: number) => ({ seq, head: log.find((e) => e.seq === seq)!.hash });

test("says which entries the stamp covers, and how many are newer", async () => {
  assert.deepEqual(await checkLog(WS, honest, stampOf(honest, 3)), { state: "matches", seq: 3, after: 2 });
  assert.deepEqual(await checkLog(WS, honest, stampOf(honest, 5)), { state: "matches", seq: 5, after: 0 });
});

test("a log rewritten with fresh fingerprints agrees with itself, but not with its stamp", async () => {
  const rewritten = logOf([1, 2, 3, 4, 5].map((n) => body(n, n === 2 ? "claim.rejected" : undefined)));
  assert.deepEqual(await checkLog(WS, rewritten, null), { state: "no-stamp" });
  assert.deepEqual(await checkLog(WS, rewritten, stampOf(honest, 3)), { state: "stamp-differs", seq: 3 });
  // A change after the stamp isn't covered by it, and the answer doesn't claim that it is.
  const later = logOf([1, 2, 3, 4, 5].map((n) => body(n, n === 5 ? "claim.rejected" : undefined)));
  assert.deepEqual(await checkLog(WS, later, stampOf(honest, 3)), { state: "matches", seq: 3, after: 2 });
});

test("a new stamp is not offered for a log that failed the check or couldn't be compared", async () => {
  const offered = async (log: LogEntry[], stamp: Parameters<typeof checkLog>[2]) => mayStamp(await checkLog(WS, log, stamp));
  assert.equal(await offered(honest, stampOf(honest, 3)), true);
  assert.equal(await offered(honest, null), true);
  // Rewritten, with a newer entry that would carry the rewritten log into the next stamp.
  const rewritten = logOf([1, 2, 3, 4, 5, 6].map((n) => body(n, n === 2 ? "claim.rejected" : undefined)));
  assert.equal(await offered(rewritten, stampOf(honest, 5)), false);
  assert.equal(await offered(honest.filter((e) => e.seq <= 3), stampOf(honest, 5)), false);
  assert.equal(await offered(honest.filter((e) => e.seq !== 4), stampOf(honest, 3)), false);
  assert.equal(await offered(honest, "unreachable"), false);
});

test("a stamp the log speaks of but Stellar doesn't have is not the same as never stamped", async () => {
  const said = honest.map((e) => ({ ...e, anchoredTx: e.seq === 2 || e.seq === 4 ? `tx${e.seq}` : null }));
  assert.deepEqual(await checkLog(WS, said, null), { state: "stamp-gone", seq: 4 });
  assert.deepEqual(await checkLog(WS, said, stampOf(honest, 4)), { state: "matches", seq: 4, after: 1 });
  assert.deepEqual(await checkLog(WS, said, "unreachable"), { state: "unreachable" });
});

test("a log cut short no longer has the stamped entry", async () => {
  const short = honest.filter((e) => e.seq <= 3);
  assert.deepEqual(await checkLog(WS, short, stampOf(honest, 5)), { state: "stamped-missing", seq: 5 });
  assert.deepEqual(await checkLog(WS, [], stampOf(honest, 5)), { state: "stamped-missing", seq: 5 });
});

test("an entry changed, removed or renumbered in place is named, with or without a stamp", async () => {
  const edited = honest.map((e) => (e.seq === 2 ? { ...e, body: { ...e.body, action: "claim.rejected" } } : e));
  for (const stamp of [stampOf(honest, 5), null, "unreachable" as const]) {
    assert.deepEqual(await checkLog(WS, edited, stamp), { state: "changed", seq: 2 });
    assert.deepEqual(await checkLog(WS, honest.filter((e) => e.seq !== 4), stamp), { state: "missing", seq: 4 });
  }
  // The fingerprints fit, but the entry was written as number 9, or for another company.
  assert.deepEqual(await checkLog(WS, logOf([body(1), body(9)]).map((e, i) => ({ ...e, seq: 2 - i })), null), { state: "changed", seq: 2 });
  assert.deepEqual(await checkLog(WS, logOf([body(1, "claim.approved", "ws_2")]), null), { state: "changed", seq: 1 });
});

test("a stamp that can't be read is not a stamp that matches", async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const down = async () => Promise.reject(new Error("no answer"));
    assert.deepEqual(await checkWithStellar(WS, honest, down, async () => assert.fail("no need to load the log again")), { state: "unreachable" });
  } finally {
    console.error = quiet;
  }
});

test("a stamp newer than the log on screen loads the log again before anything is called missing", async () => {
  const onScreen = honest.filter((e) => e.seq <= 3);
  const read = async () => stampOf(honest, 5);
  assert.deepEqual(await checkWithStellar(WS, onScreen, read, async () => honest), { state: "matches", seq: 5, after: 0 });
  assert.deepEqual(await checkWithStellar(WS, onScreen, read, async () => onScreen), { state: "stamped-missing", seq: 5 });
});

test("the stamp is asked for by the hash of the company's id, and read as the contract sends it", async (t) => {
  const head = honest[0]!.hash;
  const field = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  const answer = xdr.ScVal.scvMap([
    field("head", xdr.ScVal.scvBytes(Buffer.from(head, "hex"))),
    field("ledger", xdr.ScVal.scvU32(7)),
    field("seq", xdr.ScVal.scvU64(new xdr.Uint64(5n))),
  ]);
  assert.equal(stampFrom(xdr.ScVal.scvVoid()), null);
  assert.deepEqual(stampFrom(answer), { seq: 5, head });

  const contract = "CCGFEDCZT2PXTXNG6CXV7KQOBAQ2DIFLNS5YVEIVW54NP4Z2TS3KHZYO";
  let asked: unknown[] = [];
  const call = Contract.prototype.call;
  t.mock.method(Contract.prototype, "call", function (this: Contract, method: string, ...args: xdr.ScVal[]) {
    asked = [this.contractId(), method, args.map((a) => a.bytes().toString("hex"))];
    return call.call(this, method, ...args);
  });
  t.mock.method(rpc.Server.prototype, "simulateTransaction", async () => ({ result: { retval: answer } }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.deepEqual(await readStamp(contract, WS), { seq: 5, head });
  assert.deepEqual(asked, [contract, "latest", [createHash("sha256").update(WS).digest("hex")]]);
});

const slip = (n: number, more: Partial<BookRow> = {}): BookRow => ({
  hash: `h${n}`, kind: "payroll", label: "December 2026", name: "Ana", amount: "100", date: "2026-12-01T00:00:00.000Z", address: "GANA", period: "2026-12", run_kind: "regular", ...more,
});

test("books: every payment by its transaction, and people paid twice for the same month", () => {
  const books = [slip(1), slip(2), slip(3, { run_kind: "bonus" }), slip(4, { period: "2026-11", label: "November 2026" }), slip(5, { kind: "expense", label: "Cafe", address: null, period: null, run_kind: null })];
  const records = recordsByTx(books);
  assert.equal(records.size, 5);
  assert.deepEqual(records.get("h1"), { what: "Payroll December 2026", name: "Ana", amount: "100" });
  assert.deepEqual(records.get("h5"), { what: "Expense Cafe", name: "Ana", amount: "100" });
  assert.deepEqual(paidTwiceIn(books), [{ name: "Ana", period: "December 2026", txs: ["h1", "h2"] }]);
});

test("the payment check saves as a spreadsheet with every decimal, and typed names can't run as formulas", () => {
  const csv = checkedCsv([
    { date: "2026-12-26", type: "Private payment", from: "GA", to: "GB", chain: 2_500_000_001n, record: { what: "Payroll December, part 1", name: "=Ana", amount: "2500000000" }, result: "Amount differs", tx: "ab" },
    { date: "", type: "Money added", from: "GA", to: "GA", chain: 10_000_000_000n, result: "Added or cashed out, public", tx: "cd" },
  ]);
  const [head, first, second, end] = csv.split("\n");
  assert.equal(head!.split(",").length, 10);
  assert.equal(first, `2026-12-26,Private payment,GA,GB,250.0000001,250.00,Amount differs,"Payroll December, part 1",'=Ana,ab`);
  assert.equal(second, `,Money added,GA,GA,1000.00,,"Added or cashed out, public",,,cd`);
  assert.equal(end, "");
});
