/**
 * Owner-only testing tools behind the Admin page. Nothing here writes to the
 * database or the chain: the invoice check is a dry run of the specimen suite
 * (scripts/test-invoices) against the real extractor rules and policy engine.
 */
import { Hono } from "hono";
import type { AppEnv } from "../auth.ts";
import { requireMember, requireUser } from "../auth.ts";
import { extractWithRules, type Extraction } from "../extract.ts";
import { runSuite, specimenText } from "../../../../scripts/test-invoices/evaluate.ts";

export const adminRoutes = new Hono<AppEnv>();

const NOT_READ: Extraction = {
  vendor: null,
  amount: null,
  date: null,
  category: "other",
  description: null,
  confidence: 0,
  source: "none",
  notes: "Images need the AI reader; this check uses the rules reader only.",
  risk: { instructions: [], refund: false, totalsIssue: null },
};

/**
 * Run the 27 specimen invoices. Always the deterministic rules reader (never
 * Claude): free, fast and repeatable, so the numbers match `run.ts --no-png`
 * without AI credentials. Image cases therefore read nothing, as there.
 */
adminRoutes.post("/workspaces/:ws/admin/invoice-check", requireUser, requireMember("owner"), async (c) => {
  const t0 = Date.now();
  const outcomes = await runSuite({
    read: (k) => {
      const text = specimenText(k);
      if (text === null) return null;
      // A PNG case gets distinct bytes so its fingerprint never collides with the text file of the same document.
      return k.upload === "png"
        ? { bytes: Buffer.from(`png:${text}`), name: `${k.fileFrom ?? k.id}.png`, mime: "image/png" }
        : { bytes: Buffer.from(text), name: `${k.fileFrom ?? k.id}.txt`, mime: "text/plain" };
    },
    extract: async (f) => (f.mime.startsWith("text/") ? extractWithRules(f.bytes.toString("utf8")) : NOT_READ),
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
