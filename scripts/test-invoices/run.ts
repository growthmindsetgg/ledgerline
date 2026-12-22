/**
 * Test-invoice suite: regenerates the specimen documents, then feeds each one
 * through the REAL receipt extractor (apps/api/src/extract.ts) and the REAL
 * policy engine (packages/core/src/policy.ts) with the default workspace
 * policy, mirroring the submit route's glue (apps/api/src/routes/expenses.ts,
 * POST /workspaces/:ws/expenses: edited/unscreened confidence, duplicate by
 * sha256, semantic duplicate by vendor key + date + total, month spend,
 * hasReceipt, and the receipt risk flags from the stored extraction).
 * Local only: no app server, no database, no network (unless Claude
 * credentials are set, in which case extract.ts itself calls Claude).
 *
 *   pnpm exec tsx scripts/test-invoices/run.ts            # regenerate + run, update README table
 *   pnpm exec tsx scripts/test-invoices/run.ts --no-png   # skip the Chrome render
 *   pnpm exec tsx scripts/test-invoices/run.ts --images   # also pass every PNG to the extractor
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractReceipt } from "../../apps/api/src/extract.ts";
import { selfCheck } from "./code128.ts";
import { CASES, TODAY } from "./cases.ts";
import { runSuite, type Outcome } from "./evaluate.ts";
import { fileFor, generate, OUT, ROOT } from "./generate.ts";

const args = new Set(process.argv.slice(2));

const DECISION: Record<string, string> = { auto_approve: "auto-approve", needs_approval: "needs approval", reject: "reject" };
const cell = (s: string) => s.replace(/\|/g, "\\|");

function table(outcomes: Outcome[]): string {
  const head = "| Case | Expected | Extracted (vendor · amount · date · category · conf · source) | Submitted | Actual decision | Failed checks | Result |\n|---|---|---|---|---|---|---|";
  const rows = outcomes.map((o) => {
    if (o.skipped) return `| ${o.c.id} | ${DECISION[o.c.expected.decision]} | - | - | - | - | SKIP (${o.skipped}) |`;
    const x = o.ex!;
    const extracted = `${x.vendor ?? "∅"} · ${x.amount ?? "∅"} · ${x.date ?? "∅"} · ${x.category} · ${x.confidence.toFixed(2)} · ${x.source}`;
    const s = o.submitted!;
    const submitted = `${s.amount || "∅"} ${s.date || "∅"} ${s.category}${o.edited ? " (edited)" : ""}`;
    const decision = o.apiError ?? `${DECISION[o.result!.decision]}${o.duplicate ? " (duplicate)" : ""}`;
    const failed = o.result ? o.result.checks.filter((k) => !k.pass).map((k) => k.rule).join(", ") || "none" : "-";
    const verdict = o.verdict === "PASS" ? "PASS" : `**GAP**: ${o.misses.join("; ")}`;
    return `| ${o.c.id} | ${DECISION[o.c.expected.decision]}${o.c.expected.failedRule ? ` (${o.c.expected.failedRule})` : ""} | ${cell(extracted)} | ${cell(submitted)} | ${decision} | ${failed} | ${cell(verdict)} |`;
  });
  return [head, ...rows].join("\n");
}

async function main() {
  selfCheck(CASES.flatMap((c) => (c.doc ? [c.doc.invoiceId] : [])).concat(["Hello, World! ~{}|"]));
  const gen = generate({ png: !args.has("--no-png") });
  const outcomes = await runSuite({
    read: (c) => {
      const path = fileFor(c, c.upload);
      if (!existsSync(path)) return null;
      return { bytes: readFileSync(path), name: path.split(/[\\/]/).pop()!, mime: c.upload === "png" ? "image/png" : c.upload === "pdf" ? "application/pdf" : "text/plain" };
    },
    extract: (f) => extractReceipt(f),
  });

  const sources = [...new Set(outcomes.flatMap((o) => (o.ex ? [o.ex.source] : [])))];
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const pass = outcomes.filter((o) => o.verdict === "PASS").length;
  const gaps = outcomes.filter((o) => o.verdict === "GAP").length;
  const header = [
    `Run: today=${TODAY}, timezone=${tz}, extraction source(s) seen: ${sources.join(", ")} (${sources.includes("claude") ? "Claude was called" : "no Claude credentials: text via the rules parser, images return source=none"}).`,
    `Barcodes: Code 128B self-check passed for ${CASES.filter((c) => c.doc).length} invoice IDs. ${gen.pngs ? `PNGs rendered: ${gen.pngs}` : "PNGs kept from an earlier run"}${gen.pngSkipped ? ` (${gen.pngSkipped})` : ""}.`,
    `Result: ${pass} PASS, ${gaps} GAP, ${outcomes.length - pass - gaps} SKIP of ${outcomes.length} cases.`,
  ].join("\n");
  const tbl = table(outcomes);
  const details = outcomes
    .filter((o) => o.result || o.apiError)
    .map((o) => `- **${o.c.id}**: ${o.apiError ?? o.result!.summary}`)
    .join("\n");

  let images = "";
  if (args.has("--images")) {
    const lines: string[] = [];
    for (const c of CASES.filter((k) => k.doc)) {
      const p = fileFor(c, "png");
      if (!existsSync(p)) continue;
      const x = await extractReceipt({ bytes: readFileSync(p), mime: "image/png", name: `${c.id}.png` });
      lines.push(`| ${c.id} | ${x.source} | ${x.vendor ?? "∅"} | ${x.amount ?? "∅"} | ${x.date ?? "∅"} | ${x.confidence.toFixed(2)} |`);
    }
    images = `\n\nImage sweep (every PNG through extractReceipt):\n\n| Case | Source | Vendor | Amount | Date | Conf |\n|---|---|---|---|---|---|\n${lines.join("\n")}`;
  }

  const block = `${header}\n\n${tbl}\n\nPolicy summaries:\n\n${details}${images}`;
  console.log(block);

  const readme = join(ROOT, "docs", "test-invoices", "README.md");
  if (existsSync(readme)) {
    const s = readFileSync(readme, "utf8");
    const re = /(<!-- results:start -->)[\s\S]*?(<!-- results:end -->)/;
    if (re.test(s)) writeFileSync(readme, s.replace(re, `$1\n${block}\n$2`));
  }
  console.error(`\nfiles: ${OUT}`);
}

await main();
