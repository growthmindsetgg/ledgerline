/**
 * When each background job last ran. A job that stops is silent (salaries don't go out, the audit log isn't
 * anchored), so every round leaves one row per job, and the owner's Admin page shows it.
 *
 * The jobs serve every company on this server, so a row holds times and counts only: no error text, no names.
 */
import { now, type DB } from "./db.ts";

/** How often each job is started, here and by the crons in scripts/build-vercel.ts. */
export const JOBS = {
  payroll: 60,
  archive: 300,
  anchor: 300,
  keepalive: 3600,
  sip: 120,
  loans: 120,
} as const;
export type JobName = keyof typeof JOBS;

/** One missed round is normal (a slow network, a deploy). Two, plus a quarter of an hour, is not. */
const lateAfterSecs = (name: JobName) => JOBS[name] * 2 + 900;

/** The `ok` column: 0 for a round an error stopped, 1 for a finished one, and these for one that had to skip its work. */
const NO_KEYS = 2;
const NOT_SET_UP = 3;
/** Jobs that skip their work give the reason in `skipped` (sip.ts, loans.ts). */
function outcome(r: unknown): number {
  const why = (r as { skipped?: string } | null | undefined)?.skipped;
  return !why ? 1 : /secrets/.test(why) ? NO_KEYS : NOT_SET_UP;
}

/**
 * Salary payments that failed in the last day and are still not made. Counted anew each time: payroll runs every minute,
 * so what went wrong in one round would be gone from the page before anybody looked. Those an owner tried in the browser
 * count too: a run's `method` changes for everybody in it as soon as the owner pays one of them.
 */
function failedPayments(db: DB, at = Date.now()): number {
  const r = db
    .prepare("SELECT COUNT(*) AS n FROM payroll_items WHERE status = 'failed' AND paying_since > ?")
    .get(new Date(at - 86_400_000).toISOString()) as { n: number };
  return Number(r.n);
}

/**
 * Run a job and note how it went. `problems` counts what went wrong in a round that still finished.
 * An error is noted and thrown on; failing to write the note never fails the job.
 */
export async function recordJob<T>(db: DB, name: JobName, run: () => Promise<T>, problems: (r: T) => number = () => 0): Promise<T> {
  const note = (ok: number, count: number) => {
    try {
      const at = now();
      if (ok && name === "payroll") count += failedPayments(db);
      db.prepare(
        `INSERT INTO job_runs (name, finished_at, ok, problems, last_ok_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET finished_at = excluded.finished_at, ok = excluded.ok, problems = excluded.problems,
           last_ok_at = COALESCE(excluded.last_ok_at, job_runs.last_ok_at)`,
      ).run(name, at, ok, count, ok === 1 && count === 0 ? at : null);
    } catch (e) {
      console.error(`[jobs] ${name}:`, (e as Error).message);
    }
  };
  let r: T;
  try {
    r = await run();
  } catch (e) {
    note(0, 1);
    throw e;
  }
  note(outcome(r), problems(r));
  return r;
}

/** What the last round leaves to say, in plain words. Null when it can't name every problem of that round: it must not hide one. */
function noteOn(db: DB, name: JobName, r: { ok: number; problems: number }, at: number): string | null {
  if (r.ok === NO_KEYS) return "Skipped: its keys are missing";
  if (r.ok === NOT_SET_UP) return "Skipped: it isn't set up on this site";
  if (name === "payroll") {
    const n = failedPayments(db, at);
    if (n && n >= r.problems) return `${n} ${n === 1 ? "payment" : "payments"} failed in the last day`;
  }
  if (name === "anchor" && !r.problems) {
    // Logs whose place in the stamp contract another key holds (TAKEN in audit.ts). The job no longer tries them.
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE anchor_registered = 2").get() as { n: number };
    if (n) return n === 1 ? "1 log can't be stamped: another key holds its place" : `${n} logs can't be stamped: another key holds their place`;
  }
  return null;
}

export interface JobStatus {
  name: JobName;
  everySecs: number;
  /** Null when it has never run on this server. */
  lastRunAt: string | null;
  lastOkAt: string | null;
  /** False when an error stopped the last round. */
  ok: boolean;
  problems: number;
  note: string | null;
  late: boolean;
}

export function jobStatuses(db: DB, at = Date.now()): JobStatus[] {
  const rows = db.prepare("SELECT name, finished_at, ok, problems, last_ok_at FROM job_runs").all() as {
    name: string;
    finished_at: string;
    ok: number;
    problems: number;
    last_ok_at: string | null;
  }[];
  return (Object.keys(JOBS) as JobName[]).map((name) => {
    const r = rows.find((x) => x.name === name);
    return {
      name,
      everySecs: JOBS[name],
      lastRunAt: r?.finished_at ?? null,
      lastOkAt: r?.last_ok_at ?? null,
      ok: !!r?.ok,
      problems: r?.problems ?? 0,
      note: r?.ok ? noteOn(db, name, r, at) : null,
      late: !!r && at - Date.parse(r.finished_at) > lateAfterSecs(name) * 1000,
    };
  });
}
