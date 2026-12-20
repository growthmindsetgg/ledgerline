/**
 * API tests that need no network: sign-in, RBAC, offboarding, expense routes (limits,
 * duplicates, separation of duties), audit-chain tamper detection, Claude/rules
 * receipt extraction, the cross-instance leases and stale-payment recovery used on
 * Vercel. On-chain paths are covered by `pnpm judge`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { openDb, now, leaseStore } = await import("./db.ts");
const { buildApp } = await import("./app.ts");
const { sep53Digest } = await import("./auth.ts");
const { appendAudit, verifyAudit } = await import("./audit.ts");
const { extractWithRules, extractReceipt, setExtractionClient } = await import("./extract.ts");
const { encrypt } = await import("./crypto.ts");
const { useLeases, withLock } = await import("./chain.ts");
const { recoverInterruptedPayments } = await import("./routes/payroll.ts");

const db = openDb(":memory:");
const app = buildApp(db);
const call = (path: string, init: { method?: string; body?: unknown; token?: string } = {}) =>
  app.request(path, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });

async function signIn(kp: Keypair, name: string): Promise<{ token: string; userId: string }> {
  const ch = (await (await call("/api/auth/challenge", { body: { address: kp.publicKey() } })).json()) as { message: string };
  const signature = kp.sign(sep53Digest(ch.message)).toString("base64");
  const res = await call("/api/auth/verify", { body: { address: kp.publicKey(), signature, displayName: name } });
  assert.equal(res.status, 200);
  const j = (await res.json()) as { token: string; user: { id: string } };
  return { token: j.token, userId: j.user.id };
}

function fakeWorkspace(ownerId: string, id = "ws_test"): string {
  const k = encrypt(Keypair.random().secret());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at)
     VALUES (?, 'Acme', ?, 'CTOKEN', 'CPOLICY', 1, 1, ?, ?, ?, ?)`,
  ).run(id, ownerId, k, k, k, now());
  db.prepare("INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(id, ownerId, now());
  return id;
}

test("sign-in with a Stellar key; wrong signature refused; challenge single-use", async () => {
  const kp = Keypair.random();
  const { token } = await signIn(kp, "Olivia");
  const me = (await (await call("/api/me", { token })).json()) as { user: { display_name: string } };
  assert.equal(me.user.display_name, "Olivia");

  const other = Keypair.random();
  const ch = (await (await call("/api/auth/challenge", { body: { address: kp.publicKey() } })).json()) as { message: string };
  const bad = other.sign(sep53Digest(ch.message)).toString("base64");
  assert.equal((await call("/api/auth/verify", { body: { address: kp.publicKey(), signature: bad } })).status, 401);
  // challenge consumed by the failed attempt
  const good = kp.sign(sep53Digest(ch.message)).toString("base64");
  assert.equal((await call("/api/auth/verify", { body: { address: kp.publicKey(), signature: good } })).status, 401);
});

test("RBAC: invites, role limits, employees cannot read others' pay", async () => {
  const owner = await signIn(Keypair.random(), "Owner");
  const ws = fakeWorkspace(owner.userId);

  const inv = (await (await call(`/api/workspaces/${ws}/invites`, { token: owner.token, body: { role: "manager" } })).json()) as { code: string };
  const mgr = await signIn(Keypair.random(), "Manager");
  assert.equal((await call(`/api/invites/${inv.code}/accept`, { token: mgr.token, method: "POST" })).status, 200);

  // managers may invite employees only
  assert.equal((await call(`/api/workspaces/${ws}/invites`, { token: mgr.token, body: { role: "auditor" } })).status, 403);
  const einv = (await (await call(`/api/workspaces/${ws}/invites`, { token: mgr.token, body: { role: "employee" } })).json()) as { code: string };
  const emp = await signIn(Keypair.random(), "Ana");
  await call(`/api/invites/${einv.code}/accept`, { token: emp.token, method: "POST" });
  // an invite is single-use
  const intruder = await signIn(Keypair.random(), "Mallory");
  assert.equal((await call(`/api/invites/${einv.code}/accept`, { token: intruder.token, method: "POST" })).status, 409);
  assert.equal((await call(`/api/workspaces/${ws}`, { token: intruder.token })).status, 403);

  assert.equal((await call(`/api/workspaces/${ws}/employees`, { token: mgr.token, body: { userId: emp.userId, title: "Engineer", salary: "4200", payFrequency: "monthly" } })).status, 200);
  const empOther = await signIn(Keypair.random(), "Ravi");
  const rinv = (await (await call(`/api/workspaces/${ws}/invites`, { token: owner.token, body: { role: "employee" } })).json()) as { code: string };
  await call(`/api/invites/${rinv.code}/accept`, { token: empOther.token, method: "POST" });
  await call(`/api/workspaces/${ws}/employees`, { token: owner.token, body: { userId: empOther.userId, title: "Designer", salary: "3900", payFrequency: "monthly" } });

  const seenByAna = (await (await call(`/api/workspaces/${ws}/employees`, { token: emp.token })).json()) as { display_name: string }[];
  assert.deepEqual(seenByAna.map((e) => e.display_name), ["Ana"]);
  assert.equal((await call(`/api/workspaces/${ws}/payroll/runs`, { token: emp.token })).status, 403);
  assert.equal((await call(`/api/workspaces/${ws}/expense-policies/meals`, { token: mgr.token, method: "PUT", body: { perClaimMax: "1", monthlyMax: "1", receiptRequiredOver: "0", autoApproveUnder: "0" } })).status, 403);

  // salaries are encrypted at rest; the audit log records the change without the amount
  const raw = db.prepare("SELECT salary_enc FROM employees").all() as { salary_enc: string }[];
  // Match the salary as a standalone number or in 7-decimal units, so random hex/base64 can't trip the check.
  const salaryRe = /\b4200(\.\d+)?\b|42000000000/;
  assert.ok(raw.every((r) => !salaryRe.test(r.salary_enc)));
  const audit = (await (await call(`/api/workspaces/${ws}/audit`, { token: owner.token })).json()) as { verify: { ok: boolean }; rows: { body: unknown }[] };
  assert.ok(audit.verify.ok);
  assert.ok(!salaryRe.test(JSON.stringify(audit.rows.map((r) => r.body))));
});

test("audit chain detects tampering", () => {
  const owner = db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
  const ws = "ws_tamper";
  const k = encrypt(Keypair.random().secret());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at)
     VALUES (?, 'T', ?, 'C', 'C', 1, 1, ?, ?, ?, ?)`,
  ).run(ws, owner.id, k, k, k, now());
  for (let i = 0; i < 5; i++) appendAudit(db, ws, "tester", "test.event", `s${i}`, { i });
  assert.equal(verifyAudit(db, ws).ok, true);
  db.prepare("UPDATE audit_events SET body_json = replace(body_json, '\"i\":2', '\"i\":9') WHERE workspace_id = ? AND seq = 3").run(ws);
  const v = verifyAudit(db, ws);
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 3);
});

test("rule-based extraction reads a text receipt", () => {
  const r = extractWithRules(`Blue Bottle Coffee\n123 Market St\n2026-12-15 09:41\nLatte 5.50\nCroissant 4.25\nSubtotal 9.75\nTax 0.85\nTOTAL $10.60\n`);
  assert.equal(r.vendor, "Blue Bottle Coffee");
  assert.equal(r.amount, "10.60");
  assert.equal(r.date, "2026-12-15");
  assert.equal(r.category, "meals");
  assert.ok(r.confidence >= 0.8);
});

test("rule-based extraction prefers the labelled date on a hotel folio", () => {
  const r = extractWithRules("Hilton Garden Inn\nArrival 2026-12-09  Departure 2026-12-11\nRoom 2 nights @ 179.00\nDate: 2026-12-11\nTOTAL DUE $400.96\n");
  assert.equal(r.date, "2026-12-11");
  assert.equal(r.amount, "400.96");
  assert.equal(r.category, "lodging");
});

test("withLock: a failed task neither crashes the process nor blocks the queue", async () => {
  const { withLock } = await import("./chain.ts");
  const seen: unknown[] = [];
  const onUnhandled = (e: unknown) => seen.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    await assert.rejects(withLock("k", async () => { throw new Error("boom"); }), /boom/);
    assert.equal(await withLock("k", async () => 42), 42);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(seen, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("offboarding: member keeps read access to cash out, loses everything else; closing ends access", async () => {
  const owner = await signIn(Keypair.random(), "Owner");
  const ws = fakeWorkspace(owner.userId, "ws_offboard");
  const inv = (await (await call(`/api/workspaces/${ws}/invites`, { token: owner.token, body: { role: "employee" } })).json()) as { code: string };
  const emp = await signIn(Keypair.random(), "Ana");
  await call(`/api/invites/${inv.code}/accept`, { token: emp.token, method: "POST" });
  await call(`/api/workspaces/${ws}/employees`, { token: owner.token, body: { userId: emp.userId, title: "Engineer", salary: "1000", payFrequency: "monthly" } });

  // closing before offboarding is refused
  assert.equal((await call(`/api/workspaces/${ws}/members/${emp.userId}/close`, { token: owner.token, method: "POST" })).status, 404);
  assert.equal((await call(`/api/workspaces/${ws}/members/${emp.userId}/offboard`, { token: owner.token, method: "POST" })).status, 200);

  // still reads (to see and cash out the balance), cannot act
  assert.equal((await call(`/api/workspaces/${ws}/payroll/mine`, { token: emp.token })).status, 200);
  const me = (await (await call("/api/me", { token: emp.token })).json()) as { memberships: { status: string }[] };
  assert.equal(me.memberships[0]!.status, "offboarding");
  assert.equal((await call(`/api/workspaces/${ws}/expenses`, { token: emp.token, body: { vendor: "x", amount: "5", date: "2026-12-01", category: "meals" } })).status, 403);
  // off payroll: a new run leaves them out
  const run = await call(`/api/workspaces/${ws}/payroll/runs`, { token: owner.token, body: { periodLabel: "Test" } });
  assert.notEqual(run.status, 200, "a run with no active employees should not be created");
  // and cannot be put back on payroll
  const [empRow] = (await (await call(`/api/workspaces/${ws}/employees`, { token: owner.token })).json()) as { id: string }[];
  assert.equal((await call(`/api/workspaces/${ws}/employees/${empRow!.id}`, { token: owner.token, method: "PATCH", body: { active: true } })).status, 409);

  // never registered on chain, so closing needs no transaction
  const closed = (await (await call(`/api/workspaces/${ws}/members/${emp.userId}/close`, { token: owner.token, method: "POST" })).json()) as { tx: string | null };
  assert.equal(closed.tx, null);
  assert.equal((await call(`/api/workspaces/${ws}/payroll/mine`, { token: emp.token })).status, 403);

  // an offboarded manager drops to employee-level reads: no salaries, runs or reports
  const minv = (await (await call(`/api/workspaces/${ws}/invites`, { token: owner.token, body: { role: "manager" } })).json()) as { code: string };
  const mgr = await signIn(Keypair.random(), "Manager");
  await call(`/api/invites/${minv.code}/accept`, { token: mgr.token, method: "POST" });
  assert.equal((await call(`/api/workspaces/${ws}/payroll/runs`, { token: mgr.token })).status, 200);
  await call(`/api/workspaces/${ws}/members/${mgr.userId}/offboard`, { token: owner.token, method: "POST" });
  assert.equal((await call(`/api/workspaces/${ws}/payroll/runs`, { token: mgr.token })).status, 403);
  assert.equal((await call(`/api/workspaces/${ws}/reports/summary`, { token: mgr.token })).status, 403);
  const seen = (await (await call(`/api/workspaces/${ws}/employees`, { token: mgr.token })).json()) as unknown[];
  assert.deepEqual(seen, [], "an offboarded manager sees no one's pay");
});

test("Claude extraction: structured output is normalised; a refusal falls back to the rules parser", async () => {
  const prev = process.env.LEDGERLINE_AI;
  process.env.LEDGERLINE_AI = "on";
  try {
    let calls = 0;
    const stub = (reply: object) =>
      ({ messages: { parse: async () => (calls++, reply) } }) as unknown as Parameters<typeof setExtractionClient>[0];

    setExtractionClient(stub({ stop_reason: "end_turn", model: "claude-opus-5-5", parsed_output: { vendor: "Café Lyon", total: "31.00", currency: "EUR", date: "2026-12-10", category: "meals", description: "Lunch", confidence: 0.95 } }));
    const eur = await extractReceipt({ bytes: Buffer.from([0x89, 0x50]), mime: "image/png", name: "r.png" });
    assert.equal(eur.source, "claude");
    assert.equal(eur.amount, "31.00");
    assert.equal(eur.confidence, 0.5, "non-USD receipts are capped below the auto-approve bar");
    assert.match(eur.notes ?? "", /EUR/);

    setExtractionClient(stub({ stop_reason: "refusal", parsed_output: null, content: [] }));
    const refused = await extractReceipt(null, "Blue Bottle Coffee\nDate: 2026-12-15\nTOTAL $18.40\n");
    assert.equal(refused.source, "rules");
    assert.equal(refused.amount, "18.40");
    assert.equal(calls, 2);
  } finally {
    setExtractionClient(null);
    if (prev === undefined) delete process.env.LEDGERLINE_AI;
    else process.env.LEDGERLINE_AI = prev;
  }
});

test("expense routes: hard limits reject, duplicates reject, nobody approves their own claim", async () => {
  const owner = await signIn(Keypair.random(), "Owner");
  const ws = fakeWorkspace(owner.userId, "ws_exp");
  const join = async (name: string, role: string) => {
    const inv = (await (await call(`/api/workspaces/${ws}/invites`, { token: owner.token, body: { role } })).json()) as { code: string };
    const u = await signIn(Keypair.random(), name);
    await call(`/api/invites/${inv.code}/accept`, { token: u.token, method: "POST" });
    return u;
  };
  const mgr = await join("Manager", "manager");
  const ana = await join("Ana", "employee");
  db.prepare("UPDATE memberships SET onchain_status = 'registered' WHERE workspace_id = ?").run(ws);
  // Auto-approve off: every passing claim waits for a human, so no payment (and no chain call) starts here.
  assert.equal((await call(`/api/workspaces/${ws}/expense-policies/meals`, { token: owner.token, method: "PUT", body: { perClaimMax: "100", monthlyMax: "300", receiptRequiredOver: "0", autoApproveUnder: "0" } })).status, 200);

  const today = now().slice(0, 10);
  const receipt = `Corner Deli\nDate: ${today}\nTOTAL $24.50\n`;
  const extract = async (token: string) => {
    const form = new FormData();
    form.append("file", new File([receipt], "deli.txt", { type: "text/plain" }));
    const r = await app.request(`/api/workspaces/${ws}/expenses/extract`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
    assert.equal(r.status, 200);
    return (await r.json()) as { uploadId: string; duplicate: boolean; extraction: { vendor: string; amount: string; date: string } };
  };
  const submit = async (token: string, b: Record<string, unknown>) =>
    (await (await call(`/api/workspaces/${ws}/expenses`, { token, body: { category: "meals", date: today, ...b } })).json()) as { id: string; status: string; checks: { rule: string; pass: boolean }[] };

  const first = await extract(ana.token);
  assert.equal(first.duplicate, false);
  assert.equal(first.extraction.amount, "24.50");
  const claim = await submit(ana.token, { uploadId: first.uploadId, vendor: first.extraction.vendor, amount: "24.50" });
  assert.equal(claim.status, "flagged");

  // employees cannot decide claims; a manager cannot approve their own
  assert.equal((await call(`/api/workspaces/${ws}/expenses/${claim.id}/approve`, { token: ana.token, body: {} })).status, 403);
  const own = await submit(mgr.token, { vendor: "Taxi", amount: "12" });
  assert.equal(own.status, "flagged");
  const selfApprove = await call(`/api/workspaces/${ws}/expenses/${own.id}/approve`, { token: mgr.token, body: {} });
  assert.equal(selfApprove.status, 403);
  assert.match(((await selfApprove.json()) as { error: string }).error, /own expense/);

  // the same receipt again is flagged at upload and rejected at submit
  const again = await extract(ana.token);
  assert.equal(again.duplicate, true);
  const dup = await submit(ana.token, { uploadId: again.uploadId, vendor: first.extraction.vendor, amount: "24.50" });
  assert.equal(dup.status, "rejected");
  assert.ok(dup.checks.some((k) => !k.pass && /duplicate/i.test(k.rule)));

  // over the per-claim limit: rejected, and no supervisor can approve it
  const big = await submit(ana.token, { vendor: "Steakhouse", amount: "150" });
  assert.equal(big.status, "rejected");
  assert.equal((await call(`/api/workspaces/${ws}/expenses/${big.id}/approve`, { token: owner.token, body: {} })).status, 409);

  const statuses = db.prepare("SELECT status FROM expenses WHERE workspace_id = ?").all(ws) as { status: string }[];
  assert.ok(statuses.every((s) => s.status !== "paying" && s.status !== "paid"));
});

test("two sign-ins for the same key at once both succeed (separate challenges)", async () => {
  const kp = Keypair.random();
  const ask = async () => ((await (await call("/api/auth/challenge", { body: { address: kp.publicKey() } })).json()) as { message: string }).message;
  const [m1, m2] = [await ask(), await ask()];
  const verify = (m: string) => call("/api/auth/verify", { body: { address: kp.publicKey(), signature: kp.sign(sep53Digest(m)).toString("base64") } });
  assert.equal((await verify(m1)).status, 200);
  assert.equal((await verify(m2)).status, 200);
  assert.equal((await verify(m1)).status, 401, "each challenge is single-use");
});

test("leases (Vercel): one holder per account until released or expired", async () => {
  const leases = leaseStore(db);
  assert.equal(leases.acquire("GACCOUNT", "a", 60_000), true);
  assert.equal(leases.acquire("GACCOUNT", "b", 60_000), false, "a second instance must wait");
  leases.release("GACCOUNT", "b"); // not the holder: no effect
  assert.equal(leases.acquire("GACCOUNT", "b", 60_000), false);
  leases.release("GACCOUNT", "a");
  assert.equal(leases.acquire("GACCOUNT", "b", 60_000), true);
  // An expired lease (its instance died) can be taken over.
  assert.equal(leases.acquire("GOTHER", "dead", -1), true);
  assert.equal(leases.acquire("GOTHER", "c", 60_000), true);

  // withLock waits for a lease another instance holds, then runs.
  useLeases(leases);
  try {
    assert.equal(leases.acquire("GBUSY", "other-instance", 60_000), true);
    setTimeout(() => leases.release("GBUSY", "other-instance"), 300);
    const t0 = Date.now();
    assert.equal(await withLock("GBUSY", async () => "ran"), "ran");
    assert.ok(Date.now() - t0 >= 250, "ran only after the other holder released");
  } finally {
    useLeases(null);
  }
});

test("stale-payment recovery (Vercel cron) leaves payments another instance is still making", async () => {
  const owner = await signIn(Keypair.random(), "Rhea");
  const ws = fakeWorkspace(owner.userId, "ws_recover");
  db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, created_by, created_at) VALUES ('run_r', ?, 'R', 'in_progress', ?, ?)").run(ws, owner.userId, now());
  const paying = async (id: string, since: string) => {
    const user = await signIn(Keypair.random(), id);
    db.prepare("INSERT INTO employees (id, workspace_id, user_id, title, salary_enc, pay_frequency, created_at) VALUES (?, ?, ?, 't', ?, 'monthly', ?)").run(`emp_${id}`, ws, user.userId, encrypt("1"), now());
    db.prepare("INSERT INTO payroll_items (id, run_id, employee_id, recipient_address, amount_enc, status, paying_since) VALUES (?, 'run_r', ?, 'GX', ?, 'paying', ?)").run(id, `emp_${id}`, encrypt("1"), since);
  };
  await paying("it_old", new Date(Date.now() - 30 * 60_000).toISOString());
  await paying("it_new", now());
  recoverInterruptedPayments(db, 20 * 60_000);
  const status = (id: string) => (db.prepare("SELECT status FROM payroll_items WHERE id = ?").get(id) as { status: string }).status;
  assert.equal(status("it_old"), "failed", "abandoned by a dead instance: marked for review");
  assert.equal(status("it_new"), "paying", "still in progress elsewhere: untouched");
});

test("payroll runs never cross workspaces: another owner gets 404 for a foreign run id", async () => {
  const a = await signIn(Keypair.random(), "Owner A");
  const b = await signIn(Keypair.random(), "Owner B");
  const wsA = fakeWorkspace(a.userId, "ws_tenant_a");
  const wsB = fakeWorkspace(b.userId, "ws_tenant_b");
  const runId = "run_tenant_a";
  db.prepare("INSERT INTO payroll_runs (id, workspace_id, period_label, status, created_by, created_at) VALUES (?, ?, 'January 2027', 'draft', ?, ?)").run(
    runId,
    wsA,
    a.userId,
    now(),
  );
  assert.equal((await call(`/api/workspaces/${wsA}/payroll/runs/${runId}`, { token: a.token })).status, 200);
  assert.equal((await call(`/api/workspaces/${wsB}/payroll/runs/${runId}`, { token: b.token })).status, 404);
  assert.equal((await call(`/api/workspaces/${wsB}/payroll/runs/${runId}/execute-operator`, { token: b.token, method: "POST" })).status, 404);
  assert.equal((await call(`/api/workspaces/${wsB}/payroll/runs/${runId}/items/x/start`, { token: b.token, method: "POST" })).status, 404);
});
