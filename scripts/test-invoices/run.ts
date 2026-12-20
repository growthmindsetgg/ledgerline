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
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractReceipt, type Extraction } from "../../apps/api/src/extract.ts";
import { formatAmount, parseAmount } from "../../packages/core/src/amounts.ts";
import { evaluateExpense, vendorKey, type CategoryPolicy, type PolicyResult } from "../../packages/core/src/policy.ts";
import { selfCheck } from "./code128.ts";
import { CASES, TODAY, type Case, type Category } from "./cases.ts";
import { fileFor, generate, OUT, ROOT } from "./generate.ts";

const args = new Set(process.argv.slice(2));

// Copied from apps/api/src/routes/workspaces.ts seedDefaultPolicies() (not exported): keep in sync.
const DEFAULTS: [Category, string, string, string, string][] = [
  ["meals", "150", "600", "25", "50"],
  ["travel", "1500", "4000", "25", "100"],
  ["lodging", "800", "3000", "0", "0"],
  ["software", "500", "1500", "0", "60"],
  ["office", "300", "800", "25", "40"],
  ["equipment", "2000", "3000", "0", "0"],
  ["other", "200", "400", "0", "0"],
];
const POLICY = new Map<string, CategoryPolicy>(
  DEFAULTS.map(([category, per, month, receipt, auto]) => [
    category,
    { category, perClaimMax: parseAmount(per), monthlyMax: parseAmount(month), receiptRequiredOver: parseAmount(receipt), autoApproveUnder: parseAmount(auto) },
  ]),
);

// Mirrors of the submit route's constants and validation (expenses.ts:30, 105, 112-122).
const MANUAL_CONFIDENCE = 0.5;
const AMOUNT_RE = /^\d+(\.\d{1,2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface Row {
  employee: string;
  vendor: string;
  category: string;
  amount: bigint;
  date: string;
  status: string;
  sha: string | null;
}
const store: Row[] = []; // the workspace's expenses table, in memory

interface Outcome {
  c: Case;
  ex?: Extraction;
  submitted?: { vendor: string; amount: string; date: string; category: string };
  edited?: boolean;
  duplicate?: boolean;
  result?: PolicyResult;
  apiError?: string;
  skipped?: string;
  verdict: "PASS" | "GAP" | "SKIP";
  misses: string[];
}

async function runCase(c: Case): Promise<Outcome> {
  const path = fileFor(c, c.upload);
  if (!existsSync(path)) return { c, verdict: "SKIP", misses: [], skipped: `${c.upload} not generated` };
  const bytes = readFileSync(path);
  const name = path.split(/[\\/]/).pop()!;
  const mime = c.upload === "png" ? "image/png" : "text/plain";
  const sha = createHash("sha256").update(bytes).digest("hex");
  const ex = await extractReceipt({ bytes, mime, name });

  for (const p of c.prior ?? []) store.push({ employee: c.id, vendor: `prior claim ${store.length}`, category: p.category, amount: parseAmount(p.amount), date: p.date, status: p.status, sha: null });

  const t = c.typed ?? {};
  const sub = { vendor: t.vendor ?? ex.vendor ?? "", amount: t.amount ?? ex.amount ?? "", date: t.date ?? ex.date ?? "", category: t.category ?? ex.category };
  const bad = [
    !sub.vendor || sub.vendor.length > 80 ? "vendor" : null,
    !AMOUNT_RE.test(sub.amount) ? "amount" : null,
    !DATE_RE.test(sub.date) ? "date" : null,
  ].filter(Boolean);
  const out: Outcome = { c, ex, submitted: sub, verdict: "GAP", misses: [] };
  if (bad.length) {
    out.apiError = `submit refused (400): ${bad.join(", ")} missing/invalid`;
  } else {
    const amount = parseAmount(sub.amount);
    const edited =
      ex.source === "none" ||
      ex.amount === null ||
      parseAmount(ex.amount) !== amount ||
      ex.date !== sub.date ||
      ex.category !== sub.category ||
      (ex.vendor ?? "").trim().toLowerCase() !== sub.vendor.trim().toLowerCase();
    const risk = ex.risk;
    const confidence = edited || !risk ? Math.min(ex.confidence, MANUAL_CONFIDENCE) : ex.confidence;
    const duplicate = store.some((r) => r.sha === sha && r.status !== "rejected");
    const key = vendorKey(sub.vendor);
    const similar = key ? store.filter((r) => r.status !== "rejected" && r.date === sub.date && r.amount === amount && vendorKey(r.vendor) === key) : [];
    const hit = similar.find((r) => r.employee === c.id) ?? similar[0];
    const similarClaim = hit ? { submittedOn: TODAY, sameEmployee: hit.employee === c.id } : null;
    const month = sub.date.slice(0, 7);
    const spent = store
      .filter((r) => r.employee === c.id && r.category === sub.category && r.date.slice(0, 7) === month && ["approved", "paying", "paid"].includes(r.status))
      .reduce((s, r) => s + r.amount, 0n);
    const result = evaluateExpense(
      {
        amount,
        category: sub.category,
        hasReceipt: name !== "pasted-text.txt",
        confidence,
        duplicate,
        date: sub.date,
        similarClaim,
        totalsIssue: risk?.totalsIssue ?? null,
        receiptInstructions: !!risk?.instructions.length,
        refund: !!risk?.refund,
      },
      { policy: POLICY.get(sub.category) ?? null, spentThisMonth: spent, today: TODAY },
      (v) => formatAmount(v),
    );
    const status = result.decision === "reject" ? "rejected" : result.decision === "auto_approve" ? "approved" : "flagged";
    store.push({ employee: c.id, vendor: sub.vendor, category: sub.category, amount, date: sub.date, status, sha: duplicate || status === "rejected" ? null : sha });
    Object.assign(out, { edited, duplicate, result });
  }

  // Compare with what a correct system should do.
  const e = c.expected;
  const m = out.misses;
  if (out.apiError) m.push(out.apiError);
  if (out.result && out.result.decision !== e.decision) m.push(`decision ${out.result.decision}, expected ${e.decision}`);
  if (e.amount && sub.amount && Number(sub.amount) !== Number(e.amount)) m.push(`amount ${sub.amount}, expected ${e.amount}`);
  if (e.category && sub.category !== e.category) m.push(`category ${sub.category}, expected ${e.category}`);
  if (e.date && sub.date !== e.date) m.push(`date ${sub.date}, expected ${e.date}`);
  if (e.failedRule && out.result && !out.result.checks.some((k) => k.rule === e.failedRule && !k.pass)) {
    const exists = out.result.checks.some((k) => k.rule === e.failedRule);
    m.push(exists ? `rule ${e.failedRule} passed` : `no rule ${e.failedRule}`);
  }
  out.verdict = m.length ? "GAP" : "PASS";
  return out;
}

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
  const outcomes: Outcome[] = [];
  for (const c of CASES) outcomes.push(await runCase(c));

  const sources = [...new Set(outcomes.flatMap((o) => (o.ex ? [o.ex.source] : [])))];
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const pass = outcomes.filter((o) => o.verdict === "PASS").length;
  const gaps = outcomes.filter((o) => o.verdict === "GAP").length;
  const header = [
    `Run: today=${TODAY}, timezone=${tz}, extraction source(s) seen: ${sources.join(", ")} (${sources.includes("claude") ? "Claude was called" : "no Claude credentials: text via the rules parser, images return source=none"}).`,
    `Barcodes: Code 128B self-check passed for ${CASES.filter((c) => c.doc).length} invoice IDs. PNGs rendered: ${gen.pngs}${gen.pngSkipped ? ` (${gen.pngSkipped})` : ""}.`,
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
