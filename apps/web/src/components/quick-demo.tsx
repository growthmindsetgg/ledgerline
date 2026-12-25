import { useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { saveIntent } from "../lib/identity";
import { QUICK_STEPS, clearQuickState, loadQuickState, runQuickDemo, type QuickEvent } from "../lib/quick-demo";
import { kept } from "../lib/kept";
import { useSession } from "../lib/session";
import { StepLinks, StepRun, explainStepError, freshSteps, secs, useTicker, type RunStep } from "./step-run";
import { Button, Notice } from "./ui";

type Run = {
  phase: "idle" | "paused" | "running" | "done" | "failed";
  steps: RunStep[];
  error: { label: string; message: string } | null;
  startedAt: number | null;
  endedAt: number | null;
  result: { ownerPk: string; wsId: string } | null;
};
/** What this browser remembers of an earlier setup: finished, half way, or none. */
function remembered(): Run {
  const s = loadQuickState();
  return {
    phase: s?.finishedAt ? "done" : s ? "paused" : "idle",
    steps: freshSteps(QUICK_STEPS).map((x) => (s?.doneSteps.includes(x.id as never) ? { ...x, state: "done" as const } : x)),
    error: null,
    startedAt: null,
    endedAt: null,
    result: s?.finishedAt && s.ownerPk && s.wsId ? { ownerPk: s.ownerPk, wsId: s.wsId } : null,
  };
}
/** The run goes on when its page is left, so it is kept here: coming back shows it, and can't start a second one beside it. */
const demo = kept<Run | null>(null);
const change = (f: (r: Run) => Run) => demo.set((r) => f(r ?? remembered()));

const patch = (id: string, f: (s: RunStep) => RunStep) => change((r) => ({ ...r, steps: r.steps.map((s) => (s.id === id ? f(s) : s)) }));
const onEvent = (e: QuickEvent) => {
  if (e.kind === "start") patch(e.step, (s) => ({ ...s, state: "doing", startedAt: Date.now(), endedAt: undefined }));
  else if (e.kind === "tx") patch(e.step, (s) => (s.txs.some((t) => t.tx === e.tx) ? s : { ...s, txs: [...s.txs, { label: e.label, tx: e.tx }] }));
  else patch(e.step, (s) => (s.state === "done" && !s.startedAt ? s : { ...s, state: "done", endedAt: Date.now(), detail: e.detail ?? s.detail }));
};

async function start() {
  if (demo.get()?.phase === "running") return;
  change((r) => ({ ...r, phase: "running", error: null, startedAt: Date.now(), endedAt: null }));
  try {
    const result = await runQuickDemo(onEvent);
    change((r) => ({ ...r, phase: "done", result, endedAt: Date.now() }));
  } catch (e) {
    console.error(e);
    const step = (e as { step?: string }).step;
    const cause = (e as { reason?: unknown }).reason ?? e;
    if (step) patch(step, (s) => ({ ...s, state: "error", endedAt: Date.now() }));
    const error = { label: QUICK_STEPS.find((s) => s.id === step)?.label ?? "Setup", message: explainStepError(cause) };
    change((r) => ({ ...r, phase: "failed", error, endedAt: Date.now() }));
  }
}

const startOver = () => {
  clearQuickState();
  demo.set(remembered);
};

/**
 * "Set up a test company for me" on /demo: one click runs the real flows (lib/quick-demo.ts) and
 * ends with the visitor signed in as the owner of a funded test company with one private payment
 * made. Shown only while nobody is signed in (the /demo screen); it switches person at the very end.
 */
export function QuickDemo() {
  const { switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const [before] = useState(remembered);
  const { phase, steps, error, startedAt, endedAt, result } = useSyncExternalStore(demo.watch, demo.get, demo.get) ?? before;
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const now = useTicker(phase === "running");
  const companyName = loadQuickState()?.companyName;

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
      <h2 id="quick-demo-h" className="text-[15px] font-medium text-ink">The quick way</h2>
      {phase !== "done" && (
        <p className="mt-1 text-[13px] leading-snug text-ink-soft">
          Takes about 2 minutes. You get a company with an employee, an auditor and a first payment already made.
        </p>
      )}

      {phase === "idle" && (
        <Button className="mt-4 min-h-11 w-full" onClick={() => void start()}>
          Set up a test company for me
        </Button>
      )}
      {phase === "paused" && (
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button className="max-sm:min-h-11" onClick={() => void start()}>Continue the setup</Button>
          <button type="button" className="min-h-10 text-sm text-ink-soft hover:text-ink" onClick={startOver}>Start over</button>
          <p className="w-full text-[13px] text-ink-soft">Your last setup stopped after {doneCount} of {steps.length} steps. Continuing keeps what's done.</p>
        </div>
      )}

      {(phase === "running" || phase === "failed" || (phase === "done" && startedAt)) && (
        <div className="mt-4 border-t border-rule pt-4" aria-live="polite">
          {phase !== "done" && (
            <>
              <p className="mb-4 text-[13px] text-ink-soft tabular-nums">
                {phase === "running" ? `Step ${Math.min(doneCount + 1, steps.length)} of ${steps.length}. Keep this tab open.` : `Stopped after ${total}.`}
              </p>
              <StepRun quiet steps={steps} now={now} label="Test company setup steps" />
            </>
          )}
          <div className={phase === "done" ? "" : "mt-2"}><StepLinks steps={steps} /></div>
        </div>
      )}

      {phase === "failed" && error && (
        <div className="mt-4 space-y-3">
          <Notice tone="error">
            “{error.label}” didn't finish: {error.message} Finished steps are kept. The test network can be slow, so waiting a minute before Retry often helps.
          </Notice>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Button className="max-sm:min-h-11" onClick={() => void start()}>Retry</Button>
            <button type="button" className="min-h-10 text-sm text-ink-soft hover:text-ink" onClick={startOver}>Start over</button>
          </div>
        </div>
      )}

      {phase === "done" && result && (
        <div className="mt-4 space-y-3">
          <Notice tone="ok">{companyName ?? "Your test company"} is ready. Ana already got her first pay of 250 test dollars, privately.</Notice>
          <p className="text-[13px] leading-snug text-ink-soft">
            You'll be Olivia, the owner. Use <span className="font-medium text-ink">Acting as</span> to switch to Ana, the employee, or Avery, the auditor.
          </p>
          <Button className="min-h-11 w-full" busy={opening} onClick={() => void open()}>
            Open {companyName ?? "the test company"} as Olivia
          </Button>
          {openError && <Notice tone="error">{openError} Try again, or pick Olivia under Continue as.</Notice>}
          <button type="button" className="min-h-10 text-sm text-ink-soft hover:text-ink" onClick={startOver}>Set up another test company</button>
        </div>
      )}
    </section>
  );
}
