/**
 * Runs a specimen set once and keeps what was decided, so the results pages can compare runs without anybody typing a number.
 *
 *   pnpm exec tsx scripts/test-invoices/record.ts --files [--png] [--part 1/3]   # write the second held-out set's documents
 *   pnpm exec tsx scripts/test-invoices/record.ts first                          # that set's first run; refuses to run twice
 *   pnpm exec tsx scripts/test-invoices/record.ts before                         # every set, run inside a checkout of the old code
 *   pnpm exec tsx scripts/test-invoices/record.ts now                            # every set, with the code as it is
 *
 * Records: docs/test-invoices/runs/<label>.json. For "before", copy this file, cases-heldout-2.ts and docs/test-invoices/cases/
 * into a worktree of the old commit and run it there: the cases are the same and only the code under test differs.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXTENDED, type XCase } from "./cases-extended.ts";
import { HELDOUT2 } from "./cases-heldout-2.ts";
import { HELDOUT } from "./cases-heldout.ts";
import { TODAY, type Case } from "./cases.ts";
import { selfCheck } from "./code128.ts";
import { runSuite, type SpecimenFile } from "./evaluate.ts";
import { fileFor, generate, ROOT } from "./generate.ts";

process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";

export interface RecordedRow {
  set: "extended" | "heldout" | "heldout2";
  id: string;
  title: string;
  kind: "fake" | "realistic";
  clean: boolean;
  expected: string;
  expectedRule: string | null;
  /** auto_approve, needs_approval, reject, or null when the API refused the claim (`refused` says why). */
  decision: string | null;
  refused: string | null;
  failed: string[];
  misses: string[];
  read: string;
  summary: string;
  /** The same upload through the API's own routes. */
  api: { decision: string | null; failed: string[] };
}
export interface Recorded {
  label: string;
  commit: string;
  today: string;
  heldout2Sha256: string;
  rows: RecordedRow[];
}

const RUNS = join(ROOT, "docs", "test-invoices", "runs");
export const loadRun = (label: string): Recorded => JSON.parse(readFileSync(join(RUNS, `${label}.json`), "utf8")) as Recorded;

const MIME = { pdf: "application/pdf", png: "image/png", txt: "text/plain" } as const;
const fileOf = (c: Case): SpecimenFile => {
  const path = fileFor(c, c.upload);
  if (!existsSync(path)) throw new Error(`${path} is missing: write the documents first (--files)`);
  return { bytes: readFileSync(path), name: `${c.fileFrom ?? c.id}.${c.upload}`, mime: MIME[c.upload] };
};

async function files(png: boolean, part: string | undefined): Promise<void> {
  const [k, n] = (part ?? "1/1").split("/").map(Number) as [number, number];
  const mine = HELDOUT2.filter((_, i) => i % n === k - 1);
  selfCheck(mine.filter((c) => c.doc).map((c) => c.doc!.invoiceId));
  const gen = generate({ png, cases: mine });
  // The PDF's text layer must say what the document says, or a miss would be the writer's fault.
  const { readPdfText } = await import("../../apps/api/src/pdf.ts");
  const squash = (s: string) => s.replace(/\s+/g, "");
  const lost: string[] = [];
  for (const c of mine.filter((x) => x.doc)) {
    const d = c.doc!;
    const layer = squash((await readPdfText(readFileSync(fileFor(c, "pdf")))).text ?? "");
    const lines = d.pages ? d.pages.flat() : [d.vendor, ...(d.headerExtra ?? []), ...(d.footer ?? []), ...d.totals.flat(), ...d.items.flatMap((i) => [i.desc, i.amount])];
    for (const l of lines) if (!layer.includes(squash(l))) lost.push(`${c.id}: the PDF text layer lost "${l}"`);
    if (!layer.includes("SPECIMEN")) lost.push(`${c.id}: not marked SPECIMEN`);
  }
  console.log(`${mine.length} cases, ${gen.pngs} PNGs${gen.pngSkipped ? ` (${gen.pngSkipped})` : ""}, ${lost.length} problems`);
  for (const l of lost) console.log(l);
  if (lost.length) process.exitCode = 1;
}

async function record(label: string): Promise<void> {
  const path = join(RUNS, `${label}.json`);
  if (label === "first" && existsSync(path)) throw new Error("the first run has been made and is kept as it was");
  const { extractReceipt } = await import("../../apps/api/src/extract.ts");
  const { apiDecisions } = await import("./through-api.ts");
  const sets: [RecordedRow["set"], XCase[]][] = label === "first" ? [["heldout2", HELDOUT2]] : [["extended", EXTENDED], ["heldout", HELDOUT], ["heldout2", HELDOUT2]];
  const rows: RecordedRow[] = [];
  for (const [set, cases] of sets) {
    const outcomes = await runSuite({ cases, read: fileOf, extract: (f) => extractReceipt(f) });
    const api = await apiDecisions(cases, fileOf);
    for (const o of outcomes) {
      const c = o.c as XCase;
      const a = api.get(c.id)!;
      rows.push({
        set,
        id: c.id,
        title: c.title,
        kind: c.kind,
        clean: !!c.clean,
        expected: c.expected.decision,
        expectedRule: c.expected.failedRule ?? null,
        decision: o.result?.decision ?? null,
        refused: o.apiError ?? o.skipped ?? null,
        failed: o.result?.checks.filter((k) => !k.pass).map((k) => k.rule) ?? [],
        misses: o.misses,
        read: o.ex ? `${o.ex.vendor ?? "∅"} · ${o.ex.amount ?? "∅"} · ${o.ex.date ?? "∅"} · ${o.ex.category} · ${o.ex.confidence.toFixed(2)}` : "-",
        summary: o.result?.summary ?? "",
        api: { decision: a.decision, failed: a.failed },
      });
    }
  }
  const git = (...a: string[]) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
  const heldout2Sha256 = createHash("sha256").update(readFileSync(join(ROOT, "scripts", "test-invoices", "cases-heldout-2.ts"))).digest("hex");
  // The commit the rules came from; a "+" when the code under test had changes that weren't committed.
  const dirty = git("status", "--porcelain", "--", "packages/core/src/policy.ts", "apps/api/src", "scripts/test-invoices/evaluate.ts") ? "+" : "";
  const run: Recorded = { label, commit: git("rev-parse", "--short", "HEAD") + dirty, today: TODAY, heldout2Sha256, rows };
  mkdirSync(RUNS, { recursive: true });
  writeFileSync(path, `${JSON.stringify(run, null, 1)}\n`);
  for (const set of new Set(rows.map((r) => r.set))) {
    const rs = rows.filter((r) => r.set === set);
    const n = (f: (r: RecordedRow) => boolean) => rs.filter(f).length;
    const bad = (kind: string) => (r: RecordedRow) => r.kind === kind && !r.clean && r.expected !== "auto_approve"; // the first of a pair is fine by itself
    const paid = (r: RecordedRow) => r.decision === "auto_approve";
    console.log(`${label} ${run.commit} ${set}: clearly fake paid ${n((r) => bad("fake")(r) && paid(r))} of ${n(bad("fake"))}; realistic paid ${n((r) => bad("realistic")(r) && paid(r))} of ${n(bad("realistic"))}; genuine not paid ${n((r) => r.clean && !paid(r))} of ${n((r) => r.clean)}; as expected ${n((r) => !r.misses.length)} of ${rs.length}; API differs ${n((r) => r.decision !== r.api.decision)}`);
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("test-invoices/record.ts")) {
  const args = process.argv.slice(2);
  if (args.includes("--files")) await files(args.includes("--png"), args[args.indexOf("--part") + 1 || args.length]);
  else if (["first", "before", "now"].includes(args[0] ?? "")) await record(args[0]!);
  else throw new Error("say --files, first, before or now");
}
