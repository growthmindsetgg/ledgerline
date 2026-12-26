import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import inject from "@rollup/plugin-inject";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { ISOLATION, pageHeaders } from "./headers.ts";

// Packages written for Node use Buffer as a global. The build gives each of them this import; packages/core can't
// resolve "buffer" itself under pnpm, so it goes by its full path. In development src/buffer-global.ts sets the global.
const bufferPath = createRequire(import.meta.url).resolve("buffer/").replaceAll("\\", "/");

/** The API the dev proxy forwards /api to; LEDGERLINE_API overrides it when port 8787 is taken. */
const apiTarget = process.env.LEDGERLINE_API ?? "http://localhost:8787";

// `vite preview` serves the built page with the live site's headers. The dev server can't: hot reload uses inline scripts.
const built = new URL("./dist/index.html", import.meta.url);
const previewHeaders = existsSync(built) ? pageHeaders(readFileSync(built, "utf8")) : ISOLATION;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: [{ find: /^buffer\/?$/, replacement: bufferPath }] },
  server: { port: 5173, headers: ISOLATION, proxy: { "/api": apiTarget } },
  preview: { port: 5173, headers: previewHeaders, proxy: { "/api": apiTarget } },
  // noir_js loads its wasm via import.meta.url; pre-bundling breaks those paths.
  optimizeDeps: {
    exclude: ["@aztec/bb.js", "@noir-lang/noir_js", "@noir-lang/acvm_js", "@noir-lang/noirc_abi"],
  },
  build: {
    target: "es2022",
    // Proving loads bb.js from /bbjs (src/lib/prover.ts). The SDK's own import of it never runs in the browser,
    // so leave it out: bundling it would ship a second, unused copy of several megabytes.
    rollupOptions: { external: ["@aztec/bb.js"], plugins: [inject({ Buffer: [bufferPath, "Buffer"] })] },
  },
  worker: { format: "es" },
});
