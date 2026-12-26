/**
 * Spending limits on expenses, in and out, through the real routes and with no network.
 *
 * In:  what may enter as approved. Per claim, per month, claims waiting together, across people,
 *      categories and months, and several at the same moment.
 * Out: what may leave through the expense operator. The allowance missing, short, expired or exactly
 *      enough, payments racing each other, retries, and the rule that no claim is paid twice.
 *
 * The chain is a fake allowance that refuses what the contract refuses, so these tests are about what the
 * server does with each answer. That the contract itself holds the cap is checked by `pnpm judge` on testnet.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey, nativeToScVal } from "@stellar/stellar-sdk";
import "./made-up-deployment.ts";
import { ConfidentialWallet, InsufficientBalanceError, NetworkClient, SEALED_PAY_WASM_SHA256, opensTo, parseAmount, payslipId, type SealedClaim, type SentTx } from "@ledgerline/core";

// Any connection attempt is recorded and refused: nothing here may reach a network.
const dialled: string[] = [];
globalThis.fetch = (async (u: unknown) => {
  dialled.push(String(u instanceof Request ? u.url : u));
  throw new Error("no network in this test");
}) as typeof fetch;
net.Socket.prototype.connect = function (this: net.Socket, ...a: unknown[]) {
  dialled.push(JSON.stringify(a[0]));
  this.destroy(new Error("no network in this test"));
  return this;
} as typeof net.Socket.prototype.connect;

const contract = () => StrKey.encodeContract(randomBytes(32));
Object.assign(process.env, {
  LEDGERLINE_DB: ":memory:",
  LEDGERLINE_DATA_KEY: Buffer.alloc(32, 7).toString("base64"),
  LEDGERLINE_AI: "off",
});
const { openDb, now } = await import("./db.ts");
const { buildApp } = await import("./app.ts");
const { withWallets } = await import("./test-wallets.ts");
const { sep53Digest, siteName } = await import("./auth.ts");
const { nameKey } = await import("./util.ts");
const { decAmount, encAmount, encrypt, of } = await import("./crypto.ts");
const { textPdf } = await import("./pdf.ts");
const { verifyAudit } = await import("./audit.ts");
const { payExpense } = await import("./routes/expenses.ts");
const { setNewShopOver } = await import("./claim-signs.ts");
const { executeRunWithOperator, nextPayday, payrollTick, recoverInterruptedPayments, settleLostPayments, startPayrollScheduler } = await import("./routes/payroll.ts");
const { setTxFate } = await import("./sent-payments.ts");
const { setSealedChain } = await import("./sealed-service.ts");

const db = openDb(":memory:");
const app = withWallets(buildApp(db));
const $ = parseAmount;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const today = now().slice(0, 10);

// ----- the fake chain: one allowance per operator wallet ------------------------------------------

interface Allowance {
  left: bigint | null; // null: never granted, or revoked
  expired: boolean;
  /** Transfers that landed: the only record of money that left. */
  sent: { to: string; amount: bigint; tx: string }[];
  /** For the next calls: fail before anything is sent, or land and lose the answer. Any other text is an error thrown before the transaction is even noted. */
  faults: ("before" | "after" | (string & {}) | null)[];
  busy: number;
  mostBusy: number;
}
const chain = new Map<string, Allowance>();
const allowanceOf = (operator: string): Allowance => {
  let a = chain.get(operator);
  if (!a) chain.set(operator, (a = { left: null, expired: false, sent: [], faults: [], busy: 0, mostBusy: 0 }));
  return a;
};
const named = (name: string, msg: string) => Object.assign(new Error(msg), { name });
ConfidentialWallet.prototype.payFromAllowance = async function (_owner: string, to: string, amount: bigint, onSigned?: (tx: SentTx) => void | Promise<void>) {
  const a = allowanceOf(this.address);
  a.mostBusy = Math.max(a.mostBusy, ++a.busy);
  try {
    await pause(2);
    if (a.left === null) throw named("DelegationNotFoundError", "no delegation (never set, or revoked)");
    if (a.expired) throw named("DelegationExpiredError", "delegation expired");
    const read = a.left;
    if (read < amount) throw new InsufficientBalanceError(amount, read);
    await pause(5); // the proof is made against the allowance as read
    const fault = a.faults.shift() ?? null;
    if (a.left !== read) throw new Error("simulation failed: the proof does not match the current allowance");
    if (fault && fault !== "before" && fault !== "after") throw new Error(fault);
    const tx = randomBytes(32).toString("hex");
    await onSigned?.({ hash: tx, at: Math.floor(Date.now() / 1000), until: Math.floor(Date.now() / 1000) + 180 });
    if (fault === "before") throw new Error("fetch failed");
    a.left -= amount;
    a.sent.push({ to, amount, tx });
    if (fault === "after") throw new Error(`confidential_transfer_from confirmation timed out (tx ${tx})`);
    return tx;
  } finally {
    a.busy--;
  }
};

/** What the chain says about a noted transaction: it landed, or (once `settledChain`) it never will. */
let settledChain = true;
const treasury = new Set<string>(); // transactions the owner's own wallet sent
const paidTo = new Map<string, string>(); // and who they paid, where a test says
setTxFate(
  async (t) => (treasury.has(t.hash) || [...chain.values()].some((a) => a.sent.some((s) => s.tx === t.hash)) ? "landed" : settledChain ? "never" : "waiting"),
  async (hash, _source, _contract, payee) => {
    if (!treasury.has(hash)) throw new Error("not a payment from the treasury");
    if (paidTo.has(hash) && paidTo.get(hash) !== payee) throw new Error("that transaction paid someone else");
  },
);

// ----- people, companies and claims ------------------------------------------------------------------

type Person = { kp: Keypair; ip: string; token: string; id: string };
type Reply = { status: number; json: Record<string, any> };
let people = 0;
const call = async (who: Person | null, path: string, body?: unknown, method = body === undefined ? "GET" : "POST", ip = who?.ip): Promise<Reply> => {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { ...(body instanceof FormData ? {} : { "content-type": "application/json" }), ...(ip ? { "x-forwarded-for": ip } : {}), ...(who ? { authorization: `Bearer ${who.token}` } : {}) },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};
async function person(name: string): Promise<Person> {
  const kp = Keypair.random();
  const ip = `198.51.100.${++people}`; // one address each, so the sign-in limit never comes into it
  const ch = await call(null, "/auth/challenge", { address: kp.publicKey() }, "POST", ip);
  const signature = kp.sign(sep53Digest(ch.json.message)).toString("base64");
  const r = await call(null, "/auth/verify", { address: kp.publicKey(), signature, displayName: name }, "POST", ip);
  return { kp, ip, token: r.json.token, id: r.json.user.id };
}

interface Company {
  id: string;
  owner: Person;
  manager: Person;
  staff: Person[];
  allowance: Allowance;
  payroll: Allowance;
}
let companies = 0;
/** A company with its operators ready. Meals: 100 a claim, 150 a month, automatic under 50, no receipt file needed. */
async function company(staff: number, limits: Record<string, string> = {}): Promise<Company> {
  const id = `ws_limits_${++companies}`;
  const [owner, manager] = [await person("Olivia"), await person("Mina")];
  const crew = await Promise.all(Array.from({ length: staff }, (_, i) => person(`Ana ${i + 1}`)));
  const [operator, payroll] = [Keypair.random(), Keypair.random()];
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, operators_status, created_at)
     VALUES (?, 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, 'ready', ?)`,
  ).run(id, owner.id, contract(), contract(), encrypt(Keypair.random().secret()), encrypt(payroll.secret()), encrypt(operator.secret()), now());
  for (const [p, role] of [[owner, "owner"], [manager, "manager"], ...crew.map((p) => [p, "employee"] as const)] as const)
    db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES (?, ?, ?, 'registered', ?)").run(id, p.id, role, now());
  const c = { id, owner, manager, staff: crew, allowance: allowanceOf(operator.publicKey()), payroll: allowanceOf(payroll.publicKey()) };
  for (const cat of ["meals", "travel"]) await setLimits(c, cat, limits);
  setNewShopOver(db, id, parseAmount("1000000")); // new shops: claim-signs.test.ts
  return c;
}
async function setLimits(c: Company, category: string, limits: Record<string, string> = {}): Promise<void> {
  const r = await call(c.owner, `/workspaces/${c.id}/expense-policies/${category}`, { perClaimMax: "100", monthlyMax: "150", receiptRequiredOver: "100", autoApproveUnder: "50", ...limits }, "PUT");
  assert.equal(r.status, 200, r.json.error);
}

/** A row as the server would have left it, so a test can start from any state whatever the policy decides today. */
let seeded = 0;
function seed(c: Company, who: Person, amount: string, status: string, o: { category?: string; date?: string } = {}): string {
  const id = `exp_seed_${++seeded}`;
  db.prepare(
    `INSERT INTO expenses (id, workspace_id, employee_user_id, vendor, expense_date, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, 1, '[]', ?, ?)`,
  ).run(id, c.id, who.id, `Seeded Shop ${seeded}`, o.date ?? today, encAmount($(amount), of.claim({ id, employee_user_id: who.id })), o.category ?? "meals", status === "rejected" ? "reject" : "needs_approval", status, now());
  return id;
}

let shops = 0;
/** Upload a clean digital receipt and submit exactly what was read from it, unless `edit` says otherwise. */
async function claim(c: Company, who: Person, amount: string, edit: Record<string, unknown> = {}): Promise<Reply> {
  const form = new FormData();
  const lines = [`Hollybrook Kitchen ${++shops}`, `Date: ${today}`, `Lunch ${amount}`, `Total ${amount}`];
  form.append("file", new File([new Uint8Array(textPdf(lines))], "receipt.pdf", { type: "application/pdf" }));
  const up = await call(who, `/workspaces/${c.id}/expenses/extract`, form);
  assert.equal(up.status, 200, up.json.error);
  const { vendor, amount: read, date, category } = up.json.extraction;
  assert.equal(read, amount);
  return call(who, `/workspaces/${c.id}/expenses`, { uploadId: up.json.uploadId, vendor, amount: read, date, category, ...edit });
}
const typed = (c: Company, who: Person, body: Record<string, unknown>) => call(who, `/workspaces/${c.id}/expenses`, { vendor: `Typed Shop ${++shops}`, date: today, category: "meals", ...body });
const at = (c: Company, id: string, tail: string) => `/workspaces/${c.id}/expenses/${id}/${tail}`;
const approve = (c: Company, id: string) => call(c.manager, at(c, id, "approve"), {});
const pay = (c: Company, id: string) => call(c.manager, at(c, id, "pay"), {});
const failed = (r: Reply, rule: string) => (r.json.checks as { rule: string; pass: boolean }[]).some((k) => k.rule === rule && !k.pass);

const row = (id: string) => db.prepare("SELECT status, tx_hash, payment_error FROM expenses WHERE id = ?").get(id) as { status: string; tx_hash: string | null; payment_error: string | null };
/** Wait for every payment in this company to finish, then return the claim. */
async function settled(c: Company, id: string) {
  // Seeded rows are left out: one seeded as 'paying' stays that way.
  const waiting = () => (db.prepare("SELECT count(*) AS n FROM expenses WHERE workspace_id = ? AND id NOT LIKE 'exp_seed_%' AND (status = 'paying' OR (status = 'approved' AND payment_error IS NULL))").get(c.id) as { n: number }).n;
  for (let i = 0; i < 400 && (waiting() || row(id).status === "paying"); i++) await pause(5);
  return { ...row(id) };
}
const out = (c: Company) => c.allowance.sent.reduce((s, t) => s + t.amount, 0n);
/** What counts against one person's month in one category. */
const committed = (c: Company, who: Person, category = "meals") =>
  (db.prepare("SELECT id, employee_user_id, amount_enc FROM expenses WHERE workspace_id = ? AND employee_user_id = ? AND category = ? AND status IN ('approved','paying','paid','failed')").all(c.id, who.id, category) as { id: string; employee_user_id: string; amount_enc: string }[]).reduce((s, r) => s + decAmount(r.amount_enc, of.claim(r)), 0n);

// ===== in ================================================================================================

/** Which category limits the log says an approval went over. */
const overLimits = (id: string) => (JSON.parse((db.prepare("SELECT body_json FROM audit_events WHERE body_json LIKE ? AND body_json LIKE '%\"expense.approved\"%'").get(`%"${id}"%`) as { body_json: string }).body_json) as { data: { overLimits?: string[] } }).data.overLimits ?? [];

test("in: the per-claim limit is exact to the cent, and over it a person decides", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const atLimit = await claim(c, ana, "100.00");
  assert.notEqual(atLimit.json.decision, "reject", atLimit.json.summary);
  assert.ok(!failed(atLimit, "per_claim_max"));

  const c2 = await company(1);
  const over = await claim(c2, c2.staff[0]!, "100.01");
  assert.equal(over.json.status, "flagged");
  assert.ok(failed(over, "per_claim_max"));
  assert.equal((await pay(c2, over.json.id)).status, 409, "not paid before somebody approved it");
  assert.equal((await call(c2.staff[0]!, at(c2, over.json.id, "approve"), {})).status, 403);
  assert.equal((await call(c2.manager, at(c2, over.json.id, "approve"), {})).status, 200);
  assert.deepEqual(overLimits(over.json.id), ["claim"]);
});

test("in: a month may be filled exactly, and one cent more waits for a person", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  seed(c, ana, "110.01", "paid");
  const fits = await claim(c, ana, "39.99");
  assert.equal(fits.json.status, "approved", fits.json.summary);
  assert.equal(committed(c, ana), $("150"));

  seed(c, ben, "110.01", "paid");
  const over = await claim(c, ben, "40.00");
  assert.equal(over.json.status, "flagged");
  assert.ok(failed(over, "monthly_max"));
});

test("in: approved, paying, paid and failed claims all use up the month; rejected ones do not", async () => {
  const c = await company(5);
  for (const [i, status] of (["approved", "paying", "paid", "failed"] as const).entries()) {
    const who = c.staff[i]!;
    seed(c, who, "95", status);
    seed(c, who, "50", status);
    const r = await claim(c, who, "5.01");
    assert.equal(r.json.status, "flagged", `${status} claims must count`);
    assert.ok(failed(r, "monthly_max"));
  }
  const eve = c.staff[4]!;
  seed(c, eve, "95", "rejected");
  seed(c, eve, "95", "rejected");
  assert.equal((await claim(c, eve, "20.00")).json.status, "approved");
});

test("in: claims waiting together are approved past the month only on the record", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const waiting = ["60", "50", "45", "40", "30"].map((a) => seed(c, ana, a, "flagged"));
  const answers: number[] = [];
  for (const id of waiting) answers.push((await approve(c, id)).status);
  assert.deepEqual(answers, [200, 200, 200, 200, 200]);
  // 60 + 50 = 110 is within 150; everything after that is over it, and the log says so.
  assert.deepEqual(waiting.map(overLimits), [[], [], ["month"], ["month"], ["month"]]);
  assert.equal(committed(c, ana), $("225"));
});

test("in: a clean claim within budget is approved while others wait, and uses up what is left for them", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const [a, b] = [seed(c, ana, "80", "flagged"), seed(c, ana, "50", "flagged")];
  const r = await claim(c, ana, "20.01");
  assert.equal(r.json.decision, "auto_approve", r.json.summary);
  assert.ok(failed(r, "monthly_max_incl_pending"), "the record still notes it");
  assert.equal((await approve(c, a)).status, 200);
  assert.equal((await approve(c, b)).status, 200);
  assert.deepEqual([overLimits(a), overLimits(b)], [[], ["month"]], "20.01 + 80 + 50 is over 150");
});

test("in: of two approvals at the same moment, the one that goes over the month is confirmed by wallet and logged", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const [a, b] = [seed(c, ana, "80", "flagged"), seed(c, ana, "80", "flagged")];
  const answers = await Promise.all([approve(c, a), approve(c, b), call(c.owner, at(c, a, "approve"), {}), call(c.owner, at(c, b, "approve"), {})]);
  // Whoever got no signature for the second is told to approve it again; it is never approved twice.
  assert.ok(answers.filter((r) => r.status === 200).length <= 2 && answers.some((r) => r.status === 200));
  assert.ok(answers.filter((r) => r.status !== 200).every((r) => r.status === 409));
  const waits = (id: string) => (db.prepare("SELECT status FROM expenses WHERE id = ?").get(id) as { status: string }).status === "flagged";
  for (const id of [a, b]) if (waits(id)) assert.equal((await approve(c, id)).status, 200);
  assert.deepEqual([overLimits(a), overLimits(b)].sort(), [[], ["month"]]);
});

test("in: a burst of clean claims submitted at once stops at the month", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const rs = await Promise.all(Array.from({ length: 8 }, () => claim(c, ana, "40.00")));
  assert.equal(rs.filter((r) => r.json.status === "approved").length, 3, "3 x 40 = 120; a fourth would be 160");
  assert.ok(rs.filter((r) => r.json.status !== "approved").every((r) => r.json.status === "flagged"));
  assert.equal(committed(c, ana), $("120"));
});

test("in: each person has their own month, and one person's claims never use up another's", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  seed(c, ana, "100", "paid");
  seed(c, ana, "50", "paid");
  seed(c, ana, "100", "flagged");
  assert.equal((await claim(c, ana, "10.00")).json.status, "flagged");
  assert.equal((await claim(c, ben, "10.00")).json.status, "approved");
});

test("in: each category has its own month; moving a receipt to another category or month needs a person", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  seed(c, ana, "100", "paid");
  seed(c, ana, "50", "paid");
  assert.equal((await claim(c, ana, "10.00")).json.status, "flagged", "meals are full");
  // Travel still has room. A meal receipt relabelled as travel, or dated last month, must not slip through on its own.
  const relabelled = await claim(c, ana, "10.00", { category: "travel" });
  assert.notEqual(relabelled.json.decision, "auto_approve", relabelled.json.summary);
  const lastMonth = new Date(Date.parse(`${today.slice(0, 7)}-01`) - 86_400_000).toISOString().slice(0, 10);
  const backdated = await claim(c, ana, "10.00", { date: lastMonth });
  assert.notEqual(backdated.json.decision, "auto_approve", backdated.json.summary);
  // A genuine travel claim is unaffected by the meals total: seeded, then approved by a person.
  assert.equal((await approve(c, seed(c, ana, "90", "flagged", { category: "travel" }))).status, 200);
});

test("in: a month that is not on the calendar cannot open a fresh budget", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  seed(c, ana, "100", "paid");
  seed(c, ana, "50", "paid");
  const r = await typed(c, ana, { amount: "90", date: `${today.slice(0, 4)}-13-01` });
  // Refusing it outright is fine; so is refusing to approve it. Paying it is not: this person's month is full.
  if (r.status === 200) await approve(c, r.json.id);
  assert.equal(committed(c, ana), $("150"));
});

test("in: malformed and extreme amounts are refused, never rounded into something payable", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  for (const amount of ["-5", "+5", "1e3", "49.999", "0x10", "5,00", " 5", "", "NaN", 5, "9".repeat(60), "1000000000000"]) assert.equal((await typed(c, ana, { amount })).status, 400, JSON.stringify(amount));
  for (const amount of ["0", "0.00"]) assert.equal((await typed(c, ana, { amount })).json.status, "rejected", amount);
  assert.equal(committed(c, ana), 0n);
});

test("in: lowering a limit counts for claims that were already waiting", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const id = seed(c, ana, "90", "flagged");
  await setLimits(c, "meals", { perClaimMax: "80", monthlyMax: "150" });
  assert.equal((await approve(c, id)).status, 200);
  assert.deepEqual(overLimits(id), ["claim"]);
  await setLimits(c, "meals", { perClaimMax: "80", monthlyMax: "80", autoApproveUnder: "0" });
  const id2 = seed(c, ana, "79", "flagged");
  assert.equal((await approve(c, id2)).status, 200);
  assert.deepEqual(overLimits(id2), ["month"]);
});

// ===== out ===============================================================================================

/** One printed bill, uploaded and submitted as read, unless `edit` says otherwise. `date: null` prints none, and today is typed. */
async function bill(c: Company, who: Person, o: { shop: string; amount: string; date?: string | null; no?: string }, edit: Record<string, unknown> = {}): Promise<Reply> {
  const form = new FormData();
  const lines = [o.shop, ...(o.no ? [`Invoice no. ${o.no}`] : []), ...(o.date === null ? [] : [`Date: ${o.date ?? today}`]), `Lunch ${o.amount}`, `Total ${o.amount}`, `Till slip ${++shops}`];
  form.append("file", new File([new Uint8Array(textPdf(lines))], "bill.pdf", { type: "application/pdf" }));
  const up = await call(who, `/workspaces/${c.id}/expenses/extract`, form);
  assert.equal(up.status, 200, up.json.error);
  const { vendor, amount, date } = up.json.extraction;
  assert.deepEqual([amount, date], [o.amount, o.date === undefined ? today : o.date]);
  return call(who, `/workspaces/${c.id}/expenses`, { uploadId: up.json.uploadId, vendor, amount, date: date ?? today, category: "meals", ...edit });
}
const daysAgo = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);
const WHOLE_BUDGET = { perClaimMax: "100", monthlyMax: "2000", autoApproveUnder: "100" };

test("in: meals filed as travel still use up the budget for meals, until a person lets them count as travel", async () => {
  const c = await company(2, { perClaimMax: "100", monthlyMax: "150", autoApproveUnder: "100" });
  await setLimits(c, "travel", { perClaimMax: "500", monthlyMax: "1000", autoApproveUnder: "500" });
  const [ana, ben] = c.staff as [Person, Person];
  assert.equal((await bill(c, ana, { shop: "Thornwick Grill", amount: "80.00" }, { category: "travel" })).json.status, "approved", "within the budget for meals too");
  assert.equal((await bill(c, ana, { shop: "Marrowfield Deli", amount: "70.00" })).json.status, "approved", "150.00 exactly");
  const next = await bill(c, ana, { shop: "Pennywort Cafe", amount: "0.01" });
  assert.equal(next.json.status, "flagged", "a person decides; it isn't refused");
  assert.ok(failed(next, "budget_moved"));
  assert.match(next.json.summary, /Other receipts read as meals, \d{4}-\d\d, but were claimed as something else/);

  // Once a manager has looked at the relabelled one and approved it, it is travel.
  const moved = await bill(c, ben, { shop: "Thornwick Grill", amount: "80.00" }, { category: "travel", vendor: "Another Place" });
  assert.equal(moved.json.status, "flagged");
  assert.equal((await approve(c, moved.json.id)).status, 200);
  assert.equal((await bill(c, ben, { shop: "Marrowfield Deli", amount: "90.00" })).json.status, "approved");
});

test("in: half a dinner filed as travel doesn't borrow travel's larger limit", async () => {
  const c = await company(1, WHOLE_BUDGET);
  await setLimits(c, "travel", { perClaimMax: "1000", monthlyMax: "4000", autoApproveUnder: "1000" });
  const [ana] = c.staff as [Person];
  assert.equal((await bill(c, ana, { shop: "Thornwick Grill", amount: "60.00" })).json.status, "approved");
  const rest = await bill(c, ana, { shop: "Thornwick Grill", amount: "60.00" }, { category: "travel" });
  assert.equal(rest.json.status, "flagged");
  assert.ok(failed(rest, "split_bill"));
  assert.match(rest.json.summary, /120\.00, over the per-claim limit of 100\.00/);
});

test("in: a receipt that shows no date is paid once; again under another day, or as the rest of a bill, it reaches a person", async () => {
  const c = await company(3, { ...WHOLE_BUDGET, receiptRequiredOver: "25" });
  const [ana, ben, cleo] = c.staff as [Person, Person, Person];
  const slip = { shop: "Thornwick Grill", amount: "40.00", date: null };
  assert.equal((await bill(c, ana, slip)).json.status, "approved", "within budget, and nothing like it before");
  const again = await bill(c, ana, slip, { date: daysAgo(40) });
  assert.equal(again.json.status, "flagged");
  assert.ok(failed(again, "possible_duplicate"));
  assert.match(again.json.summary, /same vendor and total, and one of the receipts shows no date/);
  // The whole receipt after the one with its date cut off, too. Another price isn't the same receipt, nor is a colleague's lunch.
  assert.equal((await bill(c, ana, { ...slip, date: daysAgo(30) })).json.status, "flagged");
  assert.equal((await bill(c, ana, { ...slip, amount: "38.00" }, { date: daysAgo(20) })).json.status, "approved");
  assert.equal((await bill(c, ben, slip, { date: daysAgo(2) })).json.status, "approved");

  // Two halves of one bill, typed on different days.
  assert.equal((await bill(c, ben, { shop: "Marrowfield Deli", amount: "60.00", date: null })).json.status, "approved");
  const rest = await bill(c, ben, { shop: "Marrowfield Deli", amount: "55.00", date: null }, { date: daysAgo(5) });
  assert.equal(rest.json.status, "flagged");
  assert.ok(failed(rest, "split_bill"));
  assert.match(rest.json.summary, /within a week, not every receipt showing its date, this comes to 115\.00/);

  // Too small to need a receipt: again and again it counts like a claim without one. (Days of last month, so that all are in one month.)
  const lastMonth = daysAgo(Number(today.slice(8)) + 10).slice(0, 8);
  const coffee = { shop: "Pennywort Cafe", amount: "9.00", date: null };
  const days: string[] = [];
  for (const day of ["10", "11", "12", "13"]) days.push((await bill(c, cleo, coffee, { date: lastMonth + day })).json.status);
  assert.deepEqual(days, ["approved", "approved", "approved", "flagged"], "the first is a receipt; the next two make 18.00 without one, the fourth 27.00");
});

test("in: an old receipt claimed as today's reaches a person", async () => {
  const c = await company(1, { ...WHOLE_BUDGET, receiptRequiredOver: "25" });
  const [ana] = c.staff as [Person];
  const old = await bill(c, ana, { shop: "Marrowfield Deli", amount: "30.00", date: daysAgo(200) }, { date: today });
  assert.equal(old.json.status, "flagged");
  assert.ok(failed(old, "date_reasonable"));
  assert.match(old.json.summary, new RegExp(`The receipt is dated ${daysAgo(200)}, older than`));
});

test("in: a bill cut up to stay under a lower automatic limit reaches a person", async () => {
  const c = await company(1, { ...WHOLE_BUDGET, autoApproveUnder: "50" });
  const [ana] = c.staff as [Person];
  assert.equal((await bill(c, ana, { shop: "Thornwick Grill", amount: "30.00" })).json.status, "approved");
  assert.equal((await bill(c, ana, { shop: "Marrowfield Deli", amount: "30.00" })).json.status, "approved", "another shop is another bill");
  const second = await bill(c, ana, { shop: "Thornwick Grill", amount: "20.00" });
  assert.equal(second.json.status, "flagged");
  assert.ok(failed(second, "split_bill"));
});

test("in: two shops whose names aren't in Latin letters are two shops, and one shop is still itself", async () => {
  const c = await company(1, WHOLE_BUDGET);
  const [ana] = c.staff as [Person];
  assert.equal((await typed(c, ana, { vendor: "北京烤鸭店", amount: "18.00" })).json.status, "approved");
  assert.equal((await typed(c, ana, { vendor: "上海小吃店", amount: "18.00" })).json.status, "approved");
  const again = await typed(c, ana, { vendor: "北京 烤鸭店", amount: "18.00" });
  assert.equal(again.json.status, "flagged");
  assert.ok(failed(again, "possible_duplicate"));
});

test("in: one bill in parts is held once the parts pass the per-claim limit, to the cent", async () => {
  const c = await company(3, WHOLE_BUDGET);
  const [ana, ben, eve] = c.staff as [Person, Person, Person];
  assert.equal((await bill(c, ana, { shop: "Thornwick Grill", amount: "60.00" })).json.status, "approved");
  assert.equal((await bill(c, ana, { shop: "Thornwick Grill", amount: "40.00" })).json.status, "approved", "100.00 exactly");
  const third = await bill(c, ana, { shop: "Thornwick Grill", amount: "0.01" });
  assert.equal(third.json.status, "flagged", "a person decides; it isn't refused");
  assert.ok(failed(third, "split_bill"));
  assert.equal((await approve(c, third.json.id)).status, 200);
  // Another shop, another day and another person are other bills.
  assert.equal((await bill(c, ana, { shop: "Marrowfield Deli", amount: "70.00" })).json.status, "approved");
  assert.equal((await bill(c, ana, { shop: "Thornwick Grill", amount: "80.00", date: daysAgo(1) })).json.status, "approved");
  assert.equal((await bill(c, ben, { shop: "Thornwick Grill", amount: "90.00" })).json.status, "approved");
  // Typing another name over the printed one doesn't make it another shop, and a refused claim doesn't count.
  assert.ok(failed(await bill(c, ben, { shop: "Thornwick Grill", amount: "20.00" }, { vendor: "Another Place" }), "split_bill"));
  const refused = (await bill(c, eve, { shop: "Thornwick Grill", amount: "100.01" })).json;
  assert.equal(refused.status, "flagged");
  assert.equal((await call(c.manager, at(c, refused.id, "reject"), { reason: "too much" })).status, 200);
  assert.equal((await bill(c, eve, { shop: "Thornwick Grill", amount: "100.00" })).json.status, "approved");
});

test("in: filing the parts under two categories doesn't hide one bill", async () => {
  const c = await company(2, WHOLE_BUDGET);
  const [ana, ben] = c.staff as [Person, Person];
  await setLimits(c, "office", { ...WHOLE_BUDGET, perClaimMax: "80", autoApproveUnder: "80" });
  assert.equal((await bill(c, ana, { shop: "Thornwick Grill", amount: "60.00" })).json.status, "approved");
  assert.equal((await bill(c, ana, { shop: "Thornwick Grill", amount: "40.00" }, { category: "office" })).json.status, "approved", "100.00, the larger of the two limits");
  const third = await bill(c, ana, { shop: "Thornwick Grill", amount: "0.01" }, { category: "office" });
  assert.equal(third.json.status, "flagged");
  assert.ok(failed(third, "split_bill"));
  // The order they are sent in doesn't matter.
  assert.equal((await bill(c, ben, { shop: "Thornwick Grill", amount: "40.01" }, { category: "office" })).json.status, "approved");
  assert.ok(failed(await bill(c, ben, { shop: "Thornwick Grill", amount: "60.00" }), "split_bill"));
});

test("in: two parts of one bill sent at the same moment can't both slip through", async () => {
  const c = await company(1, WHOLE_BUDGET);
  const [ana] = c.staff as [Person];
  const rs = await Promise.all(["60.00", "61.00"].map((amount) => bill(c, ana, { shop: "Thornwick Grill", amount })));
  assert.deepEqual(rs.map((r) => r.json.status).sort(), ["approved", "flagged"]);
});

test("in: an invoice number pays once, with its date, its total or the shop's name changed", async () => {
  const c = await company(2, WHOLE_BUDGET);
  const [ana, ben] = c.staff as [Person, Person];
  assert.equal((await bill(c, ana, { shop: "Hollybrook Print", amount: "45.00", no: "HP-4471", date: daysAgo(3) })).json.status, "approved");
  for (const [who, o, edit] of [
    [ana, { shop: "Hollybrook Print", amount: "45.00", no: "HP-4471", date: daysAgo(2) }, {}],
    [ana, { shop: "Hollybrook Print", amount: "54.00", no: "hp/4471" }, {}],
    [ben, { shop: "Holly Brook Printers", amount: "45.00", no: "HP-4471", date: daysAgo(1) }, {}],
    [ben, { shop: "Hollybrook Print", amount: "46.00", no: "HP-4471", date: daysAgo(4) }, { vendor: "Someone Else" }],
  ] as const) {
    const r = await bill(c, who, o, edit);
    assert.equal(r.json.status, "flagged", `${JSON.stringify(o)}: ${r.json.summary}`);
    assert.match(r.json.summary, /same invoice number, HP4471/);
  }
  // The next number is another bill, and another shop may have reached the same number.
  assert.equal((await bill(c, ana, { shop: "Hollybrook Print", amount: "45.00", no: "HP-4472", date: daysAgo(5) })).json.status, "approved");
  assert.equal((await bill(c, ana, { shop: "Quillfeather Books", amount: "19.00", no: "HP-4471" })).json.status, "approved");
});

test("in: a \"number\" that is only the total again isn't stored beside the sealed amount", async () => {
  const c = await company(1, WHOLE_BUDGET);
  const [ana] = c.staff as [Person];
  const stored = (id: string) => (db.prepare("SELECT read_invoice_no AS no FROM expenses WHERE id = ?").get(id) as { no: string | null }).no;
  for (const [amount, no, edit] of [["45000.00", "45000", {}], ["1250.50", "1250", {}], ["147.00", "00147", {}], ["46.00", "300", { amount: "300.00" }]] as const)
    assert.equal(stored((await bill(c, ana, { shop: "Hollybrook Print", amount, no }, edit)).json.id), null, `${no} beside ${amount}`);
  assert.equal(stored((await bill(c, ana, { shop: "Hollybrook Print", amount: "45.00", no: "4471" })).json.id), "4471");
});

test("in: a set automatic amount and the receipt amount are exact to the cent", async () => {
  const c = await company(2, { perClaimMax: "100", monthlyMax: "2000", autoApproveUnder: "50", receiptRequiredOver: "25" });
  const [ana, ben] = c.staff as [Person, Person];
  assert.equal((await claim(c, ana, "49.99")).json.status, "approved");
  assert.equal((await claim(c, ana, "50.00")).json.status, "flagged", "under 50 means under");
  assert.equal((await typed(c, ana, { amount: "25.00" })).json.status, "approved");
  const over = await typed(c, ben, { amount: "25.01" });
  assert.equal(over.json.status, "flagged");
  assert.ok(failed(over, "receipt_present"));
});

test("in: a month in one category closes at its limit exactly, whichever month the receipts are from", async () => {
  const c = await company(1, { perClaimMax: "100", monthlyMax: "150", autoApproveUnder: "100" });
  const [ana] = c.staff as [Person];
  const lastMonth = new Date(Date.parse(`${today.slice(0, 7)}-01`) - 86_400_000).toISOString().slice(0, 10);
  for (const date of [lastMonth, today]) {
    for (const amount of ["90.00", "60.00"]) assert.equal((await bill(c, ana, { shop: `Hollybrook Kitchen ${++shops}`, amount, date })).json.status, "approved", date);
    const over = await bill(c, ana, { shop: "Marrowfield Deli", amount: "0.01", date });
    assert.equal(over.json.status, "flagged");
    assert.ok(failed(over, "monthly_max"));
  }
});

test("in: a burst of claims at once stops at the person's monthly total, and the rest wait for a manager", async () => {
  const c = await company(1, WHOLE_BUDGET);
  const [ana] = c.staff as [Person];
  assert.equal((await call(c.owner, `/workspaces/${c.id}/auto-approval`, { monthMax: "120" }, "PUT")).status, 200);
  const rs = await Promise.all(Array.from({ length: 6 }, () => claim(c, ana, "40.00")));
  assert.deepEqual(rs.map((r) => r.json.status).sort(), ["approved", "approved", "approved", "flagged", "flagged", "flagged"]);
  assert.equal((await call(ana, `/workspaces/${c.id}/auto-approval`)).json.used, String($("120")));
});

test("out: an allowance that runs out part way pays what it covers, and the rest once it is topped up to the cent", async () => {
  const c = await company(3);
  c.allowance.left = $("80");
  const ids: string[] = [];
  for (const who of c.staff) {
    ids.push((await claim(c, who, "40.00")).json.id);
    await settled(c, ids.at(-1)!);
  }
  assert.deepEqual(ids.map((id) => row(id).status), ["paid", "paid", "approved"]);
  assert.equal(c.allowance.left, 0n);
  for (const [topUp, status] of [["39.99", "approved"], ["40", "paid"]] as const) {
    c.allowance.left = $(topUp);
    assert.equal((await pay(c, ids[2]!)).status, 202);
    assert.equal((await settled(c, ids[2]!)).status, status, topUp);
  }
  assert.equal(out(c), $("120"));
  assert.equal(c.payroll.sent.length, 0, "never from the payroll allowance");
});

test("out: exactly enough allowance pays the claim to the claimant's wallet and leaves nothing", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  c.allowance.left = $("40");
  const r = await claim(c, ana, "40.00");
  const e = await settled(c, r.json.id);
  assert.equal(e.status, "paid", e.payment_error ?? "");
  assert.deepEqual(c.allowance.sent, [{ to: ana.kp.publicKey(), amount: $("40"), tx: e.tx_hash }]);
  assert.equal(c.allowance.left, 0n);
  // The next one is approved but not paid: there is nothing left to pay it from.
  const next = await settled(c, (await claim(c, ben, "0.01")).json.id);
  assert.equal(next.status, "approved");
  assert.match(next.payment_error ?? "", /allowance is too small for this payment/);
  assert.equal(out(c), $("40"));
});

for (const [what, set, fix, says] of [
  ["missing", () => {}, (a: Allowance) => (a.left = $("40")), /no allowance/],
  ["short by a cent", (a: Allowance) => (a.left = $("39.99")), (a: Allowance) => (a.left = $("40")), /allowance is too small for this payment/],
  ["expired", (a: Allowance) => ((a.left = $("500")), (a.expired = true)), (a: Allowance) => (a.expired = false), /has expired/],
] as [string, (a: Allowance) => void, (a: Allowance) => void, RegExp][]) {
  test(`out: allowance ${what}: nothing leaves, the claim stays owed and still counts, and is paid once after the owner fixes it`, async () => {
    const c = await company(1);
    const [ana] = c.staff as [Person];
    set(c.allowance);
    const before = c.allowance.left;
    const id = (await claim(c, ana, "40.00")).json.id as string;
    let e = await settled(c, id);
    assert.equal(e.status, "approved");
    assert.match(e.payment_error ?? "", says);
    assert.deepEqual([c.allowance.sent.length, c.allowance.left], [0, before]);
    // Retrying changes nothing while the allowance is as it was.
    assert.equal((await pay(c, id)).status, 202);
    e = await settled(c, id);
    assert.equal(e.status, "approved");
    assert.equal(c.allowance.sent.length, 0);
    assert.equal(committed(c, ana), $("40"), "owed money uses up the month");

    fix(c.allowance);
    assert.equal((await pay(c, id)).status, 202);
    e = await settled(c, id);
    assert.equal(e.status, "paid", e.payment_error ?? "");
    assert.equal(c.allowance.sent.length, 1);
    assert.equal((await pay(c, id)).status, 409, "a paid claim cannot be paid again");
  });
}

test("out: two payments racing for an allowance that covers one: one is paid, the other waits", async () => {
  const c = await company(2);
  c.allowance.left = $("45");
  const [a, b] = await Promise.all(c.staff.map((p) => claim(c, p, "40.00")));
  await settled(c, a!.json.id);
  const states = [await settled(c, a!.json.id), await settled(c, b!.json.id)].map((e) => e.status).sort();
  assert.deepEqual(states, ["approved", "paid"]);
  assert.equal(out(c), $("40"));
  assert.equal(c.allowance.left, $("5"));
  assert.equal(c.allowance.mostBusy, 1, "one operator wallet never makes two payments at once");
});

test("out: the same claim paid from many places at once is paid once", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("1000");
  const id = seed(c, ana, "90", "flagged");
  await approve(c, id);
  await Promise.all([...Array.from({ length: 6 }, () => pay(c, id)), ...Array.from({ length: 6 }, () => payExpense(db, c.id, id, "test")), approve(c, id)]);
  const e = await settled(c, id);
  assert.equal(e.status, "paid");
  assert.equal(c.allowance.sent.length, 1);
  assert.equal(c.allowance.left, $("910"));
});

test("out: a payment that failed before it was sent is paid once on retry", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("100");
  c.allowance.faults.push("before");
  const id = (await claim(c, ana, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).status, "failed");
  assert.equal(c.allowance.sent.length, 0);
  await Promise.all([pay(c, id), pay(c, id)]);
  assert.equal((await settled(c, id)).status, "paid");
  assert.equal(c.allowance.sent.length, 1);
});

test("out: a payment that landed but whose answer was lost is not sent again on retry", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("100");
  c.allowance.faults.push("after");
  const id = (await claim(c, ana, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).status, "failed");
  assert.equal(c.allowance.sent.length, 1, "the money has left");
  await pay(c, id);
  assert.deepEqual(await settled(c, id), { status: "paid", tx_hash: c.allowance.sent[0]!.tx, payment_error: null });
  assert.equal(c.allowance.sent.length, 1, `paid ${c.allowance.sent.length} times`);
});

test("out: a lost payment that landed can't be rejected, and the owner's check before paying from the treasury records it", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  c.allowance.left = $("100");
  c.allowance.faults.push("after");
  const a = (await claim(c, ana, "40.00")).json.id as string;
  assert.equal((await settled(c, a)).status, "failed");
  assert.equal((await call(c.manager, at(c, a, "reject"), { reason: "not ours" })).status, 409);
  assert.equal(row(a).status, "paid");
  c.allowance.faults.push("after");
  const b = (await claim(c, ben, "30.00")).json.id as string;
  assert.equal((await settled(c, b)).status, "failed");
  assert.deepEqual((await call(c.owner, at(c, b, "direct"), {})).json, { status: "paid" });
  assert.equal(c.allowance.sent.length, 2);
});

test("out: the owner's own payment and the operator's can't both go out", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const sent = (hash = randomBytes(32).toString("hex")) => ({ hash, at: Math.floor(Date.now() / 1000), until: Math.floor(Date.now() / 1000) + 180 });
  // No allowance yet: the claim is approved and waits for money.
  const id = (await claim(c, ana, "40.00")).json.id as string;
  await settled(c, id);
  c.allowance.left = $("100");
  assert.equal((await call(c.manager, at(c, id, "direct"), {})).status, 403, "only the owner pays from the treasury");

  // The owner is paying: the operator's retry and a second tab are refused.
  assert.deepEqual((await call(c.owner, at(c, id, "direct"), {})).json, { status: "paying" });
  assert.equal((await call(c.owner, at(c, id, "direct"), {})).status, 409);
  await pay(c, id);
  await pause(30);
  assert.equal(c.allowance.sent.length, 0);

  // They declined in the wallet: it is payable again.
  await call(c.owner, at(c, id, "direct/failed"), { error: "You declined the request in your wallet." });
  assert.equal(row(id).status, "approved");

  // They signed and sent, then the tab closed. A second tab can't send another one.
  await call(c.owner, at(c, id, "direct"), {});
  const first = sent();
  assert.equal((await call(c.owner, at(c, id, "direct/sent"), first)).status, 200);
  assert.equal((await call(c.owner, at(c, id, "direct/sent"), sent())).status, 409);
  treasury.add(first.hash);
  db.prepare("UPDATE expenses SET paying_since = ? WHERE id = ?").run(new Date(Date.now() - 6 * 60_000).toISOString(), id);
  recoverInterruptedPayments(db, 20 * 60_000);
  assert.equal(row(id).status, "failed");
  await pay(c, id);
  assert.deepEqual(await settled(c, id), { status: "paid", tx_hash: first.hash, payment_error: null });
  assert.equal(c.allowance.sent.length, 0, "the operator found the owner's payment and sent nothing");
  assert.equal((db.prepare("SELECT paid_via FROM expenses WHERE id = ?").get(id) as { paid_via: string }).paid_via, "owner");
});

test("out: an owner's payroll payment lost with its tab is found, not sent again", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  assert.equal((await call(c.owner, `/workspaces/${c.id}/employees`, { userId: ana.id, title: "Designer", salary: "100", payFrequency: "monthly" })).status, 200);
  c.payroll.left = $("1000");
  const run = (await call(c.owner, `/workspaces/${c.id}/payroll/runs`, { periodLabel: "December" })).json as { id: string; items: { id: string }[] };
  const item = `/workspaces/${c.id}/payroll/runs/${run.id}/items/${run.items[0]!.id}`;
  const hash = randomBytes(32).toString("hex");
  const body = { hash, at: Math.floor(Date.now() / 1000), until: Math.floor(Date.now() / 1000) + 180 };
  assert.equal((await call(c.owner, `${item}/sent`, body)).status, 409, "nothing is under way yet");
  assert.equal((await call(c.owner, `${item}/start`, {})).status, 200);
  assert.equal((await call(c.owner, `${item}/sent`, body)).status, 200);
  treasury.add(hash);
  recoverInterruptedPayments(db);
  await executeRunWithOperator(db, c.id, run.id, "test");
  const after = db.prepare("SELECT status, tx_hash FROM payroll_items WHERE run_id = ?").get(run.id) as { status: string; tx_hash: string };
  assert.deepEqual({ ...after }, { status: "paid", tx_hash: hash });
  assert.equal(c.payroll.sent.length, 0);
});

test("out: while the last attempt could still land, nothing is sent again", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("100");
  c.allowance.faults.push("before");
  const id = (await claim(c, ana, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).status, "failed");
  settledChain = false;
  try {
    await pay(c, id);
    const e = await settled(c, id);
    assert.equal(e.status, "failed");
    assert.match(e.payment_error ?? "", /may still go through/);
    assert.equal(c.allowance.sent.length, 0);
  } finally {
    settledChain = true;
  }
  await pay(c, id);
  assert.equal((await settled(c, id)).status, "paid");
  assert.equal(c.allowance.sent.length, 1);
});

test("out: a payment cut off by a restart after it landed is not sent again on retry", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("60");
  // The server stopped between the transfer landing and the claim being marked paid.
  const id = seed(c, ana, "40", "paying");
  c.allowance.sent.push({ to: ana.kp.publicKey(), amount: $("40"), tx: "ab".repeat(32) });
  db.prepare("UPDATE expenses SET sent_json = ? WHERE id = ?").run(JSON.stringify({ hash: "ab".repeat(32), at: 1, until: 2 }), id); // noted before it was sent
  recoverInterruptedPayments(db);
  assert.equal(row(id).status, "failed");
  assert.match(row(id).payment_error ?? "", /checks whether it went through/);
  await pay(c, id);
  await settled(c, id);
  assert.equal(c.allowance.sent.length, 1, `paid ${c.allowance.sent.length} times`);
});

test("out: payroll pays each person once, through a lost answer, a restart and the owner stepping in", async () => {
  const c = await company(3);
  for (const p of c.staff) assert.equal((await call(c.owner, `/workspaces/${c.id}/employees`, { userId: p.id, title: "Designer", salary: "100", payFrequency: "monthly" })).status, 200);
  c.payroll.left = $("1000");
  c.payroll.faults.push(null, "after", "before"); // paid; paid but the answer was lost; never sent
  const run = (await call(c.owner, `/workspaces/${c.id}/payroll/runs`, { periodLabel: "December" })).json as { id: string; items: { id: string }[] };
  const items = () => db.prepare("SELECT id, status, tx_hash FROM payroll_items WHERE run_id = ?").all(run.id) as { id: string; status: string; tx_hash: string | null }[];
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.deepEqual(items().map((i) => i.status).sort(), ["failed", "failed", "paid"]);
  assert.equal(c.payroll.sent.length, 2, "the money for two people has left");

  // The owner pays the lost one from the treasury instead: it turns out to be paid, so nothing is sent again.
  const sentTo = c.payroll.sent[1]!;
  const lost = db.prepare("SELECT id FROM payroll_items WHERE run_id = ? AND recipient_address = ?").get(run.id, sentTo.to) as { id: string };
  const start = await call(c.owner, `/workspaces/${c.id}/payroll/runs/${run.id}/items/${lost.id}/start`, {});
  assert.equal(start.status, 409, start.json.error);
  assert.equal(items().find((i) => i.id === lost.id)!.tx_hash, sentTo.tx);

  await executeRunWithOperator(db, c.id, run.id, "test");
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.ok(items().every((i) => i.status === "paid"));
  assert.deepEqual(c.payroll.sent.map((s) => s.to).sort(), c.staff.map((p) => p.kp.publicKey()).sort(), "one payment each");
  assert.equal(c.payroll.left, $("700"));
});

test("out: a claim rejected while its payment is starting ends up either rejected and unpaid, or paid and not rejected", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("100");
  const id = seed(c, ana, "40", "approved");
  const [rejected] = await Promise.all([call(c.owner, at(c, id, "reject"), { reason: "not ours" }), pay(c, id)]);
  await settled(c, id);
  await pause(30);
  const paidOut = c.allowance.sent.length;
  assert.ok((rejected.status === 200) !== (paidOut === 1), `reject answered ${rejected.status}, payments sent: ${paidOut}, final status: ${row(id).status}`);
});

test("out: only approved claims can be paid, and a paid one cannot be approved, rejected or recorded again", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("500");
  for (const status of ["flagged", "rejected", "paying"]) {
    const id = seed(c, ana, "1", status);
    assert.equal((await pay(c, id)).status, 409, status);
    await payExpense(db, c.id, id, "test");
    assert.equal(c.allowance.sent.length, 0, status);
  }
  const id = seed(c, ana, "20", "flagged");
  assert.equal((await call(ana, at(c, id, "pay"), {})).status, 403, "employees cannot start a payment");
  await approve(c, id);
  assert.equal((await settled(c, id)).status, "paid");
  assert.equal((await approve(c, id)).status, 409);
  assert.equal((await call(c.owner, at(c, id, "reject"), { reason: "changed my mind" })).status, 409);
  assert.equal((await call(c.owner, at(c, id, "paid"), { tx: "cd".repeat(32) })).status, 409);
  assert.equal(c.allowance.sent.length, 1);
});

test("in and out: a storm of claims, approvals, retries and failures never breaks a limit", async () => {
  const c = await company(4);
  c.allowance.left = $("400");
  let x = 20261222;
  const rnd = (n: number) => (x = (x * 48271) % 2147483647) % n;
  const claims = await Promise.all(c.staff.flatMap((p) => Array.from({ length: 10 }, () => claim(c, p, `${5 + rnd(110)}.${String(rnd(100)).padStart(2, "0")}`))));
  const ids = claims.map((r) => r.json.id as string);
  // Failures before sending only: what happens after a lost answer has its own test.
  for (let i = 0; i < 12; i++) c.allowance.faults.push(rnd(3) === 0 ? "before" : null);
  for (let round = 0; round < 3; round++) {
    await Promise.all(ids.flatMap((id) => [approve(c, id), pay(c, id)]).sort(() => rnd(3) - 1));
    await settled(c, ids[0]!);
  }
  assert.ok(out(c) <= $("400"), "never more than the allowance");
  assert.equal(c.allowance.left, $("400") - out(c));
  assert.equal(c.allowance.mostBusy, 1);
  // What nobody looked at stays within the month; past it, every single claim was let through by a person, on the record.
  for (const p of c.staff) {
    const mine = db.prepare("SELECT id, employee_user_id, amount_enc, decided_by FROM expenses WHERE workspace_id = ? AND employee_user_id = ? AND status != 'rejected' AND status != 'flagged'").all(c.id, p.id) as { id: string; employee_user_id: string; amount_enc: string; decided_by: string | null }[];
    const total = (some: typeof mine) => some.reduce((s, r) => s + decAmount(r.amount_enc, of.claim(r)), 0n);
    assert.ok(total(mine.filter((r) => !r.decided_by)) <= $("150"), "nothing is approved by itself past the month");
    const recorded = mine.filter((r) => r.decided_by && overLimits(r.id).includes("month"));
    assert.ok(total(mine.filter((r) => !recorded.includes(r))) <= $("150"), "every approval past the month says so");
  }
  // Every transfer belongs to one paid claim, for its exact amount, to its claimant.
  const paid = db.prepare("SELECT e.id, e.employee_user_id, e.tx_hash, e.amount_enc, u.stellar_address AS payee FROM expenses e JOIN users u ON u.id = e.employee_user_id WHERE e.workspace_id = ? AND e.status = 'paid'").all(c.id) as { id: string; employee_user_id: string; tx_hash: string; amount_enc: string; payee: string }[];
  const key = (t: { tx: string; to: string; amount: bigint }) => `${t.tx} ${t.to} ${t.amount}`;
  assert.deepEqual(paid.map((r) => key({ tx: r.tx_hash, to: r.payee, amount: decAmount(r.amount_enc, of.claim(r)) })).sort(), c.allowance.sent.map(key).sort());
  assert.ok(paid.length >= 5, `only ${paid.length} payments were made: the storm did not test much`);
  assert.equal(verifyAudit(db, c.id).ok, true);
});

test("no test above touched the network", () => {
  assert.deepEqual(dialled, []);
});

// ===== from the critical-flow audit ========================================================================

test("in: one receipt pays once, whatever is typed over it, and a turned-down one comes back to a person", async () => {
  const c = await company(3);
  const [ana, ben, cy] = c.staff as [Person, Person, Person];
  /** The same receipt saved again: other bytes, same content. */
  const copy = async (who: Person, lines: string[], typed: Record<string, unknown> = {}) => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(textPdf([...lines, `Copy ${++shops}`]))], "receipt.pdf", { type: "application/pdf" }));
    const up = await call(who, `/workspaces/${c.id}/expenses/extract`, form);
    const { vendor, amount, date, category } = up.json.extraction;
    return { up, claim: await call(who, `/workspaces/${c.id}/expenses`, { uploadId: up.json.uploadId, vendor, amount, date, category, ...typed }) };
  };
  c.allowance.left = $("1000");
  const receipt = ["Marlow Grill", `Date: ${today}`, "Lunch 40.00", "Total 40.00"];
  assert.equal((await copy(ana, receipt)).claim.json.status, "approved");
  for (const [who, typed] of [[ana, { vendor: "Someplace Else" }], [ana, { amount: "39.99" }], [ben, { vendor: "Third Name", amount: "39.98" }]] as const) {
    const r = (await copy(who, receipt, typed)).claim;
    assert.equal(r.json.status, "flagged", JSON.stringify(typed));
    assert.ok(failed(r, "possible_duplicate"));
  }

  // Turned down at 60, then the very same file again for a sum that would pass by itself.
  const dear = ["Quay Bistro", `Date: ${today}`, "Dinner 60.00", "Total 60.00"];
  const first = await copy(cy, dear);
  assert.equal(first.claim.json.status, "flagged");
  assert.equal((await call(c.manager, at(c, first.claim.json.id, "reject"), { reason: "private dinner" })).status, 200);
  for (let i = 0; i < 2; i++) {
    const r = await call(cy, `/workspaces/${c.id}/expenses`, { uploadId: first.up.json.uploadId, vendor: "Quay", amount: "49.99", date: today, category: "meals" });
    assert.equal(r.json.status, "flagged");
    assert.match(r.json.summary, /a reviewer rejected that claim/);
  }
  // A different receipt from the same place on the same day is still fine.
  assert.equal((await copy(cy, ["Quay Bistro", `Date: ${today}`, "Coffee 4.50", "Total 4.50"])).claim.json.status, "approved");
});

test("in: renaming yourself to the name on a receipt doesn't make it yours", async () => {
  const c = await company(0);
  const code = async (role: string) => (await call(c.owner, `/workspaces/${c.id}/invites`, { role })).json.code as string;
  const ana = await person("Ana Ruiz");
  assert.equal((await call(ana, `/invites/${await code("employee")}/accept`, {})).status, 200);
  db.prepare("UPDATE memberships SET onchain_status = 'registered' WHERE workspace_id = ? AND user_id = ?").run(c.id, ana.id);
  const billed = async (n: number) => {
    const form = new FormData();
    form.append("text", [`Cedar Supply ${n}`, `Date: ${today}`, "Bill to: Northwind Traders", "Paper 12.00", "Total 12.00"].join("\n"));
    const up = await call(ana, `/workspaces/${c.id}/expenses/extract`, form);
    return call(ana, `/workspaces/${c.id}/expenses`, { uploadId: up.json.uploadId, vendor: `Cedar Supply ${n}`, amount: "12.00", date: today, category: "meals" });
  };
  assert.equal((await billed(1)).json.status, "flagged");
  db.prepare("UPDATE users SET display_name = 'Northwind Traders' WHERE id = ?").run(ana.id);
  const r = await billed(2);
  assert.equal(r.json.status, "flagged");
  assert.ok(failed(r, "billed_to_matches"));
});

const onPayroll = async (c: Company, who: Person, salary = "100") =>
  assert.equal((await call(c.owner, `/workspaces/${c.id}/employees`, { userId: who.id, title: "Designer", salary, payFrequency: "monthly" })).status, 200);
const newRun = async (c: Company, label = "December", more: Record<string, unknown> = {}) => (await call(c.owner, `/workspaces/${c.id}/payroll/runs`, { periodLabel: label, ...more })).json as { id: string; items: { id: string }[] };
const due = (c: Company, when: string, auto = 1) => db.prepare("UPDATE workspaces SET next_payroll_at = ?, payday_day = ?, payroll_auto = ? WHERE id = ?").run(when, new Date(when).getUTCDate(), auto, c.id);

test("out: a payday pays once: not in the past, not again while a round is still paying", async () => {
  const [a, b] = [await company(1), await company(1)];
  for (const c of [a, b]) {
    await onPayroll(c, c.staff[0]!);
    c.payroll.left = $("5000");
  }
  const past = await call(a.owner, `/workspaces/${a.id}/payroll/schedule`, { nextPayrollAt: "2025-12-31T09:00:00.000Z", auto: true }, "PUT");
  assert.equal(past.status, 400, "a payday in the past would be due at once");

  // Overdue by a year: one round pays once and moves to a future date.
  due(a, "2025-12-31T09:00:00.000Z");
  for (let i = 0; i < 5; i++) await payrollTick(db);
  assert.equal(a.payroll.sent.length, 1);
  assert.ok((db.prepare("SELECT next_payroll_at AS at FROM workspaces WHERE id = ?").get(a.id) as { at: string }).at > now());

  // Two companies due together, and a second round starting while the first is still paying.
  const when = new Date(Date.now() - 60_000).toISOString();
  for (const c of [a, b]) due(c, when);
  await Promise.all([payrollTick(db), pause(1).then(() => payrollTick(db)), pause(3).then(() => payrollTick(db))]);
  assert.equal(a.payroll.sent.length, 2);
  assert.equal(b.payroll.sent.length, 1);
});

test("out: a payday at the end of the month stays there", () => {
  const paydays: string[] = [];
  for (let at = "2027-01-31T09:00:00.000Z", i = 0; i < 4; i++) paydays.push((at = nextPayday(at, 31, Date.parse(at))).slice(0, 10));
  assert.deepEqual(paydays, ["2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
  assert.equal(nextPayday("2027-12-15T09:00:00.000Z", 15, Date.parse("2027-12-15T09:00:00.000Z")), "2028-01-15T09:00:00.000Z");
});

test("out: a manager can't set their own pay, and the owner hears about what they do set", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const self = { userId: c.manager.id, title: "Manager", salary: "49000", payFrequency: "monthly" };
  assert.equal((await call(c.manager, `/workspaces/${c.id}/employees`, self)).status, 403);
  await onPayroll(c, c.manager);
  const { id } = db.prepare("SELECT id FROM employees WHERE workspace_id = ? AND user_id = ?").get(c.id, c.manager.id) as { id: string };
  assert.equal((await call(c.manager, `/workspaces/${c.id}/employees/${id}`, { salary: "49000" }, "PATCH")).status, 403);
  const pay = { userId: ana.id, title: "Designer", salary: "100", payFrequency: "monthly" };
  assert.deepEqual((await call(c.manager, `/workspaces/${c.id}/employees`, pay)).json, { waiting: true });
  assert.equal(db.prepare("SELECT 1 FROM employees WHERE workspace_id = ? AND user_id = ?").get(c.id, ana.id), undefined, "nobody is on payroll because a manager said so");
  assert.equal((await call(c.owner, `/workspaces/${c.id}/employees`, pay)).status, 200);
  const anas = db.prepare("SELECT id FROM employees WHERE workspace_id = ? AND user_id = ?").get(c.id, ana.id) as { id: string };
  assert.equal((await call(c.owner, `/workspaces/${c.id}/employees/${anas.id}`, { salary: "0" }, "PATCH")).status, 400);
  const told = db.prepare("SELECT message AS text FROM notifications WHERE workspace_id = ? AND user_id = ?").all(c.id, c.owner.id) as { text: string }[];
  assert.ok(told.some((n) => n.text === "Mina asked to set pay for Ana 1. Check it on Team"), JSON.stringify(told));
});

test("out: a prepared run skips people who have left, and can be closed", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  await onPayroll(c, ana);
  await onPayroll(c, ben);
  c.payroll.left = $("1000");
  const run = await newRun(c);
  db.prepare("UPDATE memberships SET status = 'offboarding' WHERE workspace_id = ? AND user_id = ?").run(c.id, ben.id);
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.deepEqual(c.payroll.sent.map((s) => s.to), [ana.kp.publicKey()]);
  const base = `/workspaces/${c.id}/payroll/runs`;
  assert.deepEqual((await call(c.owner, `${base}/${run.id}/close`, {})).json, { removed: false });
  assert.equal((await call(c.owner, `${base}/${run.id}`)).json.status, "completed");
  assert.equal((await call(c.owner, `${base}/${run.id}/close`, {})).status, 409, "everyone left in it is paid");

  // Nobody paid yet: the whole run goes. Not while a payment is under way.
  const draft = await newRun(c, "Extra", { kind: "bonus" });
  const item = `${base}/${draft.id}/items/${draft.items[0]!.id}`;
  assert.equal((await call(c.owner, `${item}/start`, {})).status, 200);
  assert.equal((await call(c.owner, `${base}/${draft.id}/close`, {})).status, 409);
  await call(c.owner, `${item}/result`, { error: "declined" });
  assert.deepEqual((await call(c.owner, `${base}/${draft.id}/close`, {})).json, { removed: true });
  assert.equal((await call(c.owner, `${base}/${draft.id}`)).status, 404);
});

test("out: lost payments settle by themselves", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  c.allowance.left = $("100");
  c.allowance.faults.push("after");
  const paid = (await claim(c, ana, "40.00")).json.id as string;
  await settled(c, paid);
  c.allowance.faults.push("before");
  const never = (await claim(c, ben, "30.00")).json.id as string;
  await settled(c, never);
  assert.deepEqual([row(paid).status, row(never).status], ["failed", "failed"]);
  const note = (id: string) => (db.prepare("SELECT sent_json FROM expenses WHERE id = ?").get(id) as { sent_json: string | null }).sent_json;
  settledChain = false;
  await settleLostPayments(db);
  assert.equal(row(paid).status, "paid");
  assert.ok(note(never), "it could still land, so it stays noted");
  settledChain = true;
  await settleLostPayments(db);
  assert.equal(note(never), null);
  assert.equal(row(never).status, "failed", "payable again, and this check itself sends nothing");
  assert.equal(c.allowance.sent.length, 1);
});

test("access: an invite code never shows in the log, managers see only their own kind, and invites end", async () => {
  const c = await company(0);
  const base = `/workspaces/${c.id}`;
  const make = async (role: string) => (await call(c.owner, `${base}/invites`, { role })).json.code as string;
  const [manager, auditor, employee] = [await make("manager"), await make("auditor"), await make("employee")];
  const log = JSON.stringify((await call(c.owner, `${base}/audit`)).json);
  for (const code of [manager, auditor, employee]) assert.ok(!log.includes(code));
  assert.deepEqual((await call(c.manager, `${base}/invites`)).json.map((i: { code: string }) => i.code), [employee]);
  assert.equal((await call(c.manager, `${base}/invites/${manager}`, undefined, "DELETE")).status, 404);

  const [eve, dan] = [await person("Eve"), await person("Dan")];
  assert.equal((await call(c.owner, `${base}/invites/${manager}`, undefined, "DELETE")).status, 200);
  assert.equal((await call(eve, `/invites/${manager}/accept`, {})).status, 404);
  db.prepare("UPDATE invites SET expires_at = ? WHERE code = ?").run(now(), auditor);
  assert.equal((await call(eve, `/invites/${auditor}/accept`, {})).status, 410);
  // Made before invites had an end date, when their codes were still written to the log.
  const old = await make("manager");
  db.prepare("UPDATE invites SET expires_at = NULL WHERE code IN (?, ?)").run(old, employee);
  assert.equal((await call(eve, `/invites/${old}/accept`, {})).status, 410);
  const both = await Promise.all([call(eve, `/invites/${employee}/accept`, {}), call(dan, `/invites/${employee}/accept`, {})]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
});

test("out: a payment that went through counts even if a restart marked it failed, and only once", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  await onPayroll(c, ana);
  await onPayroll(c, ben);
  const run = await newRun(c);
  const [one, two] = run.items.map((i) => `/workspaces/${c.id}/payroll/runs/${run.id}/items/${i.id}`) as [string, string];
  const status = (n: number) => (db.prepare("SELECT status FROM payroll_items WHERE id = ?").get(run.items[n]!.id) as { status: string }).status;
  const tx = "ab".repeat(32);
  assert.equal((await call(c.owner, `${one}/start`, {})).status, 200);
  recoverInterruptedPayments(db);
  assert.equal(status(0), "failed");
  assert.notEqual((await call(c.owner, `${one}/result`, { tx })).status, 200, "not on chain");
  assert.equal(status(0), "failed", "still payable");
  treasury.add(tx);
  assert.equal((await call(c.owner, `${one}/result`, { tx })).status, 200);
  assert.equal(status(0), "paid");
  assert.equal((await call(c.owner, `${two}/start`, {})).status, 200);
  assert.equal((await call(c.owner, `${two}/result`, { tx })).status, 409, "one transaction pays one payslip");
});

test("out: a month's pay reaches each person once, and a bonus run is the way to pay again", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  await onPayroll(c, ana);
  const runs = `/workspaces/${c.id}/payroll/runs`;
  const month = { periodLabel: "January 2027", period: "2027-01" };
  assert.equal((await call(c.owner, runs, month)).status, 200);
  const again = await call(c.owner, runs, { ...month, periodLabel: "Jan again" });
  assert.equal(again.status, 409, "the month is what counts, not the name typed for it");
  assert.match(again.json.error, /January 2027/);
  // Someone who joins later still gets that month, alone.
  await onPayroll(c, ben);
  const late = await call(c.owner, runs, month);
  assert.deepEqual(late.json.items.map((i: { recipient_address: string }) => i.recipient_address), [ben.kp.publicKey()]);
  assert.equal((await call(c.owner, runs, { periodLabel: "Bonus", period: "2027-01", kind: "bonus" })).json.items.length, 2);
  assert.equal((await call(c.owner, runs, { periodLabel: "February 2027", period: "2027-02" })).json.items.length, 2, "a bonus doesn't use up a month");
  for (const bad of [{ periodLabel: "   " }, { periodLabel: "x", period: "2027-13" }, { periodLabel: "x", period: "2099-01" }]) assert.equal((await call(c.owner, runs, bad)).status, 400);
});

test("out: a payday names its month and leaves out whoever was paid for it already", async () => {
  const c = await company(1);
  await onPayroll(c, c.staff[0]!);
  c.payroll.left = $("1000");
  const when = new Date(Date.now() - 60_000).toISOString();
  await newRun(c, "By hand", { period: when.slice(0, 7) });
  due(c, when);
  await payrollTick(db);
  assert.equal(c.payroll.sent.length, 1, "what was prepared for the month before payday is paid on it");
  due(c, when);
  await payrollTick(db);
  assert.equal(c.payroll.sent.length, 1, "paid for it already");
  db.prepare("UPDATE payroll_runs SET period = '2020-01' WHERE workspace_id = ?").run(c.id);
  due(c, when);
  await payrollTick(db);
  assert.equal(c.payroll.sent.length, 2);
  const label = new Date(when).toLocaleString("en", { month: "long", year: "numeric", timeZone: "UTC" });
  assert.ok(db.prepare("SELECT 1 FROM payroll_runs WHERE workspace_id = ? AND period_label = ?").get(c.id, label));
});

test("out: people see a payslip once paying starts, not while the run is being prepared", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  await onPayroll(c, ana);
  const run = await newRun(c);
  const mine = async () => (await call(ana, `/workspaces/${c.id}/payroll/mine`)).json.length;
  assert.equal(await mine(), 0);
  await call(c.owner, `/workspaces/${c.id}/payroll/runs/${run.id}/items/${run.items[0]!.id}/start`, {});
  assert.equal(await mine(), 1);
});

test("in: pay is monthly and within reason, and payday within a year", async () => {
  const c = await company(1);
  const add = (body: Record<string, unknown>) => call(c.owner, `/workspaces/${c.id}/employees`, { userId: c.staff[0]!.id, title: "Designer", salary: "100", payFrequency: "monthly", ...body });
  for (const bad of [{ payFrequency: "weekly" }, { salary: "10000001" }, { title: "  " }]) assert.equal((await add(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await add({})).status, 200);
  assert.equal((await call(c.owner, `/workspaces/${c.id}/payroll/schedule`, { nextPayrollAt: "2199-01-01T09:00:00.000Z", auto: true }, "PUT")).status, 400);
});

test("out: a payment to someone else can't mark a payslip paid", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  await onPayroll(c, ana);
  const run = await newRun(c);
  const item = `/workspaces/${c.id}/payroll/runs/${run.id}/items/${run.items[0]!.id}`;
  await call(c.owner, `${item}/start`, {});
  const [wrong, right] = [randomBytes(32).toString("hex"), randomBytes(32).toString("hex")];
  for (const [tx, who] of [[wrong, ben], [right, ana]] as const) {
    treasury.add(tx);
    paidTo.set(tx, who.kp.publicKey());
  }
  assert.notEqual((await call(c.owner, `${item}/result`, { tx: wrong })).status, 200);
  assert.equal((await call(c.owner, `${item}/result`, { tx: right })).status, 200);
});

test("out: the payee is read from the transfer itself, and from nothing else", async () => {
  const { transferPayee } = await import("./workspace-service.ts");
  const { Address, Contract, xdr } = await import("@stellar/stellar-sdk");
  const [from, to] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  const callOf = (fn: string, args: string[]) =>
    new Contract(contract()).call(fn, ...args.map((a) => new Address(a).toScVal())).body().invokeHostFunctionOp().hostFunction().invokeContract();
  assert.equal(transferPayee(callOf("confidential_transfer", [from, to])), to);
  assert.notEqual(transferPayee(callOf("withdraw", [from, to])), to);
  assert.notEqual(transferPayee(callOf("confidential_transfer", [from])), from);
});

test("in: an owner's own claim waits for someone else, and a manager can pass it", async () => {
  const c = await company(1);
  const own = await claim(c, c.owner, "20.00");
  assert.equal(own.json.status, "flagged");
  assert.ok(failed(own, "second_person"));
  assert.notEqual((await call(c.owner, at(c, own.json.id, "approve"), {})).status, 200);
  assert.equal((await call(c.manager, at(c, own.json.id, "approve"), {})).status, 200);
});

test("in: a vendor typed over the receipt's is flagged, and a blank one refused", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const changed = await claim(c, ana, "20.00", { vendor: "Somewhere Else Entirely" });
  assert.equal(changed.json.status, "flagged");
  assert.ok(failed(changed, "vendor_matches_receipt"));
  assert.equal((await typed(c, ana, { vendor: "   ", amount: "5" })).status, 400);
});

test("in: small claims without receipts add up to a person's review", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const seen: string[] = [];
  for (let i = 0; i < 4; i++) seen.push((await typed(c, ana, { vendor: `Cafe ${i}`, amount: "30.00" })).json.status);
  assert.equal(seen[0], "approved");
  assert.ok(seen.includes("flagged"), seen.join());
  const told = db.prepare("SELECT message FROM notifications WHERE workspace_id = ? AND user_id = ?").all(c.id, c.owner.id) as { message: string }[];
  assert.ok(told.length > 0, "the owner hears about automatic approvals");
});

test("in: a claim without a receipt that a manager approved no longer counts as unchecked", async () => {
  const c = await company(1, { receiptRequiredOver: "25" });
  const [ana] = c.staff as [Person];
  assert.equal((await typed(c, ana, { amount: "15.00" })).json.status, "approved");
  const big = await typed(c, ana, { amount: "45.00" });
  assert.equal(big.json.status, "flagged");
  assert.equal((await typed(c, ana, { amount: "6.00" })).json.status, "flagged", "45.00 is still waiting for a person");
  const ok = await approve(c, big.json.id);
  assert.equal(ok.status, 200, ok.json.error);
  assert.equal((await typed(c, ana, { amount: "2.00" })).json.status, "approved", "15 + 6 + 2 is within the limit");
  assert.equal((await typed(c, ana, { amount: "20.00" })).json.status, "flagged", "claims nobody checked still add up");
});

// ===== people who left, managers, made-up receipts, and an edited database ================================

const inviteFrom = async (c: Company, by: Person, role = "employee") => (await call(by, `/workspaces/${c.id}/invites`, { role })).json.code as string;
const accept = (who: Person, code: string) => call(who, `/invites/${code}/accept`, {});
const offboard = (c: Company, who: Person) => call(c.owner, `/workspaces/${c.id}/members/${who.id}/offboard`, {});

test("access: someone who left can't come back on their old link, or on one from before they left", async () => {
  const c = await company(0);
  const [mia, ana] = [await person("Mia"), await person("Ana")];
  const [mias, anas] = [await inviteFrom(c, c.owner, "manager"), await inviteFrom(c, c.owner)];
  assert.equal((await accept(mia, mias)).status, 200);
  assert.equal(await inviteFrom(c, mia), undefined, "not a manager until the owner confirms them");
  assert.equal((await call(c.owner, `/workspaces/${c.id}/members/${mia.id}/approve`, { address: mia.kp.publicKey() })).status, 200);
  assert.equal((await accept(ana, anas)).status, 200);
  assert.equal((await accept(ana, anas)).status, 200, "opening it again while still in changes nothing");
  const [spare, seen, theirs] = [await inviteFrom(c, c.owner, "auditor"), await inviteFrom(c, c.owner), await inviteFrom(c, mia)];

  assert.equal((await offboard(c, mia)).json.cancelledInvites, 2, "the employee links they made or could read");
  assert.equal((await offboard(c, ana)).json.cancelledInvites, 0);
  const shut = async (when: string) => {
    for (const [who, code] of [[mia, mias], [ana, anas], [mia, spare], [mia, seen], [mia, theirs]] as const) assert.ok([404, 409].includes((await accept(who, code)).status), when);
    assert.equal((await call(mia, `/workspaces/${c.id}/payroll/runs`)).status, 403, when);
  };
  await shut("while offboarding");
  // Neither ever set up a wallet, so closing needs no transaction.
  for (const p of [mia, ana]) assert.equal((await call(c.owner, `/workspaces/${c.id}/members/${p.id}/close`, {})).status, 200);
  await shut("once closed");

  // A link made after they left is the company asking them back.
  await pause(2);
  assert.equal((await accept(ana, await inviteFrom(c, c.owner))).status, 200);
});

test("access: someone who comes back waits for approval again, and closing their account again looks at the chain", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  await offboard(c, ana); // registered on chain, and still on the token's allowlist
  await pause(2);
  assert.equal((await accept(ana, await inviteFrom(c, c.owner))).status, 200);
  const r = await call(ana, `/workspaces/${c.id}/members/me/registered`, { tx: null });
  assert.equal(r.status, 403, "still registered on chain from last time, but nobody has approved them yet");
  assert.match(r.json.error, /approve your wallet/);
  await offboard(c, ana);
  // The token's allowlist, with Ana still on it.
  const { simulate, invoke } = NetworkClient.prototype;
  const asked: string[] = [];
  NetworkClient.prototype.simulate = (async (_id: string, method: string) => (asked.push(method), nativeToScVal(true))) as typeof simulate;
  NetworkClient.prototype.invoke = (async (_id: string, method: string) => (asked.push(method), { hash: "removed" })) as unknown as typeof invoke;
  try {
    const closed = await call(c.owner, `/workspaces/${c.id}/members/${ana.id}/close`, {});
    assert.deepEqual([closed.status, closed.json.tx], [200, "removed"]);
    assert.deepEqual(asked, ["allowed", "disallow"], "it looked, and took the wallet off");
  } finally {
    Object.assign(NetworkClient.prototype, { invoke });
    delete (NetworkClient.prototype as { simulate?: unknown }).simulate; // inherited
  }
});

test("out: a manager prepares this month's pay and nothing else, so they can't pay themselves twice or early", async () => {
  const c = await company(1);
  await onPayroll(c, c.manager);
  await onPayroll(c, c.staff[0]!);
  c.payroll.left = $("100000");
  const runs = `/workspaces/${c.id}/payroll/runs`;
  const month = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + n, 1)).toISOString().slice(0, 7);
  for (const more of [{ kind: "bonus" }, { period: month(-1) }, { period: month(1) }, { period: "2020-01" }, { period: "2001-01" }]) {
    const r = await call(c.manager, runs, { periodLabel: "Mine", ...more });
    assert.equal(r.status, 403, JSON.stringify(more));
  }
  const mine = await call(c.manager, runs, { periodLabel: "This month" });
  assert.equal(mine.status, 200, mine.json.error);
  assert.equal((await call(c.manager, runs, { periodLabel: "Again" })).status, 409);
  assert.equal((await call(c.manager, `${runs}/${mine.json.id}/execute-operator`, {})).status, 202);

  // One prepared before this rule: only the owner can pay it.
  const extra = await newRun(c, "Extra", { kind: "bonus" });
  db.prepare("UPDATE payroll_runs SET created_by = ? WHERE id = ?").run(c.manager.id, extra.id);
  assert.equal((await call(c.manager, `${runs}/${extra.id}/execute-operator`, {})).status, 403);
  // Extra pay the owner prepared is the owner's decision; a manager may send it.
  const agreed = await newRun(c, "Year end", { kind: "bonus" });
  assert.equal((await call(c.manager, `${runs}/${agreed.id}/execute-operator`, {})).status, 202);
  for (let i = 0; i < 400 && c.payroll.sent.length < 4; i++) await pause(5);
  assert.equal(c.payroll.sent.length, 4, "this month and the owner's extra run, two people each");
});

test("in: made-up receipts stop at the monthly total the owner sets for one person; the rest go to a manager", async () => {
  const c = await company(2);
  c.allowance.left = $("100000");
  const [ana, ben] = c.staff as [Person, Person];
  for (const cat of ["meals", "travel"]) await setLimits(c, cat, { perClaimMax: "2000", monthlyMax: "9000", autoApproveUnder: "2000" }); // "Within budget"
  assert.equal((await call(c.owner, `/workspaces/${c.id}/auto-approval`, { monthMax: "300" }, "PUT")).status, 200);
  const total = () => (db.prepare("SELECT id, employee_user_id, amount_enc FROM expenses WHERE workspace_id = ? AND employee_user_id = ? AND policy_decision = 'auto_approve'").all(c.id, ana.id) as { id: string; employee_user_id: string; amount_enc: string }[]).reduce((s, r) => s + decAmount(r.amount_enc, of.claim(r)), 0n);
  const older = new Date(Date.now() - 45 * 86_400_000).toISOString().slice(0, 10);
  // Different shops, categories and receipt dates: one total.
  const got: string[] = [];
  for (const [amount, edit] of [["120.00", {}], ["120.00", { category: "travel" }], ["90.00", { date: older }], ["60.00", {}], ["0.01", {}]] as const) {
    const r = await claim(c, ana, amount, edit);
    got.push(r.json.status);
    if (amount === "90.00") assert.match(r.json.summary, /330\.00 would be approved automatically this month, over the 300\.00/);
  }
  assert.deepEqual(got, ["approved", "approved", "flagged", "approved", "flagged"]);
  assert.equal(total(), $("300"));
  assert.equal((await claim(c, ben, "150.00")).json.status, "approved", "everyone has their own");
  assert.deepEqual((await call(ana, `/workspaces/${c.id}/auto-approval`)).json, { monthMax: "3000000000", used: "3000000000", ownerOver: null, newShopOver: "10000000000000", spotCheckPercent: 0 });
  // A person can still approve what is over it, and that doesn't count as automatic.
  const flagged = db.prepare("SELECT id FROM expenses WHERE workspace_id = ? AND employee_user_id = ? AND status = 'flagged' LIMIT 1").get(c.id, ana.id) as { id: string };
  assert.equal((await approve(c, flagged.id)).status, 200);
  assert.equal((await call(ana, `/workspaces/${c.id}/auto-approval`)).json.used, "3000000000");
  // The owner decides how much.
  assert.equal((await call(c.manager, `/workspaces/${c.id}/auto-approval`, { monthMax: "9000" }, "PUT")).status, 403);
  assert.equal((await call(c.owner, `/workspaces/${c.id}/auto-approval`, { monthMax: "0" }, "PUT")).status, 200);
  assert.equal((await claim(c, ben, "5.00")).json.status, "flagged");
  assert.equal((await call(c.owner, `/workspaces/${c.id}/auto-approval`, { monthMax: null }, "PUT")).status, 200);
  assert.equal((await claim(c, ben, "6.00")).json.status, "approved", "no total any more");
});

test("in: a new company pays every claim within budget by itself, and none over it without a person", async () => {
  const c = await company(1);
  db.prepare("UPDATE expense_policies SET auto_default = 1 WHERE workspace_id = ?").run(c.id);
  const [ana] = c.staff as [Person];
  assert.equal((await claim(c, ana, "100.00")).json.status, "approved", "the per-claim limit exactly");
  assert.equal((await claim(c, ana, "100.01")).json.status, "flagged", "one cent over");
  assert.deepEqual((await call(ana, `/workspaces/${c.id}/auto-approval`)).json, { monthMax: null, used: "1000000000", ownerOver: null, newShopOver: "10000000000000", spotCheckPercent: 0 });
  await setLimits(c, "meals", { perClaimMax: "1500", monthlyMax: "4000", autoApproveUnder: "1500", receiptRequiredOver: "0" });
  db.prepare("UPDATE expense_policies SET auto_default = 1 WHERE workspace_id = ?").run(c.id);
  // Every person's own weekly and monthly cap (spending-caps.test.ts) is out of the way here.
  assert.equal((await call(c.owner, `/workspaces/${c.id}/spending-caps/people/${ana.id}`, { roleId: null, week: "9000", month: "9000" }, "PUT")).status, 200);
  assert.equal((await claim(c, ana, "1500.00")).json.status, "approved");
  assert.equal((await claim(c, ana, "1400.00")).json.status, "approved", "no total per person until the owner sets one");
  assert.equal((await claim(c, ana, "1000.01")).json.status, "flagged", "over the category's month a person decides");
  assert.equal((await claim(c, ana, "1000.00")).json.status, "approved", "4,000 exactly");
});

test("out: a payslip or salary changed in the database is never paid", async () => {
  const c = await company(3);
  const [ana, ben, eve] = c.staff as [Person, Person, Person];
  c.payroll.left = $("100000");
  for (const p of [ana, ben, eve]) await onPayroll(c, p);
  const runs = `/workspaces/${c.id}/payroll/runs`;
  const slipOf = (run: string, p: Person) => db.prepare("SELECT i.id, i.amount_enc FROM payroll_items i JOIN employees e ON e.id = i.employee_id WHERE i.run_id = ? AND e.user_id = ?").get(run, p.id) as { id: string; amount_enc: string };

  // Someone else on the company's list as the payee of Ana's payslip; Ben's amount replaced by Eve's.
  const run = await newRun(c);
  db.prepare("UPDATE payroll_items SET recipient_address = ? WHERE id = ?").run(eve.kp.publicKey(), slipOf(run.id, ana).id);
  db.prepare("UPDATE payroll_items SET amount_enc = ? WHERE id = ?").run(slipOf(run.id, eve).amount_enc, slipOf(run.id, ben).id);
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.deepEqual(c.payroll.sent.map((s) => s.to), [eve.kp.publicKey()], "only the untouched payslip");
  const said = (p: Person) => (db.prepare("SELECT error FROM payroll_items WHERE id = ?").get(slipOf(run.id, p).id) as { error: string }).error;
  assert.match(said(ana), /changed outside Ledgerline/);
  assert.match(said(ben), /changed outside Ledgerline/);
  assert.equal((await call(c.owner, `${runs}/${run.id}/items/${slipOf(run.id, ana).id}/start`, {})).status, 409, "nor from the treasury");

  // A salary copied onto another person, or an address swapped before a run is made: no run at all.
  const d = await company(2);
  const [kim, lee] = d.staff as [Person, Person];
  for (const p of [kim, lee]) await onPayroll(d, p);
  const salary = (p: Person) => (db.prepare("SELECT salary_enc AS s FROM employees WHERE workspace_id = ? AND user_id = ?").get(d.id, p.id) as { s: string }).s;
  const kims = salary(kim);
  db.prepare("UPDATE employees SET salary_enc = ? WHERE workspace_id = ? AND user_id = ?").run(salary(lee), d.id, kim.id);
  const post = () => call(d.owner, `/workspaces/${d.id}/payroll/runs`, { periodLabel: "x" });
  assert.equal((await post()).status, 409);
  db.prepare("UPDATE employees SET salary_enc = ? WHERE workspace_id = ? AND user_id = ?").run(kims, d.id, kim.id);
  assert.equal((await call(d.owner, `/workspaces/${d.id}/members/${kim.id}/approve`, { address: kim.kp.publicKey() })).status, 200);
  db.prepare("UPDATE users SET stellar_address = ? WHERE id = ?").run(Keypair.random().publicKey(), kim.id);
  const r = await post();
  assert.equal(r.status, 409);
  assert.match(r.json.error, /wallet isn't the one the owner approved/);
  assert.equal(db.prepare("SELECT 1 FROM payroll_runs WHERE workspace_id = ?").get(d.id), undefined);
  db.prepare("UPDATE users SET stellar_address = ? WHERE id = ?").run(kim.kp.publicKey(), kim.id);
  assert.equal((await post()).status, 200, "put back, it works again");
});

test("access: the database holds nothing that signs anyone in", async () => {
  const [ana, eve] = [await person("Ana"), await person("Eve")];
  const rows = db.prepare("SELECT * FROM user_sessions").all() as { token_hash: string }[];
  assert.ok(!JSON.stringify(rows).includes(ana.token) && !JSON.stringify(rows).includes(ana.token.split(".")[1]!));
  const mine = rows.find((r) => (r as unknown as { user_id: string }).user_id === ana.id)!;
  assert.equal((await call({ ...ana, token: mine.token_hash }, "/me")).status, 401);
  assert.equal((await call({ ...ana, token: `${ana.id}.${mine.token_hash}` }, "/me")).status, 401);
  // Eve points her own session at Ana.
  db.prepare("UPDATE user_sessions SET user_id = ? WHERE user_id = ?").run(ana.id, eve.id);
  assert.equal((await call(eve, "/me")).status, 401);
  assert.equal((await call(ana, "/me")).status, 200);
  assert.equal((await call(ana, "/auth/sign-out", {})).status, 200);
  assert.equal((await call(ana, "/me")).status, 401);
});

test("access: the database doesn't say in words what a claim is worth, and the people who may know still read it", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  await setLimits(c, "meals", { perClaimMax: "432.10", monthlyMax: "765.43", autoApproveUnder: "20.50" });
  const [one, two] = [(await claim(c, ana, "123.45")).json.id as string, (await claim(c, ana, "67.89")).json.id as string];
  const stored = (id: string) => JSON.stringify(db.prepare("SELECT * FROM expenses WHERE id = ?").get(id));
  const listed = async (who: Person, id: string) => {
    const r = await call(who, `/workspaces/${c.id}/expenses`);
    assert.equal(r.status, 200);
    return (r.json as unknown as { id: string; decision_reason: string; checks: { rule: string; pass: boolean; detail: string }[] }[]).find((e) => e.id === id)!;
  };
  const waiting = await listed(ana, one);
  assert.ok(["123.45", "432.10", "765.43"].every((n) => waiting.checks.some((k) => k.detail.includes(n))), JSON.stringify(waiting.checks));
  assert.match(waiting.decision_reason, /20\.50/);
  assert.equal((await call(c.manager, at(c, one, "reject"), { reason: "Over by 23.45, split it" })).status, 200);
  assert.equal((await listed(ana, one)).decision_reason, "Over by 23.45, split it");
  assert.equal((await approve(c, two)).status, 200);
  assert.equal((await listed(ana, two)).decision_reason, "approved by supervisor");
  for (const id of [one, two]) assert.doesNotMatch(stored(id), /123\.45|67\.89|432\.10|765\.43|20\.50|23\.45|supervisor/);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM uploads WHERE workspace_id = ?").all(c.id)), /123\.45|67\.89/);
  assert.match(stored(one), /per-claim|limit/i, "which rules were checked stays readable");

  // Words copied from one claim to another belong to neither.
  db.prepare("UPDATE expenses SET (decision_reason_enc, policy_enc) = (SELECT decision_reason_enc, policy_enc FROM expenses WHERE id = ?) WHERE id = ?").run(one, two);
  assert.equal((await call(c.manager, `/workspaces/${c.id}/expenses`)).status, 409);
});

test("access: a receipt's reading that was swapped in the database is refused, not believed", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  for (const amount of ["45.00", "61.00"]) assert.equal((await claim(c, ana, amount)).status, 200);
  const [one, two] = db.prepare("SELECT id, extraction_enc AS stored FROM uploads WHERE workspace_id = ? ORDER BY rowid").all(c.id) as { id: string; stored: string }[];
  db.prepare("UPDATE uploads SET extraction_enc = ? WHERE id = ?").run(two!.stored, one!.id);
  const r = await call(ana, `/workspaces/${c.id}/expenses`, { uploadId: one!.id, vendor: "Hollybrook", amount: "61.00", date: today, category: "meals" });
  assert.equal(r.status, 409);
  assert.match(r.json.error!, /changed outside Ledgerline/);
  assert.equal((db.prepare("SELECT count(*) AS n FROM expenses WHERE workspace_id = ?").get(c.id) as { n: number }).n, 2);
});

// ===== names, addresses and the sign-in message ============================================================

test("sign-in: the wallet shows the website from our settings, whatever the request says", async () => {
  const ask = async () => ((await (await app.request("/api/auth/challenge", {
    method: "POST",
    headers: { "content-type": "application/json", host: "fake.example", origin: "https://fake.example", "x-forwarded-host": "fake.example", "x-forwarded-for": "10.77.0.1" },
    body: JSON.stringify({ address: Keypair.random().publicKey() }),
  })).json()) as { message: string }).message;
  const before = process.env.APP_URL;
  try {
    process.env.APP_URL = "https://pay.example/app/";
    const message = await ask();
    assert.match(message, /^website: pay\.example$/m);
    assert.ok(!message.includes("fake"));
  } finally {
    if (before === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = before;
  }
  assert.equal(siteName({}), "localhost:5173");
  assert.equal(siteName({ VERCEL: "1", APP_URL: "" }), "ledgerline-stellar.vercel.app");
  assert.equal(siteName({ VERCEL: "1", APP_URL: "pay.example" }), "pay.example");
});

test("team: an employee sees names, and asks for one address at a time to send money", async () => {
  const c = await company(2);
  const [ana, ben] = c.staff as [Person, Person];
  type Row = { user_id: string; display_name: string; stellar_address: string | null; approved_address: string | null; same_name?: boolean };
  const team = async (who: Person) => (await call(who, `/workspaces/${c.id}/members`)).json as unknown as Row[];
  const seen = await team(ana);
  assert.equal(seen.length, 4, "everyone is still listed");
  assert.deepEqual(seen.filter((m) => m.stellar_address).map((m) => m.stellar_address), [ana.kp.publicKey()], "only their own");
  assert.ok(seen.every((m) => m.user_id === ana.id || m.approved_address === null));
  assert.ok((await team(c.owner)).every((m) => m.stellar_address), "the owner sees them all");

  const address = (who: Person, of: string) => call(who, `/workspaces/${c.id}/members/${of}/address`);
  db.prepare("UPDATE memberships SET onchain_status = 'registered' WHERE workspace_id = ? AND user_id = ?").run(c.id, ben.id);
  assert.equal((await address(ana, ben.id)).json.address, ben.kp.publicKey());
  assert.equal((await address(await person("Stranger"), ben.id)).status, 403);
  db.prepare("INSERT OR REPLACE INTO member_approvals (workspace_id, user_id, address, approved_by, approved_at) VALUES (?, ?, ?, ?, ?)").run(c.id, ben.id, Keypair.random().publicKey(), c.owner.id, new Date().toISOString());
  assert.equal((await address(ana, ben.id)).status, 409, "never a wallet other than the one the owner approved");
  db.prepare("UPDATE memberships SET onchain_status = 'pending' WHERE workspace_id = ? AND user_id = ?").run(c.id, ben.id);
  assert.equal((await address(ana, ben.id)).status, 404, "they can't receive money yet");
  let last = 0;
  for (let i = 0; i < 20; i++) last = (await address(ana, ben.id)).status;
  assert.equal(last, 429, "not a way to collect everyone's");
});

test("team: the owner is told when a new person's name looks like someone else's", async () => {
  for (const same of ["ana torres", "Ana  Tórres", "Torres, Ana", "\u0410na T\u043Erres", "Ana\u200B Torres", "AnaTorres"]) assert.equal(nameKey(same), nameKey("Ana Torres"), same);
  assert.equal(nameKey("Iris Lee"), nameKey("lris Lee"), "a small L for a capital i");
  for (const other of ["Ana Torre", "Anna Torres", "Ana"]) assert.notEqual(nameKey(other), nameKey("Ana Torres"), other);
  assert.equal(nameKey("🙂"), "");

  const c = await company(0);
  const join = async (name: string) => {
    const who = await person(name);
    assert.equal((await accept(who, await inviteFrom(c, c.owner))).status, 200);
    const note = (db.prepare("SELECT message FROM notifications WHERE workspace_id = ? AND user_id = ? ORDER BY rowid DESC LIMIT 1").get(c.id, c.owner.id) as { message: string }).message;
    return { who, note };
  };
  const real = await join("Ana Torres");
  assert.doesNotMatch(real.note, /has that name/);
  const copy = await join("\u0410na Torres");
  assert.match(copy.note, /Someone else on Team has that name/);
  assert.doesNotMatch((await join("Ben Okafor")).note, /has that name/);

  const flags = (rows: unknown) => (rows as { display_name: string; same_name?: boolean }[]).filter((m) => m.same_name).length;
  assert.equal(flags((await call(c.owner, `/workspaces/${c.id}/members`)).json), 2);
  assert.equal(flags((await call(copy.who, `/workspaces/${c.id}/members`)).json), 0, "the newcomer isn't told");
});

// ===== pay runs the owner approves on chain ==============================================================

/** A fake SealedPay contract that keeps the real one's rules: what it holds, and what it paid. */
const onChain = new Map<string, SealedClaim>();
const contractPaid: { claimId: string; to: string; amount: bigint }[] = [];
const contractFaults: ("before" | "after")[] = [];
ConfidentialWallet.prototype.allowanceFrom = async function () {
  const a = allowanceOf(this.address);
  return (a.left === null ? null : { v: a.left, status: a.expired ? "expired" : "active" }) as Awaited<ReturnType<ConfidentialWallet["allowanceFrom"]>>;
};
setSealedChain({
  readClaim: async (_ws, _contract, id) => onChain.get(id) ?? null,
  pay: async (_ws, _account, _owner, claimId, payee, amount, blinding) => {
    const claim = onChain.get(claimId);
    if (claim?.status !== "approved" || claim.payee !== payee || !opensTo(claim.commitment, amount, blinding)) throw new Error("the contract refused it");
    const fault = contractFaults.shift();
    if (fault === "before") throw new Error("fetch failed");
    onChain.set(claimId, { ...claim, status: "paid" });
    contractPaid.push({ claimId, to: payee, amount });
    if (fault === "after") throw new Error(`pay confirmation timed out (tx ${"9f".repeat(32)})`);
    return "ab".repeat(32);
  },
  paidTx: async (_ws, _contract, _id, hint) => hint,
});

type Slip = { item: string; claimId: string; payee: string; amount: string; blinding: string; commitment: string; approved: boolean };
type Run = Awaited<ReturnType<typeof newRun>>;
async function approvingCompany(staff: number): Promise<Company> {
  const c = await company(staff);
  db.prepare("INSERT INTO sealed_accounts (workspace_id, contract, secret_enc, status, created_at, code) VALUES (?, ?, ?, 'ready', ?, ?)").run(c.id, contract(), encrypt("1"), now(), SEALED_PAY_WASM_SHA256);
  for (const p of c.staff) await onPayroll(c, p);
  return c;
}
const runPath = (c: Company, run: Run, tail: string) => `/workspaces/${c.id}/payroll/runs/${run.id}/${tail}`;
const offer = async (c: Company, run: Run, signing = true) => {
  const r = await call(c.owner, runPath(c, run, "approval"), { signing });
  assert.equal(r.status, 200, r.json.error);
  return r.json.slips as Slip[];
};
/** What the owner's signature does on chain: all of them, or none. */
const sign = (slips: Slip[]) => {
  assert.ok(slips.every((s) => !onChain.has(s.claimId)), "ClaimExists");
  for (const s of slips) onChain.set(s.claimId, { payee: s.payee, commitment: s.commitment, status: "approved" });
};
const items = (run: Run) => db.prepare("SELECT id, recipient_address AS [to], status, tx_hash, error FROM payroll_items WHERE run_id = ?").all(run.id) as { id: string; to: string; status: string; tx_hash: string | null; error: string | null }[];
const quiet = async (run: Run) => {
  await pause(20);
  for (let i = 0; i < 200 && items(run).some((x) => x.status === "paying"); i++) await pause(5);
  return items(run);
};
const contractPaidTo = (c: Company) => contractPaid.filter((p) => c.staff.some((s) => s.kp.publicKey() === p.to));
const offerExpired = (run: Run) => db.prepare("UPDATE sealed_payslips SET offered_at = '2026-01-01T00:00:00.000Z' WHERE item_id IN (SELECT id FROM payroll_items WHERE run_id = ?)").run(run.id);

test("approved pay: the owner signs once, the contract pays each person once, and the payroll allowance is not touched", async () => {
  const c = await approvingCompany(3);
  const run = await newRun(c);
  assert.equal((await call(c.manager, runPath(c, run, "approval"), { signing: false })).status, 403, "only the owner approves pay");
  const slips = await offer(c, run);
  assert.equal(slips.length, 3);
  for (const s of slips) {
    assert.ok(opensTo(s.commitment, $("100"), s.blinding) && s.amount === String($("100")));
    assert.equal(s.claimId, payslipId(c.owner.kp.publicKey(), s.payee, now().slice(0, 7), 0), "the browser works out the same id");
  }
  assert.equal((await call(c.owner, runPath(c, run, "approved"), {})).status, 409, "a click in the app is not an approval");
  assert.equal(contractPaidTo(c).length, 0);

  assert.deepEqual(await offer(c, run), slips, "asking again changes nothing");
  sign(slips);
  c.payroll.left = $("5000"); // must stay as it is
  assert.equal((await call(c.owner, runPath(c, run, "approved"), {})).status, 202);
  assert.ok((await quiet(run)).every((i) => i.status === "paid"));
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.deepEqual(contractPaidTo(c).map((p) => p.to).sort(), c.staff.map((p) => p.kp.publicKey()).sort());
  assert.equal(c.payroll.sent.length, 0);
  assert.equal((db.prepare("SELECT status FROM payroll_runs WHERE id = ?").get(run.id) as { status: string }).status, "completed");
  assert.equal((await verifyAudit(db, c.id)).ok, true);
});

test("approved pay: a lost answer is found on chain, and nothing approved is paid a second way", async () => {
  const c = await approvingCompany(3);
  const run = await newRun(c);
  sign(await offer(c, run)); // and the owner's tab closes before it can say so
  c.payroll.left = $("5000");
  const start = await call(c.owner, runPath(c, run, `items/${run.items[0]!.id}/start`), {});
  assert.equal(start.status, 409, "not from the treasury");
  assert.match(start.json.error, /approved on chain/);

  contractFaults.push("after", "before");
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.deepEqual(items(run).map((i) => i.status).sort(), ["failed", "failed", "paid"]);
  assert.equal(contractPaidTo(c).length, 2, "the money for two people has left");
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.ok(items(run).every((i) => i.status === "paid"));
  assert.ok(items(run).some((i) => i.tx_hash === "9f".repeat(32)));
  assert.equal(contractPaidTo(c).length, 3);
  assert.equal(c.payroll.sent.length, 0);
});

test("approved pay: while the owner may be signing, nothing is paid another way and the run stays", async () => {
  const c = await approvingCompany(1);
  const run = await newRun(c);
  const start = () => call(c.owner, runPath(c, run, `items/${run.items[0]!.id}/start`), {});
  await offer(c, run, false); // looking at it holds nothing up
  assert.equal((await start()).status, 200);
  assert.deepEqual(await offer(c, run), [], "being paid, so not on offer");
  await call(c.owner, runPath(c, run, `items/${run.items[0]!.id}/result`), { error: "You declined the request in your wallet." });
  const slips = await offer(c, run);
  c.payroll.left = $("5000");
  assert.match((await start()).json.error, /approving this pay run right now/);
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.match(items(run)[0]!.error ?? "", /approving this pay run right now/);
  assert.equal((await call(c.owner, runPath(c, run, "close"), {})).status, 409);
  assert.equal(c.payroll.sent.length, 0);

  // Never signed: once the signature could no longer land, the other ways work again.
  offerExpired(run);
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.equal(items(run)[0]!.status, "paid");
  assert.equal(c.payroll.sent.length, 1);
  assert.deepEqual(await offer(c, run), [], "and what is paid is not on offer");
  assert.ok(!onChain.has(slips[0]!.claimId));
});

test("approved pay: closing a run takes the owner's cancellation on chain, and the month can then be approved afresh", async () => {
  const c = await approvingCompany(2);
  const run = await newRun(c);
  const slips = await offer(c, run);
  sign(slips);
  assert.equal((await call(c.manager, runPath(c, run, "close"), {})).status, 409);
  for (const s of slips) onChain.set(s.claimId, { ...onChain.get(s.claimId)!, status: "rejected" });
  assert.equal((await call(c.owner, runPath(c, run, "close"), {})).status, 200);
  assert.equal(items(run).length, 0);

  const again = await newRun(c);
  const next = await offer(c, again);
  assert.equal(next.length, 2);
  assert.ok(next.every((s) => !slips.some((old) => old.claimId === s.claimId)), "a cancelled id is never used again");
  sign(next);
  assert.equal((await call(c.owner, runPath(c, again, "approved"), {})).status, 202);
  assert.ok((await quiet(again)).every((i) => i.status === "paid"));
  assert.equal(contractPaidTo(c).length, 2);
});

test("approved pay: someone who left, or whose wallet changed, is not paid", async () => {
  const c = await approvingCompany(3);
  const run = await newRun(c);
  const [left, moved] = c.staff as [Person, Person, Person];
  sign(await offer(c, run));
  db.prepare("UPDATE memberships SET status = 'offboarded' WHERE workspace_id = ? AND user_id = ?").run(c.id, left.id);
  db.prepare("INSERT INTO member_approvals (workspace_id, user_id, address, approved_by, approved_at) VALUES (?, ?, ?, ?, ?)").run(c.id, moved.id, Keypair.random().publicKey(), c.owner.id, now());
  assert.equal((await call(c.owner, runPath(c, run, "approved"), {})).status, 202);
  const after = await quiet(run);
  assert.match(after.find((i) => i.to === left.kp.publicKey())!.error ?? "", /no longer on payroll/);
  assert.match(after.find((i) => i.to === moved.kp.publicKey())!.error ?? "", /does not match the wallet/);
  assert.equal(contractPaidTo(c).length, 1);
});

test("approved pay: a second run can't reuse a month the chain already holds, and extra pay is its own", async () => {
  const c = await approvingCompany(1);
  const first = await newRun(c);
  sign(await offer(c, first));
  assert.equal((await call(c.owner, runPath(c, first, "approved"), {})).status, 202);
  await quiet(first);
  // A server that lost its records (or lies about them) prepares the same month again.
  db.prepare("UPDATE payroll_runs SET period = '2020-01' WHERE id = ?").run(first.id);
  const again = await newRun(c);
  const refused = await call(c.owner, runPath(c, again, "approval"), { signing: false });
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /already has an approved payslip/);
  const kept = () => (db.prepare("SELECT count(*) AS n FROM sealed_payslips WHERE item_id = ?").get(first.items[0]!.id) as { n: number }).n;
  assert.equal(kept(), 1, "the first run's record stays");
  db.prepare("DELETE FROM sealed_payslips WHERE item_id = ?").run(first.items[0]!.id);
  assert.equal((await call(c.owner, runPath(c, again, "approval"), { signing: false })).status, 409, "the chain alone is enough");

  const extra = await newRun(c, "Bonus", { kind: "bonus" });
  sign(await offer(c, extra));
  assert.equal((await call(c.owner, runPath(c, extra, "approved"), {})).status, 202);
  assert.ok((await quiet(extra)).every((i) => i.status === "paid"));
});

test("approved pay: on payday the owner is asked, unless money is set aside for paying without them", async () => {
  const [asks, pays] = [await approvingCompany(1), await approvingCompany(1)];
  pays.payroll.left = $("5000");
  for (const c of [asks, pays]) due(c, new Date(Date.now() - 60_000).toISOString());
  await payrollTick(db);
  const notes = (c: Company) => (db.prepare("SELECT message FROM notifications WHERE workspace_id = ? AND user_id = ?").all(c.id, c.owner.id) as { message: string }[]).map((n) => n.message);
  assert.ok(notes(asks).some((m) => /Approve it and everyone is paid/.test(m)), notes(asks).join());
  assert.equal(asks.payroll.sent.length, 0);
  assert.equal(pays.payroll.sent.length, 1);
});

test("approved pay: a company on an earlier contract keeps the other two ways", async () => {
  const c = await approvingCompany(1);
  db.prepare("UPDATE sealed_accounts SET code = NULL WHERE workspace_id = ?").run(c.id);
  const run = await newRun(c);
  assert.equal((await call(c.owner, runPath(c, run, "approval"), { signing: false })).status, 409);
  assert.equal((await call(c.owner, `/workspaces/${c.id}`)).json.sealed.payroll, false);
  c.payroll.left = $("5000");
  await executeRunWithOperator(db, c.id, run.id, "test");
  assert.equal(c.payroll.sent.length, 1);
});

// ===== claims waiting for money to be set aside ==========================================================

const { payWaitingClaims } = await import("./routes/expenses.ts");
const AGENT = "expense-agent (money set aside)";

/** Leave only these companies able to pay, so that a round over every company is about them alone. */
const onlyThese = (...cs: Company[]) => db.prepare(`UPDATE workspaces SET operators_status = 'pending' WHERE id NOT IN (${cs.map(() => "?").join(",")})`).run(...cs.map((c) => c.id));
/** Count the payments tried from this company's claim money from here on. */
function watch(t: TestContext, c: Company): () => number {
  const m = t.mock.method(ConfidentialWallet.prototype, "payFromAllowance").mock;
  return () => m.calls.filter((k) => allowanceOf((k.this as ConfidentialWallet).address) === c.allowance).length;
}
const audited = (c: Company, id: string, action: string) =>
  (db.prepare("SELECT body_json FROM audit_events WHERE workspace_id = ? ORDER BY seq").all(c.id) as { body_json: string }[])
    .map((r) => JSON.parse(r.body_json) as { actor: string; action: string; subject: string })
    .filter((e) => e.subject === id && e.action === action);
const waitingNotices = (c: Company) => (db.prepare("SELECT count(*) AS n FROM notifications WHERE workspace_id = ? AND user_id = ? AND message LIKE 'Expense reimbursement waiting%'").get(c.id, c.owner.id) as { n: number }).n;
/** A claim within budget that was approved and couldn't be paid. */
async function waitingClaim(c: Company, who: Person, amount = "40.00"): Promise<string> {
  const id = (await claim(c, who, amount)).json.id as string;
  const e = await settled(c, id);
  assert.equal(e.status, "approved", e.payment_error ?? "");
  assert.ok(e.payment_error);
  return id;
}
async function becomesPaid(c: Company, id: string) {
  for (let i = 0; i < 400 && row(id).status !== "paid"; i++) await pause(5);
  return settled(c, id);
}

test("waiting: a claim that found nothing set aside is paid by itself once the owner sets enough aside, and only once", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const id = await waitingClaim(c, ana);
  c.allowance.left = $("40");
  onlyThese(c);
  await payWaitingClaims(db); // as the minute scheduler calls it
  await payWaitingClaims(db);
  const e = row(id);
  assert.deepEqual([e.status, e.payment_error], ["paid", null]);
  assert.deepEqual(c.allowance.sent, [{ to: ana.kp.publicKey(), amount: $("40"), tx: e.tx_hash }]);
  assert.deepEqual(audited(c, id, "expense.paid").map((a) => a.actor), [AGENT]);
});

test("waiting: right after setting money aside, the owner or a manager can have the waiting claims paid at once", async () => {
  for (const role of ["owner", "manager"] as const) {
    const c = await company(1);
    const id = await waitingClaim(c, c.staff[0]!);
    c.allowance.left = $("100");
    const r = await call(c[role], `/workspaces/${c.id}/expenses/pay-waiting`, {});
    assert.equal(r.status, 202, role);
    const e = await becomesPaid(c, id);
    assert.equal(e.status, "paid", role);
    assert.deepEqual(c.allowance.sent.map((s) => [s.amount, s.tx]), [[$("40"), e.tx_hash]]);
    assert.deepEqual(audited(c, id, "expense.paid").map((a) => a.actor), [AGENT]);
  }
});

test("waiting: an employee or an auditor can't start the waiting payments", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const auditor = await person("Audra");
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES (?, ?, 'auditor', 'registered', ?)").run(c.id, auditor.id, now());
  const id = await waitingClaim(c, ana);
  c.allowance.left = $("100");
  for (const who of [ana, auditor]) assert.equal((await call(who, `/workspaces/${c.id}/expenses/pay-waiting`, {})).status, 403);
  await pause(50);
  assert.equal(row(id).status, "approved");
  assert.equal(c.allowance.sent.length, 0);
});

test("waiting: starting one company's payments leaves every other company's claims alone", async () => {
  const [mine, other] = [await company(1), await company(1)];
  const a = await waitingClaim(mine, mine.staff[0]!);
  const b = await waitingClaim(other, other.staff[0]!);
  mine.allowance.left = other.allowance.left = $("100");
  onlyThese(mine, other);
  assert.equal((await call(mine.owner, `/workspaces/${mine.id}/expenses/pay-waiting`, {})).status, 202);
  assert.equal((await becomesPaid(mine, a)).status, "paid");
  await pause(50);
  assert.equal(row(b).status, "approved");
  assert.equal(other.allowance.sent.length, 0);
});

test("waiting: two rounds at the same moment pay each claim once", async () => {
  const c = await company(2);
  const ids = [await waitingClaim(c, c.staff[0]!), await waitingClaim(c, c.staff[1]!)];
  c.allowance.left = $("200");
  await Promise.all([payWaitingClaims(db, c.id), payWaitingClaims(db, c.id)]);
  for (const id of ids) {
    assert.equal((await settled(c, id)).status, "paid");
    assert.equal(audited(c, id, "expense.paid").length, 1);
  }
  assert.equal(c.allowance.sent.length, 2);
  assert.equal(c.allowance.left, $("120"));
});

test("waiting: while too little is set aside, nothing is tried and the owner is told only once", async (t) => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("10");
  const id = await waitingClaim(c, ana);
  const before = row(id);
  const tries = watch(t, c);
  for (let i = 0; i < 3; i++) await payWaitingClaims(db, c.id);
  assert.equal(tries(), 0);
  assert.deepEqual(row(id), before);
  assert.equal(audited(c, id, "expense.payment_failed").length, 1);
  assert.equal(waitingNotices(c), 1);
  const seen = (await call(ana, `/workspaces/${c.id}/expenses`)).json as unknown as { id: string; payment_error: string }[];
  assert.equal(seen.find((e) => e.id === id)!.payment_error, "The owner will pay it.");
});

test("waiting: a payment the contract turns down again and again adds no second log entry or notice", async (t) => {
  const c = await company(1);
  c.allowance.left = $("10");
  const id = await waitingClaim(c, c.staff[0]!);
  // What is read as left is out of date: it looks like enough, the contract knows better.
  t.mock.method(ConfidentialWallet.prototype, "allowanceFrom", async () => ({ v: $("500"), status: "active" }));
  const tries = watch(t, c);
  for (let i = 0; i < 3; i++) await payWaitingClaims(db, c.id);
  assert.equal(tries(), 3);
  assert.equal(row(id).status, "approved");
  assert.equal(audited(c, id, "expense.payment_failed").length, 1);
  assert.equal(waitingNotices(c), 1);
});

test("waiting: how much is still set aside shows in nothing an employee can read", async (t) => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("37.13");
  const id = await waitingClaim(c, ana);
  await payWaitingClaims(db, c.id);
  // And once more with the contract itself doing the refusing.
  t.mock.method(ConfidentialWallet.prototype, "allowanceFrom", async () => ({ v: $("500"), status: "active" }));
  await payWaitingClaims(db, c.id);
  assert.equal(row(id).status, "approved");
  const readable = JSON.stringify([
    (await call(ana, `/workspaces/${c.id}/expenses`)).json,
    (await call(ana, `/workspaces/${c.id}/notifications`)).json,
    db.prepare("SELECT message FROM notifications WHERE workspace_id = ?").all(c.id),
    db.prepare("SELECT body_json FROM audit_events WHERE workspace_id = ?").all(c.id),
  ]);
  assert.match(readable, /allowance is too small for this payment/);
  for (const amount of ["37.13", String($("37.13"))]) assert.ok(!readable.includes(amount), amount);
});

test("waiting: a large claim that doesn't fit doesn't hold up a smaller, newer one", async (t) => {
  const c = await company(2);
  const big = seed(c, c.staff[0]!, "90", "approved");
  const small = seed(c, c.staff[1]!, "40", "approved");
  c.allowance.left = $("45");
  const tries = watch(t, c);
  await payWaitingClaims(db, c.id);
  assert.deepEqual([row(big).status, row(small).status], ["approved", "paid"]);
  assert.equal(tries(), 1);
  assert.equal(out(c), $("40"));
});

test("waiting: when only one of two claims fits, the older is paid and the newer isn't tried", async (t) => {
  const c = await company(2);
  const newer = seed(c, c.staff[0]!, "40", "approved");
  const older = seed(c, c.staff[1]!, "40", "approved");
  db.prepare("UPDATE expenses SET created_at = '2026-12-23T02:00:00.000Z' WHERE id = ?").run(newer);
  db.prepare("UPDATE expenses SET created_at = '2026-12-23T01:00:00.000Z' WHERE id = ?").run(older);
  c.allowance.left = $("50");
  const tries = watch(t, c);
  await payWaitingClaims(db, c.id);
  assert.deepEqual([row(older).status, row(newer).status], ["paid", "approved"]);
  assert.equal(row(newer).payment_error, null);
  assert.equal(tries(), 1);
});

for (const [what, set] of [
  ["nothing is set aside", () => {}],
  ["what was set aside has expired", (a: Allowance) => ((a.left = $("500")), (a.expired = true))],
] as [string, (a: Allowance) => void][]) {
  test(`waiting: when ${what}, no payment is tried`, async (t) => {
    const c = await company(1);
    const id = seed(c, c.staff[0]!, "40", "approved");
    set(c.allowance);
    const tries = watch(t, c);
    await payWaitingClaims(db, c.id);
    assert.equal(tries(), 0);
    assert.deepEqual({ ...row(id) }, { status: "approved", tx_hash: null, payment_error: null });
    assert.equal(audited(c, id, "expense.payment_failed").length, 0);
  });
}

test("waiting: a claim approved before the company's wallets were ready is paid once they are", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("100");
  db.prepare("UPDATE workspaces SET operators_status = 'pending' WHERE id = ?").run(c.id);
  const id = (await claim(c, ana, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).status, "failed");
  assert.match(row(id).payment_error!, /^expense operator not ready/);
  await payWaitingClaims(db, c.id);
  assert.equal(row(id).status, "failed");
  assert.equal(c.allowance.sent.length, 0);
  db.prepare("UPDATE workspaces SET operators_status = 'ready' WHERE id = ?").run(c.id);
  await payWaitingClaims(db, c.id);
  assert.equal(row(id).status, "paid");
  assert.equal(out(c), $("40"));
});

test("waiting: a claim once marked failed because the wallets weren't ready is paid, and other failed claims are left to a person", async (t) => {
  const c = await company(2);
  const early = seed(c, c.staff[0]!, "40", "failed");
  const broken = seed(c, c.staff[1]!, "30", "failed");
  db.prepare("UPDATE expenses SET payment_error = 'expense operator not ready (pending)' WHERE id = ?").run(early);
  db.prepare("UPDATE expenses SET payment_error = 'fetch failed' WHERE id = ?").run(broken);
  c.allowance.left = $("100");
  const tries = watch(t, c);
  await payWaitingClaims(db, c.id);
  assert.equal(row(early).status, "paid");
  assert.deepEqual({ ...row(broken) }, { status: "failed", tx_hash: null, payment_error: "fetch failed" });
  assert.equal(tries(), 1);
});

test("waiting: a claim whose payment was already sent isn't sent again by itself", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push("before"); // signed and noted, then the connection broke
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).status, "failed");
  assert.deepEqual([row(id).payment_error, waitingNotices(c)], ["fetch failed", 1], "failed at once, with no more tries");
  const tries = watch(t, c);
  await payWaitingClaims(db, c.id);
  db.prepare("UPDATE expenses SET status = 'approved' WHERE id = ?").run(id);
  const before = row(id);
  await payWaitingClaims(db, c.id);
  assert.equal(tries(), 0);
  assert.deepEqual(row(id), before);
});

test("waiting: a payment the network rejected is tried again by itself, once it can no longer land", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push("before", "before");
  onlyThese(c);
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).status, "failed");
  const tries = watch(t, c);
  const round = async () => {
    await settleLostPayments(db);
    await payWaitingClaims(db);
  };
  t.after(() => (settledChain = true));

  settledChain = false; // it may still land, however long ago it was tried
  triedAgo(id, 1000 * MINUTE);
  await round();
  await payWaitingClaims(db, c.id);
  assert.equal(tries(), 0);

  settledChain = true; // the second try is rejected as well, and counts as the second
  await round();
  assert.deepEqual([tries(), row(id).status, triesLeft(id)], [1, "failed", 2]);
  triedAgo(id, 4 * MINUTE);
  await round();
  assert.equal(tries(), 1, "it rests before the third");
  triedAgo(id, 6 * MINUTE);
  await round();
  assert.deepEqual([tries(), row(id).status], [2, "paid"]);
  await round();
  assert.deepEqual([tries(), out(c), waitingNotices(c)], [2, $("40"), 1]);
});

test("waiting: a payment that went through after all, though its answer was lost, is recorded and never sent again", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push("after");
  onlyThese(c);
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).status, "failed");
  const tries = watch(t, c);
  triedAgo(id, 1000 * MINUTE);
  await payWaitingClaims(db); // before anyone has looked it up
  assert.deepEqual([tries(), row(id).status], [0, "failed"]);
  await settleLostPayments(db);
  await payWaitingClaims(db);
  assert.deepEqual([tries(), row(id).status, out(c)], [0, "paid", $("40")]);
});

test("waiting: a payment the network keeps rejecting is left to a person after five more tries", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push(...Array<string>(7).fill("before"));
  onlyThese(c);
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  await settled(c, id);
  const tries = watch(t, c);
  for (let i = 0; i < 8; i++) {
    triedAgo(id, 1000 * MINUTE);
    await settleLostPayments(db);
    await payWaitingClaims(db);
  }
  assert.deepEqual([tries(), row(id).status, triesLeft(id), out(c), waitingNotices(c)], [5, "failed", null, 0n, 1]);
});

test("waiting: rejected, flagged and paid claims are never touched", async (t) => {
  const c = await company(1);
  const ids = ["rejected", "flagged", "paid"].map((status) => seed(c, c.staff[0]!, "10", status));
  c.allowance.left = $("100");
  const before = ids.map((id) => ({ ...row(id) }));
  const tries = watch(t, c);
  await payWaitingClaims(db, c.id);
  assert.equal(tries(), 0);
  assert.deepEqual(ids.map((id) => ({ ...row(id) })), before);
});

test("waiting: a claimant who left and has no wallet any more doesn't stop the round", async () => {
  const [c, next] = [await company(2), await company(1)];
  const [gone, ben] = c.staff as [Person, Person];
  const lost = seed(c, gone, "40", "approved");
  const after = seed(c, ben, "30", "approved");
  const theirs = seed(next, next.staff[0]!, "20", "approved");
  assert.equal((await offboard(c, gone)).status, 200);
  db.prepare("UPDATE memberships SET onchain_status = 'removed' WHERE workspace_id = ? AND user_id = ?").run(c.id, gone.id);
  c.allowance.left = next.allowance.left = $("100");
  onlyThese(c, next);
  await payWaitingClaims(db);
  await payWaitingClaims(db); // what was behind it in the same company may wait for the next round
  assert.equal(row(lost).status, "failed");
  assert.match(row(lost).payment_error!, /no payout address/);
  assert.deepEqual([row(after).status, row(theirs).status], ["paid", "paid"]);
  assert.equal(out(c), $("30"));
});

test("waiting: one company whose money can't be read doesn't stop the next company's payments", async (t) => {
  const [down, next] = [await company(1), await company(1)];
  const a = seed(down, down.staff[0]!, "40", "approved");
  const b = seed(next, next.staff[0]!, "40", "approved");
  down.allowance.left = next.allowance.left = $("100");
  onlyThese(down, next);
  const read = ConfidentialWallet.prototype.allowanceFrom;
  t.mock.method(ConfidentialWallet.prototype, "allowanceFrom", async function (this: ConfidentialWallet, owner: string) {
    if (allowanceOf(this.address) === down.allowance) throw new Error("rpc unavailable");
    return read.call(this, owner);
  });
  t.mock.method(Math, "random", () => 0); // so the broken one is looked at first
  const logged = t.mock.method(console, "error", () => {}).mock;
  await payWaitingClaims(db);
  assert.deepEqual([row(a).status, row(b).status], ["approved", "paid"]);
  assert.equal(logged.callCount(), 1);
});

test("waiting: a claim in yen isn't counted as dollars against the month until someone approves it in dollars", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  c.allowance.left = $("500");
  const yen = seed(c, ana, "2500", "flagged");
  db.prepare("UPDATE expenses SET foreign_currency = 'JPY' WHERE id = ?").run(yen);

  const small = await claim(c, ana, "9.00");
  assert.equal(small.json.status, "approved", small.json.summary);
  assert.equal((await settled(c, small.json.id)).status, "paid");
  assert.ok(!(small.json.checks as { rule: string }[]).some((k) => k.rule === "monthly_max_incl_pending"), "waiting yen aren't counted either");

  const r = await call(c.manager, at(c, yen, "approve"), { amount: "100" });
  assert.equal(r.status, 200, r.json.error);
  for (let i = 0; i < 400 && row(yen).status !== "paid"; i++) await pause(5);
  assert.equal(row(yen).status, "paid");
  // 9 and 100 dollars are used up now, so 45 more doesn't fit in 150.
  const next = await claim(c, ana, "45.00");
  assert.notEqual(next.json.status, "approved", next.json.summary);
  assert.equal(out(c), $("109"));
});

/** As if the last try had been this long ago. */
const triedAgo = (id: string, ms: number) => db.prepare("UPDATE expenses SET paying_since = ? WHERE id = ?").run(new Date(Date.now() - ms).toISOString(), id);
const MINUTE = 60_000;

for (const [after, start] of [
  ["an automatic approval", async (c: Company) => (await claim(c, c.staff[0]!, "40.00")).json.id as string],
  [
    "a manager's approval",
    async (c: Company) => {
      const id = seed(c, c.staff[0]!, "40", "flagged");
      assert.equal((await approve(c, id)).status, 200);
      return id;
    },
  ],
  [
    "a click on Pay",
    async (c: Company) => {
      const id = seed(c, c.staff[0]!, "40", "approved");
      assert.equal((await pay(c, id)).status, 202);
      return id;
    },
  ],
] as [string, (c: Company) => Promise<string>][]) {
  test(`waiting: a payment after ${after} that fails before anything is sent is tried again a minute later, and the owner hears of it once`, async () => {
    const c = await company(1);
    c.allowance.left = $("100");
    c.allowance.faults.push("fetch failed");
    onlyThese(c);
    const id = await start(c);
    const e = await settled(c, id);
    assert.deepEqual([e.status, e.payment_error], ["failed", "fetch failed"]);
    assert.equal(waitingNotices(c), 1);
    assert.equal(audited(c, id, "expense.payment_failed").length, 1);
    await payWaitingClaims(db);
    assert.equal(c.allowance.sent.length, 0, "not before the minute is over");

    triedAgo(id, MINUTE + 1000);
    await payWaitingClaims(db);
    await payWaitingClaims(db);
    assert.deepEqual([row(id).status, row(id).payment_error], ["paid", null]);
    assert.equal(c.allowance.sent.length, 1);
    assert.equal(waitingNotices(c), 1);
  });
}

test("waiting: the scheduler's own round pays a claim whose pause is over, without any request, and leaves one that is still pausing", async (t) => {
  const [due, resting] = [await company(1), await company(1)];
  const ids: string[] = [];
  for (const c of [due, resting]) {
    c.allowance.left = $("100");
    c.allowance.faults.push("fetch failed");
    const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
    assert.equal((await settled(c, id)).payment_error, "fetch failed");
    ids.push(id);
  }
  const [dueId, restingId] = ids as [string, string];
  onlyThese(due, resting);
  triedAgo(dueId, MINUTE + 1000);

  t.after(startPayrollScheduler(db, 10)); // stops the timer, whether or not what follows holds
  assert.equal((await becomesPaid(due, dueId)).status, "paid");
  assert.equal(due.allowance.sent.length, 1);
  assert.deepEqual([row(restingId).status, row(restingId).payment_error, resting.allowance.sent.length], ["failed", "fetch failed", 0]);
});

test("waiting: whoever has just set money aside doesn't wait for the next try", async () => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push("fetch failed");
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).status, "failed");
  await payWaitingClaims(db, c.id);
  assert.equal(row(id).status, "paid");
});

// Versions up to 22 December 2026 didn't note a payment before sending it, so an unpaid claim of theirs may be a paid one.
const handedIn = (id: string, at: string) => db.prepare("UPDATE expenses SET created_at = ? WHERE id = ?").run(at, id);
const listed = async (c: Company, id: string) =>
  ((await call(c.manager, `/workspaces/${c.id}/expenses`)).json as unknown as { id: string; by_hand: boolean }[]).find((e) => e.id === id)!;

test("waiting: a claim from before payments were noted is never paid by itself, only when a person pays it", async (t) => {
  const c = await company(3);
  const [short, failed, since] = [seed(c, c.staff[0]!, "40", "approved"), seed(c, c.staff[1]!, "30", "failed"), seed(c, c.staff[2]!, "20", "approved")];
  db.prepare("UPDATE expenses SET pay_tries = 1, payment_error = 'fetch failed' WHERE id = ?").run(failed);
  handedIn(short, "2026-12-22T23:59:59.999Z");
  handedIn(failed, "2026-12-01T09:00:00.000Z");
  handedIn(since, "2026-12-23T00:00:00.000Z");
  onlyThese(c);
  c.allowance.left = $("100");
  const tries = watch(t, c);
  await payWaitingClaims(db);
  await payWaitingClaims(db, c.id);
  assert.deepEqual([short, failed, since].map((id) => row(id).status), ["approved", "failed", "paid"]);
  assert.equal(tries(), 1);
  assert.deepEqual([(await listed(c, short)).by_hand, (await listed(c, failed)).by_hand, (await listed(c, since)).by_hand], [true, true, false]);

  for (const id of [short, failed]) {
    assert.equal((await pay(c, id)).status, 202);
    assert.equal((await becomesPaid(c, id)).status, "paid");
  }
  assert.equal(out(c), $("90"));
});

const triesLeft = (id: string) => (db.prepare("SELECT pay_tries FROM expenses WHERE id = ?").get(id) as { pay_tries: number | null }).pay_tries;

test("waiting: a payment is tried again after 1, 5, 15, 60 and 240 minutes, and then left to a person", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push(...Array<string>(6).fill("rpc unavailable"));
  onlyThese(c);
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  await settled(c, id);
  const tries = watch(t, c);
  for (const [i, minutes] of [1, 5, 15, 60, 240].entries()) {
    assert.deepEqual([row(id).status, row(id).payment_error, triesLeft(id)], ["failed", "rpc unavailable", i + 1]);
    triedAgo(id, minutes * MINUTE - 5000);
    await payWaitingClaims(db);
    assert.equal(tries(), i, `tried before ${minutes} minutes were over`);
    triedAgo(id, minutes * MINUTE + 1000);
    await payWaitingClaims(db);
    assert.equal(tries(), i + 1, `not tried after ${minutes} minutes`);
  }
  assert.deepEqual([row(id).status, row(id).payment_error, triesLeft(id)], ["failed", "rpc unavailable", null]);

  triedAgo(id, 1000 * MINUTE);
  await payWaitingClaims(db);
  await payWaitingClaims(db, c.id);
  assert.equal(tries(), 5);
  assert.equal(waitingNotices(c), 1);
  assert.equal(audited(c, id, "expense.payment_failed").length, 1);
});

test("waiting: a payment the contract refuses gets one more try and no second notice", async (t) => {
  const refusal = "simulate confidential_transfer_from failed: HostError: Error(Contract, #12)";
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push(refusal, refusal);
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).payment_error, refusal);
  const tries = watch(t, c);
  for (let i = 0; i < 3; i++) await payWaitingClaims(db, c.id);
  assert.equal(tries(), 1);
  assert.deepEqual([row(id).status, row(id).payment_error, triesLeft(id)], ["failed", refusal, null]);
  assert.equal(waitingNotices(c), 1);
  assert.equal(audited(c, id, "expense.payment_failed").length, 1);
});

test("waiting: once the allowance has run out in between, the count of tries starts again", async () => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push("fetch failed", "fetch failed");
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  await settled(c, id);
  await payWaitingClaims(db, c.id);
  assert.equal(triesLeft(id), 2);

  c.allowance.left = $("10");
  assert.equal((await pay(c, id)).status, 202);
  assert.match((await settled(c, id)).payment_error!, /allowance is too small for this payment/);
  assert.deepEqual([row(id).status, triesLeft(id)], ["approved", null]);
  c.allowance.left = $("100");
  c.allowance.faults.push("fetch failed");
  assert.equal((await pay(c, id)).status, 202);
  assert.equal((await settled(c, id)).payment_error, "fetch failed");
  assert.equal(triesLeft(id), 1);
});

test("waiting: when the money is gone by the next try, the owner is told that once and the claim waits for more", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push("fetch failed");
  onlyThese(c);
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  assert.equal((await settled(c, id)).payment_error, "fetch failed");

  // The amount set aside is read first: nothing is tried while it is short, and nothing more is said.
  c.allowance.left = $("10");
  triedAgo(id, MINUTE + 1000);
  const tries = watch(t, c);
  for (let i = 0; i < 2; i++) await payWaitingClaims(db);
  assert.deepEqual([row(id).status, tries(), waitingNotices(c)], ["failed", 0, 1]);

  // Short only once it is tried: now the claim waits for money, and the owner hears that too.
  t.mock.method(ConfidentialWallet.prototype, "allowanceFrom", async () => ({ v: $("500"), status: "active" }), { times: 1 });
  await payWaitingClaims(db);
  assert.equal(row(id).status, "approved");
  assert.match(row(id).payment_error!, /allowance is too small for this payment/);
  await payWaitingClaims(db);
  assert.equal(waitingNotices(c), 2);
  assert.equal(audited(c, id, "expense.payment_failed").length, 2);

  c.allowance.left = $("40");
  await payWaitingClaims(db);
  assert.deepEqual([row(id).status, c.allowance.sent.length], ["paid", 1]);
});

test("waiting: while what is set aside can't be read, a claim that failed before isn't tried and loses none of its tries", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push("fetch failed");
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  const before = { ...(await settled(c, id)) };
  assert.equal(before.payment_error, "fetch failed");
  const logged = t.mock.method(console, "error", () => {}).mock;
  const read = t.mock.method(ConfidentialWallet.prototype, "allowanceFrom", async () => {
    throw new Error("fetch failed");
  });
  const tries = watch(t, c);
  await payWaitingClaims(db, c.id);
  assert.equal(tries(), 0);
  assert.deepEqual({ ...row(id) }, before);
  assert.ok(logged.calls.some((k) => /can't be read this time/.test(String(k.arguments[0]))));

  read.mock.restore();
  await payWaitingClaims(db, c.id);
  assert.equal(row(id).status, "paid");
});

test("waiting: rejecting a claim that couldn't be paid clears what was said about its payment", async () => {
  const c = await company(1);
  const id = await waitingClaim(c, c.staff[0]!);
  assert.equal((await call(c.manager, at(c, id, "reject"), { reason: "Already paid in cash." })).status, 200);
  assert.deepEqual([row(id).status, row(id).payment_error], ["rejected", null]);
});

test("waiting: a claim whose amount can't be read is logged and doesn't stop the newer ones", async (t) => {
  const c = await company(2);
  const broken = seed(c, c.staff[0]!, "40", "approved");
  const fine = seed(c, c.staff[1]!, "30", "approved");
  db.prepare("UPDATE expenses SET amount_enc = 'spoilt', created_at = '2026-12-23T00:00:00.000Z' WHERE id = ?").run(broken);
  c.allowance.left = $("100");
  const logged = t.mock.method(console, "error", () => {}).mock;
  await payWaitingClaims(db, c.id);
  assert.deepEqual([row(broken).status, row(fine).status], ["approved", "paid"]);
  assert.ok(logged.calls.some((k) => String(k.arguments[0]).includes(broken)));
});

test("waiting: after a payment fails, the company's next claim waits for another round", async (t) => {
  const c = await company(2);
  const ids = c.staff.map((p) => seed(c, p, "40", "approved"));
  c.allowance.left = $("100");
  c.allowance.faults.push("fetch failed");
  const tries = watch(t, c);
  await payWaitingClaims(db, c.id);
  assert.equal(tries(), 1);
  assert.deepEqual(ids.map((id) => row(id).status), ["failed", "approved"]);
});

test("waiting: with more companies than one round looks at, the newest claim is still paid and no company is left out for good", async (t) => {
  const others: Company[] = [];
  for (let i = 0; i < 13; i++) {
    const c = await company(1);
    const id = seed(c, c.staff[0]!, "40", "approved");
    db.prepare("UPDATE expenses SET created_at = ? WHERE id = ?").run(new Date(Date.UTC(2026, 11, 23, 0, i)).toISOString(), id);
    others.push(c);
  }
  const newest = await company(1);
  onlyThese(newest, ...others);
  const random = t.mock.method(Math, "random").mock;
  for (const start of [0, 0.5, 0.99]) {
    random.mockImplementation(() => start);
    newest.allowance.left = $("40");
    const id = seed(newest, newest.staff[0]!, "40", "approved");
    await payWaitingClaims(db);
    assert.equal(row(id).status, "paid", `random ${start}`);
  }

  const read = t.mock.method(ConfidentialWallet.prototype, "allowanceFrom").mock;
  for (let i = 0; i < others.length; i++) {
    random.mockImplementation(() => i / others.length);
    const before = read.callCount();
    await payWaitingClaims(db);
    assert.ok(read.callCount() - before <= 10, `one round asked about ${read.callCount() - before} companies`);
  }
  const looked = new Set(read.calls.map((k) => allowanceOf((k.this as ConfidentialWallet).address)));
  assert.deepEqual(others.filter((c) => !looked.has(c.allowance)).map((c) => c.id), []);
});

test("waiting: amounts in what the owner's browser says about a failed payment are neither kept nor shown", async () => {
  const c = await company(1);
  const [ana] = c.staff as [Person];
  const id = seed(c, ana, "40", "approved");
  assert.equal((await call(c.owner, at(c, id, "direct"), {})).status, 200);
  // An amount that no time of day in the log could contain.
  const error = "Not enough in the private balance: this needs 40.00 tUSDC and 7712.34 is available.";
  assert.equal((await call(c.owner, at(c, id, "direct/failed"), { error })).status, 200);
  assert.equal(row(id).status, "approved");
  assert.match(row(id).payment_error!, /\[amount hidden\] is available/);
  const readable = JSON.stringify([(await call(ana, `/workspaces/${c.id}/expenses`)).json, db.prepare("SELECT body_json FROM audit_events WHERE workspace_id = ?").all(c.id)]);
  assert.ok(!readable.includes("7712.34"));
});

test("waiting: a claim that another round tried after this one listed it is left to its own rest", async (t) => {
  const c = await company(2);
  const first = await waitingClaim(c, c.staff[0]!);
  const second = await waitingClaim(c, c.staff[1]!);
  c.allowance.left = $("200");
  const real = ConfidentialWallet.prototype.payFromAllowance;
  // While the first is being paid, somebody else's try at the second fails.
  t.mock.method(ConfidentialWallet.prototype, "payFromAllowance", function (this: ConfidentialWallet, ...args: Parameters<typeof real>) {
    db.prepare("UPDATE expenses SET status = 'failed', payment_error = 'fetch failed', pay_tries = 1, paying_since = ? WHERE id = ?").run(now(), second);
    return real.apply(this, args);
  });
  await payWaitingClaims(db, c.id);
  assert.equal(row(first).status, "paid");
  assert.deepEqual([row(second).status, row(second).payment_error], ["failed", "fetch failed"]);
  assert.equal(c.allowance.sent.length, 1);
});

// ---- a server cut off in the middle of a claim payment ----

const cutOffNotices = (c: Company) =>
  (db.prepare("SELECT message FROM notifications WHERE workspace_id = ? AND user_id = ? AND message LIKE 'An expense payment was cut off%' ORDER BY rowid").all(c.id, c.owner.id) as { message: string }[]).map((n) => n.message);
const gaveUpNotices = (c: Company) =>
  (db.prepare("SELECT count(*) AS n FROM notifications WHERE workspace_id = ? AND user_id = ? AND message LIKE 'An expense still isn''t paid%'").get(c.id, c.owner.id) as { n: number }).n;
/** What the server does every minute, as far as claims go. */
const minuteRound = async () => {
  recoverInterruptedPayments(db, 20 * MINUTE);
  await settleLostPayments(db);
  await payWaitingClaims(db);
};
/** Start a real payment that never comes back, as when the server is stopped in the middle of it. Returns how to let it go on. */
async function hangs(t: TestContext, c: Company, id: string): Promise<(e: Error) => void> {
  let fail!: (e: Error) => void;
  const m = t.mock.method(ConfidentialWallet.prototype, "payFromAllowance", () => new Promise<string>((_, no) => (fail = no)), { times: 1 });
  assert.equal((await pay(c, id)).status, 202);
  for (let i = 0; i < 400 && m.mock.callCount() === 0; i++) await pause(5);
  assert.deepEqual([m.mock.callCount(), row(id).status], [1, "paying"]);
  return fail;
}

for (const [when, note] of [
  ["before it was signed", null],
  ["after it was signed, and never arrived", { hash: "cd".repeat(32), at: 1, until: 2 }],
] as const)
  test(`cut off: a payment cut off ${when} is paid once by itself, and the owner is told`, async (t) => {
    const c = await company(1);
    c.allowance.left = $("100");
    onlyThese(c);
    const id = seed(c, c.staff[0]!, "40", "paying");
    db.prepare("UPDATE expenses SET pay_tries = 1, sent_json = ? WHERE id = ?").run(note && JSON.stringify(note), id);
    const tries = watch(t, c);
    triedAgo(id, 19 * MINUTE);
    await minuteRound();
    assert.deepEqual([row(id).status, tries(), cutOffNotices(c).length], ["paying", 0, 0], "it may still be under way");

    triedAgo(id, 21 * MINUTE);
    await minuteRound();
    await minuteRound();
    assert.deepEqual([row(id).status, row(id).payment_error, tries(), out(c)], ["paid", null, 1, $("40")]);
    assert.equal(cutOffNotices(c).length, 1);
    assert.match(cutOffNotices(c)[0]!, /paid again by itself/);
    assert.equal(audited(c, id, "expense.payment_failed").length, 1);
  });

test("cut off: a payment that arrived before the server stopped is recorded, not sent again", async (t) => {
  const c = await company(1);
  c.allowance.left = $("60");
  onlyThese(c);
  const id = seed(c, c.staff[0]!, "40", "paying");
  const hash = randomBytes(32).toString("hex");
  c.allowance.sent.push({ to: c.staff[0]!.kp.publicKey(), amount: $("40"), tx: hash });
  db.prepare("UPDATE expenses SET pay_tries = 1, sent_json = ? WHERE id = ?").run(JSON.stringify({ hash, at: 1, until: 2 }), id);
  triedAgo(id, 21 * MINUTE);
  const tries = watch(t, c);
  await minuteRound();
  await minuteRound();
  assert.deepEqual([row(id).status, row(id).tx_hash, tries(), c.allowance.sent.length], ["paid", hash, 0, 1]);
});

test("cut off: while the payment could still arrive, nothing is sent", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  onlyThese(c);
  const id = seed(c, c.staff[0]!, "40", "paying");
  db.prepare("UPDATE expenses SET pay_tries = 1, sent_json = ? WHERE id = ?").run(JSON.stringify({ hash: "ef".repeat(32), at: 1, until: 2 }), id);
  triedAgo(id, 21 * MINUTE);
  const tries = watch(t, c);
  t.after(() => (settledChain = true));
  settledChain = false;
  await minuteRound();
  await minuteRound();
  assert.deepEqual([row(id).status, tries()], ["failed", 0]);
  settledChain = true;
  await minuteRound();
  assert.deepEqual([row(id).status, tries(), out(c)], ["paid", 1, $("40")]);
});

test("cut off: a claim whose payment stops the server every time is left to a person after five more tries", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  onlyThese(c);
  const id = seed(c, c.staff[0]!, "40", "approved");
  let stop!: (e: Error) => void;
  const m = t.mock.method(ConfidentialWallet.prototype, "payFromAllowance", () => new Promise<string>((_, no) => (stop = no))).mock;
  assert.equal((await pay(c, id)).status, 202);
  let round: Promise<void> = Promise.resolve();
  for (let i = 1; i <= 6; i++) {
    for (let k = 0; k < 400 && m.callCount() < i; k++) await pause(5);
    // The sixth is the last one, so nothing is left to count.
    assert.deepEqual([m.callCount(), row(id).status, triesLeft(id)], [i, "paying", i <= 5 ? i : null]);
    triedAgo(id, 1000 * MINUTE);
    recoverInterruptedPayments(db, 20 * MINUTE);
    assert.equal(row(id).status, "failed");
    assert.equal(cutOffNotices(c).length, i);
    assert.match(cutOffNotices(c).at(-1)!, i <= 5 ? /paid again by itself/ : /Open Expenses to pay it again/);
    stop(new Error("the server stopped")); // frees the account, as a restart does
    await round;
    await pause(10);
    round = payWaitingClaims(db);
  }
  await round;
  assert.deepEqual([m.callCount(), row(id).status, triesLeft(id)], [6, "failed", null]);
});

test("cut off: what the owner was paying from the treasury is never paid by itself, and the owner is told", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  onlyThese(c);
  const id = seed(c, c.staff[0]!, "40", "approved");
  assert.equal((await call(c.owner, at(c, id, "direct"), {})).status, 200);
  triedAgo(id, 6 * MINUTE);
  const tries = watch(t, c);
  await minuteRound();
  await minuteRound();
  assert.deepEqual([row(id).status, tries()], ["failed", 0]);
  assert.equal(cutOffNotices(c).length, 1);
  assert.match(cutOffNotices(c)[0]!, /Open Expenses to pay it again/);
});

test("cut off: a claim from before payments were noted is left to a person", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  onlyThese(c);
  const id = seed(c, c.staff[0]!, "40", "paying");
  db.prepare("UPDATE expenses SET pay_tries = 1 WHERE id = ?").run(id);
  handedIn(id, "2026-12-22T09:00:00.000Z");
  triedAgo(id, 21 * MINUTE);
  const tries = watch(t, c);
  await minuteRound();
  assert.deepEqual([row(id).status, tries()], ["failed", 0]);
  assert.match(cutOffNotices(c)[0]!, /Open Expenses to pay it again/);
});

test("cut off: a payment that comes back after it was given up on doesn't say 'failed' over a paid claim", async (t) => {
  const c = await company(1);
  c.allowance.left = $("100");
  onlyThese(c);
  const id = seed(c, c.staff[0]!, "40", "approved");
  const comeBack = await hangs(t, c, id);
  // Another server gave up on it, and it was paid since.
  db.prepare("UPDATE expenses SET status = 'paid', tx_hash = ? WHERE id = ?").run("aa".repeat(32), id);
  comeBack(new Error("fetch failed"));
  await pause(50);
  assert.deepEqual([row(id).status, row(id).payment_error, waitingNotices(c)], ["paid", null, 0]);
});

test("waiting: when the tries are used up, the owner is told once that a person has to pay it", async () => {
  const c = await company(1);
  c.allowance.left = $("100");
  c.allowance.faults.push(...Array<string>(6).fill("rpc unavailable"));
  onlyThese(c);
  const id = (await claim(c, c.staff[0]!, "40.00")).json.id as string;
  await settled(c, id);
  for (let i = 1; i <= 7; i++) {
    assert.equal(gaveUpNotices(c), i <= 5 ? 0 : 1, `before round ${i}`);
    triedAgo(id, 1000 * MINUTE);
    await payWaitingClaims(db);
  }
  assert.deepEqual([row(id).status, triesLeft(id), gaveUpNotices(c), waitingNotices(c)], ["failed", null, 1, 1]);
});
