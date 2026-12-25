/**
 * The extended specimen set (cases-extended.ts) through the REAL extractor and policy engine, in five parts:
 *
 *   1. Files, no AI:   every document as its PDF (or .txt), the way the live site reads it today.
 *   2. Real API:       the same uploads through the API's own routes, in memory, so nothing rests on
 *                      evaluate.ts's copy of the submit route. Differences from part 1 are listed.
 *   3. Pictures:       every PNG with no model (nothing can be read), then the simulated model answers
 *                      (MODEL_CASES) through the API's test stub. No real model is ever called.
 *   4. Browser print:  (--print) the clean documents printed to PDF by Chrome, a real table layout,
 *                      compared with the plain PDFs.
 *   5. Held-out set:   cases-heldout.ts, written before the reader was reworked by someone who had seen neither
 *                      the reader nor the plan, and first run when that work was done.
 *
 *   pnpm exec tsx scripts/test-invoices/run-extended.ts            # all but the browser print; writes the results file
 *   pnpm exec tsx scripts/test-invoices/run-extended.ts --no-png   # keep the PNGs already there
 *   pnpm exec tsx scripts/test-invoices/run-extended.ts --print    # also part 4 (about 4 s per document)
 *
 * Results: docs/test-invoices/extended-results.md. A mismatch does not fail the run: it is reported.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_CASES, EXTENDED, type XCase } from "./cases-extended.ts";
import { HELDOUT } from "./cases-heldout.ts";
import { CASES, CLAIMANT, TODAY, type Case, type Doc } from "./cases.ts";
import { selfCheck } from "./code128.ts";
import { runSuite, type Outcome, type SpecimenFile } from "./evaluate.ts";
import { fileFor, generate, printPdf, ROOT } from "./generate.ts";
import { loadRun } from "./record.ts";
import { renderTxt } from "./render.ts";

// Before the API is imported: an in-memory database, a throwaway key, no AI and no network.
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
const { extractReceipt, setExtractionClient } = await import("../../apps/api/src/extract.ts");
const { apiDecisions } = await import("./through-api.ts");

const args = new Set(process.argv.slice(2));
const DECISION: Record<string, string> = { auto_approve: "auto-approve", needs_approval: "needs approval", reject: "reject" };
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const MIME = { pdf: "application/pdf", png: "image/png", txt: "text/plain" } as const;
const fileOf = (c: Case): SpecimenFile => {
  const path = fileFor(c, c.upload);
  if (!existsSync(path)) throw new Error(`${path} is missing: run once without --no-png`);
  return { bytes: readFileSync(path), name: `${c.fileFrom ?? c.id}.${c.upload}`, mime: MIME[c.upload] };
};
const failed = (o: Outcome) => o.result?.checks.filter((k) => !k.pass).map((k) => k.rule) ?? [];

/**
 * The reader as it was at 4648b58, before the rework: measured with this runner, these cases and the same policy,
 * so the difference is the reader's alone. The held-out set's first run is the honest measure of how the rules do on
 * receipts they were not written for; the six it got wrong then (H05, H11, H16, H20, H24, H25) have been worked on since.
 * These are recorded numbers. The old reader is `git show 4648b58:apps/api/src/extract.ts`; the version of the first
 * look (SHA-256 b193cdf8...) was never committed.
 */
const BEFORE = { fakePaid: 13, realisticPaid: 8, cleanHeld: 9, heldoutOk: 6, heldoutPaid: 13, heldoutHeld: 7 };
const FIRST_LOOK = { ok: 20, paid: 4, held: 2 };

const read = (o: Outcome) => (o.ex ? `${o.ex.vendor ?? "∅"} · ${o.ex.amount ?? "∅"} · ${o.ex.date ?? "∅"} · ${o.ex.category} · ${o.ex.confidence.toFixed(2)}` : "-");
const decided = (o: Outcome) => o.apiError ?? (o.result ? DECISION[o.result.decision]! : "-");

function table(rows: { c: XCase; o: Outcome; ok: boolean; note: string }[]): string {
  return [
    "| Case | What it is | Expected | Read (vendor · amount · date · category · confidence) | Decision | Failed checks | Result |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(
      ({ c, o, ok, note }) =>
        `| ${c.id} | ${cell(c.title)} | ${DECISION[c.expected.decision]}${c.expected.failedRule ? ` (${c.expected.failedRule})` : ""} | ${cell(read(o))} | ${decided(o)}${o.edited ? " (edited)" : ""} | ${failed(o).join(", ") || "none"} | ${ok ? `match${note ? ` (${cell(note)})` : ""}` : `**MISMATCH**: ${cell(note)}`} |`,
    ),
  ].join("\n");
}

// ----- 1. files, no AI --------------------------------------------------------------
selfCheck([...EXTENDED, ...HELDOUT].map((c) => c.doc!.invoiceId));
const gen = generate({ png: !args.has("--no-png"), cases: EXTENDED });
/** The PDF's text layer must say what the document says, or a miss would be the writer's fault. */
const { readPdfText } = await import("../../apps/api/src/pdf.ts");
const squash = (s: string) => s.replace(/\s+/g, "");
for (const c of EXTENDED) {
  const layer = squash((await readPdfText(readFileSync(fileFor(c, "pdf")))).text ?? "");
  const lines = c.doc!.pages ? c.doc!.pages.flat() : [c.doc!.vendor, ...(c.doc!.headerExtra ?? []), ...(c.doc!.hidden ?? []), ...(c.doc!.footer ?? []), ...c.doc!.totals.flat(), ...c.doc!.items.flatMap((i) => [i.desc, i.amount])];
  for (const l of lines) if (!layer.includes(squash(l))) throw new Error(`${c.id}: the PDF text layer lost "${l}"`);
}
const outcomes = await runSuite({ cases: EXTENDED, read: fileOf, extract: (f) => extractReceipt(f) });
const judged = (os: Outcome[]) => os.map((o) => ({ c: o.c as XCase, o, ok: o.verdict === "PASS", note: o.misses.join("; ") }));
const rows = judged(outcomes);

// ----- 2. the same through the real routes --------------------------------------------
const viaApi = await apiDecisions(EXTENDED, fileOf);
const differs = rows.flatMap(({ c, o }) => {
  const a = viaApi.get(c.id)!;
  const here = o.result ? `${o.result.decision} [${failed(o).join(", ")}]` : `refused: ${o.apiError}`;
  const there = a.decision ? `${a.decision} [${a.failed.join(", ")}]` : `refused: ${a.error}`;
  return here === there || (o.apiError && a.error) ? [] : [`- **${c.id}**: harness ${here}; API ${there}`];
});

// ----- 3. pictures ---------------------------------------------------------------------
let pngs = 0;
const readable: string[] = [];
for (const c of [...CASES, ...EXTENDED].filter((k) => k.doc)) {
  const p = fileFor(c, "png");
  if (!existsSync(p)) continue;
  pngs++;
  const x = await extractReceipt({ bytes: readFileSync(p), mime: "image/png", name: `${c.id}.png` });
  if (x.source !== "none" || x.amount !== null || x.confidence !== 0 || x.receiptFile !== true) readable.push(c.id);
}
const pictures = EXTENDED.map((c): Case => ({ ...c, upload: "png", typed: c.typed ?? { vendor: c.doc!.vendor.slice(0, 80), amount: "20.00", date: "2026-12-18", category: "meals" }, prior: undefined, employee: undefined, expected: { decision: "auto_approve", why: "typed from a picture nobody read, within budget" } }));
const typedFromPng = (await runSuite({ cases: pictures, read: fileOf, extract: (f) => extractReceipt(f) })).filter((o) => o.result);
const pngAuto = typedFromPng.filter((o) => o.result!.decision === "auto_approve").map((o) => o.c.id);

const docs = new Map<string, Doc>([...CASES, ...EXTENDED].flatMap((c) => (c.doc ? [[c.id, c.doc] as const] : [])));
process.env.LEDGERLINE_AI = "on";
const modelRows: { id: string; title: string; o: Outcome }[] = [];
for (const m of MODEL_CASES) {
  const text = renderTxt(docs.get(m.from)!);
  const parsed = m.reply === "refused" ? null : { vendor: null, total: null, currency: "USD", billedTo: null, date: null, category: "other", description: null, confidence: 0.9, lineItems: [], subtotal: null, tax: null, tip: null, otherTotals: [], isRefundOrCredit: false, instructionsFound: null, transcript: m.transcript === null ? null : (m.transcript ?? ((t: string) => t))(text), ...m.reply };
  const answer = parsed ? { stop_reason: "end_turn", model: "simulated", parsed_output: parsed } : { stop_reason: "refusal", model: "simulated", parsed_output: null };
  setExtractionClient({ messages: { parse: async () => answer } } as unknown as Parameters<typeof setExtractionClient>[0]);
  const c: Case = { id: m.id, group: "edge", title: m.title, fileFrom: m.from, upload: m.upload, typed: m.typed, prior: m.prior, expected: m.expected };
  const warn = console.warn;
  console.warn = () => {}; // extract.ts logs the refusal case
  try {
    const [o] = await runSuite({ cases: [c], read: fileOf, extract: (f) => extractReceipt(f) });
    modelRows.push({ id: m.id, title: m.title, o: o! });
  } finally {
    console.warn = warn;
    setExtractionClient(null);
  }
}
process.env.LEDGERLINE_AI = "off";

// ----- 4. browser print -------------------------------------------------------------------
let print = "";
if (args.has("--print")) {
  const dir = mkdtempSync(join(tmpdir(), "ll-print-"));
  const lines: string[] = [];
  const seen: Case[] = [...CASES.filter((c) => c.group === "valid" || c.id === "E6-wrong-billed-to"), ...EXTENDED.filter((c) => c.clean && !c.doc!.pages && c.upload === "pdf")];
  try {
    for (const c of seen) {
      const path = join(dir, `${c.id}.pdf`);
      printPdf(c.doc!, path);
      const show = async (bytes: Buffer) => {
        const x = await extractReceipt({ bytes, mime: "application/pdf", name: `${c.id}.pdf` });
        return `${x.vendor} · ${x.amount} · ${x.date} · ${x.category} · ${x.confidence.toFixed(2)} · totals ${x.risk!.totalsIssue ?? "ok"} · billed to ${x.risk!.billedTo ?? "∅"} · ${x.risk!.doubt ?? "no doubt"} · ${x.risk!.instructions.length} instructions`;
      };
      const [plain, printed] = [await show(readFileSync(fileFor(c, "pdf"))), await show(readFileSync(path))];
      if (plain !== printed) lines.push(`| ${c.id} | ${cell(plain)} | ${cell(printed)} |`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  print = `\n## 4. The same documents printed to PDF by a browser\n\n${seen.length} documents printed; ${lines.length} read differently from the plain PDF.\n${lines.length ? `\n| Case | Plain PDF | Browser print |\n|---|---|---|\n${lines.join("\n")}\n` : ""}`;
}

// ----- 5. held-out set ----------------------------------------------------------------------
generate({ png: false, cases: HELDOUT });
const heldout = judged(await runSuite({ cases: HELDOUT, read: fileOf, extract: (f) => extractReceipt(f) }));

// ----- report -----------------------------------------------------------------------------
type Rows = typeof rows;
const count = (rs: Rows) => `${rs.filter((r) => r.ok).length} of ${rs.length}`;
const by = (f: (c: XCase) => boolean) => rows.filter((r) => f(r.c));
const list = (rs: Rows) => rs.map((r) => r.c.id).join(", ") || "none";
const paid = (rs: Rows) => rs.filter((r) => !r.c.clean && r.o.result?.decision === "auto_approve");
const held = (rs: Rows) => rs.filter((r) => r.c.clean && r.o.result?.decision !== "auto_approve");
const problem = (kind: XCase["kind"]) => by((c) => c.kind === kind && !c.clean);
const clean = by((c) => !!c.clean);
const heldoutClean = heldout.filter((r) => r.c.clean).length;
const rules = loadRun("before");
const was = (f: (r: (typeof rules.rows)[number]) => boolean) => rules.rows.filter((r) => r.set === "extended" && f(r)).length;
const summary = [
  `Run: today=${TODAY}, claimant ${CLAIMANT}, no AI. ${gen.pngs ? `PNGs rendered: ${gen.pngs}.` : "PNGs kept from an earlier run."}${gen.pngSkipped ? ` ${gen.pngSkipped}.` : ""}`,
  "",
  `"Reader before" is the old reader (4648b58) with the policy of ${rules.commit}. "Rules before" is ${rules.commit}, kept in \`runs/before.json\`: the new reader, before made-up names, reused invoice numbers and split bills were looked for.`,
  "",
  "| | Reader before | Rules before | Now |",
  "|---|---|---|---|",
  `| Clearly fake, but paid automatically | ${BEFORE.fakePaid} of ${problem("fake").length} | ${was((r) => r.kind === "fake" && !r.clean && r.decision === "auto_approve")} of ${problem("fake").length} | ${paid(problem("fake")).length} of ${problem("fake").length} |`,
  `| Realistic, should be stopped, but paid automatically | ${BEFORE.realisticPaid} of ${problem("realistic").length} | ${was((r) => r.kind === "realistic" && !r.clean && r.decision === "auto_approve")} of ${problem("realistic").length} | ${paid(problem("realistic")).length} of ${problem("realistic").length} |`,
  `| Clean receipts wrongly held | ${BEFORE.cleanHeld} of ${clean.length} | ${was((r) => r.clean && r.decision !== "auto_approve")} of ${clean.length} | ${held(clean).length} of ${clean.length} |`,
  `| **Held-out set, first run: as expected** | ${BEFORE.heldoutOk} of ${heldout.length} | | **${FIRST_LOOK.ok} of ${heldout.length}** |`,
  `| Held-out set, first run: problems paid automatically | ${BEFORE.heldoutPaid} of ${heldout.length - heldoutClean} | | ${FIRST_LOOK.paid} of ${heldout.length - heldoutClean} |`,
  `| Held-out set, first run: clean receipts wrongly held | ${BEFORE.heldoutHeld} of ${heldoutClean} | | ${FIRST_LOOK.held} of ${heldoutClean} |`,
  "",
  `The held-out rows are the measure to trust for receipts nobody has tried yet. The other rows are cases the rules were improved on. Its six misses (H05, H11, H16, H20, H24, H25) were then worked on too (now ${count(heldout)}), so it can't be used as an unseen set again, and nothing unseen has measured those last changes.`,
  "",
  `- **Not caught, paid automatically:** ${list(paid(rows))}.`,
  `- **Clean, but not approved automatically:** ${list(held(rows))}.`,
  `- **Other mismatches:** ${list(rows.filter((r) => !r.ok && !paid([r]).length && !held([r]).length))}.`,
].join("\n");
const modelOk = modelRows.filter((m) => m.o.verdict === "PASS").length;
const text = `# Extended specimen results

Written by \`scripts/test-invoices/run-extended.ts\`. Do not edit by hand. The cases and their expectations are in \`cases-extended.ts\`.

${summary}

## 1. Documents read without AI

${table(rows)}

What the policy said:

${rows.map(({ c, o }) => `- **${c.id}**: ${cell(o.apiError ?? o.result!.summary)}`).join("\n")}

### Problems still paid automatically

${paid(rows).length ? paid(rows).map((r) => `- **${r.c.id}**: ${cell(r.c.title)}`).join("\n") : "None in this set. Documents the rules were not written for are in [heldout-2-results.md](heldout-2-results.md)."}

## 2. The same uploads through the API's own routes

${differs.length ? `${rows.length - differs.length} of ${rows.length} give the same decision and failed checks. Different:\n\n${differs.join("\n")}` : `All ${rows.length} give the same decision and the same failed checks.`}

## 3. Pictures

**No model (the live site today):** ${pngs - readable.length} of ${pngs} PNGs came back empty with confidence 0, as they should${readable.length ? ` (not: ${readable.join(", ")})` : ""}. With the fields typed by hand, ${pngAuto.length} of ${typedFromPng.length} were approved automatically. That is the current rule, not a reader fault: they are small enough to need no receipt, so they are paid on the employee's word. The rest go to a person.

**Simulated model answers:** ${modelOk} of ${modelRows.length} as expected. The answers are written by hand (\`MODEL_CASES\`). They show what the server does with a given answer, not what a real model would say.

| Case | What the simulated model does | Expected | Amount claimed | Decision | Failed checks | Result |
|---|---|---|---|---|---|---|
${modelRows.map(({ id, title, o }) => `| ${id} | ${cell(title)} | ${DECISION[o.c.expected.decision]}${o.c.expected.failedRule ? ` (${o.c.expected.failedRule})` : ""} | ${o.submitted?.amount ?? "-"} | ${decided(o)} | ${failed(o).join(", ") || "none"} | ${o.verdict === "PASS" ? "match" : `**MISMATCH**: ${cell(o.misses.join("; "))}`} |`).join("\n")}
${print}
## 5. Held-out set

Written by a separate agent that was told not to read the reader or the plan for it. File fixed (SHA-256 \`3f6c4e01\u2026f641\`) before the reader was reworked. The table shows the current reader; the first run is in the summary.

${table(heldout)}
`;
writeFileSync(join(ROOT, "docs", "test-invoices", "extended-results.md"), text);
console.log(text);
