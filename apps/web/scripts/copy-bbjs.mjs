// bb.js spawns its wasm worker from paths relative to its own module, which a
// bundler breaks. Copy its browser build to /public/bbjs so the app can import
// it at runtime as native ESM (see src/lib/prover.ts).
//
// One thing is changed on the way: bb.js downloads its public proving
// parameters from crs.aztec.network, unchecked, in every visitor's browser. With
// that host down or blocked nobody could set up a wallet, pay or withdraw. The
// two files live in ../crs instead (the first 16,385 points of the same setup,
// as many as our largest circuit needs) and are served from our own site.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** Our copies, by hash: the same bytes crs.aztec.network serves. */
const CRS = {
  "g1.dat": "8d53953450cd6e90a945837d4982981513e2f44db7b20fd477f104b041be304d",
  "g2.dat": "01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f",
};

const require = createRequire(import.meta.url);
// package.json is not exported; walk up from the resolved entry instead.
let pkgDir = dirname(require.resolve("@aztec/bb.js"));
while (!(existsSync(join(pkgDir, "package.json")) && existsSync(join(pkgDir, "dest")))) pkgDir = dirname(pkgDir);
const src = join(pkgDir, "dest", "browser");
const dst = join(import.meta.dirname, "..", "public", "bbjs");
if (!existsSync(src)) throw new Error(`bb.js browser build not found at ${src}`);
rmSync(dst, { recursive: true, force: true });
cpSync(src, dst, { recursive: true });

let lib = readFileSync(join(dst, "index.js"), "utf8");
mkdirSync(join(dst, "crs"));
for (const [file, sha256] of Object.entries(CRS)) {
  const bytes = readFileSync(join(import.meta.dirname, "..", "crs", file));
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`apps/web/crs/${file} is not the file it should be`);
  writeFileSync(join(dst, "crs", file), bytes);
  const remote = `"https://crs.aztec.network/${file}"`;
  if (lib.split(remote).length !== 2) throw new Error(`bb.js no longer fetches ${remote} in one place: check copy-bbjs.mjs`);
  lib = lib.replace(remote, `new URL("./crs/${file}", import.meta.url).href`);
}
writeFileSync(join(dst, "index.js"), lib);
console.log(`copied bb.js browser build and its parameters -> ${dst}`);
