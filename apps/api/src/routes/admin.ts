/**
 * Owner-only testing tools behind the Admin page. Nothing here writes to the
 * database or the chain: the invoice check is a dry run of the specimen suite
 * (scripts/test-invoices) against the real extractor and policy engine, with
 * the AI switched off: PDFs are read from their text layer, photos read nothing.
 * The AI usage route reads today's Claude token count and call log (counts only), and the jobs route when each
 * background job last ran (times and counts only: the jobs serve every company on this server).
 */
import { Hono } from "hono";
import type { AppEnv } from "../auth.ts";
import { requireMember, requireUser } from "../auth.ts";
import { usageToday } from "../ai-usage.ts";
import { jobStatuses } from "../jobs.ts";
import { extractReceipt } from "../extract.ts";
import { textPdf } from "../pdf.ts";
import { LIMITS, rateLimit } from "../ratelimit.ts";
import { runSuite, specimenText } from "../../../../scripts/test-invoices/evaluate.ts";

export const adminRoutes = new Hono<AppEnv>();

adminRoutes.get("/workspaces/:ws/admin/jobs", requireUser, requireMember("owner"), (c) => c.json({ jobs: jobStatuses(c.get("db")) }));

// The PNG signature: the photo cases carry no real pixels here, only bytes that are recognisably an image.
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Run the specimen invoices through the real extractor with the AI off (never
 * Claude): free, fast and repeatable, so the numbers match `run.ts --no-png`
 * without AI credentials. PDFs are read from their text layer; photo cases
 * read nothing, as there. It reads every specimen PDF, about a second of work
 * for the server, so it counts toward the limit on reading receipts.
 */
adminRoutes.post("/workspaces/:ws/admin/invoice-check", requireUser, rateLimit(LIMITS.extract, "user"), requireMember("owner"), async (c) => {
  const t0 = Date.now();
  const outcomes = await runSuite({
    read: (k) => {
      const text = specimenText(k);
      if (text === null) return null;
      const name = `${k.fileFrom ?? k.id}.${k.upload}`;
      // A PNG case gets distinct bytes so its fingerprint never collides with the PDF of the same document.
      if (k.upload === "png") return { bytes: Buffer.concat([PNG_SIG, Buffer.from(text)]), name, mime: "image/png" };
      if (k.upload === "pdf") return { bytes: textPdf(text.split("\n")), name, mime: "application/pdf" };
      return { bytes: Buffer.from(text), name, mime: "text/plain" };
    },
    extract: (f) => extractReceipt(f, undefined, { ai: false, by: c.get("user").id }),
  });
  return c.json({
    ms: Date.now() - t0,
    reader: "rules",
    cases: outcomes.map((o) => ({
      id: o.c.id,
      group: o.c.group,
      title: o.c.title,
      upload: o.c.upload,
      expected: o.c.expected.decision,
      why: o.c.expected.why,
      decision: o.result?.decision ?? null,
      refused: o.apiError ?? null,
      verdict: o.verdict,
      misses: o.misses,
      summary: o.result?.summary ?? null,
      failed: o.result ? o.result.checks.filter((k) => !k.pass).map((k) => k.rule) : [],
      read: o.ex ? { vendor: o.ex.vendor, amount: o.ex.amount, date: o.ex.date, category: o.ex.category, confidence: o.ex.confidence } : null,
      text: specimenText(o.c),
    })),
  });
});

/**
 * Today's (UTC) Claude usage for this workspace: tokens used against AI_DAILY_TOKEN_CAP, calls by
 * outcome (ok, refused, error, fallback = skipped by the cap), and the day's calls. No receipt content.
 */
adminRoutes.get("/workspaces/:ws/admin/ai-usage", requireUser, requireMember("owner"), (c) => c.json(usageToday(c.get("db"), c.req.param("ws"))));
