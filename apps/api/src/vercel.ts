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
import { chainContext, useLeases } from "./chain.ts";
import { leaseStore, openDb } from "./db.ts";
import { archiveTick } from "./event-archive.ts";
import { recordJob } from "./jobs.ts";
import { loansTick } from "./loans.ts";
import { keepAliveTick } from "./keepalive.ts";
import { payWaitingClaims } from "./routes/expenses.ts";
import { STALE_PAYMENT_MS, payrollTick, recoverInterruptedPayments, settleLostPayments } from "./routes/payroll.ts";
import { sipTick } from "./sip.ts";

for (const name of ["TURSO_DATABASE_URL", "LEDGERLINE_DATA_KEY", "LEDGERLINE_DEPLOYMENT", "CRON_SECRET"]) {
  if (!process.env[name]) throw new Error(`${name} is not set (see AGENTS.md, "Hosting on Vercel")`);
}

const db = openDb();
useLeases(leaseStore(db));

const app = buildApp(db, (app) => {
  const fromCron = (auth: string | undefined) => auth === `Bearer ${process.env.CRON_SECRET}`;
  app.get("/api/cron/payroll", async (c) => {
    if (!fromCron(c.req.header("authorization"))) return c.json({ error: "cron only" }, 401);
    await recordJob(db, "payroll", async () => {
      recoverInterruptedPayments(db, STALE_PAYMENT_MS);
      // Each on its own: one payment that can't be settled must not stop everybody's payday, nor either of them the claims.
      const failed: unknown[] = [];
      for (const step of [settleLostPayments, payrollTick, payWaitingClaims]) await step(db).catch((e: unknown) => failed.push(e));
      if (failed.length) throw failed[0];
    });
    return c.json({ ok: true });
  });
  app.get("/api/cron/anchor", async (c) => {
    if (!fromCron(c.req.header("authorization"))) return c.json({ error: "cron only" }, 401);
    // Saved first and on its own: a failed audit anchor must not cost a wallet its history.
    await recordJob(db, "archive", () => archiveTick(db)).catch((e) => console.error("[archive]", (e as Error).message));
    await recordJob(db, "anchor", () => anchorTick(db), (r) => r.errors);
    return c.json({ ok: true });
  });
  // Stellar archives contracts nobody pays to keep, and then no payment goes through.
  app.get("/api/cron/keepalive", async (c) => {
    if (!fromCron(c.req.header("authorization"))) return c.json({ error: "cron only" }, 401);
    const r = await recordJob(db, "keepalive", () => keepAliveTick(db), (r) => r.errors.length);
    return c.json({ ok: r.errors.length === 0, restored: r.restored.length, extended: r.extended.length, left: r.left }, r.errors.length ? 500 : 200);
  });
  // Adjustable SIP keeper: simulated feed prices, then quote-and-execute for due plans. Does nothing
  // (200) until LEDGERLINE_SIP_KEEPER_SECRET and the two feed secrets are set.
  app.get("/api/cron/sip", async (c) => {
    if (!fromCron(c.req.header("authorization"))) return c.json({ error: "cron only" }, 401);
    const round = async () => sipTick(db, (await chainContext()).d.underlying.contractId);
    return c.json({ ok: true, ...(await recordJob(db, "sip", round, (r) => r.errors.length)) });
  });
  // Closes unsafe loans in the lending pool. Does nothing (200) until the keeper's secrets are set.
  app.get("/api/cron/loans", async (c) => {
    if (!fromCron(c.req.header("authorization"))) return c.json({ error: "cron only" }, 401);
    const round = async () => loansTick(db, (await chainContext()).d.underlying.contractId);
    return c.json({ ok: true, ...(await recordJob(db, "loans", round, (r) => r.errors.length)) });
  });
});

export default getRequestListener(app.fetch);
