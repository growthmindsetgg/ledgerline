/** Network fees paid by the company: the browser's side of the API's /sponsor routes (apps/api/src/sponsor.ts). */
import type { FeeSponsor } from "@ledgerline/core";
import type { Role } from "./session";
import { api } from "./api";

type Post = <T>(path: string, body: unknown) => Promise<T>;

/** The company's fee account, asked as whoever `post` is signed in as. */
export function companySponsor(wsId: string, post: Post = (path, body) => api(path, { body })): FeeSponsor {
  const ask = async <T,>(path: string, body: unknown) => (await post<{ xdr: T }>(`/api/workspaces/${wsId}/sponsor/${path}`, body)).xdr;
  return {
    cover: (xdr) => ask<string>("cover", { xdr }),
    setup: (assets) => ask<string | null>("setup", { assets }),
  };
}

/** Whose fees the company pays. An owner's own account is what creates the company, so it holds XLM already. */
export const feesCovered = (role: Role) => role === "manager" || role === "employee";
