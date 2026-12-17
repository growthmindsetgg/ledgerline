import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";

/** The eight steps of docs/DEMO.md, condensed. Figures are the ones DEMO.md uses. */
const STEPS: { title: string; as: string; to: string; go: string; body: ReactNode; receipts?: boolean }[] = [
  {
    title: "Create the company",
    as: "Olivia, owner",
    to: "/setup",
    go: "Open wallet setup",
    body: (
      <>
        Create a demo account named <b>Olivia</b>, then create the workspace <b>Northwind Studio</b>. Your browser deploys the company token and allowlist
        and creates the auditor key. Then run <b>Set up wallet</b>: trustline, allowlist, and registration with a proof made in this tab.
      </>
    ),
  },
  {
    title: "Fund the treasury",
    as: "Olivia, owner",
    to: "/treasury",
    go: "Open Treasury",
    body: (
      <>
        Choose <b>Add funds</b>: request <b>5,000</b> tUSDC from the faucet (public), then wrap <b>4,500</b>. Grant the <b>expense operator</b> an allowance of <b>400</b>{" "}
        for 30 days; your balance drops by 400 because the token escrows it.
      </>
    ),
  },
  {
    title: "Invite people",
    as: "Olivia, owner",
    to: "/people",
    go: "Open People",
    body: (
      <>
        Choose <b>Invite someone</b> and create an invite for <b>Ana Ruiz</b> (employee), then <b>Invite another</b> for <b>Priya</b> (auditor). Open Ana's
        link, choose <b>Join as someone new instead</b>, accept, and run <b>Set up wallet</b>.
      </>
    ),
  },
  {
    title: "Claims that pay themselves, and claims that don't",
    as: "Ana, employee",
    to: "/expenses",
    go: "Open Expenses",
    receipts: true,
    body: (
      <>
        Copy the coffee receipt below first. Then choose <b>New claim</b>, <b>Paste receipt text instead</b>, paste it, choose <b>Read receipt</b> and{" "}
        <b>Submit claim</b>: the expense operator pays it from its allowance. Copy the hotel folio and do the same, change any field and submit: it goes to review. A claim of 5,000 in equipment is rejected outright.
      </>
    ),
  },
  {
    title: "Review, and watch the on-chain cap hold",
    as: "Olivia, owner",
    to: "/expenses",
    go: "Open Expenses",
    body: (
      <>
        Switch to Olivia with <b>Acting as</b>. Under <b>Needs review</b>, open the hotel claim and choose <b>Approve and pay</b>: the operator
        has only 381.60 left, so it is refused before anything is sent. Then choose <b>Pay from treasury now</b>.
      </>
    ),
  },
  {
    title: "Payroll, two ways",
    as: "Olivia, owner",
    to: "/payroll",
    go: "Open Payroll",
    body: (
      <>
        On People, choose <b>Set pay</b> on Ana's row: 1,200 a month. On Payroll, choose <b>Prepare pay run</b> for <b>December 2026</b>. <b>Pay with payroll operator</b> is refused with no
        allowance; choose <b>Pay 1 now from treasury</b>. Then grant the payroll operator 1,500 on Treasury, prepare <b>January 2027</b> and pay it
        with the operator.
      </>
    ),
  },
  {
    title: "Check the books against the chain",
    as: "Priya, auditor",
    to: "/audit",
    go: "Open Audit",
    body: (
      <>
        Open Priya's auditor link from People and join as someone new. On Audit, choose <b>Decrypt with auditor key</b>: each payment is decrypted
        here and matched to its payroll or expense record. The line under the title shows whether the log's hash chain is intact.
      </>
    ),
  },
  {
    title: "Cash out, and offboarding",
    as: "Ana, then Olivia",
    to: "/wallet",
    go: "Open My wallet",
    body: (
      <>
        As Ana, open <b>My wallet</b>, choose <b>Withdraw</b> and unwrap 100; the unwrapped amount becomes public. As Olivia, on People, <b>Offboard</b> Ana, then{" "}
        <b>Close account</b> to remove her from the allowlist on chain. After that the token refuses any payment involving her account.
      </>
    ),
  },
];

const RECEIPTS = [
  { label: "coffee receipt", text: "Blue Bottle Coffee\nDate: 2026-12-15\n2x Latte 11.00\nTOTAL $18.40" },
  {
    label: "hotel folio",
    text: "Hilton Garden Inn Austin Downtown\nArrival 2026-12-09  Departure 2026-12-11\nRoom 2 nights @ 179.00\nDate: 2026-12-11\nTOTAL DUE $400.96",
  },
];

const KEY = "ledgerline.demoStep";
const clamp = (n: number) => Math.min(STEPS.length - 1, Math.max(0, Number.isFinite(n) ? Math.trunc(n) : 0));
function readStep(): number {
  try {
    return clamp(Number(localStorage.getItem(KEY) ?? 0));
  } catch {
    return 0;
  }
}

const btn =
  "inline-flex min-h-[44px] items-center justify-center rounded-xl px-4 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45";
const primary = `${btn} bg-intaglio text-paper hover:bg-intaglio-deep`;
const secondary = `${btn} border border-edge text-ink hover:border-ink-soft hover:bg-lift disabled:hover:border-edge disabled:hover:bg-transparent`;

/**
 * The guided demo: docs/DEMO.md as a drawer docked bottom-right (a bottom
 * sheet on small screens). Non-modal, so the app stays usable beside it; Tab
 * stays inside while focus is in it, and Escape closes it.
 */
export function DemoGuide({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState(readStep);
  // On a phone the open guide would cover the page, so it starts as the small pill there.
  const [collapsed, setCollapsed] = useState(() => window.matchMedia("(max-width: 640px)").matches);
  const [copied, setCopied] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const expandBtn = useRef<HTMLButtonElement>(null);
  const collapseBtn = useRef<HTMLButtonElement>(null);
  const s = STEPS[step]!;

  useEffect(() => {
    try {
      localStorage.setItem(KEY, String(step));
    } catch {
      /* storage unavailable: the step lives only in memory */
    }
  }, [step]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  const close = () => {
    const back = returnTo.current;
    onClose();
    if (back && document.contains(back)) back.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "Tab" || !root.current) return;
    const items = Array.from(
      root.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'),
    ).filter((el) => el.offsetParent !== null);
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  // Remember where focus came from, so Escape and Close can hand it back.
  const onFocusCapture = (e: FocusEvent<HTMLDivElement>) => {
    const from = e.relatedTarget as HTMLElement | null;
    if (from && root.current && !root.current.contains(from)) returnTo.current = from;
  };

  const copy = async (label: string, text: string, pre: HTMLElement | null) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
    } catch {
      // Clipboard blocked (embedded browser, no permission): select the text so Ctrl+C or Cmd+C copies it.
      if (pre) {
        const range = document.createRange();
        range.selectNodeContents(pre);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      setCopied(`${label}:select`);
    }
  };

  if (collapsed) {
    return (
      <div className="fixed right-4 bottom-4 z-50">
        <button
          ref={expandBtn}
          type="button"
          onClick={() => {
            setCollapsed(false);
            requestAnimationFrame(() => collapseBtn.current?.focus());
          }}
          className="inline-flex min-h-[44px] items-center gap-2.5 rounded-full border border-intaglio/45 bg-sheet px-4 text-sm font-medium text-ink shadow-[0_18px_40px_-18px_rgb(0_0_0/0.9)] hover:bg-lift"
          aria-label={`Show the guided demo, step ${step + 1} of ${STEPS.length}`}
        >
          <span className="size-2 rounded-full bg-intaglio" aria-hidden />
          Guided demo · step {step + 1} of {STEPS.length}
        </button>
      </div>
    );
  }

  return (
    <div
      ref={root}
      role="dialog"
      aria-labelledby="demo-guide-title"
      aria-describedby="demo-guide-step"
      onKeyDown={onKeyDown}
      onFocusCapture={onFocusCapture}
      className="fixed inset-x-0 bottom-0 z-50 max-h-[75vh] overflow-y-auto rounded-t-2xl border border-b-0 border-rule bg-sheet text-[15px] shadow-[0_-18px_50px_-20px_rgb(0_0_0/0.9)] sm:inset-x-auto sm:right-4 sm:bottom-4 sm:w-[400px] sm:max-h-[min(640px,calc(100vh-2rem))] sm:rounded-2xl sm:border-b"
    >
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-rule bg-sheet px-5 pt-4 pb-3">
        <div className="min-w-0 flex-1">
          <h2 id="demo-guide-title" className="text-base font-semibold text-ink">Guided demo</h2>
          <p className="text-[13px] text-ink-soft">
            Step {step + 1} of {STEPS.length} · about 10 minutes on testnet
          </p>
        </div>
        <button
          ref={collapseBtn}
          type="button"
          onClick={() => {
            setCollapsed(true);
            requestAnimationFrame(() => expandBtn.current?.focus());
          }}
          className="grid size-[44px] place-items-center rounded-xl text-ink-soft hover:bg-lift hover:text-ink"
          aria-label="Minimise the guided demo"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden focusable="false">
            <path d="M3 8h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
        <button
          type="button"
          onClick={close}
          className="grid size-[44px] place-items-center rounded-xl text-ink-soft hover:bg-lift hover:text-ink"
          aria-label="Close the guided demo"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden focusable="false">
            <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      <div className="px-5 pt-4 pb-5">
        <div
          className="flex gap-1"
          role="progressbar"
          aria-label="Demo progress"
          aria-valuemin={1}
          aria-valuemax={STEPS.length}
          aria-valuenow={step + 1}
          aria-valuetext={`Step ${step + 1} of ${STEPS.length}: ${s.title}`}
        >
          {STEPS.map((_, i) => (
            <span key={i} className={`h-1 flex-1 rounded-full ${i < step ? "bg-ok" : i === step ? "bg-intaglio" : "bg-lift"}`} />
          ))}
        </div>

        <div id="demo-guide-step" aria-live="polite">
          <p className="mt-4 text-[13px] text-ink-soft">You are {s.as}</p>
          <h3 className="mt-0.5 text-[1.05rem] leading-snug font-semibold text-ink">{s.title}</h3>
          <p className="mt-2 text-sm leading-relaxed text-ink-soft [&_b]:font-semibold [&_b]:text-ink">{s.body}</p>
        </div>

        {s.receipts && (
          <div className="mt-3 space-y-2">
            {RECEIPTS.map((r) => (
              <details key={r.label} className="rounded-xl border border-rule bg-paper/60">
                <summary className="flex min-h-[44px] cursor-pointer items-center px-3 text-sm text-ink">Show the {r.label}</summary>
                <pre className="m-0 overflow-x-auto px-3 pb-2 font-mono text-[13px] leading-relaxed text-ink-soft">{r.text}</pre>
                <div className="px-3 pb-3">
                  <button
                    type="button"
                    onClick={(ev) => void copy(r.label, r.text, ev.currentTarget.parentElement?.previousElementSibling as HTMLElement | null)}
                    className={secondary}
                  >
                    {copied === r.label ? "Copied" : copied === `${r.label}:select` ? "Selected: press Ctrl+C" : `Copy the ${r.label}`}
                  </button>
                </div>
              </details>
            ))}
            <p className="sr-only" aria-live="polite">{copied ? (copied.endsWith(":select") ? "Text selected. Press Control C to copy it." : `Copied the ${copied}`) : ""}</p>
          </div>
        )}

        <Link to={s.to} className="mt-3 inline-flex min-h-[44px] items-center text-sm font-medium text-intaglio underline decoration-intaglio/40 underline-offset-[3px] hover:decoration-intaglio">
          {s.go}
        </Link>

        <details className="mt-3 border-t border-rule pt-1">
          <summary className="flex min-h-[44px] cursor-pointer items-center text-sm text-ink-soft hover:text-ink">All {STEPS.length} steps</summary>
        <ol className="m-0 list-none space-y-0.5 p-0 pb-1 text-[13px]">
          {STEPS.map((x, i) => (
            <li key={x.title}>
              <button
                type="button"
                onClick={() => setStep(i)}
                aria-current={i === step ? "step" : undefined}
                className={`flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-2 text-left hover:bg-lift ${
                  i === step ? "font-semibold text-ink" : "text-ink-soft"
                }`}
              >
                <span
                  aria-hidden
                  className={`grid size-5 flex-none place-items-center rounded-full text-[0.7rem] ${
                    i < step ? "bg-ok text-paper" : i === step ? "border border-intaglio text-intaglio" : "border border-edge"
                  }`}
                >
                  {i < step ? "✓" : i + 1}
                </span>
                <span className="truncate">{x.title}</span>
              </button>
            </li>
          ))}
        </ol>
        </details>

        <div className="mt-4 flex gap-2">
          <button type="button" className={`${secondary} flex-1`} disabled={step === 0} onClick={() => setStep((n) => clamp(n - 1))}>
            Back
          </button>
          {step < STEPS.length - 1 ? (
            <button type="button" className={`${primary} flex-1`} onClick={() => setStep((n) => clamp(n + 1))}>
              Next step
            </button>
          ) : (
            <button type="button" className={`${primary} flex-1`} onClick={close}>
              Finish
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
