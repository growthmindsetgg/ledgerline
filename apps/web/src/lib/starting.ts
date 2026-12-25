/** Small decisions of the first screens and the quick demo (quick-demo.ts), kept apart so they can be tested without a browser. */
import { ApiError } from "./api";
import { createIdentity, endSession, listIdentities } from "./identity";

/**
 * The demo person to sign in, by address. `made` is the one an earlier try on this page made: pressing again after a
 * failed sign-in is still that person, under the name typed now, so no second one is saved.
 */
export function demoPerson(made: string | null, name: string): string {
  const all = listIdentities();
  const before = all.find((i) => i.publicKey === made);
  if (!before) return createIdentity(name).publicKey;
  if (before.name !== name) {
    localStorage.setItem("ledgerline:identities", JSON.stringify(all.map((i) => (i === before ? { ...i, name } : i)))); // KEY in identity.ts
    endSession(before.publicKey); // the server takes the name at sign-in
  }
  return before.publicKey;
}

/** The server's answer, or an error in plain words. A busy host sends its own web page instead of JSON. */
export function readAnswer<T>(res: { ok: boolean; status: number; statusText: string }, text: string): T {
  let data = null;
  let readable = true;
  try {
    if (text) data = JSON.parse(text);
  } catch {
    readable = false;
  }
  if (!res.ok) {
    const plain = res.status >= 500 ? "The Ledgerline server didn't answer. Wait a moment and try again." : `${res.status} ${res.statusText}`.trim();
    throw new ApiError(data?.error ?? plain, res.status);
  }
  if (!readable) throw new ApiError("The server sent an answer the app couldn't read. Wait a moment and try again.", res.status);
  return data as T;
}

export type PayRun = { id: string; kind?: string | null; items: { id: string; recipient_address: string; amount: string }[] };

/** This person's payslip in the first normal pay run that has one: the run to pay, not one to make again. */
export function payslipFor(runs: PayRun[], address: string): { runId: string; itemId: string; amount: string } | null {
  for (const run of runs) {
    const item = run.kind === "bonus" ? undefined : run.items.find((i) => i.recipient_address === address);
    if (item) return { runId: run.id, itemId: item.id, amount: item.amount };
  }
  return null;
}
