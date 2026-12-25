/**
 * Uploads the made-up receipts as pictures, has the real model read each one, and puts the claim through the same checks
 * as on the site. The other runners never call a model: they read a PDF's text, and a picture has none.
 *
 * Every picture is one paid call on the key's account: 124 for the whole run.
 *
 *   ANTHROPIC_API_KEY=... pnpm exec tsx scripts/test-invoices/run-photos.ts                    # every picture
 *   ANTHROPIC_API_KEY=... pnpm exec tsx scripts/test-invoices/run-photos.ts --only K02,L24     # these, printed only
 *   pnpm exec tsx scripts/test-invoices/run-photos.ts --answers docs/test-invoices/runs/photo-answers.json
 *
 * With --answers nothing is called: the model's answers come from a file, and everything after them is the app's own code.
 *
 * Results: docs/test-invoices/photo-results.md.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXTENDED, type XCase } from "./cases-extended.ts";
import { HELDOUT2 } from "./cases-heldout-2.ts";
import type { Case } from "./cases.ts";
import { runSuite, type Outcome, type SpecimenFile } from "./evaluate.ts";
import { fileFor, ROOT } from "./generate.ts";

const arg = (name: string) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? null : (process.argv[at + 1] ?? "");
};
/** `how` is the sentence for the result page: who read the pictures. `answers`: case id -> the JSON the app asks the model for. */
const answersFile = arg("--answers");
const saved: { how: string; model: string; answers: Record<string, unknown> } | null = answersFile === null ? null : JSON.parse(readFileSync(answersFile, "utf8"));

if (!saved && !process.env.ANTHROPIC_API_KEY) {
  console.error("Set ANTHROPIC_API_KEY first. Only the model can read a picture, and each picture is one paid call.");
  process.exit(1);
}
// Before the API is imported: an in-memory database and a throwaway key.
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "on";
const { extractReceipt, MODEL, setExtractionClient } = await import("../../apps/api/src/extract.ts");
type Read = Awaited<ReturnType<typeof extractReceipt>>;

const only = arg("--only")?.split(",").filter(Boolean) ?? null;
const wanted = (c: XCase) => !only || only.some((id) => c.id === id || c.id.startsWith(`${id}-`));
// Text printed white on white is only in the PDF: the picture of such a receipt has nothing wrong with it.
const inPicture = (c: XCase) => !c.doc?.hidden && existsSync(fileFor(c, "png"));
const SETS = [
  { name: "Extended set", cases: EXTENDED.filter((c) => wanted(c) && inPicture(c)) },
  { name: "Second held-out set", cases: HELDOUT2.filter((c) => wanted(c) && inPicture(c)) },
].filter((s) => s.cases.length);

const photo = (c: Case): SpecimenFile => ({ bytes: readFileSync(fileFor(c, "png")), name: `${c.id}.png`, mime: "image/png" });
const sha = (f: SpecimenFile) => createHash("sha256").update(f.bytes).digest("hex");
const queue = [...new Map(SETS.flatMap((s) => s.cases.map(photo)).map((f) => [sha(f), f])).values()];
const reads = new Map<string, Read>();
if (saved) {
  const idOf = new Map(SETS.flatMap((s) => s.cases.map((c) => [sha(photo(c)), c.id] as const)));
  // Takes the place of the paid call only: the answer goes through the app's schema and checks like any other.
  const parse = async (request: any) => {
    const picture = request.messages[0].content.find((b: any) => b.type === "image");
    const answer = saved.answers[idOf.get(createHash("sha256").update(Buffer.from(picture.source.data, "base64")).digest("hex")) ?? ""];
    if (!answer) throw new Error("no saved answer for this picture");
    return { model: saved.model, stop_reason: "end_turn", parsed_output: request.output_config.format.parse(JSON.stringify(answer)) };
  };
  setExtractionClient({ messages: { parse } } as unknown as Parameters<typeof setExtractionClient>[0]);
}
const readNext = async () => {
  const f = queue.shift();
  if (f) reads.set(sha(f), await extractReceipt(f));
  return !!f;
};

console.log(saved ? `${queue.length} pictures, answers from ${answersFile}` : `${queue.length} pictures to read with ${MODEL}`);
// The first one alone: with a wrong key or no credit left, nothing more is asked.
if (!(await readNext()) || [...reads.values()][0]!.source !== "claude") {
  console.error("The first picture could not be read, so the run stopped. Nothing was written.");
  process.exit(1);
}
await Promise.all(Array.from({ length: 4 }, async () => { while (await readNext()); }));

const cell = (s: string) => s.replace(/[\\|]/g, "\\$&").replace(/\n/g, " ");
const WORD: Record<string, string> = { auto_approve: "paid", needs_approval: "held", reject: "rejected" };
const fate = (o: Outcome) => (o.result ? WORD[o.result.decision]! : "not accepted");
// A "note" (such as a changed category) is only written down: it holds nothing back.
const reasons = (o: Outcome) => o.apiError ?? (o.result!.checks.filter((k) => !k.pass && k.severity !== "note").map((k) => k.rule).join(", ") || "none");
const list = (rows: { c: XCase; o: Outcome }[]) => rows.map(({ c, o }) => `- **${c.id}**: ${cell(c.title)}. Failed checks: ${cell(reasons(o))}.`).join("\n") || "None.";

const rows: { set: string; c: XCase; o: Outcome; read: boolean }[] = [];
for (const s of SETS) {
  const outcomes = await runSuite({ cases: s.cases, read: photo, extract: async (f) => reads.get(sha(f))! });
  s.cases.forEach((c, i) => rows.push({ set: s.name, c, o: outcomes[i]!, read: outcomes[i]!.ex?.source === "claude" }));
}
// A picture the model declined or failed on goes to a person on the site. It says nothing about the checks, so it is counted apart.
const madeUp = rows.filter((r) => r.read && !r.c.clean && r.c.expected.decision !== "auto_approve");
const genuine = rows.filter((r) => r.read && r.c.clean);
const paid = madeUp.filter((r) => fate(r.o) === "paid");
const notPaid = genuine.filter((r) => fate(r.o) !== "paid");
const unread = rows.filter((r) => !r.read);
const count = (part: typeof rows, all: typeof rows, set: string) => `${part.filter((r) => r.set === set).length} of ${all.filter((r) => r.set === set).length}`;

const page = `# Made-up receipts as photos, read by the model

${saved?.how ?? `Read with \`${MODEL}\` on ${new Date().toISOString().slice(0, 10)} (\`scripts/test-invoices/run-photos.ts\`).`} Every picture carries the SPECIMEN banner, so the model may be more careful with these than with a real photo.

| Set | Made-up receipts paid | Genuine receipts not paid | Not read by the model |
|---|---|---|---|
${SETS.map(({ name }) => `| ${name} | ${count(paid, madeUp, name)} | ${count(notPaid, genuine, name)} | ${count(unread, rows, name)} |`).join("\n")}

## Made up, and paid

${list(paid)}

## Genuine, and not paid

${list(notPaid)}

## Not read by the model

On the site a person would get these.

${unread.map((r) => `- **${r.c.id}**: ${cell(r.c.title)}.`).join("\n") || "None."}

## Every picture

| Case | What it is | Read (vendor, amount, date) | Decision | Failed checks |
|---|---|---|---|---|
${rows.map(({ c, o }) => `| ${c.id} | ${cell(c.title)} | ${cell([o.ex?.vendor, o.ex?.amount, o.ex?.date].map((v) => v ?? "nothing").join(", "))} | ${fate(o)} | ${cell(reasons(o))} |`).join("\n")}
`;
if (only) console.log(page);
else {
  writeFileSync(join(ROOT, "docs", "test-invoices", "photo-results.md"), page);
  console.log(`made up and paid: ${paid.length} of ${madeUp.length}; genuine and not paid: ${notPaid.length} of ${genuine.length}; not read: ${unread.length}. Written to docs/test-invoices/photo-results.md`);
}
