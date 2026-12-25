/** Tiny fetch wrapper for the Ledgerline API: JSON in/out, session header, readable errors. */
import { archiveOverHttp, type ArchivePage } from "@ledgerline/core";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** No answer at all (status 0) or a server error: worth asking again. A refusal, or a mistake in the app, is not. */
export const serverAway = (e: unknown) => e instanceof ApiError && (e.status === 0 || e.status >= 500);

/**
 * fetch, and reading its answer when the connection drops halfway, reject with a bare TypeError, which a programming
 * mistake also throws: mark which it was.
 */
const reached = <T>(answer: Promise<T>): Promise<T> =>
  answer.catch(() => {
    throw new ApiError("Couldn't reach Ledgerline. Check your connection and try again.", 0);
  });

let sessionToken: string | null = null;
export const setSessionToken = (t: string | null) => {
  sessionToken = t;
};

export async function api<T>(path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined && !(opts.body instanceof FormData)) headers["content-type"] = "application/json";
  if (sessionToken) headers.authorization = `Bearer ${sessionToken}`;
  const body = opts.body === undefined ? undefined : opts.body instanceof FormData ? opts.body : JSON.stringify(opts.body);
  const res = await reached(fetch(path, { method: opts.method ?? (opts.body === undefined ? "GET" : "POST"), headers, body }));
  const data = readJson(await reached(res.text()));
  if (!res.ok) throw new ApiError(data?.error ?? plainStatus(res), res.status);
  if (data === undefined) throw new ApiError("The server sent an answer the app couldn't read. Reload the page and try again.", res.status);
  return data as T;
}

/** A file from the API, with the same session and the same readable errors. */
export async function apiFile(path: string): Promise<Blob> {
  const res = await reached(fetch(path, { headers: sessionToken ? { authorization: `Bearer ${sessionToken}` } : {} }));
  if (!res.ok) throw new ApiError(readJson(await reached(res.text()))?.error ?? plainStatus(res), res.status);
  return reached(res.blob());
}

/** The host answers some requests itself (too large, timed out) with plain text, not JSON: undefined, not a parse error. */
function readJson(text: string) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function plainStatus(res: Response): string {
  if (res.status === 413) return "That file is too large to upload. Try a smaller one.";
  if (res.status >= 500) return "The Ledgerline server didn't answer. Wait a moment and try again.";
  return `${res.status} ${res.statusText}`.trim();
}

/** Payment history older than the public network keeps, from the server's copy of each company token's events. */
export const eventArchive = archiveOverHttp((path) => api<ArchivePage>(path));

export const getSessionToken = () => sessionToken;
