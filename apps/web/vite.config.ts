import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// bb.js needs SharedArrayBuffer, which requires cross-origin isolation.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  plugins: [react(), tailwindcss(), nodePolyfills({ include: ["buffer"], globals: { Buffer: true } })],
  server: { port: 5173, headers: isolation, proxy: { "/api": "http://localhost:8787" } },
  preview: { port: 5173, headers: isolation, proxy: { "/api": "http://localhost:8787" } },
  // noir_js loads its wasm via import.meta.url; pre-bundling breaks those paths.
  optimizeDeps: {
    exclude: ["@aztec/bb.js", "@noir-lang/noir_js", "@noir-lang/acvm_js", "@noir-lang/noirc_abi"],
  },
  build: { target: "es2022" },
  worker: { format: "es" },
});
