/**
 * Background refresh. While a company is open and the tab is visible, one tiny request every few
 * seconds asks the API for a fingerprint of the workspace (`/pulse`). When it changes, everything on
 * screen that loads through `useLoad` or subscribes here fetches again, without a loading state.
 */
import { useEffect, useRef } from "react";
import { api, ApiError } from "./api";

const EVERY_MS = 4000;
const MAX_WAIT_MS = 30_000;
/** Also refresh this often without a change, for what the fingerprint doesn't cover (prices, on-chain reads). */
const ANYWAY_MS = 60_000;

const listeners = new Set<() => void>();
export function onLive(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
/** Have everything on screen load again, without a loading state. */
export const reloadPages = () => {
  for (const fn of [...listeners]) fn();
};

/** Watch one workspace. `onChange` runs first, so what it updates is on its way before pages reload. */
export function useLivePulse(workspaceId: string | null, onChange: () => void): void {
  const change = useRef(onChange);
  change.current = onChange;
  useEffect(() => {
    if (!workspaceId) return;
    let stopped = false;
    let timer: number | undefined;
    let last: string | null = null;
    let toldAt = Date.now();
    let wait = EVERY_MS;
    let running = false;
    // The server didn't answer last time, so whatever was loading then may have failed too.
    let missed = false;
    const fire = () => {
      toldAt = Date.now();
      change.current();
      reloadPages();
    };
    const check = async () => {
      window.clearTimeout(timer);
      if (stopped || running || document.visibilityState !== "visible") return;
      running = true;
      try {
        const { v } = await api<{ v: string }>(`/api/workspaces/${workspaceId}/pulse`);
        if (stopped) return;
        const changed = last !== null && v !== last;
        last = v;
        wait = EVERY_MS;
        if (changed || missed || Date.now() - toldAt > ANYWAY_MS) fire();
        missed = false;
      } catch (e) {
        if (stopped) return;
        // No longer a member, or the session has ended: let the session deal with it, then ask less often.
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) change.current();
        missed = true;
        wait = Math.min(wait * 2, MAX_WAIT_MS);
      } finally {
        running = false;
      }
      if (!stopped) timer = window.setTimeout(() => void check(), wait);
    };
    const wake = () => {
      if (document.visibilityState === "visible") void check();
    };
    void check();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [workspaceId]);
}

/** Whether two loaded values show the same thing, so an unchanged refresh doesn't re-render the page. */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const text = (v: unknown) => JSON.stringify(v, (_, x: unknown) => (typeof x === "bigint" ? `${x}n` : x));
  try {
    return text(a) === text(b);
  } catch {
    return false;
  }
}
