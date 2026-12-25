/**
 * The AI usage log and the per-workspace daily token budget for Claude receipt reading.
 *
 * Every Claude call made for a workspace writes one ai_usage row: model, input and output
 * tokens, latency and outcome. A call skipped because the budget is used up writes an
 * outcome "fallback" row with zero tokens. Rows never hold receipt content, file names,
 * vendors or amounts. With no Claude credentials no call is made and no row
 * is written.
 *
 * The budget is AI_DAILY_TOKEN_CAP tokens (input + output) per workspace per UTC day,
 * default 200,000 (roughly 40-100 receipts, depending on image size). Each call sets
 * RESERVED_TOKENS aside before it starts and is corrected to its real size afterwards, so
 * receipts sent at the same moment can't all pass the check. It stays a soft cap: the last
 * calls that start under it may pass it by their own size. 0 turns Claude off for every
 * workspace.
 */
import { tx, type DB } from "./db.ts";
import { MODEL, type AiCall, type AiMeter } from "./extract.ts";

export const DEFAULT_DAILY_TOKEN_CAP = 200_000;
/** What a running call counts for: a page or two, the instructions and a long answer. */
export const RESERVED_TOKENS = 10_000;

/** AI_DAILY_TOKEN_CAP, read on each call; anything that is not a non-negative number means the default. */
export function dailyTokenCap(): number {
  const raw = process.env.AI_DAILY_TOKEN_CAP?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_DAILY_TOKEN_CAP;
}

export const utcDay = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);

export function tokensUsed(db: DB, workspaceId: string, day = utcDay()): number {
  const r = db.prepare("SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS n FROM ai_usage WHERE workspace_id = ? AND day = ?").get(workspaceId, day) as {
    n: number | bigint;
  };
  return Number(r.n);
}

const count = (n: number) => Math.max(0, Math.round(n));

export function recordAiCall(db: DB, workspaceId: string, call: AiCall, at = Date.now()): void {
  db.prepare(
    "INSERT INTO ai_usage (workspace_id, day, created_at, model, input_tokens, output_tokens, latency_ms, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(workspaceId, utcDay(at), new Date(at).toISOString(), call.model, count(call.inputTokens), count(call.outputTokens), count(call.latencyMs), call.outcome);
}

/**
 * The meter extractReceipt uses for one receipt. The log row is written before the call, in one step
 * with the budget check, and filled in after it. If the server stops in between, the row stays as it
 * is: an error that counts RESERVED_TOKENS, because the call may have been billed.
 */
export function aiMeter(db: DB, workspaceId: string): AiMeter {
  let row: number | bigint | null = null;
  return {
    allow: () =>
      tx(db, () => {
        if (tokensUsed(db, workspaceId) >= dailyTokenCap()) return false;
        recordAiCall(db, workspaceId, { model: MODEL, inputTokens: RESERVED_TOKENS, outputTokens: 0, latencyMs: 0, outcome: "error" });
        row = (db.prepare("SELECT MAX(id) AS id FROM ai_usage WHERE workspace_id = ?").get(workspaceId) as { id: number | bigint }).id;
        return true;
      }),
    record: (call) => {
      if (row === null) return recordAiCall(db, workspaceId, call);
      db.prepare("UPDATE ai_usage SET model = ?, input_tokens = ?, output_tokens = ?, latency_ms = ?, outcome = ? WHERE id = ?").run(call.model, count(call.inputTokens), count(call.outputTokens), count(call.latencyMs), call.outcome, row);
      row = null;
    },
  };
}

/** Today's usage for the owner: totals, calls by outcome, and the day's calls (counts only). */
export function usageToday(db: DB, workspaceId: string, day = utcDay()) {
  const cap = dailyTokenCap();
  const rows = db
    .prepare(
      "SELECT created_at, model, input_tokens, output_tokens, latency_ms, outcome FROM ai_usage WHERE workspace_id = ? AND day = ? ORDER BY id DESC LIMIT 200",
    )
    .all(workspaceId, day) as { created_at: string; model: string; input_tokens: number; output_tokens: number; latency_ms: number; outcome: AiCall["outcome"] }[];
  const byOutcome = db.prepare("SELECT outcome, COUNT(*) AS n FROM ai_usage WHERE workspace_id = ? AND day = ? GROUP BY outcome").all(workspaceId, day) as {
    outcome: AiCall["outcome"];
    n: number | bigint;
  }[];
  const calls = { ok: 0, refused: 0, error: 0, fallback: 0 };
  for (const r of byOutcome) calls[r.outcome] = Number(r.n);
  const used = tokensUsed(db, workspaceId, day);
  return {
    day,
    cap,
    used,
    remaining: Math.max(0, cap - used),
    capReached: used >= cap,
    calls,
    recent: rows.map((r) => ({
      at: r.created_at,
      model: r.model,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      latencyMs: Number(r.latency_ms),
      outcome: r.outcome,
    })),
  };
}
