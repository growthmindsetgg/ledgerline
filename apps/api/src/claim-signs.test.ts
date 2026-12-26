/**
 * Four signs that send a claim to a manager: something on it that can't be real, one order claimed in parts, a large first
 * claim from a shop nobody has approved, and one person's warnings adding up. Each is tried as somebody after money would,
 * and as somebody honest would. Claude is a stub: these tests say what the code does with its answer, not how good it is.
 */
import { randomBytes } from "node:crypto";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import "./made-up-deployment.ts";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "on";
const { openDb, now } = await import("./db.ts");
const { encrypt } = await import("./crypto.ts");
const { buildApp } = await import("./app.ts");
const { withWallets, signedTexts } = await import("./test-wallets.ts");
const { sep53Digest } = await import("./auth.ts");
const { extractWithRules, setExtractionClient } = await import("./extract.ts");
const { textPdf } = await import("./pdf.ts");
const db = openDb();
const app = withWallets(buildApp(db));

type Said = { verdict: string; rule: string | null; reason: string; unreal?: string | null };
const FINE: Said = { verdict: "allowed", rule: null, reason: "A work cost.", unreal: null };
let says = FINE;
setExtractionClient({
  messages: {
    parse: async (p: { system: string }) => {
      // The rules read the receipts here; only the check of the claim itself is answered.
      if (!p.system.startsWith("You check one expense claim")) throw new Error("not in these tests");
      return { model: "claude-opus-5-5", usage: { input_tokens: 700, output_tokens: 60 }, stop_reason: "end_turn", parsed_output: says };
    },
  },
} as unknown as Pick<Anthropic, "messages">);

interface Person { id: string; token: string }
let people = 0;
async function call(who: Person | null, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const r = await app.request(`/api${path}`, {
    method,
    headers: { ...(body instanceof FormData ? {} : { "content-type": "application/json" }), "x-forwarded-for": `198.51.100.${++people % 250}`, ...(who ? { authorization: `Bearer ${who.token}` } : {}) },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as any };
}
async function person(name: string): Promise<Person> {
  const kp = Keypair.random();
  const ch = (await call(null, "/auth/challenge", { address: kp.publicKey() })).json;
  const v = (await call(null, "/auth/verify", { address: kp.publicKey(), signature: kp.sign(sep53Digest(ch.message)).toString("base64"), nonce: ch.nonce, displayName: name })).json;
  return { id: v.user.id, token: v.token };
}
let c: { id: string; w: string; owner: Person; mina: Person; ana: Person; ben: Person };
beforeEach(async () => {
  const id = `ws_${randomBytes(6).toString("hex")}`;
  const [owner, mina, ana, ben] = [await person("Olivia"), await person("Mina"), await person("Ana"), await person("Ben")];
  const [key, contract] = [() => encrypt(Keypair.random().secret()), () => StrKey.encodeContract(randomBytes(32))];
  db.prepare(
    "INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at) VALUES (?, 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, ?)",
  ).run(id, owner.id, contract(), contract(), key(), key(), key(), now());
  for (const [p, role] of [[owner, "owner"], [mina, "manager"], [ana, "employee"], [ben, "employee"]] as const)
    db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES (?, ?, ?, 'registered', ?)").run(id, p.id, role, now());
  c = { id, w: `/workspaces/${id}`, owner, mina, ana, ben };
  const limits = { perClaimMax: "300", monthlyMax: "9000", receiptRequiredOver: "9000", autoApproveUnder: "300" };
  assert.equal((await call(owner, `${c.w}/spending-limits`, { categories: { office: limits, travel: limits } }, "PUT")).status, 200);
  says = FINE;
});
const today = now().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);
const claim = async (who: Person, vendor: string, amount: string, more: object = {}) => (await call(who, `${c.w}/expenses`, { vendor, amount, date: today, category: "travel", description: "To a client", ...more })).json;
/** One invoice of an order, uploaded as a PDF and sent as it reads. */
async function invoice(who: Person, amount: string, o: { order?: string; day?: number; shop?: string } = {}) {
  const date = daysAgo(o.day ?? 0);
  const lines = [o.shop ?? "Corrigan Pinboards", "INVOICE", `Date: ${date}`, ...(o.order === undefined ? ["Your order: 7714"] : o.order ? [o.order] : []), `Office panels ${amount}`, `Total ${amount}`];
  const form = new FormData();
  form.append("file", new File([new Uint8Array(textPdf(lines))], "invoice.pdf", { type: "application/pdf" }));
  const up = (await call(who, `${c.w}/expenses/extract`, form)).json;
  return (await call(who, `${c.w}/expenses`, { uploadId: up.uploadId, vendor: o.shop ?? "Corrigan Pinboards", amount, date, category: "office", description: "Panels" })).json;
}
const act = async (who: Person, id: string, what: string, body: object = {}) => assert.equal((await call(who, `${c.w}/expenses/${id}/${what}`, body)).status, 200);
const failed = (r: any) => r.checks.filter((k: any) => !k.pass && k.severity !== "note").map((k: any) => k.rule);
const why = (r: any, rule: string) => r.checks.find((k: any) => k.rule === rule && !k.pass)?.detail;
const anyShop = () => call(c.owner, `${c.w}/spending-limits`, { newShopOver: "100000" }, "PUT");

// ----- something that can't be real ---------------------------------------------------

test("what can't be real goes to a manager with the reason, and is never rejected for it", async () => {
  says = { ...FINE, unreal: "The ticket is for the year 1742." };
  const r = await claim(c.ana, "Harbour Rail", "40");
  assert.deepEqual([r.status, failed(r)], ["flagged", ["looks_real"]]);
  assert.equal(why(r, "looks_real"), "Something here doesn't look right: The ticket is for the year 1742.");
  await act(c.mina, r.id, "approve");

  for (const unreal of [null, "", "  "]) {
    says = { ...FINE, unreal };
    assert.equal((await claim(c.ana, `Harbour Cabs ${"abc"[[null, "", "  "].indexOf(unreal)]}way`, "12")).status, "approved");
  }
  // An answer without it, as from a call that was cut short, says nothing either way.
  says = { verdict: "allowed", rule: null, reason: "A taxi." };
  assert.ok(!(await claim(c.ana, "Quay Cabs", "12")).checks.some((k: any) => k.rule === "looks_real"));
});

test("a claim rejected as personal still tells the manager what looked unreal, once its sender asks", async () => {
  says = { verdict: "personal", rule: null, reason: "A night out.", unreal: "Brunch for vampires." };
  const r = await claim(c.ana, "Fang and Daughters", "40");
  assert.equal(r.status, "rejected");
  await act(c.ana, r.id, "ask", { note: "A themed client event" });
  const e = (await call(c.mina, `${c.w}/expenses`)).json.find((x: any) => x.id === r.id);
  assert.deepEqual([e.status, failed(e)], ["flagged", ["asked", "looks_real", "company_policy"]]);
});

// ----- one order in parts --------------------------------------------------------------

test("one order over three days: the part that takes it over the limit waits", async () => {
  await anyShop();
  assert.equal((await invoice(c.ana, "135.00", { day: 3 })).status, "approved");
  assert.equal((await invoice(c.ana, "129.60", { day: 2 })).status, "approved");
  const third = await invoice(c.ana, "140.40", { day: 1 });
  assert.deepEqual([third.status, failed(third)], ["flagged", ["order_in_parts"]]);
  assert.equal(why(third, "order_in_parts"), "With 264.60 already claimed for the same order this comes to 405.00, over the per-claim limit of 300.00");
});

test("one order shared between two people waits whatever the amounts, so neither can work out the other's claim", async () => {
  await anyShop();
  assert.equal((await invoice(c.ana, "200.00")).status, "approved");
  const [small, large] = [await invoice(c.ben, "5.00"), await invoice(c.ben, "150.00")];
  for (const r of [small, large]) {
    assert.equal(r.status, "flagged");
    assert.equal(why(r, "order_in_parts"), "Another team member already claimed under this order number");
    assert.doesNotMatch(JSON.stringify(r), /200\.00|205\.00|350\.00/);
  }
});

test("the same order number says nothing for another shop, another order or an old one", async () => {
  await anyShop();
  assert.equal((await invoice(c.ana, "200.00", { day: 40 })).status, "approved");
  assert.equal((await invoice(c.ana, "201.00")).status, "approved", "40 days later");
  assert.equal((await invoice(c.ben, "202.00", { shop: "Marchbank Supply" })).status, "approved");
  assert.equal((await invoice(c.ben, "203.00", { order: "Your order: 8820", day: 1 })).status, "approved");
});

test("order numbers: what counts as one", () => {
  const on = (line: string) => extractWithRules(["Corrigan Pinboards", line, "Panels 20.00", "Total 20.00"].join("\n")).orderNo;
  for (const [line, no] of [["Your order: 7714", "7714"], ["Order #A-1042", "A1042"], ["Booking reference: QX7F2K", "QX7F2K"], ["Order no. 000123456", "123456"]] as const) assert.equal(on(line), no, line);
  // A kitchen's number for the day, a date, a sum and a word are not.
  for (const line of ["Order #42", "Order no. 0017", "Order date: 2026-12-07", "Order: 2026-12-07", "Order: 1250.00", "Order: takeaway", "In order 7714"]) assert.equal(on(line), undefined, line);
  const t0 = Date.now();
  on(`Order ${"#: ".repeat(6000)}`);
  on(`Order no${".".repeat(1900)}${"a-".repeat(3000)}`);
  assert.ok(Date.now() - t0 < 1000, "a crafted line can't keep the server busy");
});

// ----- a new shop ------------------------------------------------------------------------

test("a new shop: small claims are paid, a large one waits, and once a person approves one the shop is known to everybody", async () => {
  assert.equal((await claim(c.ana, "Tarn Hotel", "100")).status, "approved", "up to the amount");
  const large = await claim(c.ben, "Moor Hotel", "100.01");
  assert.deepEqual([large.status, failed(large)], ["flagged", ["new_shop"]]);
  assert.equal(why(large, "new_shop"), 'Nobody here has approved a claim from "Moor Hotel" yet, and this is over the 100.00 for a new shop');
  await act(c.mina, large.id, "approve");
  assert.equal((await claim(c.ana, "MOOR HOTEL Ltd", "250")).status, "approved");
});

test("a new shop can't be introduced with small claims nobody looked at", async () => {
  assert.equal((await claim(c.ana, "Larkspur Studio", "60", { date: daysAgo(3) })).status, "approved");
  const r = await claim(c.ana, "Larkspur Studio", "55");
  assert.deepEqual(failed(r), ["new_shop"]);
  assert.match(why(r, "new_shop"), /with 60\.00 already claimed from it this is over the 100\.00/);
  // Nor by a claim a manager turned down.
  await act(c.mina, r.id, "reject", { reason: "Which studio?" });
  assert.ok(failed(await claim(c.ana, "Larkspur Studio", "70", { date: daysAgo(1) })).includes("new_shop"));
  assert.equal((await claim(c.ben, "Larkspur Studio", "30", { date: daysAgo(2) })).status, "approved", "somebody else's small claim is their own");
});

test("only the owner sets the amount, with a signature, and everybody can read it", async () => {
  const get = async (who: Person) => (await call(who, `${c.w}/auto-approval`)).json.newShopOver;
  assert.equal(await get(c.ana), "1000000000", "100 until the owner says otherwise");
  assert.equal((await call(c.mina, `${c.w}/spending-limits`, { newShopOver: "5000" }, "PUT")).status, 403);
  assert.equal((await buildApp(db).request(`/api${c.w}/spending-limits`, { method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${c.owner.token}` }, body: '{"newShopOver":"5000"}' })).status, 428);
  assert.equal((await call(c.owner, `${c.w}/spending-limits`, { newShopOver: "0" }, "PUT")).status, 200);
  assert.match(signedTexts.at(-1)!, /a manager checks the first claims from a new shop over 0/);
  assert.equal(await get(c.ana), "0");
  assert.match(why(await claim(c.ana, "Tarn Cabs", "3"), "new_shop"), /every new shop goes to a manager first/);
  for (const bad of ["-1", "abc", null]) assert.equal((await call(c.owner, `${c.w}/spending-limits`, { newShopOver: bad }, "PUT")).status, 400);
});

// ----- warnings adding up ------------------------------------------------------------------

test("after three warnings in a month a clean claim goes to a manager too, until those are cleared", async () => {
  says = { ...FINE, unreal: "Dehydrated water." };
  const odd = [];
  for (const shop of ["Alder", "Birch", "Cedar"]) odd.push(await claim(c.ana, `${shop} Supplies`, "20"));
  says = FINE;
  const next = await claim(c.ana, "Quay Cabs", "12");
  assert.deepEqual([next.status, failed(next)], ["flagged", ["repeat_warnings"]]);
  assert.equal(why(next, "repeat_warnings"), "3 other claims this month had something to check, so a manager looks at this one too");
  assert.equal((await claim(c.ben, "Quay Cabs", "12.50")).status, "approved", "nobody else is held for them");

  await act(c.ana, odd[0].id, "withdraw");
  assert.deepEqual(failed(await claim(c.ana, "Moor Cabs", "12")), ["repeat_warnings"], "taking a claim back doesn't clear it");
  await act(c.mina, odd[1].id, "approve");
  assert.equal((await claim(c.ana, "Tarn Cabs", "12")).status, "approved", "a manager saw that one and it was fine");
});

test("a limit, a missing receipt and last month's warnings are not counted", async () => {
  for (const shop of ["Alder", "Birch", "Cedar"]) assert.deepEqual(failed(await claim(c.ana, `${shop} Hotel`, "150")), ["new_shop"]);
  assert.equal((await claim(c.ana, "Quay Cabs", "12")).status, "approved");
  says = { ...FINE, unreal: "Dehydrated water." };
  for (const shop of ["Alder", "Birch", "Cedar"]) await claim(c.ana, `${shop} Supplies`, "20");
  db.prepare("UPDATE expenses SET created_at = '2020-01-15T00:00:00.000Z' WHERE workspace_id = ? AND vendor LIKE '% Supplies'").run(c.id);
  says = FINE;
  assert.equal((await claim(c.ana, "Moor Cabs", "12")).status, "approved");
});

// ----- picked at random ------------------------------------------------------------------

const spot = (spotCheckPercent: unknown) => call(c.owner, `${c.w}/spending-limits`, { spotCheckPercent }, "PUT");

test("no claim is picked at random until the owner asks for it", async () => {
  assert.equal((await call(c.ana, `${c.w}/auto-approval`)).json.spotCheckPercent, 0);
  for (let i = 0; i < 5; i++) assert.equal((await claim(c.ana, `Quay Cabs ${"abcde"[i]}way`, "12")).status, "approved");
});

test("a claim picked at random waits for a manager, says so, and is no warning against its sender", async () => {
  assert.equal((await spot(100)).status, 200);
  for (let i = 0; i < 4; i++) {
    const r = await claim(c.ana, `Quay Cabs ${"abcd"[i]}way`, "12", { date: daysAgo(i) });
    assert.deepEqual([r.status, failed(r)], ["flagged", ["spot_check"]], "never more_warnings, however many are picked");
    assert.equal(why(r, "spot_check"), "Picked at random for a manager to check. Nothing looks wrong with it");
    if (!i) await act(c.mina, r.id, "approve");
  }
});

test("only claims that nothing else holds are picked", async () => {
  await spot(100);
  says = { ...FINE, unreal: "The ticket is for the year 1742." };
  assert.deepEqual(failed(await claim(c.ana, "Harbour Rail", "40")), ["looks_real"]);
  says = { verdict: "personal", rule: null, reason: "A night out.", unreal: null };
  const r = await claim(c.ana, "The Lantern", "30");
  assert.deepEqual([r.status, failed(r)], ["rejected", ["company_policy"]]);
});

test("taking back a picked claim and sending it again doesn't get it past the manager", async () => {
  await spot(100);
  const r = await claim(c.ana, "Quay Cabs", "12");
  await act(c.ana, r.id, "withdraw");
  await spot(0);
  assert.equal((await claim(c.ana, "Quay Cabs", "12")).status, "flagged");
});

test("the share is a whole number from 0 to 100, set by the owner alone", async () => {
  for (const bad of [-1, 101, 2.5, "10", null]) assert.equal((await spot(bad)).status, 400, String(bad));
  assert.equal((await call(c.mina, `${c.w}/spending-limits`, { spotCheckPercent: 0 }, "PUT")).status, 403);
  assert.equal((await spot(15)).status, 200);
  assert.equal((await call(c.ana, `${c.w}/auto-approval`)).json.spotCheckPercent, 15);
});
