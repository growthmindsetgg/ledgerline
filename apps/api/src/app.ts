import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { kickAlerts } from "./alerts.ts";
import type { AppEnv } from "./auth.ts";
import type { DB } from "./db.ts";
import { adminRoutes } from "./routes/admin.ts";
import { alertRoutes } from "./routes/alerts.ts";
import { chainRoutes } from "./routes/chain.ts";
import { expenseRoutes } from "./routes/expenses.ts";
import { miscRoutes } from "./routes/misc.ts";
import { payrollRoutes } from "./routes/payroll.ts";
import { sealedRoutes } from "./routes/sealed.ts";
import { sipRoutes } from "./routes/sip.ts";
import { sponsorRoutes } from "./routes/sponsor.ts";
import { workspaceRoutes } from "./routes/workspaces.ts";

/** `extra` adds routes ahead of the API's own (the Vercel entry's cron routes). */
export function buildApp(db: DB, extra?: (app: Hono<AppEnv>) => void): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("db", db);
    await next();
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
    console.error(err);
    return c.json({ error: err instanceof Error ? err.message.split("\n")[0] : String(err) }, 500);
  });
  app.get("/api/health", (c) => c.json({ ok: true }));
  extra?.(app);
  app.route("/api/chain", chainRoutes);
  app.route("/api", workspaceRoutes);
  app.route("/api", payrollRoutes);
  app.route("/api", expenseRoutes);
  app.route("/api", sealedRoutes);
  app.route("/api", miscRoutes);
  app.route("/api", alertRoutes);
  app.route("/api", adminRoutes);
  app.route("/api", sipRoutes);
  app.route("/api", sponsorRoutes);
  return app;
}
