/**
 * Ledgerline API. Start with `pnpm dev:api` (port 8787; the web dev server
 * proxies /api here).
 */
import { serve } from "@hono/node-server";
import { startAnchorJob } from "./audit.ts";
import { buildApp } from "./app.ts";
import { chainContext } from "./chain.ts";
import { openDb } from "./db.ts";
import { startArchiveJob } from "./event-archive.ts";
import { startKeepAliveJob } from "./keepalive.ts";
import { startLoansJob } from "./loans.ts";
import { recoverInterruptedPayments, startPayrollScheduler } from "./routes/payroll.ts";
import { keeperKeys, sipDeploymentFor, startSipKeeper } from "./sip.ts";

const port = Number(process.env.PORT ?? 8787);

// Background work (payments, anchoring) reports its own failures to the database and audit log.
// A stray rejection must never take the server, and everyone's session, down with it.
process.on("unhandledRejection", (e) => console.error("[api] unhandled rejection:", e));
const db = openDb();
recoverInterruptedPayments(db);

// Resolve (or bootstrap) the deployment before taking traffic, so the first
// request does not wait a minute on a fresh clone.
const ctx = await chainContext();
const app = buildApp(db);
startPayrollScheduler(db);
startArchiveJob(db);
startKeepAliveJob(db);
startAnchorJob(db, Number(process.env.ANCHOR_EVERY_MS ?? 5 * 60_000));
// The SIP keeper runs here only if this machine holds its keys (.local/ or env) and it is not switched off.
const sip = sipDeploymentFor(ctx.d.underlying.contractId);
if (sip && keeperKeys(sip) && process.env.LEDGERLINE_SIP_KEEPER !== "off") {
  startSipKeeper(db, ctx.d.underlying.contractId, Number(process.env.SIP_KEEPER_EVERY_MS ?? 120_000));
  startLoansJob(db, ctx.d.underlying.contractId, 120_000);
  console.log(`[sip] keeper running for ${sip.sip}`);
}
serve({ fetch: app.fetch, port }, () => console.log(`[api] listening on http://localhost:${port}`));
