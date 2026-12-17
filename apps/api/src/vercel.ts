/**
 * Vercel entry: the same Hono API as server.ts, as one Node function.
 *
 * Differences from the long-running server (see docs/ARCHITECTURE.md, "Hosting on Vercel"):
 * - storage is Turso (TURSO_DATABASE_URL), shared by every function instance;
 * - the deployment and its admin keys come from environment variables, never a cold-start deploy;
 * - per-account work is serialized with leases in the database, not only in process;
 * - background jobs are Vercel crons calling the routes below, guarded by CRON_SECRET.
 * Built by scripts/build-vercel.ts.
 */
import "./vercel-env.ts";
import { getRequestListener } from "@hono/node-server";
import { buildApp } from "./app.ts";
import { anchorTick } from "./audit.ts";
import { useLeases } from "./chain.ts";
import { leaseStore, openDb } from "./db.ts";
import { payrollTick, recoverInterruptedPayments } from "./routes/payroll.ts";

for (const name of ["TURSO_DATABASE_URL", "LEDGERLINE_DATA_KEY", "LEDGERLINE_DEPLOYMENT", "CRON_SECRET"]) {
  if (!process.env[name]) throw new Error(`${name} is not set (see AGENTS.md, "Hosting on Vercel")`);
}

// Longer than any function may run (maxDuration 800 s), so a row still 'paying' after this is abandoned.
const STALE_PAYMENT_MS = 20 * 60_000;

const db = openDb();
useLeases(leaseStore(db));

const app = buildApp(db, (app) => {
  const fromCron = (auth: string | undefined) => auth === `Bearer ${process.env.CRON_SECRET}`;
  app.get("/api/cron/payroll", async (c) => {
    if (!fromCron(c.req.header("authorization"))) return c.json({ error: "cron only" }, 401);
    recoverInterruptedPayments(db, STALE_PAYMENT_MS);
    await payrollTick(db);
    return c.json({ ok: true });
  });
  app.get("/api/cron/anchor", async (c) => {
    if (!fromCron(c.req.header("authorization"))) return c.json({ error: "cron only" }, 401);
    await anchorTick(db);
    return c.json({ ok: true });
  });
});

export default getRequestListener(app.fetch);
