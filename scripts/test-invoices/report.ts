/**
 * Writes the results pages from the kept runs (docs/test-invoices/runs/*.json, see record.ts). Every count and every row
 * comes from a record.
 *
 *   pnpm exec tsx scripts/test-invoices/report.ts
 *
 * Writes docs/test-invoices/heldout-2-results.md and the block between the runs markers in README.md.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./generate.ts";
import { loadRun, type RecordedRow } from "./record.ts";

const [first, before, now] = [loadRun("first"), loadRun("before"), loadRun("now")];
for (const r of [first, before, now]) if (r.heldout2Sha256 !== first.heldout2Sha256) throw new Error(`${r.label} was run on another version of cases-heldout-2.ts`);

const WORD: Record<string, string> = { auto_approve: "paid", needs_approval: "held", reject: "rejected" };
/** What became of a claim. One the API wouldn't take at all (no amount, a bad date) was never paid. */
const fate = (r: RecordedRow) => (r.decision ? WORD[r.decision]! : "not accepted");
const cell = (s: string) => s.replace(/[\\|]/g, "\\$&").replace(/\n/g, " ");
/** The claim a later one copies or belongs to: nothing is wrong yet when it arrives, so it should be paid. */
const startsPair = (r: RecordedRow) => !r.clean && r.expected === "auto_approve";
const GROUPS: [string, (r: RecordedRow) => boolean][] = [
  ["Clearly fake", (r) => r.kind === "fake" && !r.clean && !startsPair(r)],
  ["Realistic, with something wrong", (r) => r.kind === "realistic" && !r.clean && !startsPair(r)],
  ["First of a pair, fine by itself", (r) => startsPair(r)],
  ["Genuine", (r) => r.clean],
];
const SETS: [RecordedRow["set"], string][] = [
  ["extended", "Extended set"],
  ["heldout", "First held-out set"],
  ["heldout2", "Second held-out set"],
];
const tally = (rs: RecordedRow[]) => {
  const n = (f: string) => rs.filter((r) => fate(r) === f).length;
  const none = n("not accepted");
  return `${n("paid")} / ${n("held")} / ${n("rejected")}${none ? ` (+${none} not accepted)` : ""}`;
};
const of = (rows: RecordedRow[], set: string, group: (r: RecordedRow) => boolean) => rows.filter((r) => r.set === set && group(r));
const changed = now.rows.some((r) => r.set === "heldout2" && first.rows.find((f) => f.id === r.id)!.decision !== r.decision);

const totals = [
  "| Set | Documents | Number | Before: paid / held / rejected | Now: paid / held / rejected |",
  "|---|---|---|---|---|",
  ...SETS.flatMap(([set, name]) => GROUPS.filter(([, g]) => of(now.rows, set, g).length).map(([label, g]) => `| ${name} | ${label} | ${of(now.rows, set, g).length} | ${tally(of(before.rows, set, g))} | ${tally(of(now.rows, set, g))} |`)),
].join("\n");
const paidWrongly = (rows: RecordedRow[]) => rows.filter((r) => !r.clean && !startsPair(r) && r.decision === "auto_approve");
const heldWrongly = (rows: RecordedRow[]) => rows.filter((r) => r.clean && r.decision !== "auto_approve");
const items = (rows: RecordedRow[], what: (r: RecordedRow) => string) => (rows.length ? rows.map((r) => `- **${r.id}**: ${cell(r.title)}. ${what(r)}`).join("\n") : "None.");
const wanted = (r: RecordedRow) => `Expected ${WORD[r.expected]}${r.expectedRule ? ` (${r.expectedRule})` : ""}.`;
const why = (r: RecordedRow) => (r.refused ? `Not accepted: ${cell(r.refused)}.` : `${cell(r.summary)}.`);
const apart = (rows: RecordedRow[]) => rows.filter((r) => r.decision !== r.api.decision || (r.decision !== null && r.failed.join() !== r.api.failed.join()));
const agree = (rows: RecordedRow[]) => {
  const d = apart(rows);
  return d.length ? `${rows.length - d.length} of ${rows.length} uploads get the same decision and failed checks through the API's own routes. Different: ${d.map((r) => `${r.id} (here ${fate(r)}, API ${r.api.decision ? WORD[r.api.decision] : "not accepted"})`).join(", ")}.` : `All ${rows.length} uploads get the same decision and failed checks through the API's own routes.`;
};

const h2 = now.rows.filter((r) => r.set === "heldout2");
const was = new Map(before.rows.filter((r) => r.set === "heldout2").map((r) => [r.id, r]));
const one = new Map(first.rows.map((r) => [r.id, r]));
const right = (rows: RecordedRow[]) => `${rows.filter((r) => !r.misses.length).length} of ${rows.length}`;

const page = `# Second held-out set

Written by \`scripts/test-invoices/report.ts\` from the records in \`runs/\`. Do not edit by hand. The cases are in \`cases-heldout-2.ts\` (SHA-256 \`${first.heldout2Sha256}\`).

- **Who wrote it:** a separate agent that was not shown the code that decides. The session that wrote the rules briefed it, and knew the older sets and the names of the checks, so it is independent of the rules but not of the project.
- **When it was run:** the rules and the set were committed together before the first run, and nobody working on the rules had opened the set.
- **Before** is commit ${before.commit}, **first run** is ${first.commit}, **now** is ${now.commit}. A "+" means there were changes not yet committed.
- All of it is without AI: PDFs are read from their text. \`photo-results.md\` has the same receipts as photos.

## First run

| Documents | Number | Before: paid / held / rejected | First run: paid / held / rejected |${changed ? " Now: paid / held / rejected |" : ""}
|---|---|---|---|${changed ? "---|" : ""}
${GROUPS.map(([label, g]) => `| ${label} | ${first.rows.filter(g).length} | ${tally([...was.values()].filter(g))} | ${tally(first.rows.filter(g))} |${changed ? ` ${tally(h2.filter(g))} |` : ""}`).join("\n")}

As expected in every respect (decision and the check that should fail): ${right([...was.values()])} before, **${right(first.rows)} on the first run**${changed ? `, ${right(h2)} now` : ""}.

### Paid on the first run, but shouldn't have been

${items(paidWrongly(first.rows), (r) => `${wanted(r)} Read: ${cell(r.read)}.`)}

### Genuine, but not paid on the first run

${items(heldWrongly(first.rows), why)}

### Stopped on the first run, but not as expected

${items(first.rows.filter((r) => r.misses.length && !paidWrongly([r]).length && !heldWrongly([r]).length), (r) => `${cell(r.misses.join("; "))}.`)}

${changed ? `## Changed since the first run\n\nThe rules were worked on after the first run, so the "now" column is no longer a measure of unseen documents.\n\n${items(h2.filter((r) => one.get(r.id)!.decision !== r.decision), (r) => `Was ${fate(one.get(r.id)!)}, now ${fate(r)}.`)}\n\n### Still paid\n\n${items(paidWrongly(h2), wanted)}\n\n### Genuine, still not paid\n\n${items(heldWrongly(h2), why)}\n` : "The rules have not been changed because of this result.\n"}
## Through the API

${agree(first.rows)}

## Every document

| Case | What it is | Expected | Before | First run | Now | Failed checks now |
|---|---|---|---|---|---|---|
${h2.map((r) => `| ${r.id} | ${cell(r.title)} | ${WORD[r.expected]}${r.expectedRule ? ` (${r.expectedRule})` : ""} | ${fate(was.get(r.id)!)} | ${fate(one.get(r.id)!)} | ${fate(r)} | ${r.failed.join(", ") || (r.refused ? cell(r.refused) : "none")} |`).join("\n")}
`;
writeFileSync(join(ROOT, "docs", "test-invoices", "heldout-2-results.md"), page);

const block = `Before is commit ${before.commit}, now is ${now.commit}. "Now" for the second held-out set ${changed ? "includes changes made after its first run; the untouched first result is in [heldout-2-results.md](heldout-2-results.md)" : "is its untouched first result"}.

${totals}

- **Fakes still paid:** ${paidWrongly(now.rows).map((r) => r.id).join(", ") || "none"}.
- **Genuine documents not paid:** ${heldWrongly(now.rows).map((r) => r.id).join(", ") || "none"}.
- ${agree(now.rows)}`;
const readme = join(ROOT, "docs", "test-invoices", "README.md");
const text = readFileSync(readme, "utf8");
const marks = /<!-- runs:start -->[\s\S]*<!-- runs:end -->/;
if (!marks.test(text)) throw new Error("README.md has no runs markers");
const eol = text.includes("\r\n") ? "\r\n" : "\n";
writeFileSync(readme, text.replace(marks, () => `<!-- runs:start -->\n${block}\n<!-- runs:end -->`.replace(/\n/g, eol)));
console.log(block);
