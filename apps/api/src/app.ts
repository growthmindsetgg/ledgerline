import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { kickAlerts } from "./alerts.ts";
import type { AppEnv } from "./auth.ts";
import type { DB } from "./db.ts";
import { adminRoutes } from "./routes/admin.ts";
import { alertRoutes } from "./routes/alerts.ts";
import { bookRoutes } from "./routes/books.ts";
import { chainRoutes } from "./routes/chain.ts";
import { expenseRoutes } from "./routes/expenses.ts";
import { spendingCapRoutes } from "./routes/spending-caps.ts";
import { miscRoutes } from "./routes/misc.ts";
import { payApprovalRoutes } from "./routes/pay-approval.ts";
import { payrollRoutes } from "./routes/payroll.ts";
import { sealedRoutes } from "./routes/sealed.ts";
import { sipRoutes } from "./routes/sip.ts";
import { coSignRoutes } from "./routes/co-sign.ts";
import { sponsorRoutes } from "./routes/sponsor.ts";
import { workspaceRoutes } from "./routes/workspaces.ts";

/**
 * Where the plain Node server listens (server.ts): on this computer only, unless LEDGERLINE_HOST opens it to others
 * (0.0.0.0 in Docker, for example).
 */
export const listenOn = (env: Record<string, string | undefined> = process.env) => ({ port: Number(env.PORT ?? 8787), hostname: env.LEDGERLINE_HOST?.trim() || "127.0.0.1" });

/** `extra` adds routes ahead of the API's own (the Vercel entry's cron routes). */
export function buildApp(db: DB, extra?: (app: Hono<AppEnv>) => void): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("db", db);
    await next();
    // Answers hold names and pay, so no browser or proxy may keep a copy. A route that sets its own rule keeps it.
    if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
  });
  // After the response is built, send queued email/Telegram alerts (alerts.ts). The flush runs
  // after the response (kept alive with waitUntil on Vercel), is bounded to ~3 s and 10 messages,
  // and never fails the request. No-op unless an alert channel is configured.
  app.use("*", async (_c, next) => {
    await next();
    kickAlerts(db);
  });
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    // The details go to the server log, with a reference the person can quote. They never see internals.
    const ref = randomBytes(4).toString("hex");
    console.error(`[error ${ref}]`, err);
    const text = err instanceof Error ? `${err.name} ${err.message}` : String(err);
    if (/TxFailed|simulate |friendbot|fetch failed|ECONN|ETIMEDOUT|timeout/i.test(text)) {
      return c.json({ error: `The Stellar test network refused this or didn't answer. Try again in a minute (reference ${ref}).` }, 502);
    }
    return c.json({ error: `Something went wrong on the server. Try again, and quote reference ${ref} if it keeps happening.` }, 500);
  });
  app.get("/api/health", (c) => c.json({ ok: true }));
  extra?.(app);
  app.route("/api/chain", chainRoutes);
  app.route("/api", workspaceRoutes);
  app.route("/api", payrollRoutes);
  app.route("/api", payApprovalRoutes);
  app.route("/api", expenseRoutes);
  app.route("/api", spendingCapRoutes);
  app.route("/api", sealedRoutes);
  app.route("/api", miscRoutes);
  app.route("/api", bookRoutes);
  app.route("/api", alertRoutes);
  app.route("/api", adminRoutes);
  app.route("/api", sipRoutes);
  app.route("/api", sponsorRoutes);
  app.route("/api", coSignRoutes);
  return app;
}
