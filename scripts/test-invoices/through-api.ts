/**
 * Sends specimen files through the API's own upload and submit routes, in memory: no server, no chain
 * (the workspace's payment operators are never ready, so an approved claim stops there).
 * Import it only after the LEDGERLINE_* variables are set: see run-extended.ts.
 */
import { withWallets } from "../../apps/api/src/test-wallets.ts";
import { Keypair } from "@stellar/stellar-sdk";
import { buildApp } from "../../apps/api/src/app.ts";
import { sep53Digest } from "../../apps/api/src/auth.ts";
import { encAmount, encrypt, of } from "../../apps/api/src/crypto.ts";
import { now, openDb } from "../../apps/api/src/db.ts";
import { formatAmount, parseAmount } from "../../packages/core/src/amounts.ts";
import { CLAIMANT, type Case } from "./cases.ts";
import { DEFAULT_POLICY, type SpecimenFile } from "./evaluate.ts";

export interface ApiDecision {
  decision: string | null;
  failed: string[];
  error: string | null;
}

export async function apiDecisions(cases: Case[], fileOf: (c: Case) => SpecimenFile | null): Promise<Map<string, ApiDecision>> {
  const db = openDb(":memory:");
  const app = withWallets(buildApp(db));
  const [claimant, company] = CLAIMANT.split(", ") as [string, string];
  let people = 0;
  // Each person on their own network address, so the sign-in limit never comes into it.
  const send = (path: string, ip: number, token: string | null, body: unknown, method = "POST") =>
    app.request(`/api${path}`, {
      method,
      headers: { "x-forwarded-for": `198.51.100.${ip}`, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body instanceof FormData ? {} : { "content-type": "application/json" }) },
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
  const signIn = async (name: string) => {
    const kp = Keypair.random();
    const ip = ++people;
    const { message } = (await (await send("/auth/challenge", ip, null, { address: kp.publicKey() })).json()) as { message: string };
    const r = (await (await send("/auth/verify", ip, null, { address: kp.publicKey(), signature: kp.sign(sep53Digest(message)).toString("base64"), displayName: name })).json()) as { token: string; user: { id: string } };
    return { ip, token: r.token, id: r.user.id };
  };
  const join = (user: string, role: string) => db.prepare("INSERT INTO memberships (workspace_id, user_id, role, onchain_status, created_at) VALUES (?, ?, ?, 'registered', ?)").run(WS, user, role, now());

  const WS = "ws_specimens";
  const owner = await signIn("Owner");
  const key = encrypt(Keypair.random().secret());
  db.prepare(
    `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at)
     VALUES (?, ?, ?, 'CTOKEN', 'CPOLICY', 1, 1, ?, ?, ?, ?)`,
  ).run(WS, company, owner.id, key, key, key, now());
  join(owner.id, "owner");
  const usd = (v: bigint) => formatAmount(v).replace(/,/g, "");
  const categories = Object.fromEntries(
    [...DEFAULT_POLICY.values()].map((p) => [p.category, { perClaimMax: usd(p.perClaimMax), monthlyMax: usd(p.monthlyMax), receiptRequiredOver: usd(p.receiptRequiredOver), autoApproveUnder: usd(p.autoApproveUnder) }]),
  );
  // No monthly total here, and no check of new shops, as in evaluate.ts: these cases are about the receipts.
  const limits = await send(`/workspaces/${WS}/spending-limits`, owner.ip, owner.token, { categories, monthMax: "1000000", newShopOver: "1000000" }, "PUT");
  if (limits.status !== 200) throw new Error(`limits: ${await limits.text()}`);

  const staff = new Map<string, Awaited<ReturnType<typeof signIn>>>();
  const out = new Map<string, ApiDecision>();
  for (const c of cases) {
    const who = c.employee ?? c.id;
    if (!staff.has(who)) {
      const p = await signIn(claimant);
      join(p.id, "employee");
      staff.set(who, p);
    }
    const me = staff.get(who)!;
    for (const [i, p] of (c.prior ?? []).entries())
      db.prepare(
        `INSERT INTO expenses (id, workspace_id, employee_user_id, vendor, expense_date, amount_enc, category, ai_source, policy_decision, ai_confidence, policy_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', 'needs_approval', 1, '[]', ?, ?)`,
      ).run(`${c.id}_${i}`, WS, me.id, p.vendor ?? `prior claim ${c.id} ${i}`, p.date, encAmount(parseAmount(p.amount), of.claim({ id: `${c.id}_${i}`, employee_user_id: me.id })), p.category, p.status, now());

    const f = fileOf(c);
    if (!f) {
      out.set(c.id, { decision: null, failed: [], error: "file not generated" });
      continue;
    }
    const form = new FormData();
    form.append("file", new File([new Uint8Array(f.bytes)], f.name, { type: f.mime }));
    const up = (await (await send(`/workspaces/${WS}/expenses/extract`, me.ip, me.token, form)).json()) as { uploadId: string; extraction: { vendor: string | null; amount: string | null; date: string | null; category: string } };
    const x = up.extraction;
    const t = c.typed ?? {};
    const r = await send(`/workspaces/${WS}/expenses`, me.ip, me.token, { uploadId: up.uploadId, vendor: t.vendor ?? x.vendor ?? "", amount: t.amount ?? x.amount ?? "", date: t.date ?? x.date ?? "", category: t.category ?? x.category });
    const j = (await r.json()) as { decision?: string; checks?: { rule: string; pass: boolean }[]; error?: string };
    out.set(c.id, { decision: j.decision ?? null, failed: (j.checks ?? []).filter((k) => !k.pass).map((k) => k.rule), error: j.error ?? null });
  }
  return out;
}
