/**
 * Two-person signing in the browser (packages/core/src/co-sign.ts). The owner's page asks the company's co-signers for
 * a second signature and waits for it; nothing is sent to Stellar, and nothing changes, before it is there.
 */
import type { CoSignature } from "@ledgerline/core";
import type { api as Api } from "./api";

export interface Waiting {
  key: number;
  /** Who can sign, once the request is out. */
  people: string[];
  /** ISO time after which the request has run out. */
  until: string | null;
  cancel: () => void;
}
interface Ask { kind: "transaction" | "message"; payload: string; signature?: string }
interface Answer { status: "open" | "signed" | "declined" | "cancelled" | "expired"; address: string | null; signature: string | null }

let waiting: readonly Waiting[] = [];
let count = 0;
const watchers = new Set<() => void>();
const set = (next: readonly Waiting[]) => {
  waiting = next;
  for (const w of watchers) w();
};
/** What this page waits for, for `useSyncExternalStore`. */
export const waitingNow = () => waiting;
export const watchWaiting = (w: () => void) => {
  watchers.add(w);
  return () => void watchers.delete(w);
};

const NOT_SENT = "Nothing was sent and nothing changed.";
const EVERY = 2_000;

/** Ask the co-signers of `ws` and wait for the first signature. Throws, in words, when there won't be one. */
export async function askSecondPerson(ws: string, ask: Ask, call: typeof Api, every = EVERY): Promise<CoSignature> {
  const at = `/api/workspaces/${ws}/co-sign/requests`;
  const key = ++count;
  let cancelled = false;
  let wake = () => {};
  const cancel = () => {
    cancelled = true;
    wake();
  };
  set([...waiting, { key, people: [], until: null, cancel }]);
  try {
    const made = await call<{ id: string; expiresAt: string; people: string[] }>(at, { body: ask });
    set(waiting.map((w) => (w.key === key ? { ...w, people: made.people, until: made.expiresAt } : w)));
    const end = Date.parse(made.expiresAt);
    for (;;) {
      if (cancelled) {
        // The signature may have come in at the same moment: it is not used either way.
        await call(`${at}/${made.id}/stop`, { method: "POST" }).catch(() => {});
        throw new Error(`Cancelled. ${NOT_SENT}`);
      }
      // One lost answer is no reason to stop waiting.
      const r = await call<Answer>(`${at}/${made.id}`).catch(() => null);
      if (r?.status === "signed" && r.address && r.signature) return { address: r.address, signature: r.signature };
      if (r?.status === "declined") throw new Error(`The second person said no. ${NOT_SENT}`);
      if (r?.status === "cancelled") throw new Error(`Cancelled. ${NOT_SENT}`);
      if (r?.status === "expired" || Date.now() > end) throw new Error(`Nobody gave the second signature in time. ${NOT_SENT}`);
      await new Promise<void>((done) => {
        wake = done;
        setTimeout(done, every);
      });
    }
  } finally {
    set(waiting.filter((w) => w.key !== key));
  }
}

/** The company a request is about, from its address. */
export const companyIn = (path: string): string | null => /^\/api\/workspaces\/([^/?]+)/.exec(path)?.[1] ?? null;

/** The action and the website a confirmation names (apps/api/src/confirm.ts). */
export function confirmationParts(message: string): { action: string; website: string } {
  const line = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(message)?.[1] ?? "";
  return { action: line("action"), website: line("website") };
}

/**
 * Who an address in a request is. Setting money aside for automatic payments names one of the company's own two paying
 * accounts, which belong to no person, so without their names every such request would warn of a stranger.
 */
export const whoIs = (company: { payrollOperator: string; expenseOperator: string }, people: Record<string, string>) => (address: string) =>
  address === company.payrollOperator
    ? "Ledgerline, which pays payroll by itself,"
    : address === company.expenseOperator
      ? "Ledgerline, which pays expenses by itself,"
      : Object.hasOwn(people, address)
        ? people[address]!
        : null;
