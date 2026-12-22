import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Check } from "lucide-react";
import { listIdentities } from "../lib/identity";
import { useSession } from "../lib/session";
import { stepProgress, useGuideSignals, type MemberRow, type StepKey } from "./guide-progress";
import { humanError } from "./ui";

/** Who a step is done as. Matched to the people of the open company, not to fixed names. */
type Who = "owner" | "employee" | "auditor";
const ROLE_LABEL: Record<Who, string> = { owner: "owner", employee: "employee", auditor: "auditor" };
/** Names the demo actually created (from the company's members), when known. */
type Cast = Partial<Record<Who, string>> & { company?: string };
type LinkCtx = { hasCompany: boolean; registered: boolean; here: boolean; found: boolean };

/** A name in bold when the demo has one, otherwise generic words. */
const nm = (n: string | undefined, fallback: string) => (n ? <b>{n}</b> : fallback);
const poss = (n: string | undefined, fallback: string) => (n ? <><b>{n}</b>'s</> : fallback);

/**
 * The steps of docs/DEMO.md, one or two actions each. Figures are the ones DEMO.md uses.
 * Joining the team is four steps because the order matters: the employee accepts, the
 * owner approves that exact wallet, and only then can the employee's wallet be set up.
 */
const STEPS: {
  key: StepKey;
  title: string;
  who: Who;
  /** A second person the step switches to part-way, and where they start. */
  then?: { who: Who; to: string };
  link: (c: LinkCtx) => { to: string; go: string };
  body: (c: Cast) => ReactNode;
  receipts?: boolean;
}[] = [
  {
    key: "company",
    title: "Create the company",
    who: "owner",
    link: (c) => (!c.hasCompany ? { to: "/", go: "Open company setup" } : !c.registered ? { to: "/setup", go: "Open wallet setup" } : { to: "/", go: "Open Overview" }),
    body: (c) => (
      <>
        {c.company ? (
          <>{nm(c.company, "")} is created.</>
        ) : (
          <>
            Name your company (for example <b>Northwind Studio</b>) and choose <b>Create company</b>.
          </>
        )}{" "}
        Your wallet is then set up in the same run, with no extra click: keep this tab open while the proof is made.
      </>
    ),
  },
  {
    key: "fund",
    title: "Fund the treasury",
    who: "owner",
    link: () => ({ to: "/treasury", go: "Open Treasury" }),
    body: () => (
      <>
        Choose <b>Add funds</b>: request <b>5,000</b> tUSDC from the faucet (skip this if you took them after setup), then move <b>4,500</b> into your private balance. Under{" "}
        <b>Operator allowances</b>, grant the <b>expense operator</b> <b>400</b> for 30 days; your private balance drops by 400 because the token sets it aside.
      </>
    ),
  },
  {
    key: "invite",
    title: "Invite an employee and an auditor",
    who: "owner",
    link: () => ({ to: "/people", go: "Open Team" }),
    body: () => (
      <>
        On Team, choose <b>Add team member</b> and create an invite for an employee (for example <b>Ana Ruiz</b>). Then choose <b>Add another</b> and create
        one for an auditor (for example <b>Priya</b>).
      </>
    ),
  },
  {
    key: "accept",
    title: "Join as the employee",
    who: "owner",
    link: () => ({ to: "/people", go: "Open Team" }),
    body: () => (
      <>
        Under <b>Pending invites</b> on Team, open the employee's link. You're already in the company, so it asks for the new person's name: enter it and choose{" "}
        <b>Accept invite</b>. You're now acting as them, and their wallet waits for the owner's approval.
      </>
    ),
  },
  {
    key: "approve",
    title: "Approve the employee's wallet",
    who: "owner",
    link: () => ({ to: "/people", go: "Open Team" }),
    body: (c) => (
      <>
        As the owner, on Team, choose <b>Approve wallet</b> on {poss(c.employee, "the employee's")} row, check the address and confirm with <b>Approve wallet</b>.
        Only an approved address can be paid. Leave the pay empty; a later step sets it.
      </>
    ),
  },
  {
    key: "employeeWallet",
    title: "Set up the employee's wallet",
    who: "employee",
    link: () => ({ to: "/setup", go: "Open wallet setup" }),
    body: (c) => (
      <>
        As {nm(c.employee, "the employee")}, setup starts by itself (with a connected wallet, choose <b>Set up wallet</b>). Keep this tab open while the proof
        is made, then choose <b>Skip to Overview</b>.
      </>
    ),
  },
  {
    key: "claims",
    title: "Claims that pay themselves, and claims that don't",
    who: "employee",
    link: (c) => (c.here && !c.registered ? { to: "/setup", go: "Open wallet setup" } : { to: "/", go: "Open your Overview" }),
    receipts: true,
    body: (c) => (
      <>
        As {nm(c.employee, "the employee")}, copy the coffee receipt below. On the Overview, choose <b>Upload invoice</b> (or <b>New claim</b> on Expenses),{" "}
        <b>Paste receipt text instead</b>, paste it, choose <b>Read receipt</b> and <b>Submit claim</b>: the expense operator pays it from its allowance. Copy the
        hotel folio and do the same: it goes to review, because lodging needs a receipt file. A claim of 5,000 in equipment is rejected outright.
      </>
    ),
  },
  {
    key: "review",
    title: "Review, and watch the on-chain cap hold",
    who: "owner",
    link: () => ({ to: "/expenses", go: "Open Expenses" }),
    body: (c) => (
      <>
        Under <b>Needs review</b>, open {poss(c.employee, "the employee's")} hotel claim and choose <b>Approve and pay</b>: with the 400 allowance from step{" "}
        {stepNo("fund")} the operator has only 381.60 left, so it is refused before anything is sent. Then choose <b>Pay from treasury now</b>.
      </>
    ),
  },
  {
    key: "payroll",
    title: "Payroll, two ways",
    who: "owner",
    link: () => ({ to: "/people", go: "Open Team" }),
    body: (c) => (
      <>
        On Team, choose <b>Set pay</b> on {poss(c.employee, "the employee's")} row: 1,200 a month. On Payroll, choose <b>Prepare pay run</b> for{" "}
        <b>December 2026</b>. The payroll operator has no allowance yet, so its review shows it can't cover the run: cancel, choose <b>Pay 1 now from
        treasury</b>, check the review and confirm with <b>Pay 1,200.00 tUSDC</b>. Then grant the payroll operator 1,500 on Treasury, prepare{" "}
        <b>January 2027</b> and pay it with <b>Pay with payroll operator</b>.
      </>
    ),
  },
  {
    key: "audit",
    title: "Check the books against the chain",
    who: "auditor",
    link: (c) => (c.here || c.found ? { to: "/audit", go: "Open Audit" } : { to: "/people", go: "Open Team" }),
    body: (c) => (
      <>
        {c.auditor ? (
          <>As {nm(c.auditor, "")}, on</>
        ) : (
          <>Open the auditor's invite link from Team (under <b>Pending invites</b>) and join as a new person. On</>
        )}{" "}
        Audit, choose <b>Decrypt with auditor key</b>: each payment is decrypted here and matched to its payroll or expense record. The line under the title shows
        whether the log's hash chain is intact.
      </>
    ),
  },
  {
    key: "offboard",
    title: "Cash out, and offboarding",
    who: "employee",
    then: { who: "owner", to: "/people" },
    link: () => ({ to: "/", go: "Open your Overview" }),
    body: (c) => (
      <>
        As {nm(c.employee, "the employee")}, on the Overview, choose <b>Withdraw</b> and move 100 to the public balance; that amount becomes public. Then, as{" "}
        {nm(c.owner, "the owner")}, on Team, <b>Offboard</b> {nm(c.employee, "the employee")}, then <b>Close account</b> to remove them from the allowlist on
        chain. After that the token refuses any payment involving their account.
      </>
    ),
  },
];

/** A step's number as people see it (1-based). */
function stepNo(key: StepKey) {
  return STEPS.findIndex((x) => x.key === key) + 1;
}

const RECEIPTS = [
  { label: "coffee receipt", text: "Blue Bottle Coffee\nDate: 2026-12-15\n2x Latte 11.00\nTOTAL $18.40" },
  {
    label: "hotel folio",
    text: "Hilton Garden Inn Austin Downtown\nArrival 2026-12-09  Departure 2026-12-11\nRoom 2 nights @ 179.00\nTaxes and fees 42.96\nDate: 2026-12-11\nTOTAL DUE $400.96",
  },
];

/** Saved as "v2:<index>". A bare number is from the earlier eight-step guide: map it onto the same step here. */
const KEY = "ledgerline.demoStep";
const FROM_V1: StepKey[] = ["company", "fund", "invite", "claims", "review", "payroll", "audit", "offboard"];
const clamp = (n: number) => Math.min(STEPS.length - 1, Math.max(0, Number.isFinite(n) ? Math.trunc(n) : 0));
function readStep(): number {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return 0;
    if (raw.startsWith("v2:")) return clamp(Number(raw.slice(3)));
    const old = FROM_V1[Math.trunc(Number(raw))];
    return old ? clamp(stepNo(old) - 1) : 0;
  } catch {
    return 0;
  }
}

const btn =
  "inline-flex min-h-10 items-center justify-center rounded-full px-4 text-sm font-medium transition-colors duration-[120ms] disabled:cursor-not-allowed disabled:opacity-45";
// The page under the guide owns the one yellow action, so the guide's own buttons stay neutral.
const primary = `${btn} bg-veil-2 text-ink hover:bg-lift-2`;
const secondary = `${btn} bg-veil text-ink hover:bg-veil-2 disabled:hover:bg-veil`;

/**
 * The guided demo: docs/DEMO.md as a drawer docked bottom-right (a bottom
 * sheet on small screens). Non-modal, so the app stays usable beside it; Tab
 * stays inside while focus is in it, and Escape closes it.
 *
 * It is the one progress tracker while it is on (the Overview hides its setup
 * bar). Each step checks the company's data to see when it is done and then
 * offers the next step; Next and Back always work by hand too.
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

  // Who you're acting as, and who this step needs: the open company's members, matched to the people saved on this device.
  const { identity, workspace, wallet, switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const { pathname } = useLocation();
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const wsId = workspace?.id;
  useEffect(() => setSwitchError(null), [wsId]);

  const onDevice = new Map(listIdentities().map((i) => [i.publicKey, i]));
  // The step on screen decides whether to keep checking; its own result comes from the signals below.
  const [currentDone, setCurrentDone] = useState(false);
  const sig = useGuideSignals({
    wsId,
    role: workspace?.me.role,
    registered: workspace?.me.onchain_status === "registered",
    wallet,
    expenseOperator: workspace?.expenseOperator,
    needAllowance: s.key === "fund",
    active: !collapsed,
    poll: s.key !== "audit" && !currentDone,
    refreshKey: `${identity?.publicKey ?? ""}:${step}:${pathname}`,
  });
  const members = sig.members;

  /** The member of a role the demo means: the person acting now, else one saved on this device, else the first. */
  const pick = (rows: MemberRow[]) =>
    rows.find((x) => x.stellar_address === identity?.publicKey) ?? rows.find((x) => onDevice.has(x.stellar_address)) ?? rows[0];
  const personFor = (who: Who) => {
    const m = pick((members ?? []).filter((x) => x.role === who && (x.status === "active" || x.status === "offboarding")));
    return m ? { name: onDevice.get(m.stellar_address)?.name ?? m.display_name, pk: onDevice.has(m.stellar_address) ? m.stellar_address : null } : null;
  };
  // For progress, any employee counts, offboarded ones too (the last step ends with one).
  const emp = pick((members ?? []).filter((x) => x.role === "employee"));
  const progress = STEPS.map((x) => (wsId ? stepProgress(x.key, sig, emp) : { done: false as boolean | undefined, note: undefined }));
  // A step that can't be checked from here (nothing to read, like the auditor's, or data this person
  // can't see, or not read since a reload) counts as done once passed. A step known to be open never does.
  const doneAt = (i: number) => progress[i]!.done === true || (progress[i]!.done === undefined && i < step);
  const now = progress[step]!;
  const isDone = now.done === true;
  useEffect(() => setCurrentDone(isDone), [isDone]);

  const cast: Cast = { company: workspace?.name };
  for (const w of ["owner", "employee", "auditor"] as Who[]) cast[w] = personFor(w)?.name;
  const target = personFor(s.who);
  // With no company yet, whoever creates it becomes the owner.
  const roleNow: string | null = workspace ? workspace.me.role : identity ? "owner" : null;
  const hereMain = roleNow === s.who;
  const hereThen = !!s.then && roleNow === s.then.who;
  const here = hereMain || hereThen;
  // On a two-person step, offer the other person too.
  const other = hereMain && s.then ? { p: personFor(s.then.who), who: s.then.who, to: s.then.to } : hereThen ? { p: target, who: s.who, to: s.link({ hasCompany: true, registered: true, here: true, found: true }).to } : null;
  const linkCtx = { hasCompany: !!workspace, registered: workspace?.me.onchain_status === "registered", here, found: !!target };
  const link = s.link(linkCtx);
  const missing: Record<Who, string> = {
    owner: "The company's owner isn't saved in this browser. Switch people with Acting as.",
    employee: `Nobody has joined as an employee yet. Step ${stepNo("accept")} has you open their invite link from Team.`,
    auditor: "Nobody has joined as the auditor yet. Open the auditor's invite link from Team and join as a new person.",
  };

  const switchTo = async (pk: string, to: string) => {
    setSwitching(true);
    setSwitchError(null);
    try {
      const company = wsId;
      await switchIdentity(pk);
      // Stay in this company even if that person last had another one open.
      if (company) await openWorkspace(company);
      nav(to);
    } catch (e) {
      setSwitchError(humanError(e));
    } finally {
      setSwitching(false);
    }
  };

  useEffect(() => {
    try {
      localStorage.setItem(KEY, `v2:${step}`);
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

  const doneCount = STEPS.filter((_, i) => doneAt(i)).length;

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
          className="inline-flex min-h-11 items-center gap-2.5 rounded-full border border-edge bg-lift-2 px-4 text-sm font-medium text-ink hover:bg-lift"
          aria-label={`Show the guided demo, step ${step + 1} of ${STEPS.length}${isDone ? ", done" : ""}`}
        >
          <span className="size-2 rounded-full bg-intaglio" aria-hidden />
          Guide {step + 1}/{STEPS.length}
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
      className="pop fixed inset-x-0 bottom-0 z-50 max-h-[75vh] overflow-y-auto rounded-t-2xl border border-b-0 border-edge bg-lift text-[15px] sm:inset-x-auto sm:right-4 sm:bottom-4 sm:w-[380px] sm:max-h-[min(620px,calc(100vh-2rem))] sm:rounded-2xl sm:border-b"
    >
      <div className="sticky top-0 z-10 flex items-center gap-1 border-b border-rule bg-lift py-2 pr-2 pl-5">
        <div className="min-w-0 flex-1">
          <h2 id="demo-guide-title" className="text-base font-semibold text-ink">Guided demo</h2>
          <p className="text-[13px] text-ink-faint">
            Step {step + 1} of {STEPS.length}
            {doneCount > 0 ? <>, {doneCount} done</> : null}
          </p>
        </div>
        <button
          ref={collapseBtn}
          type="button"
          onClick={() => {
            setCollapsed(true);
            requestAnimationFrame(() => expandBtn.current?.focus());
          }}
          className="grid size-10 place-items-center rounded-full text-ink-soft hover:bg-veil hover:text-ink"
          aria-label="Minimise the guided demo"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden focusable="false">
            <path d="M3 8h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
        <button
          type="button"
          onClick={close}
          className="grid size-10 place-items-center rounded-full text-ink-soft hover:bg-veil hover:text-ink"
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
          aria-valuetext={`Step ${step + 1} of ${STEPS.length}: ${s.title}. ${doneCount} of ${STEPS.length} done.`}
        >
          {STEPS.map((x, i) => (
            <span key={x.key} className={`h-[3px] flex-1 rounded-full ${i === step ? "bg-intaglio" : doneAt(i) ? "bg-ink" : "bg-veil-2"}`} />
          ))}
        </div>

        <div id="demo-guide-step" aria-live="polite">
          <h3 className="mt-4 text-[1.05rem] leading-snug font-semibold text-ink">{s.title}</h3>
          <div className="mt-2 rounded-[10px] border border-rule bg-card px-3 py-2.5 text-[13px] text-ink-soft [&_b]:font-semibold [&_b]:text-ink">
            {isDone ? (
              <p className="flex items-start gap-1.5 text-ink">
                <Check className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span>
                  <b>Done.</b> {now.note}
                </span>
              </p>
            ) : null}
            <p className={isDone ? "mt-1" : undefined}>
              You're acting as <b>{identity?.name ?? "nobody yet"}</b>.
              {here && !isDone ? <> This step is for the {ROLE_LABEL[s.who]}{s.then ? <>, then the {ROLE_LABEL[s.then.who]}</> : null}.</> : null}
            </p>
            {/* Once a step is done, the next one says who to switch to; asking here would send people backwards. */}
            {isDone || members === null ? null : other?.p?.pk && other.p.pk !== identity?.publicKey ? (
              <>
                <p className="mt-1">
                  {hereMain ? "For the second part" : "For the first part"}, switch to <b>{other.p.name}</b>, the {ROLE_LABEL[other.who]}.
                </p>
                <button type="button" className={`${secondary} mt-2`} disabled={switching} onClick={() => void switchTo(other.p!.pk!, other.to)}>
                  {switching ? `Switching to ${other.p.name}…` : `Switch to ${other.p.name}`}
                </button>
              </>
            ) : null}
            {isDone || (wsId && members === null) ? null : !here && target?.pk ? (
              <>
                <p className="mt-1">
                  This step is for <b>{target.name}</b>, the {ROLE_LABEL[s.who]}.
                </p>
                <button type="button" className={`${secondary} mt-2`} disabled={switching} onClick={() => void switchTo(target.pk!, s.link({ hasCompany: true, registered: true, here: true, found: true }).to)}>
                  {switching ? `Switching to ${target.name}…` : `Switch to ${target.name}`}
                </button>
              </>
            ) : !here && target ? (
              <p className="mt-1">
                This step is for <b>{target.name}</b>, the {ROLE_LABEL[s.who]}, who isn't saved in this browser. Open their invite link again, or sign in as them on
                their own device.
              </p>
            ) : !here && !switching && (!wsId || members !== null) ? (
              <p className="mt-1">{missing[s.who]}</p>
            ) : null}
            {switchError ? <p role="alert" className="mt-2 text-alert">{switchError}</p> : null}
          </div>
          <p className="mt-3 text-sm leading-relaxed text-ink-soft [&_b]:font-semibold [&_b]:text-ink">{s.body(cast)}</p>
        </div>

        {s.receipts && (
          <div className="mt-3 space-y-2">
            {RECEIPTS.map((r) => (
              <details key={r.label} className="rounded-[10px] border border-rule bg-card">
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

        <Link to={link.to} className="mt-3 inline-flex min-h-10 items-center text-sm font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
          {link.go}
        </Link>

        <details className="mt-3 border-t border-rule pt-1">
          <summary className="flex min-h-[44px] cursor-pointer items-center text-sm text-ink-soft hover:text-ink">All {STEPS.length} steps</summary>
        <ol className="m-0 list-none space-y-0.5 p-0 pb-1 text-[13px]">
          {STEPS.map((x, i) => (
            <li key={x.key}>
              <button
                type="button"
                onClick={() => setStep(i)}
                aria-current={i === step ? "step" : undefined}
                className={`flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-2 text-left hover:bg-veil ${
                  i === step ? "font-semibold text-ink" : "text-ink-soft"
                }`}
              >
                <span
                  aria-hidden
                  className={`grid size-5 flex-none place-items-center rounded-full text-[0.7rem] ${
                    i === step ? "border border-intaglio text-intaglio" : doneAt(i) ? "bg-ink text-paper" : "border border-edge"
                  }`}
                >
                  {doneAt(i) ? "✓" : i + 1}
                </span>
                <span className="truncate">{x.title}</span>
                {doneAt(i) ? <span className="sr-only"> (done)</span> : null}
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
              {isDone ? "Done, next step" : "Next step"}
            </button>
          ) : (
            <button
              type="button"
              className={`${primary} flex-1`}
              onClick={() => {
                // A finished demo is done: the next guided demo starts again at step 1.
                try {
                  localStorage.removeItem(KEY);
                } catch {
                  /* storage unavailable */
                }
                close();
              }}
            >
              Finish
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
