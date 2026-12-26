/**
 * Writes public/third-party-notices.txt from what the build really ships: every package with code in a built chunk or
 * worker, plus the few things no chunk shows (fonts, the prover's own files, the token contracts).
 * Run after a dependency change: node scripts/third-party-notices.mjs   (--check only compares)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(web);
const out = path.join(web, "public/third-party-notices.txt");
const RULE = "=".repeat(78);
const LICENCE = /^(licen[cs]e|copying|notice|unlicense)/i;

/** The nearest package.json that names a package. */
function packageOf(file) {
  for (let d = path.dirname(file); d !== path.dirname(d); d = path.dirname(d)) {
    const f = path.join(d, "package.json");
    if (fs.existsSync(f)) {
      const p = JSON.parse(fs.readFileSync(f, "utf8"));
      if (p.name && p.version) return { ...p, dir: d };
    }
  }
  return null;
}

const shipped = new Map();
const add = (p) => p && shipped.set(`${p.name} ${p.version}`, p);
const collect = {
  name: "collect-packages",
  generateBundle(_, bundle) {
    for (const chunk of Object.values(bundle))
      if (chunk.type === "chunk")
        for (const [id, m] of Object.entries(chunk.modules)) if (m.renderedLength && id.includes("node_modules")) add(packageOf(id.replace(/^\0/, "").split("?")[0]));
  },
};
await build({ logLevel: "error", build: { write: false, reportCompressedSize: false }, plugins: [collect], worker: { plugins: () => [collect] } });
for (const name of ["@fontsource-variable/geist", "@fontsource-variable/geist-mono"]) add(packageOf(fs.realpathSync(path.join(web, "node_modules", name, "package.json"))));

const old = fs.readFileSync(out, "utf8").replaceAll("\r\n", "\n");
/** An entry already in the file, for what npm doesn't carry a licence text for. */
const kept = (start) => {
  const parts = old.split(`${RULE}\n`);
  const i = parts.findIndex((p) => p.startsWith(start) && p.trim().split("\n").length === 1);
  return i < 0 ? null : { title: parts[i].trim(), text: parts[i + 1].trim() };
};
const entries = [];
for (const start of ["@aztec/bb.js ", "OpenZeppelin stellar-contracts "]) {
  const k = kept(start);
  if (!k) throw new Error(`No entry for ${start}in the notices file. Add it by hand.`);
  entries.push(k);
}
for (const [title, p] of shipped) {
  if (title.startsWith("@aztec/bb.js ")) continue;
  const files = fs.readdirSync(p.dir).filter((f) => LICENCE.test(f) && fs.statSync(path.join(p.dir, f)).isFile());
  const source = (typeof p.repository === "string" ? p.repository : p.repository?.url ?? p.homepage ?? `https://www.npmjs.com/package/${p.name}`).replace(/^git\+/, "").replace(/^ssh:\/\/git@/, "https://");
  const licence = typeof p.license === "string" ? p.license : "no licence named in the package";
  const texts = files.map((f) => fs.readFileSync(path.join(p.dir, f), "utf8").replaceAll("\r\n", "\n").trim());
  if (!texts.length) texts.push(kept(`${p.name} `)?.text ?? "The package carries no licence text of its own. See its source for the terms.");
  entries.push({ title: `${title} (${licence.replace(/^\((.*)\)$/, "$1")})`, text: `Source: ${source}\n\n${texts.join("\n\n")}`.replace(/^(Source: .*\n\n)Source: .*\n\n/, "$1") });
}
entries.sort((a, b) => a.title.localeCompare(b.title, "en"));
const text = `Third-party software in the Ledgerline web app, with the licence each one ships.\n\n${entries.map((e) => `${RULE}\n${e.title}\n${RULE}\n\n${e.text}\n`).join("\n")}`;
if (process.argv.includes("--check")) {
  if (text !== old) {
    console.error("public/third-party-notices.txt is out of date. Run: node scripts/third-party-notices.mjs");
    process.exit(1);
  }
} else fs.writeFileSync(out, text);
console.log(`${entries.length} packages`);
