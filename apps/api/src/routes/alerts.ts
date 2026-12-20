/**
 * Alert channel status for the workspace owner: which channels are configured
 * (booleans and masked recipients only, never keys or full addresses) and the
 * latest outbox entries for this workspace. See docs/ALERTS.md.
 */
import { Hono } from "hono";
import { alertStatus } from "../alerts.ts";
import { requireMember, requireUser, type AppEnv } from "../auth.ts";

export const alertRoutes = new Hono<AppEnv>();

alertRoutes.get("/workspaces/:ws/alerts/status", requireUser, requireMember("owner"), (c) =>
  c.json(alertStatus(c.get("db"), c.req.param("ws"))),
);
