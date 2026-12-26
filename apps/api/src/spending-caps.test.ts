/** Weekly and monthly spending caps through the real routes: what goes through, what waits for a person, who may set them. */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { withWallets } from "./test-wallets.ts";
import "./made-up-deployment.ts";
import { ConfidentialWallet, parseAmount } from "@ledgerline/core";

globalThis.fetch = (async () => {
  throw new Error("no network in this test");
}) as typeof fetch;
net.Socket.prototype.connect = function (this: net.Socket) {
  this.destroy(new Error("no network in this test"));
  return this;
} as typeof net.Socket.prototype.connect;
Object.assign(process.env, { LEDGERLINE_DB: ":memory:", LEDGERLINE_DATA_KEY: Buffer.alloc(32, 7).toString("base64"), LEDGERLINE_AI: "off" });

const { openDb, now } = await import("./db.ts");
const { buildApp } = await import("./app.ts");
const { sep53Digest } = await import("./auth.ts");
const { encAmount, encrypt, of } = await import("./crypto.ts");
const { textPdf } = await import("./pdf.ts");
const { listAudit, verifyAudit } = await import("./audit.ts");
const { capPeriods } = await import("./payday.ts");

// No money is set aside in these companies, so an approved claim stays approved.
ConfidentialWallet.prototype.payFromAllowance = async function () {
  throw Object.assign(new Error("no delegation (never set, or revoked)"), { name: "DelegationNotFoundError" });
};

const db = openDb(":memory:");
const app = withWallets(buildApp(db));
const $ = parseAmount;
const units = (v: string) => $(v).toString();

type Person = { kp: Keypair; ip: string; token: string; id: string };
let people = 0;
const call = async (who: Person | null, path: string, body?: unknown, method = body === undefined ? "GET" : "POST", ip = who?.ip) => {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { ...(body instanceof FormData ? {} : { "content-type": "application/json" }), ...(ip ? { "x-forwarded-for": ip } : {}), ...(who ? { authorization: `Bearer ${who.token}` } : {}) },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};
async function person(name: string): Promise<Person> {
  const kp = Keypair.random();
  const ip = `10.9.${++people >> 8}.${people & 255}`;
  const { message } = (await call(null, "/auth/challenge", { address: kp.publicKey() }, "POST", ip)).json;
  const r = await call(null, "/auth/verify", { address: kp.publicKey(), signature: kp.sign(sep53Digest(message)).toString("base64"), displayName: name }, "POST", ip);
  return { kp, ip, token: r.json.token, id: r.json.user.id };
}

interface Company { id: string; owner: Person; manager: Person; ana: Person }
let companies = 0;
/** Every category lets 5,000 a claim and 50,000 a month through by itself, so only the caps can stop a claim. */
async function company(): Promise<Company> {
  const id = `ws_caps_${++companies}`;
  const [owner, manager, ana] = [await person("Olivia"), await person("Mina"), await person("Ana")];
  const contract = () => StrKey.encodeContract(randomBytes(32));
  const secret = () => encrypt(Keypair.random().secret());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, operators_status, created_at)
     VALUES (?, 'Acme', ?, ?, ?, 1, 1, ?, ?, ?, 'ready', ?)`,
  ).run(id, owner.id, contract(), contract(), secret(), secret(), secret(), now());
  for (const [p, role] of [[owner, "owner"], [manager, "manager"], [ana, "employee"]] as const)
    db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES (?, ?, ?, 'registered', ?)").run(id, p.id, role, now());
  for (const cat of ["meals", "travel"]) await ok(call(owner, `/workspaces/${id}/expense-policies/${cat}`, { perClaimMax: "5000", monthlyMax: "50000", receiptRequiredOver: "5000", autoApproveUnder: "5000" }, "PUT"));
  await ok(call(owner, `/workspaces/${id}/spending-limits`, { newShopOver: "1000000" }, "PUT")); // new shops: claim-signs.test.ts
  return { id, owner, manager, ana };
}
async function ok(r: ReturnType<typeof call>) {
  const { status, json } = await r;
  assert.equal(status, 200, json.error);
  return json;
}

let shops = 0;
async function claim(c: Company, who: Person, amount: string, edit: Record<string, unknown> = {}) {
  const form = new FormData();
  const lines = [`Hollybrook Kitchen ${++shops}`, `Date: ${now().slice(0, 10)}`, `Lunch ${amount}`, `Total ${amount}`];
  form.append("file", new File([new Uint8Array(textPdf(lines))], "receipt.pdf", { type: "application/pdf" }));
  const up = await ok(call(who, `/workspaces/${c.id}/expenses/extract`, form));
  const { vendor, amount: read, date, category } = up.extraction;
  const r = await ok(call(who, `/workspaces/${c.id}/expenses`, { uploadId: up.uploadId, vendor, amount: read, date, category, ...edit }));
  return { id: r.id as string, status: r.status as string, stopped: r.checks.filter((k: any) => k.rule.endsWith("_cap") && !k.pass).map((k: any) => k.rule) as string[] };
}
const caps = (c: Company, who: Person) => ok(call(who, `/workspaces/${c.id}/spending-caps`));
const setPerson = (c: Company, who: Person, week: string | null, month: string | null, roleId: string | null = null, by = c.owner) =>
  call(by, `/workspaces/${c.id}/spending-caps/people/${who.id}`, { roleId, week, month }, "PUT");
const sentAt = (id: string, at: string) => db.prepare("UPDATE expenses SET created_at = ? WHERE id = ?").run(at, id);
const left = (p: any) => [p.person.week.left, p.person.month.left];

test("within both caps a claim is approved by itself and no manager hears of it; the balance goes down at once", async () => {
  const c = await company();
  await ok(setPerson(c, c.ana, "100", "300"));
  assert.deepEqual(left(await caps(c, c.ana)), [units("100"), units("300")]);
  const a = await claim(c, c.ana, "60.00");
  assert.deepEqual([a.status, a.stopped], ["approved", []]);
  assert.equal((await claim(c, c.ana, "40.00")).status, "approved", "up to the cap exactly");
  assert.deepEqual(left(await caps(c, c.ana)), ["0", units("200")]);
  const asked = db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE workspace_id = ? AND user_id = ? AND message LIKE '%approval%'").get(c.id, c.manager.id) as { n: number };
  assert.equal(asked.n, 0);
});

test("past the week but not the month: a manager decides, and only the approval makes it count", async () => {
  const c = await company();
  await ok(setPerson(c, c.ana, "100", "1000"));
  await claim(c, c.ana, "90.00");
  const over = await claim(c, c.ana, "10.01");
  assert.deepEqual([over.status, over.stopped], ["flagged", ["weekly_cap"]]);
  let mine = await caps(c, c.ana);
  assert.deepEqual([mine.person.week.used, mine.person.week.waiting], [units("90"), units("10.01")], "waiting, not spent");
  assert.equal((await claim(c, c.ana, "10.00")).status, "approved", "a waiting claim holds nothing back");

  const seen = await ok(call(c.manager, `/workspaces/${c.id}/expenses/${over.id}/caps`));
  assert.deepEqual([seen.person.week.used, seen.person.week.left], [units("100"), "0"], "what the manager sees leaves the claim itself out");
  await ok(call(c.manager, `/workspaces/${c.id}/expenses/${over.id}/approve`, {}));
  mine = await caps(c, c.ana);
  assert.deepEqual([mine.person.week.used, mine.person.week.left, mine.person.month.used], [units("110.01"), "0", units("110.01")]);
  const approved = listAudit(db, c.id).find((e) => e.body.action === "expense.approved" && e.body.subject === over.id);
  assert.deepEqual((approved?.body.data as any)?.overCaps, ["weekly"], "the log says a cap was passed");
  assert.equal(verifyAudit(db, c.id).ok, true);
});

test("past the month: a manager decides, whatever is left of the week; a rejected claim gives nothing and takes nothing", async () => {
  const c = await company();
  await ok(setPerson(c, c.ana, "200", "200"));
  const old = await claim(c, c.ana, "150.00");
  // Sent earlier this month but not this week, whatever day the test runs: periods far apart.
  await ok(call(c.owner, `/workspaces/${c.id}/spending-caps/periods`, { weekStart: new Date().getUTCDay(), monthStart: 1, zone: "UTC" }, "PUT"));
  const { week, month } = capPeriods(now(), { weekStart: new Date().getUTCDay(), monthStart: 1, zone: "UTC" });
  if (month.from < week.from) {
    sentAt(old.id, month.from);
    const over = await claim(c, c.ana, "50.01");
    assert.deepEqual([over.status, over.stopped], ["flagged", ["monthly_cap"]]);
    await ok(call(c.manager, `/workspaces/${c.id}/expenses/${over.id}/reject`, { reason: "Not this month" }));
    assert.deepEqual(left(await caps(c, c.ana)), [units("200"), units("50")]);
    const shown = (await ok(call(c.ana, `/workspaces/${c.id}/expenses`)) as any).find((e: any) => e.id === over.id);
    assert.equal(shown.status, "rejected");
    assert.match(JSON.stringify(shown), /Not this month/, "the employee can read why");
  }
  sentAt(old.id, new Date(Date.parse(month.from) - 1).toISOString());
  assert.deepEqual(left(await caps(c, c.ana)), [units("200"), units("200")], "a new month starts from nothing");
});

test("roles give different caps, one person's own come first, and a deleted role falls back to the standard one", async () => {
  const c = await company();
  const [emp, mgr] = [await caps(c, c.ana), await caps(c, c.manager)];
  assert.deepEqual([emp.person.role.id, mgr.person.role.id], ["employee", "manager"]);
  assert.ok(BigInt(mgr.person.week.cap) > BigInt(emp.person.week.cap));
  assert.equal((await caps(c, c.owner)).person, null, "somebody else approves an owner's claims anyway");

  const roles = `/workspaces/${c.id}/spending-roles`;
  const { id } = await ok(call(c.owner, roles, { name: "Field sales", week: "400", month: "900" }));
  assert.equal((await call(c.owner, roles, { name: "field SALES", week: "1", month: "1" })).status, 409);
  assert.equal((await call(c.owner, roles, { name: "Upside down", week: "10", month: "9" })).status, 400);
  await ok(setPerson(c, c.ana, null, null, id));
  assert.deepEqual(left(await caps(c, c.ana)), [units("400"), units("900")]);
  await ok(call(c.owner, `${roles}/${id}`, { name: "Field sales", week: "500", month: "950" }, "PUT"));
  assert.deepEqual(left(await caps(c, c.ana)), [units("500"), units("950")], "a changed role changes everybody in it");
  await ok(setPerson(c, c.ana, "50", null, id));
  assert.deepEqual(left(await caps(c, c.ana)), [units("50"), units("950")]);
  assert.equal((await setPerson(c, c.ana, "951", null, id)).status, 400, "a week above the role's month");

  const all = await ok(call(c.manager, `/workspaces/${c.id}/spending-caps/people`));
  assert.deepEqual(all.roles.map((r: any) => [r.id, r.people]), [["employee", 0], ["manager", 1], [id, 1]]);
  assert.deepEqual(all.people.map((p: any) => p.name), ["Mina", "Ana"]);

  await ok(call(c.owner, `${roles}/${id}`, undefined, "DELETE"));
  const after = await caps(c, c.ana);
  assert.deepEqual([after.person.role.id, after.person.week.cap], ["employee", units("50")], "her own weekly cap stays");
  await ok(call(c.owner, `${roles}/employee`, { week: "20", month: "80" }, "PUT"));
  await ok(call(c.owner, `${roles}/employee`, { week: "30", month: "90" }, "PUT"));
  await ok(setPerson(c, c.ana, null, null));
  assert.deepEqual(left(await caps(c, c.ana)), [units("30"), units("90")], "the standard caps can be changed, more than once");
  assert.equal((await call(c.owner, `${roles}/employee`, undefined, "DELETE")).status, 404);
  assert.equal(verifyAudit(db, c.id).ok, true);
});

test("changing somebody's role in the company moves them to that role's caps", async () => {
  const c = await company();
  db.prepare("UPDATE memberships SET role = 'manager' WHERE workspace_id = ? AND user_id = ?").run(c.id, c.ana.id);
  assert.equal((await caps(c, c.ana)).person.role.id, "manager");
});

test("an invite brings its spending role; only the owner picks one, and joining again starts from the new invite", async () => {
  const c = await company();
  const { id } = await ok(call(c.owner, `/workspaces/${c.id}/spending-roles`, { name: "Interns", week: "20", month: "50" }));
  const invite = (by: Person, body: object) => call(by, `/workspaces/${c.id}/invites`, body);
  assert.equal((await invite(c.manager, { role: "employee", spendingRoleId: id })).status, 403);
  assert.equal((await invite(c.owner, { role: "auditor", spendingRoleId: id })).status, 400);
  assert.equal((await invite(c.owner, { role: "employee", spendingRoleId: "srole_none" })).status, 404);
  const { code } = await ok(invite(c.owner, { role: "employee", spendingRoleId: id }));
  const ben = await person("Ben");
  await ok(call(ben, `/invites/${code}/accept`, {}));
  assert.deepEqual([(await caps(c, ben)).person.role.name, ...left(await caps(c, ben))], ["Interns", units("20"), units("50")]);
  await ok(setPerson(c, ben, "5", "6", id));
  db.prepare("UPDATE memberships SET status = 'offboarded' WHERE workspace_id = ? AND user_id = ?").run(c.id, ben.id);
  await ok(call(ben, `/invites/${(await ok(invite(c.owner, { role: "employee" }))).code}/accept`, {}));
  assert.deepEqual([(await caps(c, ben)).person.role.id, (await caps(c, ben)).person.own.week], ["employee", null]);
});

test("only the owner sets caps, only approvers see other people's, and another company's role is not one of ours", async () => {
  const [c, other] = [await company(), await company()];
  const { id } = await ok(call(other.owner, `/workspaces/${other.id}/spending-roles`, { name: "Theirs", week: "1", month: "1" }));
  assert.equal((await setPerson(c, c.ana, null, null, id)).status, 404);
  assert.equal((await setPerson(c, c.ana, "9999", null, null, c.manager)).status, 403);
  assert.equal((await setPerson(c, c.manager, "9999", "9999", null, c.manager)).status, 403, "not their own either");
  assert.equal((await setPerson(c, c.owner, "1", "1")).status, 409);
  assert.equal((await setPerson(c, c.ana, "-1", null)).status, 400);
  const e = await claim(c, c.ana, "5.00");
  for (const path of ["spending-caps/people", `expenses/${e.id}/caps`]) assert.equal((await call(c.ana, `/workspaces/${c.id}/${path}`)).status, 403);
  assert.equal((await call(other.owner, `/workspaces/${c.id}/spending-caps`)).status, 403);
  for (const bad of [{ weekStart: 7, monthStart: 1, zone: "UTC" }, { weekStart: 1, monthStart: 29, zone: "UTC" }, { weekStart: 1, monthStart: 1, zone: "Mars/Olympus" }])
    assert.equal((await call(c.owner, `/workspaces/${c.id}/spending-caps/periods`, bad, "PUT")).status, 400);
});

test("claims sent at the same moment can't share what is left of a cap", async () => {
  const c = await company();
  await ok(setPerson(c, c.ana, "100", "100"));
  const got = await Promise.all(Array.from({ length: 4 }, () => claim(c, c.ana, "60.00")));
  assert.deepEqual(got.map((g) => g.status).sort(), ["approved", "flagged", "flagged", "flagged"]);
});

test("every category counts, and a manager's own claim past a cap needs somebody else", async () => {
  const c = await company();
  await ok(setPerson(c, c.manager, "100", "100"));
  assert.equal((await claim(c, c.manager, "80.00")).status, "approved");
  const over = await claim(c, c.manager, "30.00", { category: "travel" });
  assert.deepEqual(over.stopped, ["weekly_cap", "monthly_cap"]);
  assert.notEqual((await call(c.manager, `/workspaces/${c.id}/expenses/${over.id}/approve`, {})).status, 200);
  await ok(call(c.owner, `/workspaces/${c.id}/expenses/${over.id}/approve`, {}));
});

test("a week and a month run from midnight to midnight on the company's clock, also when the clocks change", () => {
  const p = (at: string, weekStart: number, monthStart: number, zone: string) => {
    const { week, month } = capPeriods(at, { weekStart, monthStart, zone });
    return [week.from, week.to, month.from, month.to].map((d) => d.slice(0, 16));
  };
  assert.deepEqual(p("2026-12-25T18:00:00Z", 1, 1, "UTC"), ["2026-12-21T00:00", "2026-12-28T00:00", "2026-12-01T00:00", "2027-01-01T00:00"]);
  assert.deepEqual(p("2026-12-20T18:29:59Z", 1, 1, "Asia/Kolkata").slice(0, 2), ["2026-12-13T18:30", "2026-12-20T18:30"], "still Sunday in Lucknow");
  assert.deepEqual(p("2026-12-20T18:30:00Z", 1, 1, "Asia/Kolkata").slice(0, 2), ["2026-12-20T18:30", "2026-12-27T18:30"], "Monday, on the stroke");
  assert.deepEqual(p("2027-01-10T00:00:00Z", 0, 15, "UTC"), ["2027-01-10T00:00", "2027-01-17T00:00", "2026-12-15T00:00", "2027-01-15T00:00"]);
  assert.deepEqual(p("2026-03-10T12:00:00Z", 0, 1, "America/New_York"), ["2026-03-08T05:00", "2026-03-15T04:00", "2026-03-01T05:00", "2026-04-01T04:00"], "an hour short, not an hour off");
});
