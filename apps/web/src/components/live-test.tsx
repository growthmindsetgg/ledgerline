import { useSyncExternalStore } from "react";
import { kept } from "../lib/kept";
import { LAB_STEPS, type LabEvent } from "../lib/lab-steps";
import { StepRun, explainStepError, freshSteps, secs, useTicker, type RunStep } from "./step-run";
import { Button, Notice } from "./ui";

type Run = {
  phase: "idle" | "running" | "done" | "failed";
  steps: RunStep[];
  error: { step: string; message: string } | null;
  result: string[];
  startedAt: number | null;
  endedAt: number | null;
};
/** The run goes on when its page is left, so it is kept here: coming back shows it, and can't start a second one beside it. */
const live = kept<Run>({ phase: "idle", steps: freshSteps(LAB_STEPS), error: null, result: [], startedAt: null, endedAt: null });

const patch = (id: string, f: (s: RunStep) => RunStep) => live.set((r) => ({ ...r, steps: r.steps.map((s) => (s.id === id ? f(s) : s)) }));
const onEvent = (e: LabEvent) => {
  if (e.kind === "start") patch(e.step, (s) => ({ ...s, state: "doing", startedAt: Date.now() }));
  else if (e.kind === "tx") patch(e.step, (s) => ({ ...s, txs: [...s.txs, { label: e.label, tx: e.tx }] }));
  else if (e.kind === "done") patch(e.step, (s) => ({ ...s, state: "done", endedAt: Date.now(), detail: e.detail }));
  else live.set((r) => ({ ...r, result: e.lines }));
};

async function start() {
  if (live.get().phase === "running") return;
  live.set(() => ({ phase: "running", steps: freshSteps(LAB_STEPS), error: null, result: [], startedAt: Date.now(), endedAt: null }));
  try {
    const { runLab } = await import("../lib/lab");
    await runLab(onEvent);
    live.set((r) => ({ ...r, phase: "done", endedAt: Date.now() }));
  } catch (e) {
    const step = (e as { step?: string }).step ?? "accounts";
    const cause = (e as { reason?: unknown }).reason ?? e;
    console.error(e);
    patch(step, (s) => ({ ...s, state: "error", endedAt: Date.now() }));
    const error = { step: LAB_STEPS.find((s) => s.id === step)?.label ?? step, message: explainStepError(cause) };
    live.set((r) => ({ ...r, phase: "failed", error, endedAt: Date.now() }));
  }
}

/**
 * "Watch it run": the full scenario on Stellar testnet with throwaway accounts, every proof made in
 * this tab, each transaction linked as it lands. Needs no sign-in. On /proof (public) and /admin.
 * The prover code loads only when the test starts.
 */
export function LiveTest({ cta = "Run a live test on Stellar testnet" }: { cta?: string }) {
  const { phase, steps, error, result, startedAt, endedAt } = useSyncExternalStore(live.watch, live.get, live.get);
  const now = useTicker(phase === "running");
  const total = startedAt ? secs((endedAt ?? now) - startedAt) : null;
  return (
    <div className="surface rounded-[14px] p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="max-w-[60ch] text-sm text-ink-soft">
          Pays one person privately, cashes some of it out, then reads it back as the auditor. Uses throwaway test accounts, never yours. Takes about 2 minutes.
        </p>
        <Button onClick={() => void start()} busy={phase === "running"} variant={phase === "idle" ? "primary" : "quiet"}>
          {phase === "running" ? "Running…" : phase === "idle" ? cta : "Run it again"}
        </Button>
      </div>
      {phase !== "idle" && (
        <div className="mt-5 border-t border-rule pt-5" aria-live="polite">
          <p className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="text-ink-soft tabular-nums">
              {phase === "running" ? `Running for ${total}. Keep this tab open.` : phase === "done" ? `Finished in ${total}.` : `Stopped after ${total}.`}
            </span>
          </p>
          <StepRun steps={steps} now={now} label="Live test steps" />
          {error && (
            <div className="mt-5">
              <Notice tone="error">
                “{error.step}” failed: {error.message} Run it again. If it keeps failing, the test network may be busy: wait a minute first.
              </Notice>
            </div>
          )}
          {result.length > 0 && (
            <div className="mt-5 rounded-[12px] border border-rule bg-card px-4 py-3.5">
              <p className="text-sm font-medium text-ink">What the auditor read back</p>
              <ul className="mt-2 space-y-1 font-mono text-[12.5px] text-ink-soft">
                {result.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
              <p className="mt-3 text-[13px] text-ink-soft">
                Open the private payment's link above: anyone can see who paid whom, but not how much. Only Ana, the owner and the auditor can read the amount.
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
