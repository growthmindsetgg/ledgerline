/**
 * Who decides on a claim: asking a manager about one AI turned down, taking one back, and the amount above which only
 * the owner approves. Each is tried as a way to be paid without the person who should have looked. Claude and the chain
 * are stubs.
 */
import { randomBytes } from "node:crypto";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { SEALED_PAY_WASM_SHA256, type SealedClaim } from "@ledgerline/core";
import "./made-up-deployment.ts";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "on";
const { openDb, now } = await import("./db.ts");
const { encrypt } = await import("./crypto.ts");
const { buildApp } = await import("./app.ts");
const { withWallets, signedTexts } = await import("./test-wallets.ts");
const { sep53Digest } = await import("./auth.ts");
const { setExtractionClient } = await import("./extract.ts");
const { setSealedChain } = await import("./sealed-service.ts");
const { keepReceipt } = await import("./receipt-files.ts");
const { seedDefaultPolicies } = await import("./routes/workspaces.ts");
const db = openDb();
const app = withWallets(buildApp(db));
/** Somebody with a copied session and no wallet. */
const unsigned = buildApp(db);

const FINE = { verdict: "allowed", rule: null, reason: "A taxi." };
const PUB = { verdict: "personal", rule: null, reason: "Two beers at a pub." };
let says = FINE;
setExtractionClient({
  messages: {
    parse: async () => ({ model: "claude-opus-5-5", usage: { input_tokens: 700, output_tokens: 60 }, stop_reason: "end_turn", parsed_output: says }),
  },
} as unknown as Pick<Anthropic, "messages">);
const onChain = new Map<string, SealedClaim>();
setSealedChain({
  readClaim: async (_ws, _contract, id) => onChain.get(id) ?? null,
  pay: async () => { throw new Error("not in these tests"); },
  paidTx: async (_ws, _contract, _id, hint) => hint,
});

interface Person { id: string; token: string; address: string }
let people = 0;
async function send(who: Person | null, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  return app.request(`/api${path}`, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${++people % 250}`, ...(who ? { authorization: `Bearer ${who.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const call = async (...a: Parameters<typeof send>) => {
  const r = await send(...a);
  return { status: r.status, json: (await r.json()) as any };
};
async function person(name: string): Promise<Person> {
  const kp = Keypair.random();
  const ch = (await call(null, "/auth/challenge", { address: kp.publicKey() })).json;
  const v = (await call(null, "/auth/verify", { address: kp.publicKey(), signature: kp.sign(sep53Digest(ch.message)).toString("base64"), nonce: ch.nonce, displayName: name })).json;
  return { id: v.user.id, token: v.token, address: kp.publicKey() };
}
const contract = () => StrKey.encodeContract(randomBytes(32));
let c: { id: string; w: string; owner: Person; mina: Person; ana: Person; ben: Person };
beforeEach(async () => {
  const id = `ws_${randomBytes(6).toString("hex")}`;
  const [owner, mina, ana, ben] = [await person("Olivia"), await person("Mina"), await person("Ana"), await person("Ben")];
  const key = () => encrypt(Keypair.random().secret());
  db.prepare(
    "INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at) VALUES (?, 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, ?)",
  ).run(id, owner.id, contract(), contract(), key(), key(), key(), now());
  for (const [p, role, name] of [[owner, "owner", "Olivia"], [mina, "manager", "Mina"], [ana, "employee", "Ana"], [ben, "employee", "Ben"]] as const)
    db.prepare("INSERT INTO memberships (workspace_id, user_id, role, joined_name, onchain_status, created_at) VALUES (?, ?, ?, ?, 'registered', ?)").run(id, p.id, role, name, now());
  c = { id, w: `/workspaces/${id}`, owner, mina, ana, ben };
  const limits = { perClaimMax: "1000", monthlyMax: "9000", receiptRequiredOver: "1000", autoApproveUnder: "1000" };
  assert.equal((await call(owner, `${c.w}/spending-limits`, { categories: { travel: limits, meals: limits, other: limits }, newShopOver: "1000000" }, "PUT")).status, 200);
  says = FINE;
});
const today = () => now().slice(0, 10);
const claim = async (more: object = {}, who = c.ana) => (await call(who, `${c.w}/expenses`, { vendor: "Harbour Cabs", amount: "10", date: today(), category: "travel", description: "To a client", ...more })).json;
const act = (who: Person, id: string, what: string, body: object = {}) => call(who, `${c.w}/expenses/${id}/${what}`, body);
const seen = async (who: Person, id: string) => (await call(who, `${c.w}/expenses`)).json.find((e: { id: string }) => e.id === id);
const failed = (e: any) => e.checks.filter((k: any) => !k.pass && k.severity !== "note").map((k: any) => `${k.rule}:${k.severity}`);
const told = (who: Person) => (db.prepare("SELECT message FROM notifications WHERE user_id = ? AND workspace_id = ? ORDER BY rowid").all(who.id, c.id) as { message: string }[]).map((n) => n.message);
const logged = (id: string) => (db.prepare("SELECT body_json FROM audit_events WHERE workspace_id = ? ORDER BY seq").all(c.id) as { body_json: string }[]).map((r) => JSON.parse(r.body_json)).filter((b) => b.subject === id).map((b) => b.action);
const pub = async (more: object = {}) => { says = PUB; const r = await claim({ vendor: "The Crown", amount: "42", category: "meals", ...more }); says = FINE; return r; };
const upload = (who: Person, sha256: string) => {
  const id = `upl_${randomBytes(6).toString("hex")}`;
  db.prepare("INSERT INTO uploads (id, workspace_id, user_id, file_name, mime, sha256, extraction_json, created_at) VALUES (?, ?, ?, 'r.jpg', 'image/jpeg', ?, ?, ?)").run(
    id, c.id, who.id, sha256, JSON.stringify({ vendor: null, amount: null, date: null, category: "other", description: null, confidence: 0, source: "none", receiptFile: true, risk: {} }), now(),
  );
  return id;
};
const over = (ownerOver: string | null) => call(c.owner, `${c.w}/spending-limits`, { ownerOver }, "PUT");
async function sealedOn() {
  db.prepare("INSERT INTO sealed_accounts (workspace_id, contract, secret_enc, status, created_at, code) VALUES (?, ?, ?, 'ready', ?, ?)").run(c.id, contract(), encrypt("1"), now(), SEALED_PAY_WASM_SHA256);
}
/** The claimant signs: the claim is on chain and with the reviewers. */
async function file(id: string, who = c.ana) {
  const s = (await act(who, id, "seal", { blinding: "0".repeat(63) + "5" })).json;
  onChain.set(s.claimId, { payee: who.address, commitment: s.commitment, status: "requested" } as SealedClaim);
  assert.equal((await act(who, id, "filed", { tx: null })).status, 200);
  return s.claimId as string;
}

// ----- asking a manager -------------------------------------------------------------

test("a claim AI turned down goes to a manager once its sender asks, and only a person can have it paid", async () => {
  const r = await pub();
  assert.equal(r.status, "rejected");
  assert.match(r.summary, /If it was for work, ask a manager to look\.$/);
  assert.equal((await seen(c.ana, r.id)).can_ask, true);
  assert.deepEqual(told(c.mina), [], "nobody is bothered until they ask");
  assert.equal((await act(c.mina, r.id, "approve")).status, 409);

  assert.deepEqual((await act(c.ana, r.id, "ask", { note: "Dinner with the Acme buyers" })).json, { id: r.id, sealed: false, summary: "A manager will look at it" });
  const e = await seen(c.mina, r.id);
  assert.deepEqual([e.status, e.policy_decision, e.can_ask, e.amount], ["flagged", "needs_approval", false, "420000000"]);
  assert.deepEqual(failed(e), ["asked:soft", "company_policy:soft"]);
  assert.equal(e.checks[0].detail, 'Asked for a second look: "Dinner with the Acme buyers"');
  assert.doesNotMatch(e.decision_reason, /ask a manager to look/);
  assert.deepEqual(told(c.mina), ["Ana asked for a second look at a claim the AI rejected"]);
  assert.deepEqual(logged(r.id), ["expense.submitted", "expense.asked"]);

  assert.equal((await act(c.ana, r.id, "ask")).status, 200, "a lost answer can be asked for again");
  assert.equal(told(c.mina).length, 1);
  assert.equal((await act(c.ana, r.id, "approve")).status, 403, "never by the person who sent it");
  assert.equal((await act(c.mina, r.id, "approve")).status, 200);
  assert.equal((await seen(c.mina, r.id)).decided_by_name, "Mina");
});

test("what a manager turned down can't be asked about again, and nobody asks for somebody else", async () => {
  const r = await pub();
  assert.equal((await act(c.ben, r.id, "ask")).status, 404);
  assert.equal((await act(c.mina, r.id, "ask")).status, 404);
  assert.equal((await seen(c.mina, r.id)).can_ask, false);
  await act(c.ana, r.id, "ask");
  assert.equal((await act(c.mina, r.id, "reject", { reason: "A night out" })).status, 200);
  assert.equal((await act(c.ana, r.id, "ask")).status, 409);
  assert.equal((await seen(c.ana, r.id)).can_ask, false);
});

test("a receipt claimed twice stays turned down: asking is only for the check on personal spending", async () => {
  const first = await claim({ uploadId: upload(c.ana, "aa") });
  const again = await claim({ uploadId: upload(c.ana, "aa"), vendor: "Other Cabs", amount: "11" });
  assert.deepEqual([first.status, again.status], ["approved", "rejected"]);
  assert.equal((await seen(c.ana, again.id)).can_ask, false);
  assert.equal((await act(c.ana, again.id, "ask")).status, 409);
  const both = await pub({ uploadId: upload(c.ana, "aa") });
  assert.equal((await act(c.ana, both.id, "ask")).status, 409, "also when it is both");
});

test("asking is no second way to be paid for one receipt", async () => {
  const r = await pub({ uploadId: upload(c.ana, "bb") });
  // Meanwhile Ben claims the same file.
  const ben = await claim({ uploadId: upload(c.ben, "bb"), vendor: "Crown Catering", amount: "17", category: "meals" }, c.ben);
  assert.notEqual(ben.status, "rejected");
  assert.equal((await act(c.ana, r.id, "ask")).status, 409);

  // No file: the same shop, day and total, sent again since. The manager is told.
  const typed = await pub({ vendor: "The Anchor", amount: "30" });
  await claim({ vendor: "The Anchor", amount: "30", category: "meals" });
  await act(c.ana, typed.id, "ask");
  assert.ok(failed(await seen(c.mina, typed.id)).includes("possible_duplicate:soft"));
});

test("a claim asked about holds its receipt, so the file can't be claimed again beside it", async () => {
  const r = await pub({ uploadId: upload(c.ana, "cc") });
  await act(c.ana, r.id, "ask");
  assert.equal((await claim({ uploadId: upload(c.ana, "cc"), vendor: "Crown Catering", amount: "9" })).status, "rejected");
});

// ----- taking one back ----------------------------------------------------------------

test("a claim can be taken back until somebody decides, and then sent again to a person", async () => {
  const r = await claim({ amount: "1500", uploadId: upload(c.ana, "dd") });
  assert.equal(r.status, "flagged");
  assert.equal((await act(c.mina, r.id, "withdraw")).status, 404, "only by the person who sent it");
  assert.equal((await act(c.ana, r.id, "withdraw")).status, 200);
  assert.equal((await act(c.ana, r.id, "withdraw")).status, 200, "twice is once");
  const e = await seen(c.mina, r.id);
  assert.deepEqual([e.status, !!e.withdrawn_at, e.decided_by_name, e.can_ask], ["rejected", true, null, false]);
  assert.deepEqual(logged(r.id), ["expense.submitted", "expense.withdrawn"]);
  for (const what of ["approve", "pay", "reject", "ask"]) assert.notEqual((await act(what === "ask" ? c.ana : c.mina, r.id, what, what === "reject" ? { reason: "no" } : {})).status, 200, what);

  // Now within every limit, but it was held a moment ago.
  const again = await claim({ amount: "150", uploadId: upload(c.ana, "dd") });
  assert.equal(again.status, "flagged");
  assert.deepEqual(failed(again), ["withdrawn_before:soft"]);
  assert.equal((await claim({ amount: "150", date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) })).status, "approved", "another day's taxi is not that one");
});

test("a claim somebody decided on, or that was paid by itself, can't be taken back", async () => {
  const auto = await claim();
  assert.equal(auto.status, "approved");
  assert.equal((await act(c.ana, auto.id, "withdraw")).status, 409);
  const held = await claim({ amount: "1500", vendor: "Sea Hotel" });
  await act(c.mina, held.id, "approve");
  assert.equal((await act(c.ana, held.id, "withdraw")).status, 409);
  const no = await claim({ amount: "1600", vendor: "Land Hotel" });
  await act(c.mina, no.id, "reject", { reason: "Too much" });
  assert.equal((await act(c.ana, no.id, "withdraw")).status, 409);
  const e = await seen(c.ana, no.id);
  assert.deepEqual([e.withdrawn_at, e.decided_by_name], [null, "Mina"], "what the manager said stands");
});

test("a claim whose approver was removed can still be taken back, and names nobody", async () => {
  const r = await claim({ amount: "1500" });
  db.prepare("UPDATE expenses SET decided_by = ? WHERE id = ?").run(c.mina.id, r.id);
  assert.equal((await act(c.ana, r.id, "withdraw")).status, 200);
  assert.equal((await seen(c.owner, r.id)).decided_by_name, null);
  assert.equal((await claim({ amount: "150" })).status, "flagged");
});

test("withdrawing and approving at the same moment: one of them happens", async () => {
  for (let i = 0; i < 6; i++) {
    const r = await claim({ amount: "1500", vendor: `Hotel ${"abcdef"[i]}lpha` });
    const [w, a] = await Promise.all(i % 2 ? [act(c.ana, r.id, "withdraw"), act(c.mina, r.id, "approve")] : [act(c.mina, r.id, "approve"), act(c.ana, r.id, "withdraw")].reverse());
    assert.equal([w!.status, a!.status].filter((s) => s === 200).length, 1);
    const e = await seen(c.mina, r.id);
    assert.equal(!!e.withdrawn_at, w!.status === 200);
    assert.equal(e.decided_by_name, a!.status === 200 ? "Mina" : null);
  }
});

// ----- only the owner -------------------------------------------------------------------

test("above the owner's amount a manager can't approve, whatever else is true of the claim", async () => {
  assert.equal((await over("500")).status, 200);
  assert.match(signedTexts.at(-1)!, /only the owner approves claims over 500/);
  assert.equal((await call(c.ana, `${c.w}/auto-approval`)).json.ownerOver, "5000000000");

  const at = await claim({ amount: "500" }, c.ben);
  assert.equal(at.status, "approved", "the amount itself is not over it");
  const r = await claim({ amount: "500.01", vendor: "Sea Hotel" });
  assert.deepEqual([r.status, failed(r)], ["flagged", ["owner_over:soft"]], "within every limit, and still not paid by itself");
  assert.deepEqual([told(c.mina).length, told(c.owner).at(-1)], [0, "Ana submitted an expense for review. Only you can approve it"]);
  assert.equal((await seen(c.mina, r.id)).owner_only, true);
  const no = await act(c.mina, r.id, "approve");
  assert.deepEqual([no.status, no.json.error], [403, "Claims over 500.00 need the owner's approval."]);
  assert.equal((await seen(c.owner, r.id)).status, "flagged");
  const waiting = async (who: Person) => (await call(who, `${c.w}/reports/summary`)).json.waiting.claimsToReview;
  assert.deepEqual([await waiting(c.mina), await waiting(c.owner)], [0, 1]);

  // The owner's session alone isn't enough: their wallet signs who gets how much.
  const copied = await unsigned.request(`/api${c.w}/expenses/${r.id}/approve`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${c.owner.token}` }, body: "{}" });
  assert.equal(copied.status, 428);
  assert.equal((await seen(c.owner, r.id)).status, "flagged");
  assert.equal((await act(c.owner, r.id, "approve")).status, 200);
  assert.match(signedTexts.at(-1)!, /action: Approve and pay Ana 500\.01 tUSDC for Sea Hotel\n/);
});

/** Approve with a copied session: no wallet answers. */
const copied = (who: Person, id: string, body: unknown = {}) =>
  unsigned.request(`/api${c.w}/expenses/${id}/approve`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${who.token}` }, body: JSON.stringify(body) });
const limits = (category: string, perClaimMax: string, monthlyMax: string) => call(c.owner, `${c.w}/expense-policies/${category}`, { perClaimMax, monthlyMax, receiptRequiredOver: "0", autoApproveUnder: "0" }, "PUT");

test("a manager's copied session can't let a claim past a limit, a cap, or a category without limits", async () => {
  await limits("travel", "50", "100");
  const inside = await claim({ amount: "50" });
  assert.equal((await copied(c.mina, inside.id)).status, 200, "within every limit: no signature");
  const each = await claim({ amount: "50.01", vendor: "Hill Cars" });
  assert.equal((await copied(c.mina, each.id)).status, 428);
  const month = await claim({ amount: "50", vendor: "Sea Trains" });
  assert.equal((await copied(c.mina, month.id)).status, 200, "exactly at the month's limit");
  const past = await claim({ amount: "1", vendor: "Bus Co" });
  assert.equal((await copied(c.mina, past.id)).status, 428);
  await limits("meals", "5000", "50000");
  const cap = await claim({ amount: "4000", vendor: "Big Table", category: "meals" });
  assert.equal((await copied(c.mina, cap.id)).status, 428, "over a weekly cap");
  db.prepare("DELETE FROM expense_policies WHERE workspace_id = ? AND category = 'office'").run(c.id);
  const none = await claim({ amount: "10", vendor: "Paper Shop", category: "office" });
  assert.equal((await copied(c.mina, none.id)).status, 428);
  // With her wallet it goes through, and the log says what it went over.
  assert.equal((await act(c.mina, each.id, "approve")).status, 200);
  assert.match(signedTexts.at(-1)!, /action: Approve and pay Ana 50\.01 tUSDC for Hill Cars\n/);
});

test("many approvals at once: a copied session gets no more than the limit out of them", async () => {
  await limits("travel", "50", "100");
  const ids = await Promise.all(["A Cars", "B Trains", "C Bikes", "D Ferries", "E Planes"].map(async (vendor, i) => (await claim({ amount: String(50 - i), vendor })).id as string));
  const got = await Promise.all(ids.map((id) => copied(c.mina, id)));
  const paid = db.prepare("SELECT COUNT(*) AS n FROM expenses WHERE workspace_id = ? AND decided_by = ?").get(c.id, c.mina.id) as { n: number };
  assert.equal(paid.n, 2, got.map((r) => r.status).join());
  assert.ok(got.filter((r) => r.status !== 200).every((r) => [409, 428].includes(r.status)));
});

test("a claim within the amount takes no signature, and one in another currency is signed for in dollars", async () => {
  await over("500");
  const signed = signedTexts.length;
  const small = await claim({ amount: "20", category: "other" });
  assert.equal((await act(c.owner, small.id, "approve")).status, 200);
  assert.equal(signedTexts.length, signed);
  const yen = await claim({ amount: "90000", vendor: "Tokyo Inn", category: "other" });
  db.prepare("UPDATE expenses SET foreign_currency = 'JPY' WHERE id = ?").run(yen.id);
  assert.equal((await act(c.owner, yen.id, "approve", { amount: "600" })).status, 200);
  assert.match(signedTexts.at(-1)!, /600\.00 tUSDC for Tokyo Inn/);
});

test("a bill cut up, or priced in another currency, doesn't get past a manager", async () => {
  await over("500");
  const [one, two] = [await claim({ amount: "400", vendor: "Sea Hotel", category: "other" }), await claim({ amount: "300", vendor: "SEA hotel Ltd", category: "other" })];
  assert.equal((await act(c.mina, one.id, "approve")).status, 200);
  assert.equal((await act(c.mina, two.id, "approve")).status, 403);
  assert.equal((await seen(c.mina, two.id)).owner_only, true);

  // The third part, with another shop and day typed over what its receipt says.
  const three = await claim({ amount: "300", vendor: "Hill Lodge", category: "other" });
  assert.equal((await seen(c.mina, three.id)).owner_only, false);
  db.prepare("UPDATE expenses SET read_vendor = 'Sea Hotel', read_date = expense_date, expense_date = '2026-01-02' WHERE id = ?").run(three.id);
  assert.equal((await seen(c.mina, three.id)).owner_only, true);

  const yen = await claim({ amount: "900", vendor: "Tokyo Inn", category: "other" });
  db.prepare("UPDATE expenses SET foreign_currency = 'JPY' WHERE id = ?").run(yen.id);
  assert.equal((await seen(c.mina, yen.id)).owner_only, false, "nobody has said what it is worth");
  assert.equal((await act(c.mina, yen.id, "approve", { amount: "600" })).status, 403);
  const e = await seen(c.mina, yen.id);
  assert.deepEqual([e.status, e.foreign_currency, e.amount], ["flagged", "JPY", "9000000000"], "and nothing of it was kept");
  assert.equal((await act(c.mina, yen.id, "approve", { amount: "6" })).status, 200);
});

test("the amount counts as it is when somebody approves, and only the owner sets it", async () => {
  const r = await claim({ amount: "1500" });
  await over("1000");
  assert.equal((await act(c.mina, r.id, "approve")).status, 403);
  assert.equal((await call(c.mina, `${c.w}/spending-limits`, { ownerOver: null }, "PUT")).status, 403);
  assert.equal((await over("-1")).status, 400);
  assert.equal((await over("0")).status, 200);
  assert.equal((await claim({ amount: "1", vendor: "Corner Shop" })).status, "flagged", "nought means every claim");
  assert.equal((await over(null)).status, 200);
  assert.equal((await act(c.mina, r.id, "approve")).status, 200);
});

test("a new company starts with an amount only the owner approves; one from before has none until it is set", async () => {
  const ownerOver = async () => (await call(c.ana, `${c.w}/auto-approval`)).json.ownerOver;
  assert.equal(await ownerOver(), null);
  db.prepare("DELETE FROM expense_policies WHERE workspace_id = ?").run(c.id);
  seedDefaultPolicies(db, c.id);
  assert.equal(await ownerOver(), "20000000000");
});

test("the owner's own claims still have somebody to approve them", async () => {
  await over("100");
  const r = await claim({ amount: "900" }, c.owner);
  assert.equal(r.status, "flagged");
  assert.equal((await act(c.owner, r.id, "approve")).status, 403);
  assert.equal((await act(c.mina, r.id, "approve")).status, 200);
});

test("asking about a large claim takes it to the owner, not to a manager", async () => {
  await over("40");
  const r = await pub();
  await act(c.ana, r.id, "ask");
  assert.deepEqual([told(c.mina), told(c.owner)], [[], ["Ana asked for a second look at a claim the AI rejected. Only you can approve it"]]);
  assert.equal((await act(c.mina, r.id, "approve")).status, 403);
});

// ----- sealed claims ----------------------------------------------------------------------

test("a sealed claim: asked about, signed by its sender, and withdrawn only while nobody has signed for it", async () => {
  await sealedOn();
  const r = await pub();
  assert.equal((await act(c.ana, r.id, "ask")).json.sealed, true);
  assert.deepEqual(told(c.mina), [], "not before it is signed");
  const onIt = await file(r.id);
  assert.deepEqual(told(c.mina), ["Ana asked for a second look at a claim the AI rejected"]);
  onChain.set(onIt, { ...onChain.get(onIt)!, status: "approved" } as SealedClaim);
  assert.equal((await act(c.ana, r.id, "withdraw")).status, 409, "a manager has just signed for it");
  onChain.set(onIt, { ...onChain.get(onIt)!, status: "requested" } as SealedClaim);
  assert.equal((await act(c.ana, r.id, "withdraw")).status, 200);
  assert.equal((await call(c.mina, `${c.w}/expenses/${r.id}/sealed?for=approve`)).status, 409, "nobody is asked to sign for it any more");
  onChain.set(onIt, { ...onChain.get(onIt)!, status: "approved" } as SealedClaim);
  assert.equal((await act(c.mina, r.id, "approve")).status, 409, "and a signature that still comes pays nothing");
});

test("a manager is told a sealed claim is the owner's before signing, and their signature alone pays nothing", async () => {
  await sealedOn();
  await over("500");
  const r = await claim({ amount: "800" });
  const onIt = await file(r.id);
  assert.deepEqual([told(c.mina).length, told(c.owner).length], [0, 1]);
  const look = await call(c.mina, `${c.w}/expenses/${r.id}/sealed?for=approve`);
  assert.deepEqual([look.status, look.json.error], [403, "Claims over 500.00 need the owner's approval."]);
  onChain.set(onIt, { ...onChain.get(onIt)!, status: "approved" } as SealedClaim);
  assert.equal((await act(c.mina, r.id, "approve")).status, 403);
  assert.equal((await call(c.owner, `${c.w}/expenses/${r.id}/sealed?for=approve`)).status, 200);
  assert.equal((await act(c.owner, r.id, "approve")).status, 200);
});

// ----- the export ------------------------------------------------------------------------------

test("the export says what each claim was and who let it be paid, and runs nothing a person typed", async () => {
  await claim({ vendor: "Harbour, Cabs", description: "=HYPERLINK(\"http://x\")" });
  const held = await claim({ amount: "1500", vendor: "Sea Hotel", description: "Line one\nline two" });
  await act(c.mina, held.id, "approve");
  const back = await claim({ amount: "1600", vendor: "Land Hotel" });
  await act(c.ana, back.id, "withdraw");
  const no = await claim({ amount: "1700", vendor: "Hill Hotel" });
  await act(c.mina, no.id, "reject", { reason: "No" });
  const csv = await (await send(c.mina, `${c.w}/reports/ledger.csv`)).text();
  assert.match(csv, /^date,kind,party,category,amount_tusdc,status,tx_hash,amount_other_currency,shop,receipt_date,invoice_number,description,approved_by,receipt_file,claim_id,taken_off_tusdc,taken_off_for\n/);
  assert.ok(csv.includes(`"Harbour, Cabs",${today()},,"'=HYPERLINK(""http://x"")",automatic,no,`));
  assert.ok(csv.includes(`Sea Hotel,${today()},,"Line one\nline two",Mina,no,${held.id}`));
  assert.match(csv, new RegExp(`1600.00,withdrawn,,,Land Hotel,${today()},,To a client,,no,${back.id}`));
  assert.match(csv, new RegExp(`1700.00,rejected,,,Hill Hotel,${today()},,To a client,,no,${no.id}`), "whoever rejected it approved nothing");
  assert.equal((await send(c.ana, `${c.w}/reports/ledger.csv`)).status, 403);
});

test("one person's unclaimed files can't use up the company's space", () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(96)]);
  const keep = (who: Person, sha: string) => keepReceipt(db, c.id, upload(who, sha), jpg, undefined, 250);
  assert.deepEqual([keep(c.ana, "u1"), keep(c.ana, "u2"), keep(c.ana, "u3")], [true, true, false]);
  assert.equal(keep(c.mina, "u4"), true, "a colleague still has room");
});

test("the owner hears that receipts are no longer kept, once a day and not per receipt", async () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(96)]);
  assert.equal(keepReceipt(db, c.id, upload(c.ana, "e1"), jpg, 105), true);
  assert.equal(keepReceipt(db, c.id, upload(c.ana, "e2"), jpg, 105), false);
  assert.equal(keepReceipt(db, c.id, upload(c.ana, "e3"), jpg, 105), false);
  assert.deepEqual(told(c.owner), ["Receipt storage is almost full. Once it is, new receipts won't be kept", "Receipt storage is full. New receipts are read but not kept, so reviewers can't open them"]);
  assert.deepEqual(told(c.ana), []);
});

test("a claim AI turned down stays known after it was asked about: neither withdrawing it nor a manager's no lets it through reworded, with another day", async () => {
  const before = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const again = { vendor: "The Crown", amount: "42", category: "meals", description: "Lunch with a client", date: before(3) };

  const taken = await pub();
  assert.equal((await act(c.ana, taken.id, "ask")).status, 200);
  assert.equal((await act(c.ana, taken.id, "withdraw")).status, 200);
  assert.equal((await claim(again)).status, "flagged", "after taking it back");

  const refused = await pub({ vendor: "Red Lion", amount: "38" });
  assert.equal((await act(c.ana, refused.id, "ask")).status, 200);
  assert.equal((await act(c.mina, refused.id, "reject", { reason: "Personal" })).status, 200);
  assert.equal((await claim({ ...again, vendor: "Red Lion", amount: "38" })).status, "flagged", "after a manager's no");
});
