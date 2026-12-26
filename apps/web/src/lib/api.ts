/** Tiny fetch wrapper for the Ledgerline API: JSON in/out, session header, readable errors. */
import { archiveOverHttp, type ArchivePage } from "@ledgerline/core";
import { askSecondPerson, companyIn } from "./co-sign";
import { confirmation } from "./confirm";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

let sessionToken: string | null = null;
export const setSessionToken = (t: string | null) => {
  sessionToken = t;
};

/** Signs what the server wants confirmed, as whoever is signed in (session.tsx). Null: nobody is. */
let signer: ((message: string) => Promise<string>) | null = null;
export const setConfirmSigner = (s: typeof signer) => {
  signer = s;
};

export async function api<T>(path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined && !(opts.body instanceof FormData)) headers["content-type"] = "application/json";
  if (sessionToken) headers.authorization = `Bearer ${sessionToken}`;
  const request = {
    method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
    body: opts.body === undefined ? undefined : opts.body instanceof FormData ? opts.body : JSON.stringify(opts.body),
  };
  const sign = signer;
  const ws = companyIn(path);
  const second = ws ? async (payload: string, signature: string) => (await askSecondPerson(ws, { kind: "message", payload, signature }, api)).signature : undefined;
  let res = await fetch(path, { ...request, headers });
  let data = readJson(await res.text());
  const confirmed = sign && (await confirmation(res.status, data, sign, second));
  if (confirmed) {
    res = await fetch(path, { ...request, headers: { ...headers, ...confirmed } });
    data = readJson(await res.text());
  }
  if (!res.ok) throw new ApiError(data?.error ?? plainStatus(res), res.status);
  if (data === undefined) throw new ApiError("The server sent an answer the app couldn't read. Reload the page and try again.", res.status);
  return data as T;
}

/** A file from the API, with the same session and the same readable errors. */
export async function apiFile(path: string): Promise<Blob> {
  const res = await fetch(path, { headers: sessionToken ? { authorization: `Bearer ${sessionToken}` } : {} });
  if (!res.ok) throw new ApiError(readJson(await res.text())?.error ?? plainStatus(res), res.status);
  return res.blob();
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
