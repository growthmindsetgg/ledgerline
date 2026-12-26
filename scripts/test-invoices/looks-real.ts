/**
 * Does the check of the claim itself (apps/api/src/company-policy.ts) see what can't be real, and does it leave genuine
 * receipts alone? The pictures were read before (runs/photo-answers.json); this is the second question the app asks Claude.
 *
 *   pnpm exec tsx scripts/test-invoices/looks-real.ts --ask <folder>        writes the app's own questions, shuffled and without case names
 *   pnpm exec tsx scripts/test-invoices/looks-real.ts --answers <file>      puts saved answers through the app's own code and prints what it does with them
 *
 * Every test receipt says that it is a specimen, which the check is told to report. Those marks are taken out of the
 * question, or it would stop all of them for that alone. Nothing else is changed.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BANNER, type Case } from "./cases.ts";
import { EXTENDED } from "./cases-extended.ts";
import { HELDOUT2 } from "./cases-heldout-2.ts";
import { ROOT, fileFor } from "./generate.ts";

process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "on";
const { extractReceipt, setExtractionClient } = await import("../../apps/api/src/extract.ts");
const { checkCompanyPolicy } = await import("../../apps/api/src/company-policy.ts");

const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1]! : null);
const photos = JSON.parse(readFileSync(join(ROOT, "docs/test-invoices/runs/photo-answers.json"), "utf8")) as { model: string; answers: Record<string, unknown> };
const cases = [...EXTENDED, ...HELDOUT2].filter((c) => photos.answers[c.id] && existsSync(fileFor(c, "png")));
/** Says nothing about the case, and is the same on every run. */
const nameOf = (c: Case) => createHash("sha256").update(`looks-real:${c.id}`).digest("hex").slice(0, 8);
const unmarked = (s: string) =>
  s.split("\n").filter((l) => !l.includes(BANNER) && !/^SPECIMEN\b/.test(l)).join("\n").replace(/SPECIMEN-000/g, "88-1204417").replace(/specimen city/gi, (s) => (s === s.toUpperCase() ? "PORT ELLERY" : "Port Ellery")).replace(/specimen/gi, "Ellery").replaceAll("LL-TEST-", "LL-").replace(/ledgerline demo co\./gi, "Alder Works Ltd");

const client = (parse: (request: any) => unknown) => setExtractionClient({ messages: { parse: async (r: any) => parse(r) } } as unknown as Parameters<typeof setExtractionClient>[0]);
const meter = { allow: () => true, record: () => {} };
async function facts(c: Case) {
  client((r) => ({ model: photos.model, stop_reason: "end_turn", parsed_output: r.output_config.format.parse(JSON.stringify(photos.answers[c.id])) }));
  const ex = await extractReceipt({ bytes: readFileSync(fileFor(c, "png")), name: `${c.id}.png`, mime: "image/png" });
  if (ex.source !== "claude") return null;
  const typed = c.typed ?? {};
  const category = typed.category ?? ex.category;
  return {
    vendor: unmarked(typed.vendor ?? ex.vendor ?? ""),
    amount: `${typed.amount ?? ex.amount} ${ex.risk?.currency ?? "USD"}`,
    date: typed.date ?? ex.date ?? "",
    category: category === "other" ? "miscellaneous" : category,
    description: unmarked(ex.description ?? ""),
    receipt: { bought: ex.description && unmarked(ex.description), lines: ex.lines === undefined ? undefined : unmarked(ex.lines) },
  };
}

const folder = arg("--ask");
const file = arg("--answers");
const saved = file ? (JSON.parse(readFileSync(file, "utf8")) as { model: string; answers: Record<string, unknown> }) : null;
const asked: { id: string; question: string }[] = [];
const rows: { c: Case; unreal: string | null | undefined; verdict: string }[] = [];
let system = "";
let format: unknown;
for (const c of cases) {
  const claim = await facts(c);
  if (!claim) continue;
  client((r) => {
    system = r.system;
    format = r.output_config.format.schema;
    asked.push({ id: nameOf(c), question: r.messages[0].content });
    const answer = saved?.answers[nameOf(c)];
    if (!answer) throw new Error("no saved answer");
    return { model: saved!.model, stop_reason: "end_turn", parsed_output: r.output_config.format.parse(JSON.stringify(answer)) };
  });
  const warn = console.warn;
  if (!saved) console.warn = () => {};
  const v = await checkCompanyPolicy(null, claim, meter as unknown as Parameters<typeof checkCompanyPolicy>[2]);
  console.warn = warn;
  rows.push({ c, unreal: v?.unreal, verdict: v?.verdict ?? "none" });
}

if (folder) {
  asked.sort((a, b) => (a.id < b.id ? -1 : 1));
  writeFileSync(join(folder, "system.txt"), system);
  writeFileSync(join(folder, "schema.json"), JSON.stringify(format));
  writeFileSync(join(folder, "questions.json"), JSON.stringify(asked, null, 1));
  console.log(`${asked.length} questions in ${folder}`);
} else if (saved) {
  const genuine = rows.filter((r) => (r.c as { clean?: boolean }).clean);
  const madeUp = rows.filter((r) => !(r.c as { clean?: boolean }).clean);
  const line = (r: (typeof rows)[number]) => `  ${r.c.id}: ${r.verdict}${r.unreal ? `, unreal: ${r.unreal}` : ""}`;
  console.log(`Made up, seen as unreal: ${madeUp.filter((r) => r.unreal).length} of ${madeUp.length}\n${madeUp.filter((r) => r.unreal).map(line).join("\n")}`);
  console.log(`Genuine, seen as unreal: ${genuine.filter((r) => r.unreal).length} of ${genuine.length}\n${genuine.filter((r) => r.unreal).map(line).join("\n")}`);
  console.log(`Genuine, not simply allowed: ${genuine.filter((r) => r.verdict !== "allowed").length} of ${genuine.length}\n${genuine.filter((r) => r.verdict !== "allowed").map(line).join("\n")}`);
  console.log(`Paid until now without this check:\n${rows.filter((r) => /^(K02|K03|K04|K18|L21|L24|L25)-/.test(r.c.id)).map(line).join("\n")}`);
} else console.error("Say --ask <folder> or --answers <file>.");
