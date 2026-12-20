import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { createRequire } from "node:module";

// The polyfill plugin injects imports of its Buffer shim into every module that uses
// Buffer, including packages/core, which (under pnpm) cannot resolve the plugin itself.
const shim = (name: string) => createRequire(import.meta.url).resolve(`vite-plugin-node-polyfills/shims/${name}`);

/** The API the dev proxy forwards /api to; LEDGERLINE_API overrides it when port 8787 is taken. */
const apiTarget = process.env.LEDGERLINE_API ?? "http://localhost:8787";

// bb.js needs SharedArrayBuffer, which requires cross-origin isolation.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  plugins: [react(), tailwindcss(), nodePolyfills({ include: ["buffer"], globals: { Buffer: true } })],
  resolve: { alias: { "vite-plugin-node-polyfills/shims/buffer": shim("buffer") } },
  server: { port: 5173, headers: isolation, proxy: { "/api": apiTarget } },
  preview: { port: 5173, headers: isolation, proxy: { "/api": apiTarget } },
  // noir_js loads its wasm via import.meta.url; pre-bundling breaks those paths.
  optimizeDeps: {
    exclude: ["@aztec/bb.js", "@noir-lang/noir_js", "@noir-lang/acvm_js", "@noir-lang/noirc_abi"],
  },
  build: { target: "es2022" },
  worker: { format: "es" },
});
