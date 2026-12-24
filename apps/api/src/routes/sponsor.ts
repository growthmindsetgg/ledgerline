/**
 * Network fees paid by the company (sponsor.ts).
 * - POST /workspaces/:ws/sponsor/cover: wrap the caller's signed transaction so the company pays its fee.
 * - POST /workspaces/:ws/sponsor/setup: a transaction that opens the caller's account and trustlines.
 * - GET  /workspaces/:ws/sponsor: the fee account and what is left in it, for the owner.
 */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { walletApproved } from "../approvals.ts";
import { requireMember, requireUser, type AppEnv } from "../auth.ts";
import type { DB } from "../db.ts";
import { LIMITS, rateLimit } from "../ratelimit.ts";
import { cover, setup, sponsorStatus } from "../sponsor.ts";
import { body } from "../util.ts";
import { getWorkspace } from "../workspace-service.ts";

export const sponsorRoutes = new Hono<AppEnv>();

/**
 * Managers and employees, once the owner has approved their exact wallet. Someone being offboarded stays covered, so
 * they can still cash out (requireMember would refuse them here: it lets them only read).
 */
function requireCovered(db: DB, wsId: string, user: { id: string; stellar_address: string }): void {
  const m = db
    .prepare("SELECT user_id, role, onchain_status FROM memberships WHERE workspace_id = ? AND user_id = ? AND status IN ('active','offboarding')")
    .get(wsId, user.id) as { user_id: string; role: string; onchain_status: string } | undefined;
  if (!m) throw new HTTPException(403, { message: "not a member of this workspace" });
  if (m.role !== "manager" && m.role !== "employee") throw new HTTPException(403, { message: "the company covers fees for its managers and employees" });
  if (!walletApproved(db, wsId, m, user.stellar_address)) throw new HTTPException(403, { message: "waiting for the owner to approve your wallet" });
}

sponsorRoutes.post("/workspaces/:ws/sponsor/cover", requireUser, rateLimit(LIMITS.sponsorCover, "user"), async (c) => {
  const db = c.get("db");
  const user = c.get("user");
  const ws = getWorkspace(db, c.req.param("ws"));
  requireCovered(db, ws.id, user);
  const { xdr } = await body(c, z.object({ xdr: z.string().min(1).max(200_000) }));
  return c.json({ xdr: await cover(db, ws, { userId: user.id, address: user.stellar_address }, xdr) });
});

sponsorRoutes.post("/workspaces/:ws/sponsor/setup", requireUser, rateLimit(LIMITS.sponsorSetup, "user"), async (c) => {
  const db = c.get("db");
  const user = c.get("user");
  const ws = getWorkspace(db, c.req.param("ws"));
  requireCovered(db, ws.id, user);
  const { assets } = await body(c, z.object({ assets: z.array(z.string().max(80)).min(1).max(5) }));
  return c.json({ xdr: await setup(db, ws, user.stellar_address, assets) });
});

sponsorRoutes.get("/workspaces/:ws/sponsor", requireUser, requireMember("owner"), async (c) => c.json({ sponsor: await sponsorStatus(c.get("db"), c.req.param("ws")) }));
