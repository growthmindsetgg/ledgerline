/**
 * Sign-in, workspaces, members, invites, offboarding, notifications.
 *
 * Workspace creation is split so the owner's key never leaves the browser:
 *   1. POST /workspaces/draft: the server makes the workspace's agent and
 *      operator keys and returns their addresses.
 *   2. The browser registers an auditor key and deploys the token through the
 *      factory (owner signs), naming the agent as allowlist manager.
 *   3. POST /workspaces: the server checks those facts on chain, then records
 *      the workspace and registers the operator accounts in the background.
 */
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Keypair } from "@stellar/stellar-sdk";
import { z } from "zod";
import { TESTNET, allowMember, defaultAutoApprove, friendbotFund, parseAmount, removeMember } from "@ledgerline/core";
import { appendAudit } from "../audit.ts";
import { allowlistGate, checkApprovedWallet, recordApproval, walletApproved } from "../approvals.ts";
import { actorOf, issueChallenge, requireMember, requireUser, verifyChallenge, type AppEnv, type Role } from "../auth.ts";
import { chainContext, withLock } from "../chain.ts";
import { oneLine, personIn, signed } from "../confirm.ts";
import { coSignersOf } from "../co-sign.ts";
import { setOwnerOver } from "../claim-review.ts";
import { decAmount, encAmount, encrypt, of, sessionKey } from "../crypto.ts";
import { now, tx, type DB } from "../db.ts";
import { LIMITS, rateLimit } from "../ratelimit.ts";
import { ensureSponsor } from "../sponsor.ts";
import { payrollAccount, sealedAccount } from "../sealed-service.ts";
import { ownSpendingRole } from "./spending-caps.ts";
import { background, body, membersWithRole, nameKey, newId, notify } from "../util.ts";
import { payAmount, setFirstPay } from "./payroll.ts";
import {
  agentSigner,
  claimOperatorRetry,
  operatorStatusOf,
  contractsOf,
  getWorkspace,
  ownerAddress,
  publicKeyOf,
  setupOperators,
  verifyRegistered,
  verifyWorkspaceToken,
} from "../workspace-service.ts";

export const workspaceRoutes = new Hono<AppEnv>();
const address = z.string().regex(/^G[A-Z2-7]{55}$/, "invalid Stellar address");

// ----- auth -----------------------------------------------------------------

// Per-IP limits on sign-in (ratelimit.ts): each new key that signs in creates a user row.
workspaceRoutes.post("/auth/challenge", rateLimit(LIMITS.challenge, "ip"), async (c) => {
  const { address: a } = await body(c, z.object({ address }));
  return c.json(issueChallenge(c.get("db"), a));
});

workspaceRoutes.post("/auth/verify", rateLimit(LIMITS.verify, "ip"), async (c) => {
  // A signature is 88 characters. Nothing much longer is worth decoding.
  const b = await body(c, z.object({ address, signature: z.string().min(80).max(100), displayName: z.string().max(60).optional(), nonce: z.string().max(64).optional() }));
  return c.json(verifyChallenge(c.get("db"), b.address, b.signature, b.displayName, b.nonce));
});

/** Ends this session everywhere the token was copied to. */
workspaceRoutes.post("/auth/sign-out", requireUser, (c) => {
  c.get("db").prepare("DELETE FROM user_sessions WHERE token_hash = ?").run(sessionKey(c.req.header("authorization")!.replace(/^Bearer /, "")));
  return c.json({ ok: true });
});

/** Ends every session of this account, on every device: for a lost laptop, or a token someone may have copied. */
workspaceRoutes.post("/auth/sign-out-everywhere", requireUser, (c) => {
  const { changes } = c.get("db").prepare("DELETE FROM user_sessions WHERE user_id = ?").run(c.get("user").id);
  return c.json({ ended: Number(changes) });
});

workspaceRoutes.get("/me", requireUser, (c) => {
  const db = c.get("db");
  const user = c.get("user");
  const memberships = db
    .prepare(
      `SELECT m.workspace_id, m.role, m.status, m.onchain_status, w.name FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = ? AND m.status IN ('active','offboarding') ORDER BY m.created_at`,
    )
    .all(user.id);
  return c.json({ user, memberships });
});

// ----- workspace creation ---------------------------------------------------

/**
 * How long a setup can be finished: as long as a sign-in lasts, because the quick demo picks an old one up again. After
 * that POST /workspaces refuses the draft, so nobody can use it any more and its three secret keys can go.
 */
const DRAFT_DAYS = 7;
const oldestDraft = () => new Date(Date.now() - DRAFT_DAYS * 86_400_000).toISOString();

/** Runs every hour (keepalive.ts). */
export const deleteOldDrafts = (db: DB) => db.prepare("DELETE FROM workspace_drafts WHERE created_at < ?").run(oldestDraft());

// A draft funds a fresh account from Friendbot: limited per IP and per user.
workspaceRoutes.post("/workspaces/draft", rateLimit(LIMITS.draftIp, "ip"), requireUser, rateLimit(LIMITS.draftUser, "user"), async (c) => {
  const db = c.get("db");
  const keys = { agent: Keypair.random(), payroll: Keypair.random(), expense: Keypair.random() };
  // The agent signs allowlist changes and anchors, so it needs XLM before the token exists.
  await friendbotFund(keys.agent.publicKey(), TESTNET);
  const id = newId("drf");
  db.prepare(
    "INSERT INTO workspace_drafts (id, owner_user_id, agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, c.get("user").id, encrypt(keys.agent.secret()), encrypt(keys.payroll.secret()), encrypt(keys.expense.secret()), now());
  return c.json({
    draftId: id,
    agent: keys.agent.publicKey(),
    payrollOperator: keys.payroll.publicKey(),
    expenseOperator: keys.expense.publicKey(),
  });
});

workspaceRoutes.post("/workspaces", requireUser, rateLimit(LIMITS.createUser, "user"), async (c) => {
  const db = c.get("db");
  const user = c.get("user");
  const b = await body(
    c,
    z.object({
      draftId: z.string(),
      name: z.string().min(2).max(60),
      token: z.string().regex(/^C[A-Z2-7]{55}$/),
      policy: z.string().regex(/^C[A-Z2-7]{55}$/),
      auditorId: z.number().int().positive(),
      fromLedger: z.number().int().positive(),
    }),
  );
  // The answer to an earlier try may have been lost on the way: the same contracts are the same company, not a second one.
  const saved = () =>
    db.prepare("SELECT id FROM workspaces WHERE token_contract = ? AND policy_contract = ? AND owner_user_id = ?").get(b.token, b.policy, user.id) as { id: string } | undefined;
  const before = saved();
  if (before) return c.json({ id: before.id });
  const draft = db.prepare("SELECT * FROM workspace_drafts WHERE id = ? AND owner_user_id = ? AND created_at >= ?").get(b.draftId, user.id, oldestDraft()) as
    | { agent_secret_enc: string; payroll_operator_secret_enc: string; expense_operator_secret_enc: string }
    | undefined;
  if (!draft) throw new HTTPException(404, { message: "This setup was not found, or it was started more than a week ago. Please start over." });
  await verifyWorkspaceToken(b.token, b.policy, user.stellar_address, publicKeyOf(draft.agent_secret_enc));

  const id = newId("ws");
  const twin = tx(db, () => {
    const other = saved(); // two tries at once: the check above waits for the network
    if (other) return other.id;
    db.prepare(
      `INSERT INTO workspaces (id, name, owner_user_id, token_contract, policy_contract, auditor_id, from_ledger,
        agent_secret_enc, payroll_operator_secret_enc, expense_operator_secret_enc, anchor_writer_secret_enc, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      b.name,
      user.id,
      b.token,
      b.policy,
      b.auditorId,
      b.fromLedger,
      draft.agent_secret_enc,
      draft.payroll_operator_secret_enc,
      draft.expense_operator_secret_enc,
      draft.agent_secret_enc, // the agent key also writes audit anchors
      now(),
    );
    db.prepare("INSERT INTO memberships (workspace_id, user_id, role, joined_name, created_at) VALUES (?, ?, 'owner', ?, ?)").run(id, user.id, user.display_name, now());
    db.prepare("DELETE FROM workspace_drafts WHERE id = ?").run(b.draftId);
    seedDefaultPolicies(db, id);
    appendAudit(db, id, `${user.display_name} <${user.stellar_address}>`, "workspace.created", id, {
      name: b.name,
      token: b.token,
      policy: b.policy,
      auditorId: b.auditorId,
    });
    return null;
  });
  if (twin) return c.json({ id: twin });
  background(setupOperators(db, id));
  background(ensureSponsor(db, id)); // ready before the first person joins; if this fails, the first to need it makes it
  return c.json({ id });
});

/**
 * Run the background operator setup again after it failed. Only a failed setup can be retried:
 * 409 while it is still running or once it is done. The steps skip whatever is already on chain.
 */
workspaceRoutes.post("/workspaces/:ws/operators/retry", requireUser, requireMember("owner"), (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  if (!claimOperatorRetry(db, ws.id)) {
    const current = getWorkspace(db, ws.id).operators_status;
    throw new HTTPException(409, {
      message: current === "ready" ? "the payment operators are already set up" : "the payment operators are still being set up; wait for it to finish",
    });
  }
  appendAudit(db, ws.id, actorOf(c), "workspace.operators_retried", ws.id, { previous: ws.operators_status.slice(0, 200) });
  background(setupOperators(db, ws.id));
  return c.json({ operatorsStatus: "pending" });
});

/** In tUSDC, as much as the largest default limit for one claim. The owner can change it or take it away. */
const DEFAULT_OWNER_OVER = "2000";

export function seedDefaultPolicies(db: import("../db.ts").DB, wsId: string) {
  setOwnerOver(db, wsId, parseAmount(DEFAULT_OWNER_OVER));
  // Defaults the owner can edit: [category, per-claim max, monthly max, receipt over] in tUSDC. Claims within them
  // are approved automatically unless something looks wrong (policy.ts, defaultAutoApprove).
  const defaults: [string, string, string, string][] = [
    ["meals", "150", "600", "25"],
    ["travel", "1500", "4000", "25"],
    ["lodging", "800", "3000", "0"],
    ["software", "500", "1500", "0"],
    ["office", "300", "800", "25"],
    ["equipment", "2000", "3000", "0"],
    ["other", "200", "400", "0"],
  ];
  const stmt = db.prepare(
    "INSERT INTO expense_policies (workspace_id, category, per_claim_max_enc, monthly_max_enc, receipt_required_over_enc, auto_approve_under_enc, auto_default) VALUES (?, ?, ?, ?, ?, ?, 1)",
  );
  for (const [category, per, month, receipt] of defaults) {
    const enc = (v: bigint, which: Parameters<typeof of.limit>[1]) => encAmount(v, of.limit({ workspace_id: wsId, category }, which));
    stmt.run(wsId, category, enc(parseAmount(per), "claim"), enc(parseAmount(month), "month"), enc(parseAmount(receipt), "receipt"), enc(defaultAutoApprove(parseAmount(per)), "auto"));
  }
}

// ----- workspace info & membership -------------------------------------------

workspaceRoutes.get("/workspaces/:ws", requireUser, requireMember(), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const ctx = await chainContext();
  const sealed = sealedAccount(db, ws.id);
  return c.json({
    id: ws.id,
    name: ws.name,
    contracts: contractsOf(ws),
    fromLedger: ws.from_ledger,
    ownerAddress: ownerAddress(db, ws),
    agent: publicKeyOf(ws.agent_secret_enc),
    payrollOperator: publicKeyOf(ws.payroll_operator_secret_enc),
    expenseOperator: publicKeyOf(ws.expense_operator_secret_enc),
    operatorsStatus: operatorStatusOf(db, ws),
    sealed: sealed ? { contract: sealed.contract, status: sealed.status, payroll: !!payrollAccount(db, ws.id) } : null,
    nextPayrollAt: ws.next_payroll_at,
    paydayZone: ws.payday_zone,
    payrollAuto: !!ws.payroll_auto,
    // Who signs with the owner. Nobody else needs to know, except a co-signer about themselves.
    cosigners: c.get("member").role === "owner" ? coSignersOf(db, ws.id) : [],
    coSigns: coSignersOf(db, ws.id).includes(c.get("user").stellar_address),
    ownershipAlert: c.get("member").role === "owner" ? ownershipAlert(db, ws.id) : null,
    me: { ...c.get("member"), wallet_approved: walletApproved(db, ws.id, c.get("member"), c.get("user").stellar_address) },
    deployments: ctx.d,
  });
});

const ownershipAlert = (db: DB, wsId: string) => (db.prepare("SELECT ownership_alert FROM workspaces WHERE id = ?").get(wsId) as { ownership_alert: string | null }).ownership_alert;

/**
 * A fingerprint of everything the app shows about this workspace, for background refresh: open tabs
 * ask for it every few seconds and reload their data only when it changes. One query, no amounts and
 * no detail: the caller learns that something changed, then reads what their role allows.
 */
workspaceRoutes.get("/workspaces/:ws/pulse", requireUser, requireMember(), (c) => {
  const ws = c.req.param("ws");
  const user = c.get("user").id;
  // How many rows are in each state, as one string ("flagged1:2,paid0:5").
  const tally = (key: string, from: string) => `(SELECT group_concat(k || ':' || n) FROM (SELECT ${key} AS k, count(*) AS n FROM ${from} GROUP BY 1 ORDER BY 1))`;
  const row = c
    .get("db")
    .prepare(
      `SELECT
         (SELECT max(seq) FROM audit_events WHERE workspace_id = ?1) AS audit,
         (SELECT count(*) || ':' || count(read_at) FROM notifications WHERE workspace_id = ?1 AND user_id = ?2) AS notes,
         ${tally("status || (payment_error IS NULL)", "expenses WHERE workspace_id = ?1")} AS claims,
         ${tally("i.status", "payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE r.workspace_id = ?1")} AS pay,
         ${tally("status", "payroll_runs WHERE workspace_id = ?1")} AS runs,
         ${tally("role || status || onchain_status || awaiting_owner", "memberships WHERE workspace_id = ?1")} AS people,
         (SELECT count(*) || ':' || coalesce(max(created_at), '') FROM pay_requests WHERE workspace_id = ?1) AS asked,
         (SELECT max(version) FROM company_policies WHERE workspace_id = ?1) AS policy,
         (SELECT count(*) || ':' || count(accepted_by) FROM invites WHERE workspace_id = ?1) AS invites,
         (SELECT operators_status || ':' || coalesce(next_payroll_at, '') || ':' || coalesce(payday_zone, '') || ':' || payroll_auto FROM workspaces WHERE id = ?1) AS company,
         (SELECT status FROM sealed_accounts WHERE workspace_id = ?1) AS sealed`,
    )
    .get(ws, user);
  return c.json({ v: createHash("sha256").update(JSON.stringify([ws, user, row])).digest("base64url").slice(0, 22) });
});

interface MemberRow {
  user_id: string;
  display_name: string;
  stellar_address: string;
  role: Role;
  status: string;
  onchain_status: string;
  created_at: string;
  approved_address: string | null;
}

/**
 * The team. The chain shows which wallets a company has, but not whose they are, so an employee gets the names without
 * the addresses (their own aside). Owners and managers are told when two people have the same name.
 */
workspaceRoutes.get("/workspaces/:ws/members", requireUser, requireMember(), (c) => {
  const rows = c
    .get("db")
    .prepare(
      `SELECT u.id AS user_id, COALESCE(m.joined_name, u.display_name) AS display_name, u.stellar_address, m.role, m.status, m.onchain_status, m.awaiting_owner, m.created_at,
         (SELECT a.address FROM member_approvals a WHERE a.workspace_id = m.workspace_id AND a.user_id = m.user_id) AS approved_address
       FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.created_at`,
    )
    .all(c.req.param("ws")) as unknown as MemberRow[];
  const { role, user_id: me } = c.get("member");
  if (role === "employee") return c.json(rows.map((r) => (r.user_id === me ? r : { ...r, stellar_address: null, approved_address: null })));
  if (role === "auditor") return c.json(rows);
  const keys = rows.map((r) => nameKey(r.display_name));
  return c.json(rows.map((r, i) => ({ ...r, same_name: !!keys[i] && keys.some((k, j) => j !== i && k === keys[i]) })));
});

/** One teammate's wallet, for sending them money. Only for someone set up to send it, about someone who can receive it. */
workspaceRoutes.get("/workspaces/:ws/members/:userId/address", requireUser, requireMember(), rateLimit(LIMITS.memberAddress, "user"), (c) => {
  const db = c.get("db");
  const [ws, userId] = [c.req.param("ws"), c.req.param("userId")];
  const me = c.get("member");
  if (me.role !== "owner" && me.role !== "auditor" && (me.status !== "active" || me.onchain_status !== "registered")) throw new HTTPException(409, { message: "Finish wallet setup before sending money." });
  const m = db
    .prepare(
      `SELECT u.stellar_address FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'active' AND m.role != 'auditor' AND m.onchain_status = 'registered'`,
    )
    .get(ws, userId) as { stellar_address: string } | undefined;
  if (!m) throw new HTTPException(404, { message: "this person can't receive money here yet" });
  checkApprovedWallet(db, ws, userId, m.stellar_address);
  return c.json({ address: m.stellar_address });
});

/** The workspace agent allowlists the caller so they can register on the token, once the owner has approved their wallet. */
workspaceRoutes.post("/workspaces/:ws/members/me/allowlist", requireUser, requireMember(), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const gate = allowlistGate(db, ws.id, c.get("member"), c.get("user").stellar_address, actorOf(c));
  if (!gate.ok) throw new HTTPException(403, { message: gate.reason });
  const ctx = await chainContext();
  const agent = agentSigner(ws);
  const txHash = await withLock(agent.publicKey, () => allowMember(ctx.d, contractsOf(ws), agent, c.get("user").stellar_address));
  db.prepare("UPDATE memberships SET onchain_status = 'allowlisted' WHERE workspace_id = ? AND user_id = ? AND onchain_status = 'pending'").run(
    ws.id,
    c.get("user").id,
  );
  if (txHash) appendAudit(db, ws.id, "workspace-agent", "member.allowlisted", c.get("user").stellar_address, { tx: txHash });
  return c.json({ tx: txHash });
});

const signedApproval = signed((c, b) => {
  const p = personIn(c, c.req.param("userId"));
  const who = `${p?.name ?? "a member"}, ${oneLine(b.address, 56)}`;
  if (p?.role === "auditor") return `Let ${who} see this company's pay as its auditor`;
  const pay = b.pay === undefined ? "" : `, and set their pay to ${oneLine(b.pay, 20)} tUSDC a month`;
  return `Approve the wallet of ${who}, so this company can pay it${p?.role === "manager" ? ", and make them a manager who sees everyone's pay" : ""}${pay}`;
});

/**
 * The owner approves a member's wallet, address for address, before the agent may allowlist it. For a manager or an
 * auditor this is also what gives them their role. `pay` puts them on payroll with the same signature.
 */
workspaceRoutes.post("/workspaces/:ws/members/:userId/approve", requireUser, requireMember("owner"), signedApproval, async (c) => {
  const db = c.get("db");
  const wsId = c.req.param("ws");
  const userId = c.req.param("userId");
  const { address, pay } = await body(c, z.object({ address: z.string().regex(/^G[A-Z2-7]{55}$/), pay: payAmount.optional() }));
  const t = db
    .prepare("SELECT m.role, m.status, u.stellar_address FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ?")
    .get(wsId, userId) as { role: string; status: string; stellar_address: string } | undefined;
  if (!t || t.status !== "active") throw new HTTPException(404, { message: "member not found" });
  const auditor = t.role === "auditor";
  if (pay !== undefined && (auditor || !(Number(pay) > 0))) throw new HTTPException(400, { message: auditor ? "auditors aren't on payroll" : "salary must be positive" });
  // The owner confirms the address they saw: if it changed in between, nothing is approved.
  if (t.stellar_address !== address) throw new HTTPException(409, { message: "this member's wallet changed; reload and check the address again" });
  tx(db, () => {
    recordApproval(db, wsId, userId, address, c.get("user").id, actorOf(c));
    if (pay !== undefined) {
      const asked = db.prepare("SELECT title FROM pay_requests WHERE workspace_id = ? AND user_id = ?").get(wsId, userId) as { title: string } | undefined;
      setFirstPay(c, { workspace_id: wsId, user_id: userId, role: t.role, stellar_address: address }, asked?.title ?? (t.role === "manager" ? "Manager" : "Employee"), parseAmount(pay));
    }
    if (auditor) notify(db, wsId, [userId], "member", "The owner confirmed you as auditor. You can open the books now.", "/audit");
    else notify(db, wsId, [userId], "member", "Your wallet was approved. Finish wallet setup to get paid.", "/setup");
  });
  return c.json({ ok: true });
});

/** The browser registered the caller on the token (ZK proof in the browser); verify on chain. */
workspaceRoutes.post("/workspaces/:ws/members/me/registered", requireUser, requireMember(), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const { tx: txHash } = await body(c, z.object({ tx: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional() }));
  // Someone who came back may still be registered on chain from last time. They too wait for the owner's approval.
  const gate = allowlistGate(db, ws.id, c.get("member"), c.get("user").stellar_address, actorOf(c));
  if (!gate.ok) throw new HTTPException(403, { message: gate.reason });
  await verifyRegistered(ws, c.get("user").stellar_address);
  // Only a real change goes in the log: a member can call this without end, and no entry can ever be removed.
  tx(db, () => {
    const { changes } = db.prepare("UPDATE memberships SET onchain_status = 'registered' WHERE workspace_id = ? AND user_id = ? AND onchain_status != 'registered'").run(ws.id, c.get("user").id);
    if (changes) appendAudit(db, ws.id, actorOf(c), "member.registered", c.get("user").stellar_address, { tx: txHash ?? null, auditorId: ws.auditor_id });
  });
  return c.json({ ok: true });
});

// ----- invites ----------------------------------------------------------------

const INVITE_DAYS = 14;
/** The code is the invitation: the log, which auditors and managers read, gets a fingerprint of it. */
const inviteRef = (code: string) => `invite ${createHash("sha256").update(code).digest("hex").slice(0, 12)}`;
/** Older invites have no date. Their codes were written to the log, so those for managers and auditors no longer work. */
const inviteExpired = (i: { role: string; expires_at: string | null }) => (i.expires_at ? i.expires_at <= now() : i.role !== "employee");
const INVITE_GONE = "This invite has expired or was cancelled. Ask for a new link.";
const INVITE_USED = "This invite was already used. Ask for a new link.";

/**
 * A link that makes someone a manager or an auditor, or gives them a spending role, which can hold higher caps. One for
 * an employee alone gives nothing until the owner approves a wallet.
 */
const signedInvite = signed((c, b) => {
  if (b.role !== "manager" && b.role !== "auditor" && !b.spendingRoleId) return null;
  const spending = b.spendingRoleId ? `, with the spending role ${oneLine(ownSpendingRole(c.get("db"), c.req.param("ws")!, String(b.spendingRoleId))?.name ?? "that is gone", 40)}` : "";
  return `Make a link that invites ${oneLine(b.label, 60) || "someone"} as ${oneLine(b.role, 12)}${spending}`;
});

workspaceRoutes.post("/workspaces/:ws/invites", requireUser, requireMember("owner", "manager"), signedInvite, async (c) => {
  const db = c.get("db");
  const b = await body(c, z.object({ role: z.enum(["manager", "employee", "auditor"]), label: z.string().max(60).optional(), spendingRoleId: z.string().max(40).optional() }));
  if (c.get("member").role === "manager" && b.role !== "employee") {
    throw new HTTPException(403, { message: "managers can only invite employees" });
  }
  // Spending roles say how much somebody may spend without a manager, so only the owner gives them out.
  if (b.spendingRoleId) {
    if (c.get("member").role !== "owner") throw new HTTPException(403, { message: "only the owner can choose a spending role" });
    if (b.role === "auditor") throw new HTTPException(400, { message: "an auditor has no spending role" });
  }
  const spendingRole = b.spendingRoleId ? ownSpendingRole(db, c.req.param("ws"), b.spendingRoleId) : null;
  if (b.spendingRoleId && !spendingRole) throw new HTTPException(404, { message: "That spending role is gone. Refresh the page." });
  const code = newId("inv").slice(4);
  db.prepare("INSERT INTO invites (code, workspace_id, role, label, created_by, created_at, expires_at, spending_role_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    code,
    c.req.param("ws"),
    b.role,
    b.label ?? null,
    c.get("user").id,
    now(),
    new Date(Date.now() + INVITE_DAYS * 86_400_000).toISOString(),
    spendingRole?.id ?? null,
  );
  appendAudit(db, c.req.param("ws"), actorOf(c), "invite.created", inviteRef(code), { role: b.role, label: b.label ?? null, ...(spendingRole ? { spendingRole: spendingRole.name } : {}) });
  return c.json({ code });
});

workspaceRoutes.get("/workspaces/:ws/invites", requireUser, requireMember("owner", "manager"), (c) => {
  const rows = c
    .get("db")
    .prepare("SELECT code, role, label, accepted_by, created_at, expires_at FROM invites WHERE workspace_id = ? ORDER BY created_at DESC")
    .all(c.req.param("ws")) as { role: string; accepted_by: string | null; expires_at: string | null }[];
  // Managers invite employees only, so they don't see the links that make someone a manager or an auditor.
  const own = c.get("member").role === "manager" ? rows.filter((i) => i.role === "employee") : rows;
  return c.json(own.filter((i) => i.accepted_by || !inviteExpired(i)));
});

/** Cancel an invite nobody has used yet. */
workspaceRoutes.delete("/workspaces/:ws/invites/:code", requireUser, requireMember("owner", "manager"), (c) => {
  const db = c.get("db");
  const code = c.req.param("code");
  const r = db
    .prepare(`DELETE FROM invites WHERE code = ? AND workspace_id = ? AND accepted_by IS NULL${c.get("member").role === "manager" ? " AND role = 'employee'" : ""}`)
    .run(code, c.req.param("ws"));
  if (!r.changes) throw new HTTPException(404, { message: "invite not found, or already used" });
  appendAudit(db, c.req.param("ws"), actorOf(c), "invite.cancelled", inviteRef(code), {});
  return c.json({ ok: true });
});

workspaceRoutes.get("/invites/:code", rateLimit(LIMITS.invite, "ip"), (c) => {
  const inv = c
    .get("db")
    .prepare("SELECT i.role, i.label, i.accepted_by, i.expires_at, w.name AS workspace_name FROM invites i JOIN workspaces w ON w.id = i.workspace_id WHERE i.code = ?")
    .get(c.req.param("code")) as { role: string; accepted_by: string | null; expires_at: string | null } | undefined;
  if (!inv) throw new HTTPException(404, { message: "invite not found" });
  if (!inv.accepted_by && inviteExpired(inv)) throw new HTTPException(410, { message: INVITE_GONE });
  return c.json(inv);
});

workspaceRoutes.post("/invites/:code/accept", requireUser, (c) => {
  const db = c.get("db");
  const user = c.get("user");
  // Read and used in one write transaction: of two people opening the link at once, only the first gets in.
  const joined = tx(db, () => {
    const inv = db.prepare("SELECT * FROM invites WHERE code = ?").get(c.req.param("code")) as
      | { workspace_id: string; role: Role; label: string | null; accepted_by: string | null; created_by: string; created_at: string; expires_at: string | null; spending_role_id: string | null }
      | undefined;
    if (!inv) throw new HTTPException(404, { message: "invite not found" });
    if (!inv.accepted_by && inviteExpired(inv)) throw new HTTPException(410, { message: INVITE_GONE });
    if (inv.accepted_by && inv.accepted_by !== user.id) throw new HTTPException(409, { message: INVITE_USED });
    const existing = db.prepare("SELECT role, status, left_at FROM memberships WHERE workspace_id = ? AND user_id = ?").get(inv.workspace_id, user.id) as
      | { role: string; status: string; left_at: string | null }
      | undefined;
    if (existing?.status === "active") return { workspaceId: inv.workspace_id, role: existing.role };
    // An invite works once, for its first person too. Someone who was offboarded needs one made after they left:
    // any older link was meant for them before that, or for someone else.
    if (inv.accepted_by) throw new HTTPException(409, { message: INVITE_USED });
    if (existing?.left_at && inv.created_at < existing.left_at) throw new HTTPException(409, { message: "This invite was made before you left. Ask the company for a new link." });
    db.prepare("UPDATE invites SET accepted_by = ? WHERE code = ?").run(user.id, c.req.param("code"));
    // Whoever opens the link first is in. A manager's or an auditor's powers wait until the owner has confirmed the person.
    const waits = inv.role === "employee" ? 0 : 1;
    if (existing) {
      // Someone who left is back on a new invite. They start over: the owner approves their wallet again
      // before it can be paid, and their old pay stays off until someone sets it. Their spending caps are the ones the new invite gives. Their wallet may still be on the
      // token's allowlist, so closing the account again has to look (maybe_listed).
      db.prepare(
        `UPDATE memberships SET role = ?, status = 'active', joined_name = ?, awaiting_owner = ?, maybe_listed = CASE WHEN onchain_status IN ('allowlisted','registered') THEN 1 ELSE maybe_listed END, onchain_status = 'pending',
           spending_role_id = ?, week_cap_enc = NULL, month_cap_enc = NULL
         WHERE workspace_id = ? AND user_id = ?`,
      ).run(inv.role, user.display_name, waits, inv.spending_role_id, inv.workspace_id, user.id);
      db.prepare("DELETE FROM member_approvals WHERE workspace_id = ? AND user_id = ?").run(inv.workspace_id, user.id);
    } else {
      db.prepare("INSERT INTO memberships (workspace_id, user_id, role, joined_name, awaiting_owner, created_at, spending_role_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(inv.workspace_id, user.id, inv.role, user.display_name, waits, now(), inv.spending_role_id);
    }
    appendAudit(db, inv.workspace_id, `${user.display_name} <${user.stellar_address}>`, "invite.accepted", inviteRef(c.req.param("code")), { role: inv.role, ...(existing ? { rejoined: true } : {}) });
    const others = db
      .prepare("SELECT COALESCE(m.joined_name, u.display_name) AS name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id != ?")
      .all(inv.workspace_id, user.id) as { name: string }[];
    const key = nameKey(user.display_name);
    const twin = !!key && others.some((o) => nameKey(o.name) === key) ? " Someone else on Team has that name, so make sure it's really them." : "";
    if (inv.role === "auditor") {
      const to = [...new Set([inv.created_by, ...membersWithRole(db, inv.workspace_id, "owner")])];
      notify(db, inv.workspace_id, to, "member", `${user.display_name} joined as auditor. Confirm them on Team before they can see anything.${twin}`, "/people");
    } else {
      // Their wallet waits for the owner's approval before it can go on the token allowlist.
      const to = [...new Set([inv.created_by, ...membersWithRole(db, inv.workspace_id, "owner")])];
      notify(db, inv.workspace_id, to, "member", `${user.display_name} joined as ${inv.role}. Approve their wallet on Team so they can be paid.${twin}`, "/people");
    }
    return { workspaceId: inv.workspace_id, role: inv.role };
  });
  return c.json(joined);
});

// ----- offboarding --------------------------------------------------------------

/** What the company still owes someone: asked before they are offboarded or their account is closed. */
workspaceRoutes.get("/workspaces/:ws/members/:userId/unpaid", requireUser, requireMember("owner"), (c) => {
  const db = c.get("db");
  const [wsId, userId] = [c.req.param("ws"), c.req.param("userId")];
  const payslips = db
    .prepare(
      `SELECT pi.id, pi.run_id, pi.employee_id, pi.recipient_address, pi.amount_enc, pi.status, r.period_label
       FROM payroll_items pi JOIN payroll_runs r ON r.id = pi.run_id JOIN employees e ON e.id = pi.employee_id
       WHERE r.workspace_id = ? AND e.user_id = ? AND pi.status != 'paid' ORDER BY r.created_at`,
    )
    .all(wsId, userId) as { id: string; run_id: string; employee_id: string; recipient_address: string; amount_enc: string; status: string; period_label: string }[];
  const claims = db
    .prepare(
      `SELECT id, employee_user_id, vendor, amount_enc, status FROM expenses
       WHERE workspace_id = ? AND employee_user_id = ? AND status NOT IN ('paid', 'rejected') ORDER BY created_at`,
    )
    .all(wsId, userId) as { id: string; employee_user_id: string; vendor: string | null; amount_enc: string; status: string }[];
  return c.json({
    payslips: payslips.map((p) => ({ id: p.id, runId: p.run_id, period: p.period_label, status: p.status, amount: decAmount(p.amount_enc, of.payslip(p)).toString() })),
    claims: claims.map((e) => ({ id: e.id, vendor: e.vendor, status: e.status, amount: decAmount(e.amount_enc, of.claim(e)).toString() })),
  });
});

/**
 * Offboarding has two steps, because the token's compliance hooks check the allowlist on withdrawals too:
 * an account removed from the allowlist can no longer cash out.
 *   1. offboard: off payroll, no new claims or app actions; still allowlisted so they can unwrap what they hold.
 *   2. close: removed from the allowlist on chain. Anything not cashed out stays locked until re-allowed,
 *      which the owner does with reopen: back to step 1, so the person can cash out what is left.
 */
const aboutMember = (say: (name: string) => string) => signed((c) => say(personIn(c, c.req.param("userId"))?.name ?? "a member"));

workspaceRoutes.post("/workspaces/:ws/members/:userId/offboard", requireUser, requireMember("owner"), aboutMember((n) => `Offboard ${n}: no more pay and no more access`), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const target = db
    .prepare("SELECT m.role, m.onchain_status, u.stellar_address, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'active'")
    .get(ws.id, c.req.param("userId")) as { role: string; onchain_status: string; stellar_address: string; display_name: string } | undefined;
  if (!target) throw new HTTPException(404, { message: "active member not found" });
  if (target.role === "owner") throw new HTTPException(400, { message: "the owner cannot be offboarded" });
  if (coSignersOf(db, ws.id).includes(target.stellar_address)) throw new HTTPException(409, { message: `${target.display_name} signs with the owner. Change that in Settings first, or the company can't act any more.` });
  const cancelledInvites = tx(db, () => {
    db.prepare("UPDATE memberships SET status = 'offboarding', left_at = ? WHERE workspace_id = ? AND user_id = ?").run(now(), ws.id, c.req.param("userId"));
    // Links they made, or could read as a manager, would let them back in as someone else.
    const cancelled = Number(
      db
        .prepare("DELETE FROM invites WHERE workspace_id = ? AND accepted_by IS NULL AND (created_by = ? OR (? = 'manager' AND role = 'employee'))")
        .run(ws.id, c.req.param("userId"), target.role).changes,
    );
    db.prepare("UPDATE employees SET active = 0 WHERE workspace_id = ? AND user_id = ?").run(ws.id, c.req.param("userId"));
    db.prepare("DELETE FROM pay_requests WHERE workspace_id = ? AND user_id = ?").run(ws.id, c.req.param("userId"));
    appendAudit(db, ws.id, actorOf(c), "member.offboarded", target.stellar_address, { role: target.role, ...(cancelled ? { cancelledInvites: cancelled } : {}) });
    // Without a private account there is nothing to cash out.
    if (target.onchain_status === "registered")
      notify(db, ws.id, [c.req.param("userId")], "member", `You were offboarded from ${ws.name}. Cash out your balance from My wallet before your account is closed.`, "/wallet");
    else notify(db, ws.id, [c.req.param("userId")], "member", `You were offboarded from ${ws.name}. Your access has ended.`);
    return cancelled;
  });
  return c.json({ status: "offboarding", cancelledInvites });
});

workspaceRoutes.post("/workspaces/:ws/members/:userId/close", requireUser, requireMember("owner"), aboutMember((n) => `Close ${n}'s account: anything left in it is locked`), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const target = db
    .prepare("SELECT m.role, m.onchain_status, m.maybe_listed, u.stellar_address FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'offboarding'")
    .get(ws.id, c.req.param("userId")) as { role: string; onchain_status: string; maybe_listed: number; stellar_address: string } | undefined;
  if (!target) throw new HTTPException(404, { message: "offboard this member before closing their account" });
  let txHash: string | null = null;
  if (target.onchain_status !== "pending" || target.maybe_listed) {
    const ctx = await chainContext();
    const agent = agentSigner(ws);
    txHash = await withLock(agent.publicKey, () => removeMember(ctx.d, contractsOf(ws), agent, target.stellar_address));
  }
  tx(db, () => {
    db.prepare("UPDATE memberships SET status = 'offboarded', onchain_status = 'removed', maybe_listed = 0 WHERE workspace_id = ? AND user_id = ?").run(ws.id, c.req.param("userId"));
    appendAudit(db, ws.id, actorOf(c), "member.closed", target.stellar_address, { role: target.role, tx: txHash });
  });
  return c.json({ tx: txHash });
});

workspaceRoutes.post("/workspaces/:ws/members/:userId/reopen", requireUser, requireMember("owner"), aboutMember((n) => `Reopen ${n}'s account so they can cash out`), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const userId = c.req.param("userId");
  const target = db
    .prepare("SELECT m.role, u.stellar_address FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'offboarded'")
    .get(ws.id, userId) as { role: string; stellar_address: string } | undefined;
  if (!target) throw new HTTPException(404, { message: "only a closed account can be reopened" });
  // Only a wallet that was set up here can hold anything, and it was approved by the owner back then.
  await verifyRegistered(ws, target.stellar_address);
  const ctx = await chainContext();
  const agent = agentSigner(ws);
  const txHash = await withLock(agent.publicKey, () => allowMember(ctx.d, contractsOf(ws), agent, target.stellar_address));
  tx(db, () => {
    db.prepare("UPDATE memberships SET status = 'offboarding', onchain_status = 'registered' WHERE workspace_id = ? AND user_id = ? AND status = 'offboarded'").run(ws.id, userId);
    appendAudit(db, ws.id, actorOf(c), "member.reopened", target.stellar_address, { role: target.role, tx: txHash });
    notify(db, ws.id, [userId], "member", `${ws.name} reopened your account so you can cash out what is left. Do it from My wallet.`, "/wallet");
  });
  return c.json({ tx: txHash });
});

// ----- notifications --------------------------------------------------------------

workspaceRoutes.get("/workspaces/:ws/notifications", requireUser, requireMember(), (c) => {
  return c.json(
    c
      .get("db")
      .prepare("SELECT id, kind, message, link, read_at, created_at FROM notifications WHERE workspace_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50")
      .all(c.req.param("ws"), c.get("user").id),
  );
});

workspaceRoutes.post("/workspaces/:ws/notifications/read", requireUser, requireMember(), (c) => {
  c.get("db").prepare("UPDATE notifications SET read_at = ? WHERE workspace_id = ? AND user_id = ? AND read_at IS NULL").run(now(), c.req.param("ws"), c.get("user").id);
  return c.json({ ok: true });
});

