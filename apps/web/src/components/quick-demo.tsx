import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { saveIntent } from "../lib/identity";
import { QUICK_STEPS, clearQuickState, loadQuickState, runQuickDemo, type QuickEvent } from "../lib/quick-demo";
import { useSession } from "../lib/session";
import { StepRun, explainStepError, freshSteps, secs, useTicker, type RunStep } from "./step-run";
import { Button, Notice } from "./ui";

const linkCls = "font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink";

/**
 * "Set up a test company for me" on /demo: one click runs the real flows (lib/quick-demo.ts) and
 * ends with the visitor signed in as the owner of a funded test company with one private payment
 * made. Shown only while nobody is signed in (the /demo screen); it switches person at the very end.
 */
export function QuickDemo() {
  const { switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const saved = useRef(loadQuickState());
  const initial = saved.current;
  const [phase, setPhase] = useState<"idle" | "paused" | "running" | "done" | "failed">(initial?.finishedAt ? "done" : initial ? "paused" : "idle");
  const [steps, setSteps] = useState<RunStep[]>(() =>
    freshSteps(QUICK_STEPS).map((s) => (initial?.doneSteps.includes(s.id as never) ? { ...s, state: "done" as const } : s)),
  );
  const [error, setError] = useState<{ label: string; message: string } | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [endedAt, setEndedAt] = useState<number | null>(null);
  const [result, setResult] = useState<{ ownerPk: string; wsId: string } | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const running = useRef(false);
  const now = useTicker(phase === "running");
  const companyName = loadQuickState()?.companyName;

  useEffect(() => {
    if (initial?.finishedAt && initial.ownerPk && initial.wsId) setResult({ ownerPk: initial.ownerPk, wsId: initial.wsId });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const patch = (id: string, f: (s: RunStep) => RunStep) => setSteps((all) => all.map((s) => (s.id === id ? f(s) : s)));
  const onEvent = (e: QuickEvent) => {
    if (e.kind === "start") patch(e.step, (s) => ({ ...s, state: "doing", startedAt: Date.now(), endedAt: undefined }));
    else if (e.kind === "tx") patch(e.step, (s) => (s.txs.some((t) => t.tx === e.tx) ? s : { ...s, txs: [...s.txs, { label: e.label, tx: e.tx }] }));
    else patch(e.step, (s) => (s.state === "done" && !s.startedAt ? s : { ...s, state: "done", endedAt: Date.now(), detail: e.detail ?? s.detail }));
  };

  const start = async () => {
    if (running.current) return;
    running.current = true;
    setError(null);
    setEndedAt(null);
    setStartedAt(Date.now());
    setPhase("running");
    try {
      setResult(await runQuickDemo(onEvent));
      setPhase("done");
    } catch (e) {
      console.error(e);
      const step = (e as { step?: string }).step;
      const cause = (e as { reason?: unknown }).reason ?? e;
      if (step) patch(step, (s) => ({ ...s, state: "error", endedAt: Date.now() }));
      setError({ label: QUICK_STEPS.find((s) => s.id === step)?.label ?? "Setup", message: explainStepError(cause) });
      setPhase("failed");
    } finally {
      setEndedAt(Date.now());
      running.current = false;
    }
  };

  const startOver = () => {
    clearQuickState();
    saved.current = null;
    setSteps(freshSteps(QUICK_STEPS));
    setError(null);
    setResult(null);
    setStartedAt(null);
    setPhase("idle");
  };

  const open = async () => {
    if (!result) return;
    setOpening(true);
    setOpenError(null);
    try {
      saveIntent("company");
      // The guided demo walks through building a company by hand; this one is built already.
      localStorage.removeItem("ledgerline.guided");
      await switchIdentity(result.ownerPk);
      await openWorkspace(result.wsId);
      nav("/");
    } catch (e) {
      setOpenError(explainStepError(e));
      setOpening(false);
    }
  };

  const total = startedAt ? secs((endedAt ?? now) - startedAt) : null;
  const doneCount = steps.filter((s) => s.state === "done").length;
  return (
    <section className="surface mt-6 rounded-[14px] p-5" aria-labelledby="quick-demo-h">
      <h2 id="quick-demo-h" className="text-[15px] font-medium text-ink">Set up a test company for me</h2>
      <p className="mt-1 text-[13px] leading-snug text-ink-soft">
        One click, about 2 minutes. Builds a test company on Stellar testnet with three demo people (an owner, an employee and an auditor), adds test dollars,
        pays the employee once, privately, and sets an expense allowance. Then you're signed in as the owner. Every step is a real testnet transaction.
      </p>

      {phase === "idle" && (
        <Button variant="quiet" className="mt-4 w-full" onClick={() => void start()}>
          Set up a test company for me
        </Button>
      )}
      {phase === "paused" && (
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button variant="quiet" onClick={() => void start()}>Continue the setup</Button>
          <button type="button" className="min-h-10 text-sm text-ink-soft hover:text-ink" onClick={startOver}>Start over</button>
          <p className="w-full text-[13px] text-ink-soft">A setup started earlier in this browser stopped after {doneCount} of {steps.length} steps. Continuing keeps what's done.</p>
        </div>
      )}

      {(phase === "running" || phase === "failed" || (phase === "done" && startedAt)) && (
        <div className="mt-4 border-t border-rule pt-4" aria-live="polite">
          <p className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
            <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-rule px-2.5 text-xs text-ink-soft">
              <span className="size-1.5 rounded-full bg-ok" aria-hidden />
              Test company · Stellar testnet
            </span>
            <span className="text-ink-soft tabular-nums">
              {phase === "running"
                ? `Step ${Math.min(doneCount + 1, steps.length)} of ${steps.length}, ${total}. Keep this tab open: proofs are made here.`
                : phase === "done"
                  ? `Done in ${total}.`
                  : `Stopped after ${total}.`}
            </span>
          </p>
          <StepRun steps={steps} now={now} label="Test company setup steps" />
        </div>
      )}

      {phase === "failed" && error && (
        <div className="mt-4 space-y-3">
          <Notice tone="error">
            “{error.label}” didn't finish: {error.message} Finished steps are kept, so Retry picks up at this step. Stellar testnet is sometimes slow; waiting a
            minute often helps.
          </Notice>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Button variant="quiet" onClick={() => void start()}>Retry</Button>
            <button type="button" className="min-h-10 text-sm text-ink-soft hover:text-ink" onClick={startOver}>Start over</button>
          </div>
        </div>
      )}

      {phase === "done" && result && (
        <div className="mt-4 space-y-3">
          <Notice tone="ok">{companyName ?? "Your test company"} is ready: 1,000 test dollars went into the treasury, Ana's first pay of 250 was sent privately, and 100 is set aside so approved expenses pay themselves.</Notice>
          <p className="text-[13px] leading-snug text-ink-soft">
            You'll be Olivia, the owner. Switch to Ana or Avery any time with <span className="font-medium text-ink">Acting as</span> in the sidebar to see the same
            payment as the employee and the auditor. <Link to="/docs" className={linkCls}>How it works</Link> explains what you see, in plain or technical words; to
            build a company step by step instead, create a person below with the guided demo on.
          </p>
          <Button variant="quiet" className="w-full" busy={opening} onClick={() => void open()}>
            Open {companyName ?? "the test company"} as Olivia
          </Button>
          {openError && <Notice tone="error">{openError} Try again, or pick Olivia under Continue as.</Notice>}
          <button type="button" className="min-h-10 text-sm text-ink-soft hover:text-ink" onClick={startOver}>Set up another test company</button>
        </div>
      )}
    </section>
  );
}
