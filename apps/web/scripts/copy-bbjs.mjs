// bb.js spawns its wasm worker from paths relative to its own module, which a
// bundler breaks. Copy its browser build intact to /public/bbjs so the app can
// import it at runtime as native ESM (see src/lib/prover.ts).
import { cpSync, existsSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
// package.json is not exported; walk up from the resolved entry instead.
let pkgDir = dirname(require.resolve("@aztec/bb.js"));
while (!(existsSync(join(pkgDir, "package.json")) && existsSync(join(pkgDir, "dest")))) pkgDir = dirname(pkgDir);
const src = join(pkgDir, "dest", "browser");
const dst = join(import.meta.dirname, "..", "public", "bbjs");
if (!existsSync(src)) throw new Error(`bb.js browser build not found at ${src}`);
rmSync(dst, { recursive: true, force: true });
cpSync(src, dst, { recursive: true });
console.log(`copied bb.js browser build -> ${dst}`);
