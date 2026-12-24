import { useEffect, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import { TxLink, humanError, sentence } from "./ui";

/**
 * A live list of on-chain steps: what each does in plain words, how long it took, and an
 * explorer link for every transaction as it lands. Shared by the public "Watch it run"
 * self-test (/proof, /admin) and "Set up a test company for me" (/demo). `quiet` (/demo) explains
 * only the step that is running or failed, and leaves the transactions to StepLinks.
 */
export type RunState = "todo" | "doing" | "done" | "error";
export interface RunStep {
  id: string;
  label: string;
  what: string;
  state: RunState;
  startedAt?: number;
  endedAt?: number;
  txs: { label: string; tx: string }[];
  detail?: string;
}

export const freshSteps = (defs: readonly { id: string; label: string; what: string }[]): RunStep[] => defs.map((d) => ({ ...d, state: "todo", txs: [] }));

/** Re-render once a second while something is running, for the elapsed times. */
export function useTicker(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

export const secs = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
};

export function StepRun({ steps, now, label, quiet = false }: { steps: RunStep[]; now: number; label: string; quiet?: boolean }) {
  return (
    <ol aria-label={label} className="relative space-y-4 before:absolute before:top-3 before:bottom-3 before:left-[11px] before:w-px before:bg-rule">
      {steps.map((s, i) => (
        <li key={s.id} className="relative flex gap-3.5 text-sm">
          <span
            className={`relative inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums ${
              s.state === "done"
                ? "bg-ok text-paper"
                : s.state === "doing"
                  ? "bg-veil-2 text-ink ring-4 ring-veil"
                  : s.state === "error"
                    ? "bg-alert text-paper"
                    : "border border-edge bg-card text-ink-soft"
            }`}
            aria-hidden
          >
            {s.state === "done" ? (
              <Check className="size-3.5" strokeWidth={2.5} />
            ) : s.state === "doing" ? (
              <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
            ) : (
              i + 1
            )}
          </span>
          <div className="min-w-0 flex-1 pt-0.5">
            <p className="flex flex-wrap items-baseline gap-x-2">
              <span className={`font-medium ${s.state === "todo" ? "text-ink-soft" : "text-ink"}`}>{s.label}</span>
              <span className="sr-only">{s.state === "done" ? "(done)" : s.state === "doing" ? "(in progress)" : s.state === "error" ? "(failed)" : ""}</span>
              {s.startedAt && (
                <span className={`text-xs tabular-nums ${s.state === "error" ? "text-alert" : "text-ink-faint"}`}>
                  {s.state === "doing" ? `working, ${secs(now - s.startedAt)}` : s.state === "error" ? "failed" : secs((s.endedAt ?? now) - s.startedAt)}
                </span>
              )}
              {s.detail && !quiet && <span className="text-xs text-ink-soft">{s.detail}</span>}
            </p>
            {(!quiet || s.state === "doing" || s.state === "error") && <p className="mt-0.5 text-[13px] leading-snug text-ink-soft">{s.what}</p>}
            {s.txs.length > 0 && !quiet && (
              <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[13px] text-ink-soft">
                {s.txs.map((t) => (
                  <span key={t.tx}>
                    {t.label} <TxLink hash={t.tx} />
                  </span>
                ))}
              </p>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Every transaction of a run, folded away: for people who want to check it on the explorer. */
export function StepLinks({ steps }: { steps: RunStep[] }) {
  const txs = steps.flatMap((s) => s.txs);
  if (txs.length === 0) return null;
  return (
    <details className="group text-[13px]">
      <summary className="inline-flex min-h-10 cursor-pointer list-none items-center gap-1.5 rounded-lg pr-2 text-ink-soft hover:text-ink [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 transition-transform duration-[120ms] group-open:rotate-90" aria-hidden />
        Details
      </summary>
      <ul className="m-0 list-none space-y-2 p-0 pt-1 pb-1">
        {txs.map((t) => (
          <li key={t.tx} className="flex items-baseline justify-between gap-4 text-ink-soft">
            <span className="min-w-0">{sentence(t.label)}</span>
            <span className="shrink-0"><TxLink hash={t.tx} label="View" /></span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** A step's error as a sentence that says what to do (humanError, plus a server that didn't answer). */
export function explainStepError(e: unknown): string {
  const m = humanError(e);
  if (/^5\d\d\b|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out/i.test(m))
    return "The Ledgerline server didn't answer. Check your connection, wait a moment and try again.";
  return /[.!?]$/.test(m) ? m : `${sentence(m)}.`;
}
