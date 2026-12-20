import { useRef, useState } from "react";
import { LAB_STEPS, type LabEvent } from "../lib/lab-steps";
import { StepRun, explainStepError, freshSteps, secs, useTicker, type RunStep } from "./step-run";
import { Button, Notice } from "./ui";

/**
 * "Watch it run": the full scenario on Stellar testnet with throwaway accounts, every proof made in
 * this tab, each transaction linked as it lands. Needs no sign-in. On /proof (public) and /admin.
 * The prover code loads only when the test starts.
 */
export function LiveTest({ cta = "Run a live test on Stellar testnet" }: { cta?: string }) {
  const [steps, setSteps] = useState<RunStep[]>(() => freshSteps(LAB_STEPS));
  const [phase, setPhase] = useState<"idle" | "running" | "done" | "failed">("idle");
  const [error, setError] = useState<{ step: string; message: string } | null>(null);
  const [result, setResult] = useState<string[]>([]);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [endedAt, setEndedAt] = useState<number | null>(null);
  const running = useRef(false);
  const now = useTicker(phase === "running");

  const patch = (id: string, f: (s: RunStep) => RunStep) => setSteps((all) => all.map((s) => (s.id === id ? f(s) : s)));
  const onEvent = (e: LabEvent) => {
    if (e.kind === "start") patch(e.step, (s) => ({ ...s, state: "doing", startedAt: Date.now() }));
    else if (e.kind === "tx") patch(e.step, (s) => ({ ...s, txs: [...s.txs, { label: e.label, tx: e.tx }] }));
    else if (e.kind === "done") patch(e.step, (s) => ({ ...s, state: "done", endedAt: Date.now(), detail: e.detail }));
    else setResult(e.lines);
  };

  const start = async () => {
    if (running.current) return;
    running.current = true;
    setSteps(freshSteps(LAB_STEPS));
    setResult([]);
    setError(null);
    setEndedAt(null);
    setStartedAt(Date.now());
    setPhase("running");
    try {
      const { runLab } = await import("../lib/lab");
      await runLab(onEvent);
      setPhase("done");
    } catch (e) {
      const step = (e as { step?: string }).step ?? "accounts";
      const cause = (e as { reason?: unknown }).reason ?? e;
      console.error(e);
      patch(step, (s) => ({ ...s, state: "error", endedAt: Date.now() }));
      setError({ step: LAB_STEPS.find((s) => s.id === step)?.label ?? step, message: explainStepError(cause) });
      setPhase("failed");
    } finally {
      setEndedAt(Date.now());
      running.current = false;
    }
  };

  const total = startedAt ? secs((endedAt ?? now) - startedAt) : null;
  return (
    <div className="surface rounded-[14px] p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="max-w-[60ch] text-sm text-ink-soft">
          Makes a throwaway test company with two fresh accounts, then registers them, adds test dollars, pays one person privately, cashes some out and reads it all
          back as the auditor. About two minutes. No sign-in, nothing to install, and nothing touches your own accounts.
        </p>
        <Button onClick={() => void start()} busy={phase === "running"} variant={phase === "idle" ? "primary" : "quiet"}>
          {phase === "running" ? "Running…" : phase === "idle" ? cta : "Run it again"}
        </Button>
      </div>
      {phase !== "idle" && (
        <div className="mt-5 border-t border-rule pt-5" aria-live="polite">
          <p className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-rule px-2.5 text-xs text-ink-soft">
              <span className="size-1.5 rounded-full bg-ok" aria-hidden />
              Stellar testnet
            </span>
            <span className="text-ink-soft tabular-nums">
              {phase === "running" ? `Running for ${total}. Keep this tab open: the proofs are made here.` : phase === "done" ? `Finished in ${total}.` : `Stopped after ${total}.`}
            </span>
          </p>
          <StepRun steps={steps} now={now} label="Live test steps" />
          {error && (
            <div className="mt-5">
              <Notice tone="error">
                “{error.step}” failed: {error.message} Run it again: it starts over with new throwaway accounts, so there is nothing to clean up. If it keeps failing,
                Stellar testnet may be busy; wait a minute and retry.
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
                Open the private payment's link above: the explorer shows who paid whom, but the amount is ciphertext. Only Ana, the owner and the auditor key can read it.
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
