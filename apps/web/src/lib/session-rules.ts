/** The small decisions behind signing in and opening a company, kept apart from React so they can be tested. */
import { ApiError } from "./api";

/** The wallet didn't sign the sign-in message: declined, locked, or closed. Asking again is up to the person. */
export class WalletSignError extends Error {}

/** Why a session couldn't be loaded: no answer from the server, no signature from the wallet, or the server said no. */
export type LoadErrorKind = "unreachable" | "wallet" | "refused";

export function loadErrorKind(e: unknown): LoadErrorKind {
  if (e instanceof WalletSignError) return "wallet";
  return e instanceof ApiError && e.status < 500 ? "refused" : "unreachable";
}

/** Load once more, twice, when the server didn't answer: one dropped request must not look like "no company". */
export async function sturdy<T>(load: () => Promise<T>, waits: number[] = [400, 1500]): Promise<T> {
  for (const wait of waits) {
    try {
      return await load();
    } catch (e) {
      if (loadErrorKind(e) !== "unreachable") throw e;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  return load();
}

/** End a sentence with one full stop, whether or not the message already had one. */
export function oneStop(text: string): string {
  const t = text.trim();
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

/**
 * Which company to open for someone: the one they had open here, else their first. `closed` is true when the
 * one they had open is no longer theirs, so the app can say so.
 */
export function companyToOpen(memberships: { workspace_id: string }[], saved: string | null): { open: string | null; closed: boolean } {
  const still = memberships.some((m) => m.workspace_id === saved);
  return { open: still ? saved : (memberships[0]?.workspace_id ?? null), closed: !!saved && !still };
}

/** A link into the app that was opened while signed out waits here, in this tab, until someone has signed in. */
export const WANTED = "ledgerline:wanted";

/** The waiting link, if it is one of this app's own pages. Never a full address, so it can't lead to another site. */
export function wantedPath(saved: string | null, pages: string[]): string | null {
  const page = (saved ?? "").split(/[?#]/, 1)[0]!.replace(/\/+$/, "").toLowerCase();
  return pages.includes(page) ? saved : null;
}
