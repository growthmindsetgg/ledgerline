/**
 * Build Ledgerline for Vercel using the Build Output API (.vercel/output):
 *  - static/            the web app (apps/web/dist)
 *  - functions/api.func the Hono API (apps/api/src/vercel.ts) bundled into one ESM
 *                       file, pdf-thread.mjs next to it (the thread that reads PDFs),
 *                       plus the packages that must stay on disk: bb.js and
 *                       the Noir wasm (they load .wasm/worker files by path) and
 *                       libsql (a native driver; its Linux build is installed here)
 *  - config.json        routes (cross-origin isolation headers, /api, SPA fallback) and crons
 *
 * Deploy with `vercel deploy --prebuilt` (add --prod for the live URL) after running this.
 * Usage: pnpm build:vercel [--skip-web]
 */
import { build } from "esbuild";
import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pageHeaders } from "../apps/web/headers.ts";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, ".vercel", "output");
const FUNC = join(OUT, "functions", "api.func");
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const entry = resolve(ROOT, arg("--entry") ?? "apps/api/src/vercel.ts");

// Packages that read their own .wasm / worker files relative to their install path: keep them on disk.
const EXTERNAL = ["@aztec/bb.js", "@noir-lang/acvm_js", "@noir-lang/noirc_abi", "libsql"];
const LIBSQL_VERSION = "0.5.29"; // keep in step with apps/api/package.json

/** Find a package directory the way Node would, walking up from `fromDir` (works with pnpm's layout). */
function findPkg(name: string, fromDir: string): string | null {
  let d = fromDir;
  for (;;) {
    const p = join(d, "node_modules", name);
    if (existsSync(join(p, "package.json"))) return realpathSync(p);
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** Copy a package and its production dependencies into dest/node_modules, flattened. */
function copyPkg(name: string, fromDir: string, dest: string, seen: Map<string, string>): void {
  const dir = findPkg(name, fromDir);
  if (!dir) throw new Error(`cannot find ${name} from ${fromDir}`);
  const pj = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const prev = seen.get(name);
  if (prev) {
    if (prev !== pj.version) console.warn(`[build] ${name}: keeping ${prev}, also wanted ${pj.version}`);
    return;
  }
  seen.set(name, pj.version);
  cpSync(dir, join(dest, "node_modules", name), { recursive: true, dereference: true, filter: (s) => !s.includes(`${dir}${"\\"}node_modules`) && !s.includes(`${dir}/node_modules`) });
  for (const dep of Object.keys(pj.dependencies ?? {})) copyPkg(dep, dir, dest, seen);
  for (const dep of Object.keys(pj.optionalDependencies ?? {})) {
    if (findPkg(dep, dir)) copyPkg(dep, dir, dest, seen);
  }
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(FUNC, { recursive: true });

// 1. Web app.
if (!process.argv.includes("--skip-web")) {
  execSync("pnpm --filter @ledgerline/web build", { cwd: ROOT, stdio: "inherit" });
  cpSync(join(ROOT, "apps", "web", "dist"), join(OUT, "static"), { recursive: true });
} else {
  mkdirSync(join(OUT, "static"), { recursive: true });
  writeFileSync(join(OUT, "static", "index.html"), "<!doctype html><title>Ledgerline</title><p>API only build.</p>");
}

// 2. API bundle. PDFs are read in a thread of their own, which needs its code in a file next to the bundle.
const BUNDLES: [string, string][] = [
  [entry, "index.mjs"],
  [join(ROOT, "apps", "api", "src", "pdf-thread.ts"), "pdf-thread.mjs"],
];
for (const [from, to] of BUNDLES) await build({
  entryPoints: [from],
  outfile: join(FUNC, to),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: EXTERNAL,
  nodePaths: [join(ROOT, "packages", "core", "node_modules"), join(ROOT, "apps", "api", "node_modules")],
  // CommonJS dependencies inside an ESM bundle still call require().
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: "warning",
});

// 3. On-disk packages for the function.
const seen = new Map<string, string>();
const sdkDir = findPkg("stellar-confidential-token-sdk", join(ROOT, "packages", "core"))!;
const noirDir = findPkg("@noir-lang/noir_js", sdkDir)!;
copyPkg("@aztec/bb.js", sdkDir, FUNC, seen);
copyPkg("@noir-lang/acvm_js", noirDir, FUNC, seen);
copyPkg("@noir-lang/noirc_abi", noirDir, FUNC, seen);

// libsql for Vercel's Linux runtime (the workspace install only has this machine's binary).
// Installed into a side folder and copied, because npm would prune the packages copied above.
const linuxDir = join(ROOT, ".vercel", "libsql-linux");
rmSync(linuxDir, { recursive: true, force: true });
mkdirSync(linuxDir, { recursive: true });
execSync(`npm install libsql@${LIBSQL_VERSION} --prefix "${linuxDir}" --os=linux --cpu=x64 --libc=glibc --omit=dev --no-package-lock --no-save --ignore-scripts`, { stdio: "inherit" });
for (const name of readdirSync(join(linuxDir, "node_modules"))) {
  if (name.startsWith(".")) continue;
  cpSync(join(linuxDir, "node_modules", name), join(FUNC, "node_modules", name), { recursive: true, force: false, errorOnExist: false });
}

// Circuit artifacts for server-side proofs (read via LEDGERLINE_CIRCUITS_DIR, see vercel-env.ts).
mkdirSync(join(FUNC, "circuits"), { recursive: true });
for (const f of readdirSync(join(sdkDir, "circuits"))) {
  if (f.endsWith(".json") && f !== "manifest.json") cpSync(join(sdkDir, "circuits", f), join(FUNC, "circuits", f));
}

// The SealedPay contract, deployed per workspace when its owner turns sealed claims on.
mkdirSync(join(FUNC, "wasm"), { recursive: true });
cpSync(join(ROOT, "contracts", "wasm", "sealed_pay.wasm"), join(FUNC, "wasm", "sealed_pay.wasm"));

// bb.js proving parameters (vercel-env.ts seeds /tmp from this copy on cold start).
const crs = join(homedir(), ".bb-crs");
if (!existsSync(join(crs, "bn254_g1.dat"))) throw new Error(`no ${crs}: start the API (pnpm dev:api) once so bb.js downloads it`);
cpSync(crs, join(FUNC, ".bb-crs"), { recursive: true });

writeFileSync(
  join(FUNC, ".vc-config.json"),
  JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, maxDuration: 800, memory: 3009 }, null, 2),
);

// 4. Routing.
const headers = pageHeaders(readFileSync(join(OUT, "static", "index.html"), "utf8"));
writeFileSync(
  join(OUT, "config.json"),
  JSON.stringify(
    {
      version: 3,
      routes: [
        { src: "/(.*)", headers, continue: true },
        { src: "/api/(.*)", dest: "/api" },
        { handle: "filesystem" },
        // App routes (no file extension) get the SPA; a missing asset stays a 404 instead of HTML.
        { src: "/[^.]*", dest: "/index.html" },
        // Vite puts a hash of the content in these names, so a browser never has to ask again. Only
        // for files that were found: a missing one must not be remembered. /bbjs has plain names and
        // is checked every time, so its parts always come from the same version.
        { handle: "hit" },
        { src: "/assets/(.*)", headers: { "cache-control": "public, max-age=31536000, immutable" }, continue: true, important: true },
      ],
      // Vercel calls these with Authorization: Bearer $CRON_SECRET (see apps/api/src/vercel.ts).
      crons: [
        { path: "/api/cron/payroll", schedule: "* * * * *" },
        { path: "/api/cron/anchor", schedule: "*/5 * * * *" },
        // Keeps the contracts from being archived.
        { path: "/api/cron/keepalive", schedule: "17 * * * *" },
        // SIP keeper: feeds are stale after 10 minutes, so update every 2.
        { path: "/api/cron/sip", schedule: "*/2 * * * *" },
        // Closes unsafe loans, in the minutes between, on the prices just written.
        { path: "/api/cron/loans", schedule: "1-59/2 * * * *" },
      ],
    },
    null,
    2,
  ),
);
console.log(`[build] wrote ${OUT} (${seen.size} on-disk packages)`);
