/**
 * The AI usage log and the per-workspace daily token budget for Claude receipt reading.
 *
 * Every Claude call made for a workspace writes one ai_usage row: model, input and output
 * tokens, latency and outcome. A call skipped because the budget is used up writes an
 * outcome "fallback" row with zero tokens. Rows never hold receipt content, file names,
 * vendors or amounts. With no Claude credentials (the live demo) no call is made and no row
 * is written.
 *
 * The budget is AI_DAILY_TOKEN_CAP tokens (input + output) per workspace per UTC day,
 * default 200,000 (roughly 40-100 receipts, depending on image size). It is checked before
 * each call, so it is a soft cap: calls that start under the cap may finish and pass it by
 * at most their own size. 0 turns Claude off for every workspace.
 */
import type { DB } from "./db.ts";
import type { AiCall, AiMeter } from "./extract.ts";

export const DEFAULT_DAILY_TOKEN_CAP = 200_000;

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

export function recordAiCall(db: DB, workspaceId: string, call: AiCall, at = Date.now()): void {
  db.prepare(
    "INSERT INTO ai_usage (workspace_id, day, created_at, model, input_tokens, output_tokens, latency_ms, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(workspaceId, utcDay(at), new Date(at).toISOString(), call.model, Math.max(0, Math.round(call.inputTokens)), Math.max(0, Math.round(call.outputTokens)), Math.max(0, Math.round(call.latencyMs)), call.outcome);
}

/** The meter extractReceipt uses for one workspace: budget check before the call, one log row after. */
export function aiMeter(db: DB, workspaceId: string): AiMeter {
  return {
    allow: () => tokensUsed(db, workspaceId) < dailyTokenCap(),
    record: (call) => recordAiCall(db, workspaceId, call),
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
