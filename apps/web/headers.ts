/** The headers every page is served with, on the live site (scripts/build-vercel.ts) and in `vite preview`. */
import { createHash } from "node:crypto";

/** bb.js needs SharedArrayBuffer, which requires cross-origin isolation. */
export const ISOLATION = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

/**
 * `indexHtml` is the built page: its one inline script (the theme, before first paint) is allowed by hash.
 * Only this site's own scripts run, because confidential keys live in this page's storage. The prover needs
 * WebAssembly and blob: workers. connect-src is left open: the RPC, Horizon and wallet relays are many hosts.
 * No page uses the camera, microphone, location or payment APIs (a receipt photo comes from the phone's own file picker).
 */
export function pageHeaders(indexHtml: string): Record<string, string> {
  const inline = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script\s*>/gi)].map((m) => `'sha256-${createHash("sha256").update(m[1]!).digest("base64")}'`);
  return {
    ...ISOLATION,
    "Content-Security-Policy": [
      `script-src 'self' 'wasm-unsafe-eval' blob: ${inline.join(" ")}`.trim(),
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  };
}
