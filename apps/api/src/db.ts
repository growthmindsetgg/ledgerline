/**
 * SQLite storage: Node's built-in node:sqlite locally (no native build step, so the
 * project installs on any OS with Node 22.13+; one file, data/ledgerline.db), or a
 * Turso (libSQL) database on Vercel, through the same synchronous call shapes.
 *
 * Columns ending in `_enc` hold AES-256-GCM ciphertext (see crypto.ts): salaries
 * and expense amounts are encrypted at rest, each sealed to its own row
 * (seal-amounts.ts), and so are the texts that quote them (sealOldTexts). The
 * server key lives in .secrets/, so this protects a leaked or edited DB file, not
 * a compromised server.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "@ledgerline/core/node";
import { decText, decrypt, encText, of, scrubAmounts } from "./crypto.ts";
import { sealOldAmounts } from "./seal-amounts.ts";

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  stellar_address TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL
);

-- Only a keyed hash of each sign-in token (crypto.ts sessionKey). The older table held the tokens themselves, so
-- dropping it signs everyone out once.
DROP TABLE IF EXISTS sessions;
CREATE TABLE IF NOT EXISTS user_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL
);

-- Several pending challenges per address, so two tabs (or a double-mounted effect) can sign in at once.
DROP TABLE IF EXISTS auth_challenges;
CREATE TABLE IF NOT EXISTS sign_in_challenges (
  nonce TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sign_in_challenges_address ON sign_in_challenges (address);

CREATE TABLE IF NOT EXISTS workspace_drafts (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  agent_secret_enc TEXT NOT NULL,
  payroll_operator_secret_enc TEXT NOT NULL,
  expense_operator_secret_enc TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  file_name TEXT,
  mime TEXT,
  sha256 TEXT,
  extraction_json TEXT NOT NULL,
  extraction_enc TEXT,
  created_at TEXT NOT NULL
);

-- The receipt itself, encrypted (receipt-files.ts), so a reviewer can look at it. Unclaimed ones are deleted after a day.
CREATE TABLE IF NOT EXISTS receipt_files (
  upload_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS receipt_files_workspace ON receipt_files (workspace_id, size);
CREATE INDEX IF NOT EXISTS receipt_files_created ON receipt_files (created_at);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  token_contract TEXT NOT NULL,
  policy_contract TEXT NOT NULL,
  auditor_id INTEGER NOT NULL,
  from_ledger INTEGER NOT NULL,
  -- Server-held workspace keys (encrypted at rest). The agent key is the
  -- allowlist manager and audit-anchor writer; the two operators only ever
  -- spend what the owner's on-chain allowance lets them.
  agent_secret_enc TEXT NOT NULL,
  payroll_operator_secret_enc TEXT NOT NULL,
  expense_operator_secret_enc TEXT NOT NULL,
  anchor_writer_secret_enc TEXT,
  -- 0 = not registered yet, 1 = ours, 2 = another key holds this log's place in the stamp contract.
  anchor_registered INTEGER NOT NULL DEFAULT 0,
  operators_status TEXT NOT NULL DEFAULT 'pending',
  next_payroll_at TEXT,
  payday_zone TEXT,
  payroll_auto INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- Company tokens' public events, kept past the RPC's 7 days (event-archive.ts).
CREATE TABLE IF NOT EXISTS chain_events (
  token TEXT NOT NULL,
  id TEXT NOT NULL,
  ledger INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  topic TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (token, id)
);

CREATE TABLE IF NOT EXISTS event_archive_state (
  token TEXT PRIMARY KEY,
  from_ledger INTEGER NOT NULL,
  synced_ledger INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner','manager','employee','auditor')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','offboarding','offboarded')),
  onchain_status TEXT NOT NULL DEFAULT 'pending' CHECK (onchain_status IN ('pending','allowlisted','registered','removed')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

-- Weekly and monthly spending caps by role (spending-caps.ts). for_role marks the two standard ones, kept here once the
-- owner changes them; until then the numbers in @ledgerline/core apply.
CREATE TABLE IF NOT EXISTS spending_roles (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  for_role TEXT CHECK (for_role IN ('employee','manager')),
  week_cap_enc TEXT NOT NULL,
  month_cap_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, for_role)
);

CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  role TEXT NOT NULL,
  label TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  accepted_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  salary_enc TEXT NOT NULL,
  pay_frequency TEXT NOT NULL CHECK (pay_frequency IN ('weekly','biweekly','monthly')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS payroll_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  period_label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','in_progress','completed','partial','failed')),
  method TEXT CHECK (method IN ('owner_signed','operator')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS payroll_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES payroll_runs(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  recipient_address TEXT NOT NULL,
  amount_enc TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','paying','paid','failed')),
  tx_hash TEXT,
  error TEXT,
  UNIQUE (run_id, employee_id)
);

CREATE TABLE IF NOT EXISTS expense_policies (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  category TEXT NOT NULL,
  per_claim_max_enc TEXT NOT NULL,
  monthly_max_enc TEXT NOT NULL,
  receipt_required_over_enc TEXT NOT NULL,
  auto_approve_under_enc TEXT NOT NULL,
  PRIMARY KEY (workspace_id, category)
);

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  employee_user_id TEXT NOT NULL REFERENCES users(id),
  file_name TEXT,
  file_sha256 TEXT,
  vendor TEXT,
  expense_date TEXT,
  amount_enc TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT,
  description_enc TEXT,
  ai_source TEXT NOT NULL,
  edited INTEGER NOT NULL DEFAULT 0,
  policy_decision TEXT NOT NULL,
  ai_confidence REAL NOT NULL,
  policy_json TEXT NOT NULL,
  policy_enc TEXT,
  status TEXT NOT NULL CHECK (status IN ('flagged','approved','rejected','paying','paid','failed')),
  decided_by TEXT REFERENCES users(id),
  decision_reason TEXT,
  decision_reason_enc TEXT,
  payment_error TEXT,
  tx_hash TEXT,
  paid_via TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, file_sha256)
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  vendor TEXT NOT NULL,
  amount_enc TEXT NOT NULL,
  cycle TEXT NOT NULL CHECK (cycle IN ('monthly','yearly')),
  next_renewal TEXT NOT NULL,
  owner_user_id TEXT REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  seq INTEGER NOT NULL,
  body_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  anchored_tx TEXT,
  PRIMARY KEY (workspace_id, seq)
);

-- Per-account leases, so two server instances never spend from the same Stellar account at once.
CREATE TABLE IF NOT EXISTS locks (
  key TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  link TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL
);

-- Email/Telegram alerts waiting to be sent (alerts.ts): one row per channel and recipient,
-- written in the same transaction as the audit event. Never holds amounts.
CREATE TABLE IF NOT EXISTS alert_outbox (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email','telegram')),
  target TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  link TEXT,
  dedupe_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS alert_outbox_pending ON alert_outbox (sent_at, created_at);

-- The owner's approval of a member's exact wallet address, required before the agent allowlists it (approvals.ts).
CREATE TABLE IF NOT EXISTS member_approvals (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  address TEXT NOT NULL,
  approved_by TEXT NOT NULL REFERENCES users(id),
  approved_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

-- The address an expense is paid to, fixed when the claim is submitted (approvals.ts).
-- Messages waiting for a person's signature before an action goes through (confirm.ts).
CREATE TABLE IF NOT EXISTS action_challenges (
  nonce TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
-- What the owner has signed and a co-signer still has to (routes/co-sign.ts).
CREATE TABLE IF NOT EXISTS co_sign_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  kind TEXT NOT NULL,
  payload_enc TEXT NOT NULL,
  status TEXT NOT NULL,
  signer_address TEXT,
  signature TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS co_sign_open ON co_sign_requests (workspace_id, status);
-- Pay a manager asked for. Nobody is paid by it until the owner sets it (routes/payroll.ts).
CREATE TABLE IF NOT EXISTS pay_requests (
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  salary_enc TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
-- The company's own expense policy, in its own words. Every version is kept; the newest one counts (company-policy.ts).
CREATE TABLE IF NOT EXISTS company_policies (
  workspace_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  text_enc TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, version)
);
CREATE TABLE IF NOT EXISTS expense_payees (
  expense_id TEXT PRIMARY KEY REFERENCES expenses(id),
  address TEXT NOT NULL,
  pinned_at TEXT NOT NULL
);

-- The workspace's SealedPay contract and its confidential key (sealed-service.ts). No row: the owner has not turned it on.
CREATE TABLE IF NOT EXISTS sealed_accounts (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  contract TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','ready')),
  created_at TEXT NOT NULL
);

-- A claim that goes through SealedPay: its random on-chain id and the opening of its sealed amount.
-- 'offered' until the employee has signed it on chain. Whether it is approved or paid is read from the chain.
CREATE TABLE IF NOT EXISTS sealed_claims (
  expense_id TEXT PRIMARY KEY REFERENCES expenses(id),
  claim_id TEXT NOT NULL UNIQUE,
  blinding_enc TEXT,
  commitment TEXT,
  status TEXT NOT NULL CHECK (status IN ('offered','filed')),
  filed_tx TEXT
);

-- A payslip the owner approves through SealedPay: its on-chain id and the opening of its sealed amount.
-- 'approved' once the owner's approval was seen on chain. No row: the payslip is paid another way.
CREATE TABLE IF NOT EXISTS sealed_payslips (
  item_id TEXT PRIMARY KEY REFERENCES payroll_items(id),
  claim_id TEXT NOT NULL UNIQUE,
  blinding_enc TEXT NOT NULL,
  commitment TEXT NOT NULL,
  offered_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('offered','approved'))
);
CREATE INDEX IF NOT EXISTS alert_outbox_workspace ON alert_outbox (workspace_id, created_at);

-- Test-dollar faucet calls per client IP per hour (routes/chain.ts). The IP is stored only as a keyed hash.
CREATE TABLE IF NOT EXISTS faucet_ip_windows (
  ip_hash TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  calls INTEGER NOT NULL,
  PRIMARY KEY (ip_hash, window_start)
);

-- The account that pays a company's network fees (sponsor.ts). Holds only XLM and has no role on any contract.
-- turn_*: the last account setup handed out (its sequence number, for whom, when), so the next one waits its turn.
CREATE TABLE IF NOT EXISTS fee_sponsors (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  secret_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  turn_sequence TEXT,
  turn_address TEXT,
  turn_at INTEGER
);

-- Rate limits for sign-in, receipt reading, claims and workspace creation (ratelimit.ts): calls per key per
-- fixed window. The key is a keyed hash of the IP or user id, never the value itself.
CREATE TABLE IF NOT EXISTS rate_windows (
  scope TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  calls INTEGER NOT NULL,
  PRIMARY KEY (scope, key_hash, window_start)
);

-- One row per Claude receipt call, or per call skipped by the daily token cap (ai-usage.ts).
-- Counts only: never receipt content, file names, vendors or amounts.
CREATE TABLE IF NOT EXISTS ai_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  day TEXT NOT NULL,
  created_at TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok','refused','error','fallback'))
);
CREATE INDEX IF NOT EXISTS ai_usage_workspace_day ON ai_usage (workspace_id, day);
-- Adjustable SIP (sip.ts): caches for the employee's screens only. The chain is the record
-- (plan terms, status and totals live in the SIP contract); these hold plan ids the keeper
-- has seen, the last skip reason, and buy transaction hashes.
CREATE TABLE IF NOT EXISTS sip_plans (
  sip TEXT NOT NULL,
  plan_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  last_reason INTEGER,
  next_run_at INTEGER,
  checked_at TEXT,
  PRIMARY KEY (sip, plan_id)
);
CREATE INDEX IF NOT EXISTS sip_plans_owner ON sip_plans (sip, owner);
CREATE TABLE IF NOT EXISTS sip_runs (
  sip TEXT NOT NULL,
  plan_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  period INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  amount_in TEXT NOT NULL,
  amount_out TEXT NOT NULL,
  ran_at TEXT NOT NULL,
  -- One buy per transaction. Not (plan, period): a schedule change renumbers the periods.
  PRIMARY KEY (sip, tx_hash)
);
CREATE INDEX IF NOT EXISTS sip_runs_owner ON sip_runs (sip, owner);
-- The ledger to look for buys from next, whoever made them (sip.ts).
CREATE TABLE IF NOT EXISTS sip_scans (
  sip TEXT PRIMARY KEY,
  next_ledger INTEGER NOT NULL
);
-- Who has borrowed from the lending pool, found in its events, and the ledger to look from next. Addresses only:
-- what they owe is read from the chain every time (loans.ts).
CREATE TABLE IF NOT EXISTS lend_borrowers (
  lend TEXT NOT NULL,
  owner TEXT NOT NULL,
  asset TEXT NOT NULL,
  PRIMARY KEY (lend, owner, asset)
);
CREATE TABLE IF NOT EXISTS lend_scans (
  lend TEXT PRIMARY KEY,
  next_ledger INTEGER NOT NULL
);
-- The last round of each background job (jobs.ts): one row per job, times and counts only.
CREATE TABLE IF NOT EXISTS job_runs (
  name TEXT PRIMARY KEY,
  finished_at TEXT NOT NULL,
  -- 0 = stopped by an error, 1 = finished, 2 = skipped: keys missing, 3 = skipped: not set up.
  ok INTEGER NOT NULL,
  problems INTEGER NOT NULL,
  last_ok_at TEXT
);
-- Read by every open tab's background refresh (GET /workspaces/:ws/pulse).
CREATE INDEX IF NOT EXISTS notifications_workspace_user ON notifications (workspace_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS invites_workspace ON invites (workspace_id);
CREATE INDEX IF NOT EXISTS payroll_runs_workspace ON payroll_runs (workspace_id);
-- What the owner takes off one person's pay, once. No item: it waits for their next payslip. It is not money kept anywhere:
-- the payslip's amount is what is paid, and this says why it is lower.
CREATE TABLE IF NOT EXISTS pay_deductions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  employee_id TEXT NOT NULL REFERENCES employees(id),
  item_id TEXT REFERENCES payroll_items(id),
  amount_enc TEXT NOT NULL,
  reason_enc TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pay_deductions_employee ON pay_deductions (employee_id);
CREATE INDEX IF NOT EXISTS pay_deductions_item ON pay_deductions (item_id);
CREATE INDEX IF NOT EXISTS expenses_workspace_created ON expenses (workspace_id, created_at);
`;

/** The subset of node:sqlite's API the app uses; also implemented over a remote libSQL (Turso) database. */
export interface Statement {
  get(...params: SQLParam[]): unknown;
  all(...params: SQLParam[]): unknown[];
  run(...params: SQLParam[]): { changes: number | bigint };
}
export type SQLParam = string | number | bigint | null | Uint8Array;
export interface DB {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  /** "remote" when backed by Turso (several server instances may share it). */
  readonly kind: "local" | "remote";
}

const MIGRATIONS = [
  "ALTER TABLE expenses ADD COLUMN payment_error TEXT",
  // When an item started paying, so a stale 'paying' row can be told from one another instance is still working on.
  "ALTER TABLE payroll_items ADD COLUMN paying_since TEXT",
  "ALTER TABLE expenses ADD COLUMN paying_since TEXT",
  // The operator's last signed transaction (hash, time limit), noted before it is sent: sent-payments.ts.
  "ALTER TABLE expenses ADD COLUMN sent_json TEXT",
  "ALTER TABLE payroll_items ADD COLUMN sent_json TEXT",
  // The day of the month payroll is meant for, so a month with fewer days doesn't move it for good.
  "ALTER TABLE workspaces ADD COLUMN payday_day INTEGER",
  // The time zone the payday was chosen in ("Australia/Sydney"). NULL on paydays saved before: those count in UTC.
  "ALTER TABLE workspaces ADD COLUMN payday_zone TEXT",
  // What the server read on the receipt, whatever was typed over it: finds the same receipt claimed again.
  "ALTER TABLE expenses ADD COLUMN read_vendor TEXT",
  "ALTER TABLE expenses ADD COLUMN read_date TEXT",
  "ALTER TABLE expenses ADD COLUMN read_amount_enc TEXT",
  "ALTER TABLE invites ADD COLUMN expires_at TEXT",
  // 1 when the claim came with a receipt file whose amount was read. NULL on older claims: judged by file name.
  "ALTER TABLE expenses ADD COLUMN has_receipt INTEGER",
  // The receipt's currency while the claimed amount is still the receipt's own figure; cleared once a person enters USD.
  "ALTER TABLE expenses ADD COLUMN foreign_currency TEXT",
  // The month a run pays (YYYY-MM) and whether it is that month's pay or an extra. NULL on older runs: the month
  // they were made in, regular.
  "ALTER TABLE payroll_runs ADD COLUMN period TEXT",
  "ALTER TABLE payroll_runs ADD COLUMN kind TEXT",
  // The upload a claim came from, for opening its receipt. NULL on older claims, whose files weren't kept.
  "ALTER TABLE expenses ADD COLUMN upload_id TEXT",
  "CREATE INDEX IF NOT EXISTS expenses_upload ON expenses (upload_id)",
  // The hash of the SealedPay build this company runs. NULL on contracts from before payroll could be approved there.
  "ALTER TABLE sealed_accounts ADD COLUMN code TEXT",
  // Texts that quote amounts, sealed (sealOldTexts): what was read on a receipt, a claim's checks, purpose and decision.
  "ALTER TABLE uploads ADD COLUMN extraction_enc TEXT",
  "ALTER TABLE expenses ADD COLUMN policy_enc TEXT",
  "ALTER TABLE expenses ADD COLUMN description_enc TEXT",
  "ALTER TABLE expenses ADD COLUMN decision_reason_enc TEXT",
  // Who claimed the payslip to pay it, 'owner' (their browser) or 'operator' (this server). NULL on ones last tried before this.
  "ALTER TABLE payroll_items ADD COLUMN paying_by TEXT",
  // Why somebody was paid extra, in the owner's words. Sealed.
  "ALTER TABLE payroll_items ADD COLUMN reason_enc TEXT",
  // Which offer the owner last opened to sign, and until when the ones before it still count (as offered_at): pay-approval.ts.
  "ALTER TABLE sealed_payslips ADD COLUMN offer_id TEXT",
  "ALTER TABLE sealed_payslips ADD COLUMN offered_before TEXT",
  // Set while a payday still has to pay the run or tell the owner about it: when it took the run on. Cleared once it has,
  // or once a person starts the run. Left over, the payday was cut off: payroll.ts, carryOnCutOffPaydays.
  "ALTER TABLE payroll_runs ADD COLUMN due_at TEXT",
  // The invoice number printed on the receipt, letters and digits only: finds one invoice sent again with its date changed.
  "ALTER TABLE expenses ADD COLUMN read_invoice_no TEXT",
  // The category the receipt itself reads as, when it says: its budget and its limit count, whatever the claim was filed under.
  "ALTER TABLE expenses ADD COLUMN read_category TEXT",
  // Times in a row a claim's payment was tried without success, the one under way included. While set, a failed claim is
  // tried again by itself (routes/expenses.ts, TRY_AGAIN_AFTER). NULL: it is left to a person.
  "ALTER TABLE expenses ADD COLUMN pay_tries INTEGER",
  // Spending caps (spending-caps.ts). NULL: the standard role for what the person is here, and that role's caps.
  "ALTER TABLE memberships ADD COLUMN spending_role_id TEXT",
  "ALTER TABLE memberships ADD COLUMN week_cap_enc TEXT",
  "ALTER TABLE memberships ADD COLUMN month_cap_enc TEXT",
  // The spending role somebody gets on joining with this invite.
  "ALTER TABLE invites ADD COLUMN spending_role_id TEXT",
  // When a week (0 Sunday, 1 Monday) and a month of caps start, and on whose clock. No zone: the paydays' one, else UTC.
  "ALTER TABLE workspaces ADD COLUMN cap_week_start INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE workspaces ADD COLUMN cap_month_start INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE workspaces ADD COLUMN cap_zone TEXT",
  // 1 from the moment a manager or an auditor joins until the owner confirms them: no powers until then (auth.ts).
  // People who were in the company before this existed keep theirs.
  "ALTER TABLE memberships ADD COLUMN awaiting_owner INTEGER NOT NULL DEFAULT 0",
  // What the hourly check of the company's contracts found wrong, so the owner is told once (ownership.ts).
  "ALTER TABLE workspaces ADD COLUMN ownership_alert TEXT",
  // A claim above this needs the owner's own approval (claim-review.ts). NULL: a manager can approve any.
  "ALTER TABLE workspaces ADD COLUMN owner_over_enc TEXT",
  // When the claimant took a waiting claim back. Its status is 'rejected' as well, so that nothing pays or counts it.
  "ALTER TABLE expenses ADD COLUMN withdrawn_at TEXT",
  // When the claimant asked a person to look at a claim the AI had rejected.
  "ALTER TABLE expenses ADD COLUMN asked_at TEXT",
  // The first claim from a shop above this goes to a person (claim-signs.ts). NULL: the amount in core/policy.ts.
  "ALTER TABLE workspaces ADD COLUMN new_shop_over_enc TEXT",
  // The order number on the receipt: one order claimed in parts, over days or by several people, is added up.
  "ALTER TABLE expenses ADD COLUMN read_order_no TEXT",
  // How many in a hundred automatic claims a manager looks at anyway, drawn at random. NULL: none.
  "ALTER TABLE workspaces ADD COLUMN spot_check_percent INTEGER",
  // The addresses that sign with the owner, as JSON (co-sign.ts). NULL: the owner signs alone.
  "ALTER TABLE workspaces ADD COLUMN cosigners TEXT",
];

/**
 * Add a column. False if it was there already. Anything else that goes wrong stops the start, which is then tried again:
 * without the column every query that names it would fail for as long as this server runs.
 */
export function addColumn(db: Pick<DB, "exec" | "prepare">, ddl: string): boolean {
  try {
    db.exec(ddl);
    return true;
  } catch (e) {
    if (/duplicate column/i.test(e instanceof Error ? e.message : String(e))) return false;
    // Said in other words, or added by another server just now? Then it can be asked for.
    const [, table, column] = /^ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(ddl) ?? [];
    if (!table) throw e;
    try {
      db.prepare(`SELECT ${column} FROM ${table} LIMIT 1`).get();
    } catch {
      throw e;
    }
    return false;
  }
}

/**
 * Rows whose owner never saved that category follow today's default automatic amount (auto_default = 1, policy.ts
 * defaultAutoApprove); a saved one keeps exactly what was saved.
 */
const FOLLOW_DEFAULT = `UPDATE expense_policies SET auto_default = 1 WHERE NOT EXISTS (
     SELECT 1 FROM audit_events a WHERE a.workspace_id = expense_policies.workspace_id
       AND json_extract(a.body_json, '$.action') = 'policy.updated' AND json_extract(a.body_json, '$.subject') = expense_policies.category)`;
const AUTO_DEFAULT = ["ALTER TABLE expense_policies ADD COLUMN auto_default INTEGER NOT NULL DEFAULT 0", FOLLOW_DEFAULT];
/** What one person may have approved automatically in a month. NULL: no total. Companies made until then stored the old default as if it were saved. */
const AUTO_MONTH = ["ALTER TABLE workspaces ADD COLUMN auto_month_max_enc TEXT", FOLLOW_DEFAULT];

/** When someone was last offboarded: only an invite made after that lets them back in. */
const LEFT_AT = ["ALTER TABLE memberships ADD COLUMN left_at TEXT", "UPDATE memberships SET left_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status != 'active'"];

/** 1 when someone who came back may still be on the token's allowlist from last time, whatever onchain_status says. */
const MAYBE_LISTED = [
  "ALTER TABLE memberships ADD COLUMN maybe_listed INTEGER NOT NULL DEFAULT 0",
  `UPDATE memberships SET maybe_listed = 1 WHERE onchain_status = 'pending' AND EXISTS (
     SELECT 1 FROM audit_events a JOIN users u ON u.id = memberships.user_id WHERE a.workspace_id = memberships.workspace_id
       AND json_extract(a.body_json, '$.action') IN ('member.allowlisted', 'member.registered') AND json_extract(a.body_json, '$.subject') = u.stellar_address)`,
];

/**
 * The name someone joined under, as the owner saw it when approving them. A receipt "billed to" a person is
 * compared with this one, because people can change their display name themselves.
 */
const JOINED_NAME = [
  "ALTER TABLE memberships ADD COLUMN joined_name TEXT",
  "UPDATE memberships SET joined_name = (SELECT display_name FROM users WHERE id = memberships.user_id)",
];

/**
 * What the readable columns hold once their text is sealed. An older version of the app still answers while a new one
 * is deployed, and again after going back to it. It can read these: a receipt nobody read, a claim without checks.
 */
export const NO_READING = '{"source":"none"}';
export const NO_CHECKS = "[]";

/** A sealed text. One an older version of the app wrote since is still readable, and is the newer of the two. */
export const textOf = <T extends string | null>(readable: T, standIn: T, sealed: string | null, belongsTo: string): T | string =>
  sealed && readable === standIn ? decText(sealed, belongsTo) : readable;

/** Longer names of receipt files are cut: every claim in the list carries one. */
export const MAX_FILE_NAME = 120;
const LONG_NAME = `length(file_name) > ${MAX_FILE_NAME}`;
/** Amounts are printed with two decimals, or in the token's smallest unit where the wallet's own error was kept. */
const quotes = (column: string) => `(${column} GLOB '*[0-9].[0-9][0-9]*' OR ${column} GLOB '*balance: need [0-9]*')`;
/** The second step takes what the mask leaves alone, like a time with milliseconds, so that no text is found twice. */
const withoutFigures = (r: { o: string }) => scrubAmounts(r.o).replace(/\d+\.\d\d+/g, "[amount hidden]");
/** Readable texts from before: which rows still hold one, and what replaces it. */
const OLD_TEXTS: { table: string; column: string; old: string; set: string; text: (r: { id: string; o: string }) => string }[] = [
  { table: "uploads", column: "extraction_json", old: `extraction_json != '${NO_READING}'`, set: `extraction_json = '${NO_READING}', extraction_enc`, text: (r) => encText(r.o, of.upload(r)) },
  { table: "expenses", column: "policy_json", old: `policy_json != '${NO_CHECKS}'`, set: `policy_json = '${NO_CHECKS}', policy_enc`, text: (r) => encText(r.o, of.claimText(r, "checks")) },
  { table: "expenses", column: "description", old: "description IS NOT NULL", set: "description = NULL, description_enc", text: (r) => encText(r.o, of.claimText(r, "description")) },
  { table: "expenses", column: "decision_reason", old: "decision_reason IS NOT NULL", set: "decision_reason = NULL, decision_reason_enc", text: (r) => encText(r.o, of.claimText(r, "reason")) },
  // Payment errors and notifications stay readable, without their figures.
  { table: "expenses", column: "payment_error", old: quotes("payment_error"), set: "payment_error", text: withoutFigures },
  { table: "payroll_items", column: "error", old: quotes("error"), set: "error", text: withoutFigures },
  { table: "notifications", column: "message", old: `message GLOB 'Expense reimbursement waiting: *' AND ${quotes("message")}`, set: "message", text: withoutFigures },
  // Only the old wording: today's notice goes on with the run's name, which the owner types ("12.2026 bonus").
  { table: "notifications", column: "message", old: "message GLOB 'Payroll stopped: the * operator''s allowance has [0-9]*'", set: "message", text: withoutFigures },
  { table: "notifications", column: "message", old: "message GLOB 'Your expense was rejected: *'", set: "message", text: () => "Your expense was rejected. Open it to see why." },
];

/**
 * Seals the texts that quote amounts, and shortens receipt names from before they had a limit, when the database is
 * opened. Safe to stop half-way, to run in several instances at once and beside an older version of the app: a row
 * changes only while it still holds exactly what was read, and what an older version writes later is sealed next time.
 */
export function sealOldTexts(db: DB): void {
  // One question first: once everything is sealed, opening the database costs only this.
  const old = (table: string) => OLD_TEXTS.filter((t) => t.table === table).map((t) => `(${t.old})`).concat(["uploads", "expenses"].includes(table) ? LONG_NAME : []);
  const any = db.prepare(`SELECT ${["uploads", "expenses", "payroll_items", "notifications"].map((t) => `EXISTS (SELECT 1 FROM ${t} WHERE ${old(t).join(" OR ")})`).join(" OR ")} AS n`).get() as { n: number };
  if (!any.n) return;
  // Sealed with another key these texts would be lost for good, so this server's key must open the newest company's.
  const company = db.prepare("SELECT agent_secret_enc AS s FROM workspaces ORDER BY created_at DESC LIMIT 1").get() as { s: string } | undefined;
  if (company) decrypt(company.s);
  // Not read here first: these names can be megabytes long.
  for (const table of ["uploads", "expenses"]) db.exec(`UPDATE ${table} SET file_name = substr(file_name, 1, ${MAX_FILE_NAME}) WHERE ${LONG_NAME}`);
  let done = 0;
  for (const t of OLD_TEXTS) {
    // A hundred rows per statement: each one is a round trip to a hosted database.
    const page = db.prepare(`SELECT id, ${t.column} AS o FROM ${t.table} WHERE id > ? AND (${t.old}) ORDER BY id LIMIT 100`);
    const put = db.prepare(`UPDATE ${t.table} SET ${t.set} = j.value ->> 'n' FROM json_each(?) AS j WHERE ${t.table}.id = j.value ->> 'id' AND ${t.table}.${t.column} = j.value ->> 'o'`);
    for (let rows = page.all("") as { id: string; o: string }[]; rows.length; rows = page.all(rows.at(-1)!.id) as typeof rows)
      done += Number(put.run(JSON.stringify(rows.map((r) => ({ ...r, n: t.text(r) })))).changes);
  }
  // In a local file, the texts that were replaced would stay readable in its free space, so it is written afresh.
  if (db.kind === "local") db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE)");
  if (done) console.log(`[texts] ${done} texts that quoted amounts are sealed, or have lost their figures`);
}

function migrate(db: DB): void {
  db.exec(SCHEMA);
  // Columns added after the first schema.
  for (const ddl of MIGRATIONS) addColumn(db, ddl);
  // The second statement of each runs only right after the column is added.
  for (const [ddl, fill] of [AUTO_DEFAULT, JOINED_NAME, AUTO_MONTH, LEFT_AT, MAYBE_LISTED]) {
    if (!addColumn(db, ddl!)) continue;
    try {
      db.exec(fill!);
    } catch {}
  }
  sealOldAmounts(db);
  // Nothing waits for this: a text not sealed yet is read as it is, and the next start goes on from there.
  try {
    sealOldTexts(db);
  } catch (e) {
    console.error(`[texts] some texts that quote amounts are still readable: ${e instanceof Error ? e.message : e}`);
  }
}

/**
 * Local file (default: data/ledgerline.db) via node:sqlite, or a Turso database
 * when TURSO_DATABASE_URL is set (the Vercel deployment).
 */
export function openDb(file = process.env.LEDGERLINE_DB ?? join(REPO_ROOT, "data", "ledgerline.db")): DB {
  const url = process.env.TURSO_DATABASE_URL;
  if (url && file !== ":memory:") return openRemote(url, process.env.TURSO_AUTH_TOKEN);
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  if (file !== ":memory:") raw.exec("PRAGMA journal_mode = WAL;");
  const db: DB = {
    kind: "local",
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => raw.prepare(sql) as unknown as Statement,
  };
  migrate(db);
  return db;
}

function openRemote(url: string, authToken: string | undefined): DB {
  // libsql's synchronous, better-sqlite3-style driver: the same call shapes as node:sqlite.
  const Database = createRequire(import.meta.url)("libsql") as new (u: string, o: { authToken?: string }) => {
    exec(sql: string): void;
    prepare(sql: string): { get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[]; run(...p: unknown[]): { changes: number } };
  };
  const raw = new Database(url, { authToken });
  // The driver adds a _metadata field to every row; drop it so rows look like node:sqlite's.
  const strip = (row: unknown) => {
    if (row && typeof row === "object" && "_metadata" in row) delete (row as Record<string, unknown>)._metadata;
    return row;
  };
  const db: DB = {
    kind: "remote",
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => {
      const st = raw.prepare(sql);
      return {
        get: (...p) => strip(st.get(...p)),
        all: (...p) => st.all(...p).map(strip),
        run: (...p) => st.run(...p),
      };
    },
  };
  migrate(db);
  return db;
}

export const now = () => new Date().toISOString();

/** Leases in the locks table (for chain.ts useLeases): one holder per key until released or expired. */
export function leaseStore(db: DB) {
  return {
    acquire(key: string, holder: string, ttlMs: number): boolean {
      const t = now();
      const r = db
        .prepare(
          "INSERT INTO locks (key, holder, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE locks.expires_at < ?",
        )
        .run(key, holder, new Date(Date.now() + ttlMs).toISOString(), t);
      return Number(r.changes) > 0;
    },
    release(key: string, holder: string): void {
      db.prepare("DELETE FROM locks WHERE key = ? AND holder = ?").run(key, holder);
    },
  };
}

/** Run `fn` in a transaction; rolls back on throw. */
export function tx<T>(db: DB, fn: () => T): T {
  // IMMEDIATE takes the write lock up front, so concurrent writers queue instead of failing at COMMIT.
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
