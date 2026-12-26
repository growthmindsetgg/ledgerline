/**
 * Email and Telegram alerts for payroll status and key workspace events.
 *
 * Flow: appendAudit (audit.ts) -> enqueueAlert -> rows in alert_outbox, written
 * synchronously in the caller's transaction, one row per channel and recipient
 * -> flushAlerts sends them after the response (waitUntil on Vercel) and on
 * every later request / cron tick that finds work left.
 *
 * Privacy rule: alerts never carry amounts, salaries, balances or limits. Every
 * message is built from an allowlist of fields (names, counts, period labels,
 * categories, policy rule names), and a final scrub masks anything that looks
 * like a money figure. Free text (reject reasons, notes, payment errors) is
 * never copied in: payment errors can quote the remaining allowance.
 *
 * Nothing is enqueued or sent unless a channel is configured in the environment
 * (see docs/ALERTS.md). Recipients come only from the environment.
 */
import { randomBytes } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { scrubAmounts } from "./crypto.ts";
import { leaseStore, now, type DB } from "./db.ts";
import { dateIn, zoneOf } from "./payday.ts";
import { approvedName } from "./util.ts";

export const DEFAULT_APP_URL = "https://ledgerline-stellar.vercel.app";
const MAX_ATTEMPTS = 5;
const FLUSH_BATCH = 10;
const FLUSH_BUDGET_MS = 3_000;
const FETCH_TIMEOUT_MS = 2_500;
const SWEEP_EVERY_MS = 60_000;
const FAILURE_BUCKET_MS = 15 * 60_000;

type Env = Record<string, string | undefined>;
type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface AlertTarget {
  channel: "email" | "telegram";
  target: string;
}

export interface AlertMessage {
  subject: string;
  body: string;
  /** App path, e.g. "/payroll"; joined to APP_URL. */
  path: string;
  /** Same key twice is one alert (e.g. one "run paid" per run). */
  dedupe?: string;
}

// ----- configuration ------------------------------------------------------------------

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export function alertConfig(env: Env = process.env) {
  const emails = list(env.ALERT_EMAILS);
  const chats = list(env.TELEGRAM_CHAT_IDS);
  const disabled = /^(1|true|yes|on)$/i.test(env.ALERTS_DISABLED ?? "");
  const email = !disabled && !!env.RESEND_API_KEY && !!env.ALERT_EMAIL_FROM && emails.length > 0;
  const telegram = !disabled && !!env.TELEGRAM_BOT_TOKEN && chats.length > 0;
  const workspaces = list(env.ALERT_WORKSPACES);
  return {
    email,
    telegram,
    emails,
    chats,
    workspaces,
    appUrl: (env.APP_URL || DEFAULT_APP_URL).replace(/\/+$/, ""),
    any: email || telegram,
    /** Empty ALERT_WORKSPACES means every workspace on this deployment. */
    covers: (wsId: string) => workspaces.length === 0 || workspaces.includes(wsId),
  };
}

export function alertTargets(env: Env = process.env): AlertTarget[] {
  const cfg = alertConfig(env);
  return [
    ...(cfg.email ? cfg.emails.map((target) => ({ channel: "email" as const, target })) : []),
    ...(cfg.telegram ? cfg.chats.map((target) => ({ channel: "telegram" as const, target })) : []),
  ];
}

/** m***@gmail.com; never the full address. */
export function maskEmail(e: string): string {
  const at = e.lastIndexOf("@");
  if (at < 1) return "***";
  return `${e[0]}***${e.slice(at)}`;
}

/** -100***890; never the full chat id. */
export function maskChat(id: string): string {
  if (id.length <= 4) return "***";
  const head = id.startsWith("-") ? id.slice(0, Math.min(4, id.length - 3)) : id.slice(0, 1);
  return `${head}***${id.slice(-3)}`;
}

// ----- message building --------------------------------------------------------------

const clip = (s: unknown, n = 60) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
/** What may stay readable in a typed name: dates, weeks and quarters, and a small number that is part of a word ("7-Eleven"). */
const KEPT = [`20\\d\\d-\\d\\d(?:-\\d\\d)?`, `${MONTH} \\d{1,2}(?:,? 20[2-3]\\d)?(?!\\d)`, `\\d{1,2} ${MONTH}`, `week \\d{1,2}(?!\\d)`, `Q[1-4]`, `20[2-3]\\d`, `\\d{1,2}-[a-z]+`].join("|");
const NUMBERS = new RegExp(`\\b(${KEPT})\\b|\\d[\\d.,' ]*(?:k|m)?\\b`, "gi");
/** Words somebody typed (a pay run's name, a job title, a shop): any number in them that isn't a date may be an amount. */
export const typed = (s: unknown, n = 60) => clip(s, 200).replace(NUMBERS, (all, kept?: string) => (kept ? all : `[number hidden]${/ $/.test(all) ? " " : ""}`)).slice(0, n);

/** "Olivia <GABC...>" -> "Olivia". Automated actors keep their label. */
const actorName = (actor: string) => clip(actor.split(" <")[0] || actor, 40);
const shortAddr = (a: string) => (/^G[A-Z2-7]{55}$/.test(a) ? `${a.slice(0, 4)}…${a.slice(-4)}` : clip(a, 40));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const RULE_WORDS: Record<string, string> = {
  positive_amount: "invalid amount",
  not_duplicate: "duplicate receipt",
  possible_duplicate: "possible duplicate receipt",
  split_bill: "one bill claimed in parts",
  line_items_sum: "line items do not add up to the total",
  no_embedded_instructions: "receipt contains text aimed at the AI reviewer",
  category_has_policy: "no policy for this category",
  per_claim_max: "over the per-claim limit",
  monthly_max: "over the monthly budget",
  receipt_present: "receipt missing",
  receipt_read: "the receipt's amount could not be read",
  second_person: "an owner's own claim",
  vendor_matches_receipt: "vendor differs from the receipt",
  unreceipted_month: "several claims without a receipt this month",
  weekly_cap: "over the person's weekly spending cap",
  monthly_cap: "over the person's monthly spending cap",
  auto_approve_month: "past the monthly total that is approved automatically",
  date_reasonable: "date outside the policy window",
  extraction_confidence: "low extraction confidence",
  budget_moved: "moved to another category or month",
  reading_doubt: "the receipt needs a second look",
  amount_matches_receipt: "claimed more than the receipt's total",
  monthly_max_incl_pending: "over the monthly budget with claims waiting for review",
  currency_usd: "receipt not in USD",
  billed_to_matches: "receipt billed to someone else",
  vendor_plausible: "vendor name looks made up",
  fields_edited: "fields changed from the receipt",
  company_policy: "it may be personal, or outside the company policy",
  rejected_before: "a claim like it was rejected before",
  withdrawn_before: "a claim like it was withdrawn before",
  owner_over: "only the owner can approve this amount",
  miscellaneous: "miscellaneous",
  looks_real: "something on it doesn't look right",
  order_in_parts: "one order claimed in parts",
  new_shop: "first large claim from this shop",
  spot_check: "picked at random for a check",
  repeat_warnings: "several claims to check this month",
};
const OVER_BUDGET = new Set(["per_claim_max", "monthly_max", "monthly_max_incl_pending"]);

function userNameById(db: DB, wsId: string, id: unknown): string | null {
  if (typeof id !== "string") return null;
  const r = db.prepare(`SELECT ${approvedName("?")} AS display_name FROM users u WHERE u.id = ?`).get(wsId, id) as { display_name: string } | undefined;
  return r ? clip(r.display_name, 40) : null;
}

function userNameByAddress(db: DB, wsId: string, address: string): string {
  const r = db.prepare(`SELECT ${approvedName("?")} AS display_name FROM users u WHERE u.stellar_address = ?`).get(wsId, address) as { display_name: string } | undefined;
  return r ? `${clip(r.display_name, 40)} (${shortAddr(address)})` : shortAddr(address);
}

function expenseInfo(db: DB, id: string): { who: string; category: string; vendor: string } {
  const r = db
    .prepare(`SELECT e.category, e.vendor, ${approvedName("e.workspace_id")} AS display_name FROM expenses e JOIN users u ON u.id = e.employee_user_id WHERE e.id = ?`)
    .get(id) as { category: string; vendor: string | null; display_name: string } | undefined;
  return { who: clip(r?.display_name ?? "A team member", 40), category: typed(r?.category ?? "expense", 30), vendor: typed(r?.vendor ?? "", 40) };
}

function runInfo(db: DB, runId: unknown): { period: string; total: number; paid: number; unpaid: number } | null {
  if (typeof runId !== "string") return null;
  const run = db.prepare("SELECT period_label FROM payroll_runs WHERE id = ?").get(runId) as { period_label: string } | undefined;
  if (!run) return null;
  const rows = db.prepare("SELECT status, COUNT(*) AS n FROM payroll_items WHERE run_id = ? GROUP BY status").all(runId) as { status: string; n: number }[];
  const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)])) as Record<string, number>;
  const total = rows.reduce((s, r) => s + Number(r.n), 0);
  return { period: typed(run.period_label, 40), total, paid: by.paid ?? 0, unpaid: total - (by.paid ?? 0) };
}

/** Why a payment failed, in words that cannot leak an amount (the raw error may quote the allowance). */
function failureReason(error: unknown): string {
  const e = String(error ?? "");
  if (/allowance/i.test(e) && /expired/i.test(e)) return "the money set aside for automatic payments has expired";
  if (/allowance/i.test(e) && /no allowance|grant one/i.test(e)) return "no money is set aside for automatic payments";
  if (/allowance/i.test(e)) return "not enough money is set aside for automatic payments";
  if (/browser/i.test(e) || !e) return "the browser-signed payment did not complete";
  return "a payment error (details on the page)";
}

const ADDRESS_KINDS = /(^|\.)(address|wallet|payout)[._]|(address|wallet)_(change|changed|updated|set|requested)/;

/**
 * The alert for one audit event, or null if the kind does not alert.
 * Only allowlisted, amount-free fields are read from `data`.
 */
export function messageFor(
  db: DB,
  ev: { workspaceId: string; actor: string; action: string; subject: string; data: Record<string, unknown> },
): AlertMessage | null {
  const who = actorName(ev.actor);
  const d = ev.data;
  switch (ev.action) {
    case "workspace.created":
      return { subject: "Workspace created", body: `${who} created this workspace.`, path: "/" };

    case "payroll.run_created": {
      const n = Number(d.items) || 0;
      return { subject: `Payroll prepared: ${typed(d.periodLabel, 40)}`, body: `${who} prepared payroll for ${typed(d.periodLabel, 40)} for ${plural(n, "person", "people")}.`, path: "/payroll" };
    }
    case "payroll.item_paid": {
      const run = runInfo(db, d.run);
      if (!run || run.unpaid > 0) return null; // one alert when the whole run is paid, not one per payment
      return {
        subject: `Payroll paid: ${run.period}`,
        body: `Payroll for ${run.period} was paid to ${plural(run.paid, "person", "people")}. Every payment is sealed on chain: the ledger shows who was paid, never how much.`,
        path: "/payroll",
        dedupe: `payroll.paid:${String(d.run)}`,
      };
    }
    case "payroll.item_failed": {
      const run = runInfo(db, d.run);
      const period = run?.period ?? "a payroll run";
      // Only too little money set aside is mended on the Treasury page. Everything else is retried where it failed.
      const short = /allowance/i.test(String(d.error ?? ""));
      return {
        subject: `Payroll payment failed: ${period}`,
        body: `A payroll payment for ${period} failed: ${failureReason(d.error)}. ${run ? `${run.paid} of ${run.total} paid so far. ` : ""}${short ? "Set more money aside on the Treasury page, then pay again from the Payroll page." : "Retry from the Payroll page."}`,
        path: short ? "/treasury" : "/payroll",
        // At most one failure alert per run every 15 minutes, so a run of 30 failures is one ping.
        dedupe: `payroll.failed:${String(d.run)}:${Math.floor(Date.now() / FAILURE_BUCKET_MS)}`,
      };
    }
    case "payroll.schedule_set": {
      const when = typeof d.nextPayrollAt === "string" ? dateIn(d.nextPayrollAt, zoneOf(typeof d.timeZone === "string" ? d.timeZone : null)) : null;
      return {
        subject: "Payroll schedule changed",
        body: `${who} ${when ? `set the next payroll run for ${when}` : "cleared the payroll schedule"}; automatic payment is ${d.auto ? "on" : "off"}.`,
        path: "/payroll",
      };
    }
    case "employee.created": {
      const name = userNameById(db, ev.workspaceId, d.userId) ?? "a team member";
      return { subject: "Added to payroll", body: `${who} added ${name} to payroll (${typed(d.title, 40)}, paid ${clip(d.payFrequency, 12)}).`, path: "/people" };
    }
    case "employee.updated": {
      const emp = db.prepare("SELECT user_id FROM employees WHERE id = ?").get(ev.subject) as { user_id: string } | undefined;
      const name = userNameById(db, ev.workspaceId, emp?.user_id) ?? "a team member";
      const fields = (Array.isArray(d.fields) ? d.fields : []).map((f) => (f === "salary" ? "pay amount" : f === "payFrequency" ? "pay frequency" : clip(f, 20)));
      return {
        subject: "Payroll details changed",
        body: `${who} changed ${name}'s payroll details${fields.length ? ` (${fields.join(", ")})` : ""}. The new values are not included in alerts.`,
        path: "/people",
      };
    }
    case "pay.requested":
      return { subject: "Pay change waiting for the owner", body: `${who} asked to change ${userNameById(db, ev.workspaceId, d.userId) ?? "a team member"}'s pay. Nobody is paid by it until the owner sets it. The amount is not included in alerts.`, path: "/people" };
    case "ownership.changed":
      return { subject: "Security: control of this company changed on Stellar", body: "The company's contracts are no longer controlled by the owner's wallet alone. If you did not do this, stop payroll and check Settings.", path: "/company" };
    case "policy.updated":
      return { subject: "Expense policy changed", body: `${who} changed the expense policy for ${typed(ev.subject, 30)}. Limits are not included in alerts.`, path: "/expenses" };

    case "caps.updated":
      return { subject: "Spending caps changed", body: `${who} changed the company's spending caps. The amounts are not included in alerts.`, path: "/expenses" };

    case "expense.submitted": {
      const x = expenseInfo(db, ev.subject);
      // Rule names are identifiers (never amounts); one without wording yet reads as its name.
      const failed = (Array.isArray(d.failedChecks) ? d.failedChecks : [])
        .map(String)
        .filter((r) => /^[a-z][a-z0-9_]{0,40}$/.test(r) && r !== "auto_approve_threshold");
      const over = failed.some((r) => OVER_BUDGET.has(r));
      const reasons = failed.map((r) => RULE_WORDS[r] ?? r.replace(/_/g, " ")).join(", ");
      const claim = `${x.who} uploaded an expense claim (${x.category}${x.vendor ? `, ${x.vendor}` : ""})`;
      if (d.decision === "auto_approve")
        return { subject: "Expense claim uploaded", body: `${claim}. It is within budget and was approved automatically.`, path: "/expenses" };
      if (d.decision === "reject")
        return {
          subject: "Expense claim rejected automatically",
          // Whatever else was noticed, this is what it was rejected for.
          body: `${claim}. It was rejected${failed.includes("company_policy") && !failed.includes("not_duplicate") && !failed.includes("positive_amount") ? " as personal spending or against the company policy" : reasons ? `: ${reasons}` : ""}.`,
          path: "/expenses",
        };
      return {
        subject: over ? "Over-budget expense claim needs review" : "Expense claim flagged for review",
        body: `${claim}. It needs a reviewer${reasons ? `: ${reasons}` : ""}.`,
        path: "/expenses",
      };
    }
    case "expense.approved": {
      const x = expenseInfo(db, ev.subject);
      return { subject: "Expense claim approved", body: `${who} approved ${x.who}'s expense claim (${x.category}).`, path: "/expenses" };
    }
    case "expense.rejected": {
      const x = expenseInfo(db, ev.subject);
      return { subject: "Expense claim rejected", body: `${who} rejected ${x.who}'s expense claim (${x.category}).`, path: "/expenses" };
    }
    case "expense.asked": {
      const x = expenseInfo(db, ev.subject);
      return { subject: "Rejected claim needs a second look", body: `${x.who} asked a manager to look at a claim the AI rejected (${x.category}${x.vendor ? `, ${x.vendor}` : ""}).`, path: "/expenses" };
    }
    case "expense.withdrawn": {
      const x = expenseInfo(db, ev.subject);
      return { subject: "Expense claim withdrawn", body: `${x.who} withdrew an expense claim (${x.category}) before anyone decided on it.`, path: "/expenses" };
    }
    case "expense.paid": {
      const x = expenseInfo(db, ev.subject);
      return { subject: "Expense claim reimbursed", body: `${x.who}'s expense claim (${x.category}) was reimbursed. The amount is sealed on chain.`, path: "/expenses" };
    }
    case "expense.approval_cancelled": {
      const x = expenseInfo(db, ev.subject);
      return { subject: "Expense claim needs approval again", body: `The approver of ${x.who}'s expense claim (${x.category}) was removed before it was paid.`, path: "/expenses" };
    }
    case "expense.payment_failed": {
      const x = expenseInfo(db, ev.subject);
      return { subject: "Reimbursement waiting", body: `Reimbursing ${x.who}'s expense claim (${x.category}) failed: ${failureReason(d.error)}.`, path: "/expenses" };
    }

    case "invite.accepted":
      return { subject: "Member joined", body: `${who} joined the workspace as ${clip(d.role, 12)}.`, path: "/people" };
    case "member.approved":
      return {
        subject: "Wallet approved for payments",
        body: `${who} approved ${userNameByAddress(db, ev.workspaceId, ev.subject)}'s wallet (ending ${clip(ev.subject.slice(-4), 4)}) to receive payments. If you did not expect this, check the audit log.`,
        path: "/audit",
      };
    case "member.offboarded":
      return { subject: "Member offboarded", body: `${who} offboarded ${userNameByAddress(db, ev.workspaceId, ev.subject)} (${clip(d.role, 12)}).`, path: "/people" };
    case "member.closed":
      return { subject: "Member account closed", body: `${who} closed ${userNameByAddress(db, ev.workspaceId, ev.subject)}'s account and removed it from the token allowlist.`, path: "/people" };
    case "member.reopened":
      return { subject: "Member account reopened", body: `${who} reopened ${userNameByAddress(db, ev.workspaceId, ev.subject)}'s closed account so they can cash out.`, path: "/people" };
    case "report.exported":
      return { subject: "Ledger exported", body: `${who} exported the ledger report.`, path: "/reports" };
  }
  // Address and wallet changes (any emitter, e.g. member.address_change_requested, employee.wallet_changed).
  if (ADDRESS_KINDS.test(ev.action)) {
    const target = /^G[A-Z2-7]{55}$/.test(ev.subject) ? userNameByAddress(db, ev.workspaceId, ev.subject) : "a member";
    const requested = /request/.test(ev.action);
    return {
      subject: requested ? "Security: payout address change requested" : "Security: payout address changed",
      body: `${who} ${requested ? "requested a change to" : "changed"} the payout address for ${target} (${clip(ev.action, 50)}). If you did not expect this, stop payroll and check the audit log.`,
      path: "/audit",
    };
  }
  return null;
}

// ----- outbox ------------------------------------------------------------------------

let dirty = false;
let lastSweep = 0;

/**
 * Queue the alert for an audit event (if it alerts and a channel is configured).
 * Synchronous and inside the caller's transaction, so a rolled-back event never alerts.
 * Never throws.
 */
export function enqueueAlert(
  db: DB,
  ev: { workspaceId: string; actor: string; action: string; subject: string; data: Record<string, unknown> },
  env: Env = process.env,
): number {
  try {
    const cfg = alertConfig(env);
    if (!cfg.any || !cfg.covers(ev.workspaceId)) return 0;
    const msg = messageFor(db, ev);
    if (!msg) return 0;
    const ws = db.prepare("SELECT name FROM workspaces WHERE id = ?").get(ev.workspaceId) as { name: string } | undefined;
    const wsName = ws ? typed(ws.name, 60) : clip(ev.workspaceId, 60);
    const subject = scrubAmounts(`${wsName}: ${msg.subject}`);
    const body = scrubAmounts(msg.body);
    const link = `${cfg.appUrl}${msg.path}`;
    const base = msg.dedupe ?? `${ev.action}:${ev.subject}:${randomBytes(6).toString("hex")}`;
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO alert_outbox (id, workspace_id, kind, channel, target, subject, body, link, dedupe_key, created_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    );
    let n = 0;
    for (const t of alertTargets(env)) {
      const r = stmt.run(`alr_${randomBytes(8).toString("hex")}`, ev.workspaceId, ev.action, t.channel, t.target, subject, body, link, `${base}|${t.channel}|${t.target}`, now());
      n += Number(r.changes);
    }
    if (n > 0) {
      dirty = true;
      scheduleFlush(db, env);
    }
    return n;
  } catch (e) {
    console.error("[alerts] enqueue failed:", (e as Error).message);
    return 0;
  }
}

// ----- transports --------------------------------------------------------------------

let transportFetch: FetchLike | null = null;
let autoFlush = true;

/** Tests: inject a fetch stub and turn off the automatic post-enqueue flush. */
export function setAlertTransport(opts: { fetch?: FetchLike | null; autoFlush?: boolean }): void {
  if ("fetch" in opts) transportFetch = opts.fetch ?? null;
  if (opts.autoFlush !== undefined) autoFlush = opts.autoFlush;
}

const doFetch: FetchLike = (url, init) => (transportFetch ?? (globalThis.fetch as unknown as FetchLike))(url, init);

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

interface OutboxRow {
  id: string;
  channel: "email" | "telegram";
  target: string;
  subject: string;
  body: string;
  link: string | null;
  attempts: number;
}

/** Send one row. Returns null on success or a short, secret-free error. */
async function deliver(row: OutboxRow, env: Env): Promise<string | null> {
  const footer = "Ledgerline alerts never include amounts.";
  let url: string;
  let init: { method: string; headers: Record<string, string>; body: string };
  if (row.channel === "email") {
    if (!env.RESEND_API_KEY || !env.ALERT_EMAIL_FROM) return "email channel no longer configured";
    url = "https://api.resend.com/emails";
    init = {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: env.ALERT_EMAIL_FROM,
        to: [row.target],
        subject: `[Ledgerline] ${row.subject}`,
        text: `${row.body}\n\n${row.link ?? ""}\n\n${footer}`,
        html: `<p>${escapeHtml(row.body)}</p>${row.link ? `<p><a href="${escapeHtml(row.link)}">Open in Ledgerline</a></p>` : ""}<p style="color:#888;font-size:12px">${footer}</p>`,
      }),
    };
  } else {
    if (!env.TELEGRAM_BOT_TOKEN) return "telegram channel no longer configured";
    url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
    init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      // Plain text (no parse_mode): display names would break Markdown/HTML parsing.
      body: JSON.stringify({ chat_id: row.target, text: `Ledgerline · ${row.subject}\n\n${row.body}${row.link ? `\n\n${row.link}` : ""}`, disable_web_page_preview: true }),
    };
  }
  try {
    const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.ok) return null;
    let detail = "";
    try {
      const j = JSON.parse(await res.text()) as { description?: string; message?: string };
      detail = String(j.description ?? j.message ?? "");
    } catch {}
    return redact(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`, env);
  } catch (e) {
    // Never record the raw error: a fetch error can echo the URL, and the Telegram URL holds the bot token.
    const name = (e as Error)?.name;
    return name === "TimeoutError" || name === "AbortError" ? "timed out" : "network error";
  }
}

/** A provider's error can name whom the message was for, and every owner on this server can read it. */
export const withoutPeople = (s: string) => s.replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, "[address hidden]").replace(/-?\b\d{6,}\b/g, "[number hidden]");

function redact(s: string, env: Env): string {
  let out = s.slice(0, 200);
  for (const secret of [env.TELEGRAM_BOT_TOKEN, env.RESEND_API_KEY]) if (secret) out = out.split(secret).join("[redacted]");
  return withoutPeople(out);
}

/** Retry later rows a little later each time: 1, 2, 4, 8 minutes. */
const backoffMs = (attempts: number) => 60_000 * 2 ** Math.max(0, attempts - 1);

/**
 * Send up to FLUSH_BATCH due rows within FLUSH_BUDGET_MS. Drains the whole outbox
 * (not just this request's rows), so rows left by background work or another
 * instance go out on the next request or cron tick. One flusher at a time across
 * instances (lease on the locks table). Never throws.
 */
export async function flushAlerts(db: DB, env: Env = process.env): Promise<{ sent: number; failed: number }> {
  const out = { sent: 0, failed: 0 };
  const holder = `flush_${randomBytes(6).toString("hex")}`;
  const leases = leaseStore(db);
  try {
    if (!leases.acquire("alerts:flush", holder, 30_000)) return out;
  } catch {
    return out;
  }
  try {
    dirty = false;
    lastSweep = Date.now();
    const deadline = Date.now() + FLUSH_BUDGET_MS;
    const rows = db
      .prepare(
        `SELECT id, channel, target, subject, body, link, attempts FROM alert_outbox
         WHERE sent_at IS NULL AND attempts < ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY created_at LIMIT ?`,
      )
      .all(MAX_ATTEMPTS, now(), FLUSH_BATCH) as unknown as OutboxRow[];
    for (const row of rows) {
      if (Date.now() > deadline) break;
      // Count the attempt before sending, so a crash mid-send cannot retry forever.
      db.prepare("UPDATE alert_outbox SET attempts = attempts + 1 WHERE id = ?").run(row.id);
      const err = await deliver(row, env);
      if (err === null) {
        db.prepare("UPDATE alert_outbox SET sent_at = ?, last_error = NULL WHERE id = ?").run(now(), row.id);
        out.sent++;
      } else {
        db.prepare("UPDATE alert_outbox SET last_error = ?, next_attempt_at = ? WHERE id = ?").run(
          err,
          new Date(Date.now() + backoffMs(row.attempts + 1)).toISOString(),
          row.id,
        );
        out.failed++;
        console.error(`[alerts] ${row.channel} delivery failed (attempt ${row.attempts + 1}/${MAX_ATTEMPTS}): ${err}`);
      }
    }
    if (rows.length === FLUSH_BATCH) dirty = true; // more may be waiting
  } catch (e) {
    console.error("[alerts] flush failed:", (e as Error).message);
  } finally {
    try {
      leases.release("alerts:flush", holder);
    } catch {}
  }
  return out;
}

/** Keep the function alive for `p` on Vercel; a long-running server just lets it run. */
function keepAlive(p: Promise<unknown>): void {
  const q = p.catch((e) => console.error("[alerts]", e));
  if (process.env.VERCEL) waitUntil(q);
}

let flushing: Promise<unknown> | null = null;

/** Flush soon, after the current synchronous work (and its transaction) has finished. */
function scheduleFlush(db: DB, env: Env): void {
  if (!autoFlush || flushing) return;
  flushing = (async () => {
    // Rows queued while a flush runs (e.g. by background payments) get a few more rounds.
    for (let round = 0; round < 3; round++) {
      await new Promise((r) => setTimeout(r, 0));
      await flushAlerts(db, env);
      if (!dirty) break;
    }
  })().finally(() => {
    flushing = null;
  });
  keepAlive(flushing);
}

/**
 * After every response (app.ts middleware): flush if this instance queued alerts,
 * or at most once a minute check for rows left by other instances or retries.
 * Costs nothing when no channel is configured.
 */
export function kickAlerts(db: DB, env: Env = process.env): void {
  try {
    if (!autoFlush || !alertConfig(env).any) return;
    if (dirty || Date.now() - lastSweep > SWEEP_EVERY_MS) {
      lastSweep = Date.now();
      scheduleFlush(db, env);
    }
  } catch {}
}

// ----- status (owner view) -----------------------------------------------------------

export function alertStatus(db: DB, workspaceId: string, env: Env = process.env) {
  const cfg = alertConfig(env);
  const inScope = cfg.covers(workspaceId);
  const recent = db
    .prepare(
      `SELECT kind, channel, target, subject, created_at, sent_at, attempts, last_error FROM alert_outbox
       WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 10`,
    )
    .all(workspaceId) as { kind: string; channel: string; target: string; subject: string; created_at: string; sent_at: string | null; attempts: number; last_error: string | null }[];
  return {
    appUrl: cfg.appUrl,
    thisWorkspace: inScope,
    email: { configured: cfg.email, recipients: inScope && cfg.email ? cfg.emails.map(maskEmail) : [] },
    telegram: { configured: cfg.telegram, chats: inScope && cfg.telegram ? cfg.chats.map(maskChat) : [] },
    recent: recent.map((r) => ({
      kind: r.kind,
      channel: r.channel,
      to: r.channel === "email" ? maskEmail(r.target) : maskChat(r.target),
      subject: r.subject,
      createdAt: r.created_at,
      status: r.sent_at ? "sent" : Number(r.attempts) >= MAX_ATTEMPTS ? "gave_up" : Number(r.attempts) > 0 ? "retrying" : "queued",
      sentAt: r.sent_at,
      attempts: Number(r.attempts),
      lastError: r.last_error && withoutPeople(r.last_error),
    })),
  };
}
