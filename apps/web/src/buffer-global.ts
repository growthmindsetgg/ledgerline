// Imported first in main.tsx: packages written for Node expect Buffer to be a global.
import { Buffer } from "buffer";

(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;
