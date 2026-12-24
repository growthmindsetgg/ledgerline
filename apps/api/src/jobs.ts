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

/**
 * Run a job and note how it went. `problems` counts what went wrong in a round that still finished.
 * An error is noted and thrown on; failing to write the note never fails the job.
 */
export async function recordJob<T>(db: DB, name: JobName, run: () => Promise<T>, problems: (r: T) => number = () => 0): Promise<T> {
  const note = (ok: boolean, count: number) => {
    try {
      const at = now();
      db.prepare(
        `INSERT INTO job_runs (name, finished_at, ok, problems, last_ok_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET finished_at = excluded.finished_at, ok = excluded.ok, problems = excluded.problems,
           last_ok_at = COALESCE(excluded.last_ok_at, job_runs.last_ok_at)`,
      ).run(name, at, ok ? 1 : 0, count, ok && count === 0 ? at : null);
    } catch (e) {
      console.error(`[jobs] ${name}:`, (e as Error).message);
    }
  };
  let r: T;
  try {
    r = await run();
  } catch (e) {
    note(false, 1);
    throw e;
  }
  note(true, problems(r));
  return r;
}

export interface JobStatus {
  name: JobName;
  everySecs: number;
  /** Null when it has never run on this server. */
  lastRunAt: string | null;
  lastOkAt: string | null;
  ok: boolean;
  problems: number;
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
      ok: r?.ok === 1,
      problems: r?.problems ?? 0,
      late: !!r && at - Date.parse(r.finished_at) > lateAfterSecs(name) * 1000,
    };
  });
}
