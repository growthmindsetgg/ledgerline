/**
 * SQLite storage via Node's built-in node:sqlite (no native build step, so the
 * project installs on any OS with Node 22.12+). One file: data/ledgerline.db.
 *
 * Money columns ending in `_enc` hold AES-256-GCM ciphertext (see crypto.ts):
 * salaries and expense amounts are encrypted at rest. The server key lives in
 * .secrets/, so this protects a leaked DB file, not a compromised server.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "@ledgerline/core/node";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  stellar_address TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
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
  created_at TEXT NOT NULL
);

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
  anchor_registered INTEGER NOT NULL DEFAULT 0,
  operators_status TEXT NOT NULL DEFAULT 'pending',
  next_payroll_at TEXT,
  payroll_auto INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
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
  ai_source TEXT NOT NULL,
  edited INTEGER NOT NULL DEFAULT 0,
  policy_decision TEXT NOT NULL,
  ai_confidence REAL NOT NULL,
  policy_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('flagged','approved','rejected','paying','paid','failed')),
  decided_by TEXT REFERENCES users(id),
  decision_reason TEXT,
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
`;

export type DB = DatabaseSync;

export function openDb(file = process.env.LEDGERLINE_DB ?? join(REPO_ROOT, "data", "ledgerline.db")): DB {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  // Columns added after the first schema; ignore "duplicate column" on databases that already have them.
  for (const ddl of ["ALTER TABLE expenses ADD COLUMN payment_error TEXT"]) {
    try {
      db.exec(ddl);
    } catch {}
  }
  return db;
}

export const now = () => new Date().toISOString();

/** Run `fn` in a transaction; rolls back on throw. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
