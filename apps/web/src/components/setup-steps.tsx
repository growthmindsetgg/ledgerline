/**
 * On-chain setup shown as a few plain phases. Each phase runs several steps; the one running now is
 * named under its phase, and the full list with transaction links is folded under "Details".
 */
import { useState } from "react";
import { Check, ChevronRight, Wallet } from "lucide-react";
import { TxLink } from "./ui";

export type StepDef = {
  label: string;
  /** The technical name, shown only in the details. */
  tech?: string;
  /** Said instead of the label while the step runs. */
  now?: string;
  /** A connected wallet asks for an approval during this step. */
  asks?: boolean;
};
export type Step = StepDef & { state: "todo" | "doing" | "done" | "error"; tx?: string | null; detail?: string };
export type Phase = { label: string; steps: StepDef[] };

export const stepsOf = (phases: Phase[]): StepDef[] => phases.flatMap((p) => p.steps);

/** Which phase (0-based) holds step `i` of the whole list; -1 for no step. */
export function phaseOf(phases: Phase[], i: number): number {
  let end = 0;
  return i < 0 ? -1 : phases.findIndex((p) => i < (end += p.steps.length));
}

export const todo = (defs: StepDef[]): Step[] => defs.map((d) => ({ ...d, state: "todo" as const }));

/** Run step `i` (counted across the whole list) and show its state, through whatever keeps the list. */
export const stepRunner =
  (update: (fn: (s: Step[]) => Step[]) => void) =>
  async <T,>(i: number, fn: () => Promise<T>, txOf?: (r: T) => string | null | undefined, detail?: (r: T) => string): Promise<T> => {
    update((s) => s.map((x, j) => (j === i ? { ...x, state: "doing" } : x)));
    try {
      const r = await fn();
      update((s) => s.map((x, j) => (j === i ? { ...x, state: "done", tx: txOf?.(r) ?? null, detail: detail?.(r) } : x)));
      return r;
    } catch (e) {
      update((s) => s.map((x, j) => (j === i ? { ...x, state: "error" } : x)));
      throw e;
    }
  };

export function useSteps(defs: StepDef[], first: Step[] = []) {
  const [steps, setSteps] = useState<Step[]>(() => [...first, ...todo(defs)]);
  return { steps, step: stepRunner(setSteps) };
}

const WORD = { todo: "", doing: " (in progress)", done: " (done)", error: " (failed)" } as const;

/** `gone`: what to do when the wallet's request can't be found any more. It depends on what the page around this can pick up again. */
export function SetupSteps({ phases, steps, walletAsks, gone }: { phases: Phase[]; steps: Step[]; walletAsks: boolean; gone: string }) {
  let from = 0;
  const rows = phases.map((p) => {
    const mine = steps.slice(from, (from += p.steps.length));
    const failed = mine.find((s) => s.state === "error");
    const state: Step["state"] = failed ? "error" : mine.every((s) => s.state === "done") ? "done" : mine.some((s) => s.state !== "todo") ? "doing" : "todo";
    return { label: p.label, state, failed, current: mine.find((s) => s.state === "doing") };
  });
  return (
    <div className="surface mt-6 rounded-[14px] p-5">
      <ol className="relative m-0 list-none space-y-4 p-0 before:absolute before:top-3 before:bottom-3 before:left-[11px] before:w-px before:bg-rule">
        {rows.map((r, i) => (
          <li key={r.label} className="relative flex items-start gap-3.5 text-sm">
            <span
              aria-hidden
              className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums ${
                r.state === "done"
                  ? "bg-ok text-paper"
                  : r.state === "doing"
                    ? "bg-veil-2 text-ink ring-4 ring-veil"
                    : r.state === "error"
                      ? "bg-alert text-paper"
                      : "border border-edge bg-card text-ink-soft"
              }`}
            >
              {r.state === "done" ? (
                <Check className="size-3.5" strokeWidth={2.5} />
              ) : r.state === "doing" ? (
                <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
              ) : (
                i + 1
              )}
            </span>
            <div className="min-w-0 pt-0.5">
              <p className={r.state === "todo" ? "text-ink-soft" : "font-medium text-ink"}>
                {r.label}
                <span className="sr-only">{WORD[r.state]}</span>
              </p>
              {r.failed && <p className="mt-0.5 text-[13px] text-alert">Stopped at: {r.failed.label}</p>}
              {r.current && (
                <div role="status" className="mt-0.5 text-[13px] leading-snug text-ink-soft">
                  {r.current.now ?? `${r.current.label}…`}
                  {walletAsks && r.current.asks && (
                    <>
                      <span className="mt-1.5 flex items-center gap-1.5 font-medium text-ink">
                        <Wallet className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden />
                        Approve in your wallet when it asks.
                      </span>
                      <span className="mt-1 block">
                        Can't see the request? Its window may be behind this one, or open your wallet from the browser toolbar. {gone}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
      <details className="group mt-3 border-t border-rule pt-1.5">
        <summary className="inline-flex min-h-10 cursor-pointer list-none items-center gap-1.5 rounded-lg pr-2 text-[13px] text-ink-soft hover:text-ink [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-3.5 transition-transform duration-[120ms] group-open:rotate-90" aria-hidden />
          Details
        </summary>
        <ul className="m-0 mt-1 list-none space-y-2.5 p-0 pb-1 text-[13px]">
          {steps.map((s, i) => (
            <li key={i} className="flex items-baseline justify-between gap-4">
              <span className="min-w-0">
                <span className={s.state === "todo" ? "text-ink-soft" : s.state === "error" ? "text-alert" : "text-ink"}>{s.label}</span>
                {s.detail && <span className="text-ink-soft"> · {s.detail}</span>}
                {s.tech && <span className="block text-xs text-ink-faint">{s.tech}</span>}
              </span>
              <span className="shrink-0 text-xs text-ink-faint">{s.tx ? <TxLink hash={s.tx} /> : { todo: "", doing: "Working…", done: "Done", error: "Failed" }[s.state]}</span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
