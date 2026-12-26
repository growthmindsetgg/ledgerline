import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { formatAmount, parseAmount } from "@ledgerline/core";
import {
  Address,
  Amount,
  Button,
  Card,
  Empty,
  Field,
  FigureText,
  Input,
  LoadError,
  Notice,
  PageHeader,
  PanelTitle,
  PayNotes,
  Person,
  RowEnd,
  Select,
  Sheet,
  Skeleton,
  SkeletonRows,
  Status,
  StatusPill,
  Tabs,
  TxLink,
  buttonCls,
  colMain,
  colSide,
  cols,
  fmtDate,
  fmtDateTime,
  humanError,
  pageGrid,
  rowHover,
  sentence,
  tableCls,
  tableWrap,
  td,
  th,
  txHashIn,
  useAction,
  useChanged,
  useConfirm,
  useLoad,
  useToast,
} from "../components/ui";
import { api, ApiError } from "../lib/api";
import { onLive } from "../lib/live";
import { approvePayRun, cancelPayRun, checkPayRun, type CheckedPayRun } from "../lib/sealed";
import { useSession, type WorkspaceInfo } from "../lib/session";
import { PROOF_WHY } from "../lib/proof-text";

interface Item {
  id: string;
  employee_id: string;
  recipient_address: string;
  amount: string;
  status: string;
  tx_hash: string | null;
  error: string | null;
  display_name: string;
  /** When the item was last claimed for payment; tells a fresh operator attempt from an old failure. */
  paying_since?: string | null;
  /** 'approved': the owner signed for it on chain, so only the SealedPay contract pays it. */
  approval?: string | null;
  claim_id?: string | null;
  /** Why it is extra pay, in the owner's words. */
  reason?: string | null;
  /** What the amount is already lower by. */
  deductions?: { id: string; amount: string; reason: string }[];
}
/** Something to come off one person's pay: `period` names the payslip it is on, null while it waits for one. */
interface Deduction { id: string; employee_id: string; name: string; amount: string; reason: string; period: string | null }
interface Run { id: string; period_label: string; period?: string | null; kind?: string | null; status: string; method: string | null; created_at: string; completed_at?: string | null; items: Item[]; total: string }
interface Member { user_id: string; display_name: string; role: string; status: string; onchain_status: string }
interface Employee { id: string; user_id: string; salary: string; active: number }

const LEDGERS_PER_DAY = 17_280; // ~5 s per ledger
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
const sumOf = (items: Item[]) => items.reduce((a, i) => a + BigInt(i.amount), 0n);
/** "2027-01" → "January 2027". */
const monthLabel = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleString("en", { month: "long", year: "numeric", timeZone: "UTC" });
const monthFrom = (n: number, now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + n, 1)).toISOString().slice(0, 7);
/** The month a run pays, and whether it is that month's pay, read the way the server reads them. */
const monthOf = (r: Run) => r.period ?? r.created_at.slice(0, 7);
const isRegular = (r: Run) => (r.kind ?? "regular") === "regular";
/** Everyone who has a payslip in that month's regular pay already. */
const paidIn = (runs: Run[], month: string) => new Set(runs.filter((r) => isRegular(r) && monthOf(r) === month).flatMap((r) => r.items.map((i) => i.employee_id)));

/*
 * Paid on chain, not yet recorded: the tx hash is kept per run and item until the server has checked it,
 * so a failed report or a reload never turns a real payment into a "failed" item that could be paid twice.
 */
const hashKey = (run: string, item: string) => `ledgerline:unrecorded:${run}:${item}`;
const savedHash = (run: string, item: string) => {
  try {
    return localStorage.getItem(hashKey(run, item));
  } catch {
    return null;
  }
};
const saveHash = (run: string, item: string, tx: string) => {
  try {
    localStorage.setItem(hashKey(run, item), tx);
  } catch {
    /* storage full or blocked: the in-memory notice still shows */
  }
};
const clearHash = (run: string, item: string) => {
  try {
    localStorage.removeItem(hashKey(run, item));
  } catch {
    /* ignore */
  }
};

/** Items that still need paying. One with a kept hash may already be paid, so it is never offered again. */
const unpaidOf = (r: Run) => r.items.filter((i) => (i.status === "pending" || i.status === "failed") && !savedHash(r.id, i.id));

/** The verdict that proves money did not move: the server found the transaction and it failed. */
const failedOnChain = (e: unknown) => e instanceof ApiError && /transaction failed on chain/i.test(e.message);

/** Who a new run would pay, mirroring the server: on payroll, an active member, wallet registered. */
type Exclusion = "Wallet not set up" | "No pay set" | "Off payroll" | "Already has a payslip";
interface Team {
  /** `amount`: their monthly pay, less what waits to come off their next payslip. */
  included: { id: string; employeeId: string; name: string; amount: string }[];
  excluded: { id: string; name: string; reason: Exclusion }[];
  /** Whose pay can be adjusted, people who are leaving included. `next`: what their next payslip would be, null if they get none. */
  adjustable: { employeeId: string; name: string; walletReady: boolean; next: bigint | null }[];
  deductions: Deduction[];
}
function teamFor(members: Member[], employees: Employee[], deductions: Deduction[]): Team {
  const team: Team = { included: [], excluded: [], adjustable: [], deductions };
  for (const m of members) {
    const e = employees.find((x) => x.user_id === m.user_id);
    const walletReady = m.onchain_status === "registered";
    // As the server does it: oldest first, and what doesn't fit goes on waiting.
    const next = deductions.filter((d) => d.employee_id === e?.id && !d.period).reduce((pay, d) => (BigInt(d.amount) < pay ? pay - BigInt(d.amount) : pay), BigInt(e?.salary ?? 0));
    if (e && ((m.status === "active" && e.active) || (m.status === "offboarding" && walletReady))) team.adjustable.push({ employeeId: e.id, name: m.display_name, walletReady, next: m.status === "active" ? next : null });
    if (m.status !== "active") continue;
    if (e?.active && walletReady) {
      team.included.push({ id: m.user_id, employeeId: e.id, name: m.display_name, amount: next.toString() });
      continue;
    }
    if (!e && (m.role === "owner" || m.role === "auditor")) continue; // not expected on payroll, so not missing from it
    team.excluded.push({
      id: m.user_id,
      name: m.display_name,
      reason: !e ? "No pay set" : !e.active ? "Off payroll" : "Wallet not set up",
    });
  }
  return team;
}

/** The owner's view of the payroll operator's allowance. Managers can't read it; a failed read is not "none". */
type AllowanceRead =
  | { state: "hidden" }
  | { state: "reading" }
  | { state: "error" }
  | { state: "none" }
  | { state: "expired" }
  | { state: "live"; left: bigint; days: number };
function useOperatorAllowance(spender: string | undefined) {
  const { wallet } = useSession();
  const [read, setRead] = useState<AllowanceRead>({ state: spender ? "reading" : "hidden" });
  const reload = useCallback(async () => {
    if (!wallet || !spender) return setRead({ state: "hidden" });
    try {
      const a = await wallet.delegation(spender);
      setRead(!a ? { state: "none" } : a.status === "expired" ? { state: "expired" } : { state: "live", left: a.v, days: Math.max(0, Math.round(a.ledgersRemaining / LEDGERS_PER_DAY)) });
    } catch (e) {
      console.error(e);
      setRead((r) => (r.state === "reading" ? { state: "error" } : r)); // a failed refresh keeps the last figure
    }
  }, [wallet, spender]);
  useEffect(() => {
    void reload();
  }, [reload]);
  // The operator spends it in the background, and the owner may change it in another tab.
  useEffect(() => onLive(() => void (wallet?.busy ? undefined : reload())), [reload, wallet]);
  return { read, reload };
}
type OperatorAllowance = ReturnType<typeof useOperatorAllowance>;
/** Told when the owner starts and stops signing a run's payments in this browser. */
type OnSigning = (run: string, on: boolean) => void;

export function Payroll() {
  const { workspace, wallet } = useSession();
  const toast = useToast();
  const [sheet, setSheet] = useState<"prepare" | "adjust" | "schedule" | null>(null);
  /** Goes up with each opening, so a dialog always starts afresh. */
  const [opening, setOpening] = useState(0);
  const openSheet = useCallback((which: "prepare" | "adjust" | "schedule") => {
    setOpening((n) => n + 1);
    setSheet(which);
  }, []);
  const ws = workspace?.id;
  const runsQ = useLoad(() => (ws ? api<Run[]>(`/api/workspaces/${ws}/payroll/runs`) : new Promise<Run[]>(() => {})), [ws]);
  const teamQ = useLoad(
    async () => {
      if (!ws) return new Promise<Team>(() => {});
      const [members, employees, deductions] = await Promise.all([
        api<Member[]>(`/api/workspaces/${ws}/members`),
        api<Employee[]>(`/api/workspaces/${ws}/employees`),
        api<Deduction[]>(`/api/workspaces/${ws}/payroll/deductions`),
      ]);
      return teamFor(members, employees, deductions);
    },
    [ws],
  );
  const isOwner = workspace?.me.role === "owner";
  const allowance = useOperatorAllowance(isOwner && workspace?.me.onchain_status === "registered" ? workspace.payrollOperator : undefined);
  const runs = runsQ.data;
  const reloadRuns = runsQ.reload;
  // Poll while any run is moving.
  useEffect(() => {
    if (!runs?.some((r) => r.status === "in_progress")) return;
    const h = setInterval(() => void reloadRuns(), 3000);
    return () => clearInterval(h);
  }, [runs, reloadRuns]);
  const changed = useChanged(runs, (r) => r.id, (r) => r.status);

  const list = runs ?? [];
  // A run still being prepared or paid blocks a new one: finishing it is the next step.
  // So does one whose payments the owner is signing here: another run on the plate would take away its progress.
  const [signing, setSigning] = useState<string | null>(null);
  const onSigning = useCallback((id: string, on: boolean) => setSigning((was) => (on ? id : was === id ? null : was)), []);
  const moving = list.find((r) => r.id === signing) ?? list.find((r) => r.status === "draft" || r.status === "in_progress");
  // The unfinished run is on the plate, the newest first. One that gets finished here stays until the page is left.
  const unfinished = list.filter((r) => r.status !== "completed");
  const [plate, setPlate] = useState<string | null>(null);
  const current = list.find((r) => r.id === plate) ?? unfinished[0];
  const currentId = current?.id;
  useEffect(() => {
    if (currentId) setPlate(currentId);
  }, [currentId]);

  // Links here with ?prepare=1 or ?payday=1 open that dialog once, for someone who may use it, then leave the address.
  const [params, setParams] = useSearchParams();
  const asked = !workspace || !wallet ? null : params.get("payday") === "1" ? "schedule" : params.get("prepare") === "1" && runs !== undefined ? "prepare" : null;
  const allowed = asked === "schedule" ? isOwner : !moving;
  useEffect(() => {
    if (!asked) return;
    if (allowed) openSheet(asked);
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        next.delete("payday");
        next.delete("prepare");
        return next;
      },
      { replace: true, preventScrollReset: true },
    );
  }, [asked, allowed, openSheet, setParams]);

  if (!workspace || !wallet) return null;
  const team = teamQ.data;
  const nobodyToPay = !!team && team.included.length === 0;
  // One primary action per view: an unpaid run owns it; otherwise the header does.
  const runNeedsPaying = list.some((r) => unpaidOf(r).length > 0);
  const prepareIsPrimary = runs !== undefined && !nobodyToPay && !runNeedsPaying && !moving;
  const closeSheet = () => setSheet(null);
  const others = unfinished.filter((r) => r !== current);
  const earlier = list.filter((r) => r.status === "completed" && r !== current);
  const prepare = <Button variant={prepareIsPrimary ? "primary" : "quiet"} onClick={() => openSheet("prepare")}>Prepare pay run</Button>;
  const setPay = <Link to="/people" className={buttonCls("primary")}>Set pay on Team</Link>;
  const primary = runs === undefined || moving ? undefined : prepareIsPrimary ? prepare : nobodyToPay && !runNeedsPaying ? setPay : undefined;

  return (
    <div>
      <PageHeader
        title="Payroll"
        help="Others can see who was paid, never how much. Your auditor can."
        lede={
          moving
            ? moving.status === "in_progress" || moving.id === signing
              ? `${moving.period_label} is being paid. Prepare the next run once it's done.`
              : `Pay ${moving.period_label} before preparing another run.`
            : undefined
        }
        actions={
          <>
            {isOwner && <Button variant="quiet" onClick={() => openSheet("schedule")}>Set payday</Button>}
            {isOwner && !!team?.adjustable.length && <Button variant="quiet" onClick={() => openSheet("adjust")}>Adjust pay</Button>}
            {runs !== undefined && !moving && !prepareIsPrimary ? prepare : null}
          </>
        }
        primary={primary}
      />

      {runsQ.error ? (
        <div className="mb-6">
          <LoadError what="pay runs" error={runsQ.error} onRetry={() => void reloadRuns()} />
        </div>
      ) : null}

      <div className={pageGrid}>
        <div className={colMain}>
          {current ? (
            <CurrentRun key={current.id} run={current} isOwner={isOwner} reload={reloadRuns} allowance={allowance} onSigning={onSigning} />
          ) : earlier[0] ? (
            <LastRun run={earlier[0]} />
          ) : (
            <Card as="section" className="flex-1" aria-labelledby="run-title">
              <PanelTitle id="run-title" title="Pay runs" />
              {runs === undefined ? (
                <div className="mt-3 space-y-3" role="status" aria-label="Loading pay runs">
                  <Skeleton className="h-10 w-48" />
                  <Skeleton className="h-3.5 w-72" />
                </div>
              ) : (
                <p className="mt-2 text-sm text-ink-soft">
                  No pay runs yet.
                  {nobodyToPay ? " First set pay on Team for someone whose wallet is set up." : ""}
                </p>
              )}
            </Card>
          )}
        </div>
        <div className={colSide}>
          <ScheduleCard workspace={workspace} isOwner={isOwner} allowance={allowance.read} />
        </div>
      </div>

      {current && current.items.length > 0 && (
        <section key={current.id} className="mt-6" aria-labelledby="slips-title">
          {/* The plate above names the run. */}
          <h2 id="slips-title" className="sr-only">Payslips, {current.period_label}</h2>
          <PayslipTable items={current.items} />
        </section>
      )}

      {!!team?.deductions.length && <Deductions ws={workspace.id} list={team.deductions} isOwner={isOwner} reload={async () => void (await Promise.all([teamQ.reload(), reloadRuns()]))} />}

      {others.map((r, i) => (
        <RunBlock key={r.id} run={r} main={i === 0 && current?.status === "completed"} isOwner={isOwner} reload={reloadRuns} allowance={allowance} onSigning={onSigning} />
      ))}

      {earlier.length > 0 && (
        <section className="mt-10" aria-labelledby="earlier-title">
          <PanelTitle id="earlier-title" title={current ? "Earlier runs" : "All pay runs"} />
          <div className={`${tableWrap} mt-2`}>
            <table className={tableCls}>
              <thead>
                <tr>
                  <th scope="col" className={`${th} ${cols.name}`}>Run</th>
                  <th scope="col" className={`${th} ${cols.extra}`}>Paid on</th>
                  <th scope="col" className={`${th} ${cols.amount}`}>Amount</th>
                  <th scope="col" className={`${th} ${cols.status}`}>Status</th>
                  <th scope="col" className={`${th} ${cols.slot}`}><span className="sr-only">Payslips</span></th>
                </tr>
              </thead>
              <tbody>
                {earlier.map((r) => <RunRow key={r.id} run={r} changed={changed.has(r.id)} />)}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <PrepareForm
        key={`prepare-${opening}`}
        open={sheet === "prepare"}
        ws={workspace.id}
        isOwner={isOwner}
        runs={list}
        team={team}
        teamError={teamQ.error}
        onRetryTeam={() => void teamQ.reload()}
        onDone={async (run) => {
          await Promise.all([reloadRuns(), teamQ.reload()]);
          setPlate(run.id);
          closeSheet();
          toast({ text: `Prepared ${run.period_label}: ${run.items.length} ${run.items.length === 1 ? "payslip" : "payslips"}, ${formatAmount(BigInt(run.total))} tUSDC.`, tone: "info" });
        }}
        onCancel={closeSheet}
      />
      {isOwner && team && (
        <AdjustForm
          key={`adjust-${opening}`}
          open={sheet === "adjust"}
          ws={workspace.id}
          team={team}
          runs={list}
          onDone={async (done) => {
            await Promise.all([teamQ.reload(), reloadRuns()]);
            if (done.run) setPlate(done.run);
            closeSheet();
            toast({ text: done.text, tone: "info" });
          }}
          onCancel={closeSheet}
        />
      )}
      {isOwner && <ScheduleForm key={`schedule-${opening}`} open={sheet === "schedule"} onDone={closeSheet} onCancel={closeSheet} />}
    </div>
  );
}

type Step = { title: string; meta?: ReactNode; state: "done" | "current" | "todo" };

/**
 * The run's lifecycle as equal 3px segments with a title and a meta line under each.
 * Finished steps recede (ink-faint), the current one is ink, upcoming ones veil; yellow stays for the primary action.
 */
function RunSteps({ steps, label }: { steps: Step[]; label: string }) {
  const word = { done: "Done", current: "Current step", todo: "Not yet" };
  return (
    <ol
      aria-label={label}
      className="m-0 mt-5 grid list-none gap-x-2 p-0 [grid-template-columns:repeat(var(--n),minmax(0,1fr))]"
      style={{ "--n": steps.length } as CSSProperties}
    >
      {steps.map((s, i) => (
        <li key={i} aria-current={s.state === "current" ? "step" : undefined} className="min-w-0">
          <span aria-hidden className={`block h-[3px] rounded-full ${s.state === "done" ? "bg-ink-faint" : s.state === "current" ? "bg-ink" : "bg-veil-2"}`} />
          <div className={`mt-3 text-[13px] font-medium ${s.state === "current" ? "text-ink" : "text-ink-soft"}`}>
            {s.title}
            <span className="sr-only">, {word[s.state]}</span>
          </div>
          {s.meta ? <div className="mt-0.5 text-xs text-ink-faint">{s.meta}</div> : null}
        </li>
      ))}
    </ol>
  );
}

/** An unfinished run's lifecycle: prepared, paying, paid. A finished one needs no steps, its status says it. */
function RunLifecycle({ run }: { run: Run }) {
  const n = run.items.length;
  const paid = run.items.filter((i) => i.status === "paid").length;
  const allPaid = n > 0 && paid === n;
  const steps: Step[] = [
    { title: "Prepared", state: "done", meta: fmtDate(run.created_at) },
    { title: "Paying", state: allPaid ? "done" : "current", meta: `${paid} of ${n} paid` },
    { title: "Paid", state: allPaid ? "done" : "todo" },
  ];
  return <RunSteps steps={steps} label="Pay run progress" />;
}

const PILL = "inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap before:size-1.5 before:rounded-full before:content-['']";
const PILL_TONE = { ok: "bg-ok-soft text-ok before:bg-ok", warn: "bg-warn-soft text-warn before:bg-warn", neutral: "bg-veil text-ink-soft before:bg-ink-faint" };
const Pill = ({ tone, children }: { tone: keyof typeof PILL_TONE; children: ReactNode }) => <span className={`${PILL} ${PILL_TONE[tone]}`}>{children}</span>;

/** A partly paid run is progress, not a failure: "Paid 2 of 3" in warn. */
function runStatusText(run: Run) {
  if (run.status !== "partial") return sentence(run.status.replace(/_/g, " "));
  return `Paid ${run.items.filter((i) => i.status === "paid").length} of ${run.items.length}`;
}
function RunStatus({ run }: { run: Run }) {
  return run.status === "partial" ? <Pill tone="warn">{runStatusText(run)}</Pill> : <Status status={run.status} />;
}

/** With nothing left to pay, the plate shows the run that was paid last. */
function LastRun({ run }: { run: Run }) {
  return (
    <Card raised as="section" className="flex-1" aria-labelledby="run-title">
      <PanelTitle id="run-title" title="Last pay run" aside={<RunStatus run={run} />} />
      <div className="mt-3 flex flex-wrap items-baseline gap-x-2 text-[2rem] leading-10 font-medium tracking-[-0.03em] sm:text-[2.5rem] sm:leading-[48px]">
        <FigureText text={formatAmount(BigInt(run.total))} suffix="tUSDC" />
      </div>
      <p className="mt-1.5 text-sm text-ink-soft">
        {run.period_label}, {people(run.items.length)}, paid {fmtDate(run.completed_at ?? run.created_at)}
      </p>
    </Card>
  );
}

/** The current run as the hero: total, progress and the ways to pay it. */
function CurrentRun({
  run,
  isOwner,
  reload,
  allowance,
  onSigning,
}: {
  run: Run;
  isOwner: boolean;
  reload: () => Promise<Run[] | undefined>;
  allowance: OperatorAllowance;
  onSigning: OnSigning;
}) {
  const pay = useRunPayment(run, isOwner, reload, allowance, onSigning);
  const completed = run.status === "completed";
  // The light crosses the plate once when everyone gets paid while the page is open: not for a finished run that is
  // opened, nor for one closed with people left out.
  const [shine, setShine] = useState(0);
  const before = useRef(run);
  useEffect(() => {
    const was = before.current;
    before.current = run;
    if (was.status !== "completed" && run.status === "completed" && was.items.length === run.items.length) setShine((n) => n + 1);
  }, [run]);
  return (
    <Card raised as="section" shine={shine} className="flex-1" aria-labelledby="run-title">
      <PanelTitle id="run-title" title={run.period_label} aside={<RunStatus run={run} />} />
      <div className="mt-3 flex flex-wrap items-baseline gap-x-2 text-[2rem] leading-10 font-medium tracking-[-0.03em] sm:text-[2.5rem] sm:leading-[48px]">
        <FigureText text={formatAmount(BigInt(run.total))} suffix="tUSDC" />
      </div>
      <p className="mt-1.5 text-sm text-ink-soft">
        {people(run.items.length)}
        {completed ? `, paid ${fmtDate(run.completed_at ?? run.created_at)}` : null}
      </p>
      {completed ? null : <RunLifecycle run={run} />}
      {pay.controls}
    </Card>
  );
}

/** A payday picked in another time zone is shown in that one ("1 May 2027, 09:00 Sydney Time"): here it may be the day before or after. */
function paydayText(iso: string, zone?: string | null): string {
  if (!zone || zone === Intl.DateTimeFormat().resolvedOptions().timeZone) return fmtDateTime(iso);
  try {
    return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: zone, timeZoneName: "shortGeneric" }).format(new Date(iso));
  } catch {
    return fmtDateTime(iso); // a zone this browser doesn't know
  }
}

/** What happens on payday. Only the owner can read the set-aside money, so a manager isn't promised what depends on it. */
function onPayday(workspace: WorkspaceInfo, isOwner: boolean, allowance: AllowanceRead): string {
  if (!workspace.payrollAuto) return isOwner ? "You get a reminder" : "Paid by hand";
  if (workspace.sealed?.payroll && allowance.state !== "live") return isOwner ? "You approve, then it's paid" : "The owner approves, then it's paid";
  if (isOwner && (allowance.state === "none" || allowance.state === "expired")) return "Needs money set aside";
  return "Paid automatically";
}

/** Next payday and how runs get paid. While automatic payments are off, their row links to where they are turned on. */
function ScheduleCard({ workspace, isOwner, allowance }: { workspace: WorkspaceInfo; isOwner: boolean; allowance: AllowanceRead }) {
  let pill: ReactNode = null;
  if (workspace.operatorsStatus !== "ready") pill = <StatusPill status={workspace.operatorsStatus.startsWith("failed") ? "failed" : workspace.operatorsStatus} />;
  else if (!isOwner) pill = null; // only the owner can see the allowance
  else if (workspace.sealed?.payroll && allowance.state !== "live") pill = null; // the owner approves each run instead
  else if (allowance.state === "live") {
    pill = (
      <span className="flex items-center gap-3">
        <Pill tone={allowance.left > 0n ? "ok" : "warn"}>{formatAmount(allowance.left)} left</Pill>
        <Link to="/treasury" className="relative text-ink underline decoration-ink/30 underline-offset-2 before:absolute before:-inset-x-2 before:-inset-y-3 hover:decoration-ink">
          Change<span className="sr-only"> automatic payroll payments</span>
        </Link>
      </span>
    );
  }
  else if (allowance.state === "none" || allowance.state === "expired") {
    pill = (
      <span className="flex items-center gap-3">
        <span className="text-ink-faint">{allowance.state === "none" ? "Off" : "Ended"}</span>
        <Link to="/treasury" className="relative text-ink underline decoration-ink/30 underline-offset-2 before:absolute before:-inset-x-2 before:-inset-y-3 hover:decoration-ink">Turn on</Link>
      </span>
    );
  } else if (allowance.state === "reading") pill = <span className="text-xs text-ink-faint">Checking…</span>;
  else pill = <StatusPill status="registered" />;
  return (
    <Card as="section" aria-labelledby="sched-title">
      <PanelTitle id="sched-title" title="Payday" />
      <dl className="mt-2 text-sm">
        <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule py-2 last:border-b-0">
          <dt className="text-ink-soft">Next payday</dt>
          <dd className="text-right font-medium">{workspace.nextPayrollAt ? paydayText(workspace.nextPayrollAt, workspace.paydayZone) : <span className="font-normal text-ink-faint">Not scheduled</span>}</dd>
        </div>
        {workspace.nextPayrollAt ? (
          <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule py-2 last:border-b-0">
            <dt className="text-ink-soft">On payday</dt>
            <dd className="text-right">{onPayday(workspace, isOwner, allowance)}</dd>
          </div>
        ) : null}
        {pill ? (
          <div className="flex min-h-11 items-center justify-between gap-4 py-2">
            <dt className="text-ink-soft">Automatic payments</dt>
            <dd>{pill}</dd>
          </div>
        ) : null}
      </dl>
    </Card>
  );
}

function PrepareForm({
  open,
  ws,
  isOwner,
  runs,
  team,
  teamError,
  onRetryTeam,
  onDone,
  onCancel,
}: {
  open: boolean;
  ws: string;
  isOwner: boolean;
  runs: Run[];
  team: Team | undefined;
  teamError: string | null;
  onRetryTeam: () => void;
  onDone: (run: Run) => Promise<void>;
  onCancel: () => void;
}) {
  const id = useId();
  // Last month to five ahead, starting on the first one from now on that has no run yet. A manager prepares this month's
  // pay only (the server refuses the rest): their own pay is in it.
  const months = Array.from({ length: 7 }, (_, i) => monthFrom(i - 1));
  const [month, setMonth] = useState(() => (isOwner ? months.slice(1).find((m) => !runs.some((r) => isRegular(r) && monthOf(r) === m)) : undefined) ?? months[1]!);
  const [bonus, setBonus] = useState(false);
  const [bonusName, setBonusName] = useState("");
  const label = bonus ? bonusName.trim() || `${monthLabel(month)} bonus` : monthLabel(month);
  // A regular run holds each person once a month; the server leaves out the same people.
  const already = bonus ? new Set<string>() : paidIn(runs, month);
  const included = team?.included.filter((p) => !already.has(p.employeeId)) ?? [];
  const excluded = [
    ...(team?.included.filter((p) => already.has(p.employeeId)).map((p) => ({ id: p.id, name: p.name, reason: "Already has a payslip" as Exclusion })) ?? []),
    ...(team?.excluded ?? []),
  ];
  const noTeam = !!team && team.included.length === 0;
  const allPaid = !!team && !noTeam && included.length === 0;
  /** Sent with the run: when the answer is lost and the button is pressed again, the server gives back the same run. */
  const sent = useRef<{ what: string; key: string } | null>(null);
  const create = useAction(async () => {
    const what = { periodLabel: label, period: month, kind: bonus ? "bonus" : "regular" };
    if (sent.current?.what !== JSON.stringify(what)) sent.current = { what: JSON.stringify(what), key: crypto.randomUUID() };
    const run = await api<Run>(`/api/workspaces/${ws}/payroll/runs`, { body: { ...what, key: sent.current.key } });
    sent.current = null;
    await onDone(run);
  });
  const total = included.reduce((a, p) => a + BigInt(p.amount), 0n);
  return (
    <Sheet
      open={open}
      onClose={onCancel}
      title="Prepare pay run"
      error={create.error}
      footer={
        <>
          <Button type="button" variant="quiet" onClick={onCancel} disabled={create.busy}>Cancel</Button>
          <Button type="submit" form={id} busy={create.busy} disabled={!team || included.length === 0}>Prepare pay run</Button>
        </>
      }
    >
      <form id={id} className="space-y-5" onSubmit={(e) => { e.preventDefault(); if (team && included.length > 0) void create.run(); }}>
        {isOwner ? (
          <>
            <Field label="Month">
              <Select value={month} onChange={(e) => setMonth(e.target.value)} autoFocus>
                {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
              </Select>
            </Field>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={bonus} onChange={(e) => setBonus(e.target.checked)} className="mt-0.5 size-4" />
              This is an extra run, on top of the month's pay
            </label>
          </>
        ) : (
          <p className="text-sm text-ink-soft">Pay for {monthLabel(month)}. The owner prepares extra pay and other months.</p>
        )}
        {bonus && (
          <>
            <Field label="Name on the payslip" optional>
              <Input value={bonusName} onChange={(e) => setBonusName(e.target.value)} placeholder={`${monthLabel(month)} bonus`} maxLength={40} />
            </Field>
            <Notice tone="warn">Everyone listed gets a full month's pay again, even if {monthLabel(month)} is already paid. To pay one person extra, use Adjust pay.</Notice>
          </>
        )}
        {allPaid && <Notice tone="info">Everyone who can be paid already has a payslip for {monthLabel(month)}.{isOwner ? " Choose another month, or make this an extra run." : ""}</Notice>}
        <div>
          {teamError ? (
            <LoadError what="who is on payroll" error={teamError} onRetry={onRetryTeam} />
          ) : !team ? (
            <SkeletonRows rows={2} label="Loading who is on payroll" />
          ) : noTeam ? (
            <Empty action={<Link to="/people" className={buttonCls("quiet", "sm")}>Open Team</Link>}>No one can be paid yet. Set pay on Team for someone whose wallet is set up.</Empty>
          ) : (
            <>
              {included.length > 0 && <h3 className="text-[13px] font-medium text-ink-soft">Included ({included.length})</h3>}
              {included.length > 0 && <ul className="m-0 mt-1 mb-5 list-none divide-y divide-rule p-0 text-sm">
                {included.map((p) => (
                  <li key={p.id} className="flex min-h-10 items-center justify-between gap-4">
                    <span className="min-w-0 truncate">{p.name}</span>
                    <span className="font-medium tabular-nums"><Amount units={p.amount} /></span>
                  </li>
                ))}
                <li className="flex min-h-10 items-center justify-between gap-4 text-ink-soft">
                  <span>Total</span>
                  <span className="tabular-nums"><span className="font-medium text-ink"><Amount units={total} /></span> tUSDC</span>
                </li>
              </ul>}
              {excluded.length > 0 && (
                <>
                  <h3 className="text-[13px] font-medium text-ink-soft">Not included ({excluded.length})</h3>
                  <ul className="m-0 mt-1 list-none divide-y divide-rule p-0 text-sm">
                    {excluded.map((p) => (
                      <li key={p.id} className="flex min-h-10 items-center justify-between gap-4">
                        <span className="min-w-0 truncate text-ink-soft">{p.name}</span>
                        <span className="text-xs text-ink-faint">{p.reason}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </div>
      </form>
    </Sheet>
  );
}

const ADJUST = [
  { id: "extra", label: "Pay extra" },
  { id: "deduct", label: "Take off pay" },
] as const;

/** One person's pay, this once: extra now, or less on their next payslip. Their monthly pay stays as it is. */
function AdjustForm({ open, ws, team, runs, onDone, onCancel }: { open: boolean; ws: string; team: Team; runs: Run[]; onDone: (done: { run: string | null; text: string }) => Promise<void>; onCancel: () => void }) {
  const id = useId();
  const [who, setWho] = useState("");
  const [change, setChange] = useState<"extra" | "deduct">("extra");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const person = team.adjustable.find((p) => p.employeeId === who);
  const valid = /^\d+(\.\d{1,7})?$/.test(amount.trim());
  const sum = valid ? parseAmount(amount.trim()) : 0n;
  // The payslip it comes off: the one prepared for the earliest month and not paid yet, or else the next one prepared.
  const slip = runs
    .filter(isRegular)
    .sort((a, b) => monthOf(a).localeCompare(monthOf(b)) || a.created_at.localeCompare(b.created_at))
    .flatMap((r) => r.items.filter((i) => i.employee_id === who && i.status !== "paid").map((i) => ({ label: r.period_label, pay: BigInt(i.amount) })))[0];
  const pay = slip?.pay ?? person?.next ?? null;
  const deduct = change === "deduct";
  const problem = !person
    ? null
    : !deduct && !person.walletReady
      ? `${person.name}'s wallet isn't set up yet, so they can't be paid.`
      : deduct && pay === null
        ? `${person.name} is leaving and has no payslip to take this off.`
        : deduct && pay !== null && sum >= pay
          ? `That is all of their next pay or more. It has to be less than ${formatAmount(pay)} tUSDC.`
          : null;
  const ready = !!person && sum > 0n && !!reason.trim() && !problem;
  /** Sent with it: when the answer is lost and the button is pressed again, it still counts once. */
  const sent = useRef<{ what: string; key: string } | null>(null);
  const save = useAction(async () => {
    const what = { employeeId: who, change, amount: amount.trim(), reason: reason.trim() };
    if (sent.current?.what !== JSON.stringify(what)) sent.current = { what: JSON.stringify(what), key: crypto.randomUUID() };
    const r = await api<{ run?: Run; period?: string | null }>(`/api/workspaces/${ws}/payroll/one-person`, { body: { ...what, key: sent.current.key } });
    sent.current = null;
    const text = r.run ? `Extra pay for ${person!.name} is ready to pay.` : `${formatAmount(sum)} tUSDC comes off ${person!.name}'s ${r.period ? `${r.period} payslip` : "next payslip"}.`;
    await onDone({ run: r.run?.id ?? null, text });
  });
  return (
    <Sheet
      open={open}
      onClose={() => !save.busy && onCancel()}
      title="Adjust pay"
      description="For one person, this once. Their monthly pay stays the same."
      error={save.error}
      footer={
        <>
          <Button type="button" variant="quiet" onClick={onCancel} disabled={save.busy}>Cancel</Button>
          <Button type="submit" form={id} busy={save.busy} disabled={!ready}>{deduct ? "Take off pay" : "Prepare extra pay"}</Button>
        </>
      }
    >
      <form id={id} className="space-y-5" onSubmit={(e) => { e.preventDefault(); if (ready) void save.run(); }}>
        <Field label="Person">
          <Select value={who} onChange={(e) => setWho(e.target.value)} data-autofocus>
            <option value="" disabled>Choose a person</option>
            {team.adjustable.map((p) => <option key={p.employeeId} value={p.employeeId}>{p.name}</option>)}
          </Select>
        </Field>
        <Tabs value={change} onChange={setChange} label="What to do" items={[...ADJUST]} />
        <Field label="Amount (tUSDC)"><Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" maxLength={20} /></Field>
        <Field label="Reason"><Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={deduct ? "Overpaid in November" : "Closed the Acme deal"} maxLength={80} /></Field>
        {problem ? (
          <Notice tone="warn">{problem}</Notice>
        ) : person && deduct && pay !== null && sum > 0n ? (
          <p className="text-sm text-ink-soft" role="status">
            Their {slip ? `${slip.label} payslip` : "next payslip"} goes from <span className="font-medium text-ink tabular-nums">{formatAmount(pay)}</span> to <span className="font-medium text-ink tabular-nums">{formatAmount(pay - sum)}</span> tUSDC.
          </p>
        ) : null}
        <p className="text-xs text-ink-faint">They see the reason on their payslip.</p>
      </form>
    </Sheet>
  );
}

/** What still has to come off somebody's pay, until that payslip is paid. */
function Deductions({ ws, list, isOwner, reload }: { ws: string; list: Deduction[]; isOwner: boolean; reload: () => Promise<void> }) {
  const [ask, dialog] = useConfirm();
  const remove = useAction(async (d: Deduction) => {
    await api(`/api/workspaces/${ws}/payroll/deductions/${d.id}/remove`, { method: "POST" });
    await reload();
  });
  return (
    <Card as="section" className="mt-4 sm:mt-6" aria-labelledby="deductions-title">
      <PanelTitle id="deductions-title" title="Coming off pay" />
      <ul className="m-0 mt-2 list-none divide-y divide-rule p-0 text-sm">
        {list.map((d) => (
          <li key={d.id} className="flex min-h-12 items-center justify-between gap-4 py-2">
            <span className="min-w-0">
              <span className="block truncate font-medium">{d.name}</span>
              <span className="block text-xs break-words text-ink-faint">{d.period ?? "Next payslip"}: {d.reason}</span>
            </span>
            <span className="flex shrink-0 items-center gap-3">
              <span className="font-medium tabular-nums"><Amount units={d.amount} /></span>
              {isOwner && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={remove.busy}
                  aria-label={`Remove what comes off ${d.name}'s pay`}
                  onClick={() => ask({ title: `Pay ${d.name} in full?`, body: `${formatAmount(BigInt(d.amount))} tUSDC no longer comes off their pay.`, yes: "Remove", onYes: () => void remove.run(d) })}
                >
                  Remove
                </Button>
              )}
            </span>
          </li>
        ))}
      </ul>
      {remove.error ? <div className="mt-3"><Notice tone="error">{remove.error}</Notice></div> : null}
      {dialog}
    </Card>
  );
}

/** The payslips of a run, in the columns of the earlier runs they can open under. */
function PayslipTable({ items }: { items: Item[] }) {
  const changed = useChanged(items, (i) => i.id, (i) => i.status);
  return (
    <div className={tableWrap}>
      <table className={tableCls}>
        <thead>
          <tr>
            <th scope="col" className={`${th} ${cols.name}`}>Employee</th>
            <th scope="col" className={`${th} ${cols.amount}`}>Amount</th>
            <th scope="col" className={`${th} ${cols.status}`}>Status</th>
            <th scope="col" className={`${th} ${cols.slot} max-sm:w-14`}><span className="sr-only">Transaction</span></th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id} className={`${rowHover} ${changed.has(i.id) ? "row-changed" : ""}`}>
              <td className={`${td} ${cols.name}`}>
                <Person name={i.display_name}>
                  <PayNotes slip={i} />
                  {i.error && i.status !== "paying" && i.status !== "paid" ? <div className="mt-0.5 text-xs text-alert">{humanError(i.error)}</div> : null}
                </Person>
              </td>
              <td className={`${td} ${cols.amount}`}>
                <div className="font-medium tabular-nums"><Amount units={i.amount} /></div>
                <div className="mt-0.5 lg:hidden"><Status status={i.status} /></div>
              </td>
              <td className={`${td} ${cols.status}`}><Status status={i.status} /></td>
              <td className={`${td} ${cols.slot} max-sm:w-14`}><TxLink hash={i.tx_hash} label="View" name={`View the payment to ${i.display_name}`} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A completed earlier run as one line; expands to its payslips. */
function RunRow({ run, changed }: { run: Run; changed: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const toggle = () => setOpen((t) => !t);
  const paidOn = fmtDate(run.completed_at ?? run.created_at);
  return (
    <>
      <tr data-open={open || undefined} onClick={toggle} className={`${rowHover} cursor-pointer ${changed ? "row-changed" : ""}`}>
        <td className={`${td} ${cols.name}`}>
          <div className="truncate font-medium">{run.period_label}</div>
          <div className="text-xs text-ink-faint tabular-nums xl:hidden">{paidOn}</div>
        </td>
        <td className={`${td} ${cols.extra} text-ink-soft tabular-nums`}>{paidOn}</td>
        <td className={`${td} ${cols.amount}`}>
          <div className="font-medium tabular-nums"><Amount units={run.total} /></div>
          <div className="mt-0.5 lg:hidden"><RunStatus run={run} /></div>
        </td>
        <td className={`${td} ${cols.status}`}><RunStatus run={run} /></td>
        <td className={`${td} ${cols.slot}`}><RowEnd name={run.period_label} open={open} onToggle={toggle} controls={id} /></td>
      </tr>
      {open ? (
        <tr>
          <td id={id} colSpan={5} className="px-3">
            <div className="fold"><div className="pb-4 [&_tbody>tr:last-child>td]:bg-none!"><PayslipTable items={run.items} /></div></div>
          </td>
        </tr>
      ) : null}
    </>
  );
}

/** How far a payment run is: a thin bar under the words that say it. */
function PaidBar({ items }: { items: Item[] }) {
  const paid = items.filter((i) => i.status === "paid").length;
  return (
    <div aria-hidden className="mt-2 h-1 overflow-hidden rounded-full bg-veil-2">
      <div className="run-fill h-full bg-intaglio" style={{ transform: `scaleX(${items.length ? paid / items.length : 0})` }} />
    </div>
  );
}

type Method = "treasury" | "operator";

/**
 * Paying a run: the owner signs each payslip here, or the payroll operator pays from its allowance.
 * Both start from a review of who gets paid, the total and what it is paid from.
 */
function useRunPayment(run: Run, isOwner: boolean, reload: () => Promise<Run[] | undefined>, allowance: OperatorAllowance, onSigning: OnSigning, main = true) {
  const { workspace, wallet } = useSession();
  const toast = useToast();
  const [progress, setProgress] = useState<string | null>(null);
  const [review, setReview] = useState<Method | null>(null);
  const [, bump] = useState(0);
  const base = `/api/workspaces/${workspace?.id}/payroll/runs/${run.id}`;
  const unpaid = unpaidOf(run);
  const approves = isOwner && !!workspace?.sealed?.payroll;
  const [approving, setApproving] = useState(false);
  const [approvals, setApprovals] = useState(0);
  const signedFor = unpaid.filter((i) => i.approval === "approved");
  const unrecorded = run.items.flatMap((item) => {
    const tx = item.status === "paid" ? null : savedHash(run.id, item.id);
    return tx ? [{ item, tx }] : [];
  });
  // Once the server shows an item paid, its kept hash has done its job.
  useEffect(() => {
    for (const i of run.items) if (i.status === "paid") clearHash(run.id, i.id);
  }, [run]);

  /** Report a tx hash. If the server had set the item aside (an interrupted payment), claim it again first. */
  const amountOf = (itemId: string) => ({ body: { amount: run.items.find((i) => i.id === itemId)?.amount } });
  const record = async (itemId: string, tx: string) => {
    try {
      await api(`${base}/items/${itemId}/result`, { body: { tx } });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409) throw e;
      if (/item is paid/i.test(e.message)) return;
      await api(`${base}/items/${itemId}/start`, amountOf(itemId));
      await api(`${base}/items/${itemId}/result`, { body: { tx } });
    }
  };
  /** Mark an item failed only when the chain shows nothing moved. */
  const reportFailed = (itemId: string, message: string) =>
    api(`${base}/items/${itemId}/result`, { body: { error: message.slice(0, 300) } }).catch((e) => console.error(e));

  // Owner signs: one proof + transfer per person, made in this browser, each reported and checked on chain.
  const paySigned = useAction(async () => {
    if (!wallet || !workspace) return;
    const todo = unpaidOf(run);
    let paidCount = 0;
    let paidSum = 0n;
    let lastTx: string | null = null;
    const refused: string[] = [];
    for (const [n, item] of todo.entries()) {
      setProgress(`Paying ${n + 1} of ${todo.length} (${item.display_name})…`);
      try {
        await api(`${base}/items/${item.id}/start`, amountOf(item.id)); // refused if it isn't what is owed any more
      } catch (e) {
        // Refused for this person only (they left payroll, or were approved on chain): the others are still paid.
        if (!(e instanceof ApiError) || e.status !== 409) throw e;
        if (!/marked paid now/.test(e.message)) refused.push(`${item.display_name}: ${sentence(humanError(e))}`);
        continue;
      }
      let tx: string;
      try {
        tx = await wallet.pay(item.recipient_address, BigInt(item.amount), (sent) => api(`${base}/items/${item.id}/sent`, { body: sent }).then(() => {}));
      } catch (e) {
        const hash = txHashIn(e);
        if (!hash) {
          // Nothing reached the chain, so the item can safely be paid again.
          await reportFailed(item.id, humanError(e));
          await reload();
          throw e;
        }
        tx = hash; // Sent, outcome unknown: let the server check it on chain like any other payment.
      }
      saveHash(run.id, item.id, tx);
      bump((x) => x + 1);
      setProgress(`Checking payment ${n + 1} of ${todo.length} (${item.display_name})…`);
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt > 0) await sleep(2000 * 2 ** (attempt - 1));
        try {
          await record(item.id, tx);
          lastError = null;
          break;
        } catch (e) {
          lastError = e;
          if (failedOnChain(e)) break;
        }
      }
      if (lastError && failedOnChain(lastError)) {
        // The chain says this transaction failed: no money moved, so the item can be paid again.
        clearHash(run.id, item.id);
        await reportFailed(item.id, "The transaction failed on chain. Nothing was sent.");
        await reload();
        throw lastError;
      }
      if (lastError) {
        // Paid on chain but not recorded. Never report a failure here (that would offer a second payment):
        // keep the hash, stop, and let "Record again" finish it.
        console.error(lastError);
        bump((x) => x + 1);
        await reload();
        setProgress(null);
        return;
      }
      clearHash(run.id, item.id);
      paidCount++;
      paidSum += BigInt(item.amount);
      lastTx = tx;
      await reload();
    }
    setProgress(null);
    if (paidCount > 0) toast({ text: `Paid ${people(paidCount)}, ${formatAmount(paidSum)} tUSDC.`, tx: lastTx });
    if (paidCount < todo.length) await reload();
    if (refused.length) throw new Error(`${people(refused.length)} not paid. ${refused.join(" ")}`);
  });

  /** Payments the network had no trace of when last asked. The server keeps its own note of what was signed, so clearing one here can't pay twice. */
  const [unseen, setUnseen] = useState<string[]>([]);
  const recordAgain = useAction(async (item: Item, tx: string) => {
    try {
      await record(item.id, tx);
    } catch (e) {
      if (e instanceof ApiError && /transaction not found on chain/i.test(e.message)) setUnseen((u) => [...u, tx]);
      if (failedOnChain(e)) {
        clearHash(run.id, item.id);
        await reportFailed(item.id, "The transaction failed on chain. Nothing was sent.");
        await reload();
      }
      throw e;
    }
    clearHash(run.id, item.id);
    bump((x) => x + 1);
    await reload();
    toast({ text: `Recorded ${item.display_name}'s payment of ${formatAmount(BigInt(item.amount))} tUSDC.`, tx });
  });

  // Operator: the server answers 202 and pays in the background, so watch the run until it settles.
  const [watch, setWatch] = useState<{ ids: string[]; since: Record<string, string | null | undefined>; at: number } | null>(null);
  const watchItems = (targets: Item[]) => setWatch({ ids: targets.map((i) => i.id), since: Object.fromEntries(targets.map((i) => [i.id, i.paying_since])), at: Date.now() });
  const payOperator = useAction(async () => {
    const targets = unpaidOf(run);
    await api(`${base}/execute-operator`, { method: "POST" });
    watchItems(targets);
  });
  /** Already signed for, not paid yet (a payment failed): no new signature needed. */
  const payApproved = useAction(async () => {
    await api(`${base}/approved`, { method: "POST" });
    watchItems(signedFor);
  });
  const latest = useRef({ reload, toast, allowance, runId: run.id });
  latest.current = { reload, toast, allowance, runId: run.id };
  useEffect(() => {
    if (!watch) return;
    let stopped = false;
    let begun = false;
    let timer = 0;
    const finish = () => {
      setWatch(null);
      void latest.current.allowance.reload();
    };
    const tick = async () => {
      const { reload, toast, runId } = latest.current;
      const fresh = (await reload())?.find((r) => r.id === runId);
      if (stopped) return;
      if (fresh?.items.some((i) => watch.ids.includes(i.id) && i.paying_since !== watch.since[i.id])) begun = true;
      const elapsed = Date.now() - watch.at;
      if (fresh) {
        const t = fresh.items.filter((i) => watch.ids.includes(i.id));
        const paid = t.filter((i) => i.status === "paid");
        // An item counts as tried in this attempt only if it was claimed again (an old failure looks the same otherwise).
        const tried = (i: Item) => i.paying_since !== watch.since[i.id];
        const failed = t.filter((i) => i.status === "failed" && tried(i));
        const paying = t.some((i) => i.status === "paying");
        const settled = paid.length === t.length || (!paying && (failed.length > 0 || t.every((i) => i.status === "paid" || tried(i))));
        if (settled) {
          finish();
          const sum = paid.reduce((a, i) => a + BigInt(i.amount), 0n);
          if (paid.length === t.length) toast({ text: `Paid ${people(paid.length)}, ${formatAmount(sum)} tUSDC.`, tx: paid[paid.length - 1]?.tx_hash });
          else
            toast({
              tone: "error",
              text: `Payment stopped. ${sentence(humanError(failed[0]?.error ?? "A payment failed."))}${paid.length > 0 ? ` Paid ${paid.length} of ${t.length}, ${formatAmount(sum)} tUSDC.` : ""}`,
            });
          return;
        }
      }
      if (elapsed > 90_000) {
        finish();
        toast({ tone: "info", text: begun ? "Still paying. This page updates when it finishes." : "Nothing has been paid yet. This page updates when it starts." });
        return;
      }
      timer = window.setTimeout(() => void tick(), 2000);
    };
    timer = window.setTimeout(() => void tick(), 2000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [watch]);

  // Nothing is sent for what is left. A run nobody was paid from disappears.
  const someonePaid = run.items.some((i) => i.status === "paid");
  const [ask, dialog] = useConfirm();
  const closeRun = useAction(async () => {
    if (approves) await cancelPayRun(wallet!, workspace!, run);
    await api(`${base}/close`, { method: "POST" });
    await reload();
  });

  useEffect(() => {
    if (!paySigned.busy) return;
    onSigning(run.id, true);
    return () => onSigning(run.id, false);
  }, [paySigned.busy, run.id, onSigning]);
  // Leaving the page and coming back forgets what was pressed, but the wallet or the server may still be paying.
  const under = run.items.filter((i) => i.status === "paying" && !savedHash(run.id, i.id)).length;
  const acting = paySigned.busy || payOperator.busy || payApproved.busy || recordAgain.busy || closeRun.busy || !!watch;
  const signing = !acting && !!wallet?.busy;
  const busy = acting || under > 0 || signing;
  // The wallet doesn't announce when it is done: look again until it is.
  useEffect(() => {
    if (!signing) return;
    const timer = window.setInterval(() => bump((x) => x + 1), 1000);
    return () => clearInterval(timer);
  }, [signing]);
  const watched = watch ? run.items.filter((i) => watch.ids.includes(i.id)) : [];
  const failed = acting ? undefined : [paySigned, payOperator, payApproved, recordAgain, closeRun].find((a) => a.error);
  /** One yellow button per screen: the run on the plate has it, or once that is paid, the next one. */
  const lead = main ? "primary" : "quiet";

  const controls = (
    <>
      {unrecorded.length > 0 && !paySigned.busy && (
        <div className="mt-5 space-y-2">
          {unrecorded.map(({ item, tx }) => (
            <div key={item.id} role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn-soft px-3.5 py-2.5 text-sm text-warn">
              <span>
                <span className="font-medium">The payment to {item.display_name} was sent, but it isn't confirmed here yet.</span> Check it before paying {item.display_name} again.{" "}
                <TxLink hash={tx} label="View transaction" />
              </span>
              <span className="flex flex-wrap gap-2">
                <Button variant="quiet" size="sm" busy={recordAgain.busy} disabled={busy} onClick={() => void recordAgain.run(item, tx)}>Record again</Button>
                {unseen.includes(tx) && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => (clearHash(run.id, item.id), bump((x) => x + 1), void reload())}>Not on the explorer? Clear it</Button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
      {unpaid.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center gap-2 max-sm:*:min-h-11">
          {approves && signedFor.length < unpaid.length && <Button variant={lead} onClick={() => (setApprovals((n) => n + 1), setApproving(true))} disabled={busy}>Approve and pay {people(unpaid.length)}</Button>}
          {approves && signedFor.length === unpaid.length && <Button variant={lead} onClick={() => void payApproved.run()} busy={payApproved.busy || !!watch} disabled={busy}>Pay {people(unpaid.length)}</Button>}
          {isOwner && !approves && <Button variant={lead} onClick={() => setReview("treasury")} busy={paySigned.busy} disabled={busy}>Pay {people(unpaid.length)}</Button>}
          {approves && !signedFor.length && <Button variant="quiet" onClick={() => setReview("treasury")} busy={paySigned.busy} disabled={busy}>Pay from the treasury</Button>}
          {/* The owner sees this only with money set aside; a manager can't read that, so it is always there. */}
          {!isOwner || (!signedFor.length && allowance.read.state !== "none" && allowance.read.state !== "expired") ? (
            <Button variant={isOwner ? "quiet" : lead} onClick={() => setReview("operator")} busy={payOperator.busy || !!watch} disabled={busy}>Pay from set-aside money</Button>
          ) : null}
          <Button
            variant="ghost"
            busy={closeRun.busy}
            disabled={busy}
            onClick={() => {
              ask({
                title: someonePaid ? `Close ${run.period_label}?` : `Discard ${run.period_label}?`,
                body: `${someonePaid ? `${people(unpaid.length)} in it won't be paid.` : "Nobody in it has been paid."}${approves && signedFor.length ? " You approved it on chain, so taking that back needs your signature." : ""}`,
                yes: someonePaid ? "Close without paying" : "Discard",
                onYes: () => void closeRun.run(),
              });
            }}
          >
            {someonePaid ? "Close without paying" : "Discard"}
          </Button>
        </div>
      )}
      {!acting && under > 0 && <p className="mt-4 text-sm text-ink-soft" role="status">Paying {people(under)}. If this was interrupted, you can pay again in a few minutes.</p>}
      {progress && paySigned.busy && (
        <div className="mt-4">
          <p className="text-sm text-ink-soft" role="status">
            {progress}
            {/* Only while a payment's proof is being made, not while it is recorded. */}
            {progress.startsWith("Paying ") && <span className="mt-1 block">{PROOF_WHY.payment}</span>}
          </p>
          <PaidBar items={run.items} />
        </div>
      )}
      {watch && (
        <div className="mt-4">
          <p className="text-sm text-ink-soft" role="status">
            Paying… {watched.filter((i) => i.status === "paid").length} of {watched.length} paid
          </p>
          <PaidBar items={watched} />
        </div>
      )}
      {failed ? <div className="mt-4"><Notice tone="error" tx={failed.tx}>{failed.error}</Notice></div> : null}
      {dialog}
      {approves && (
        <ApprovePay
          key={`approve-${approvals}`} // a new check per opening, even while an earlier one is still going
          open={approving}
          run={run}
          onClose={() => setApproving(false)}
          onApproved={async (slips) => {
            setApproving(false);
            watchItems(run.items.filter((i) => slips.includes(i.id)));
            await reload();
          }}
        />
      )}
      <ReviewPay
        method={review}
        period={run.period_label}
        items={unpaid}
        allowance={allowance.read}
        isOwner={isOwner}
        onClose={() => setReview(null)}
        onConfirm={() => {
          const m = review;
          setReview(null);
          if (m === "treasury") void paySigned.run();
          else if (m === "operator") void payOperator.run();
        }}
      />
    </>
  );
  return { controls };
}

/** The review before money moves: who gets paid, the total, what it is paid from, and whether that covers it. */
function ReviewPay({
  method,
  period,
  items,
  allowance,
  isOwner,
  onClose,
  onConfirm,
}: {
  method: Method | null;
  period: string;
  items: Item[];
  allowance: AllowanceRead;
  isOwner: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { wallet } = useSession();
  // undefined: reading; null: couldn't read.
  const [balance, setBalance] = useState<bigint | null | undefined>(undefined);
  useEffect(() => {
    if (method !== "treasury" || !wallet) return;
    let live = true;
    setBalance(undefined);
    wallet.balances().then(
      (b) => live && setBalance(b.registered ? b.spendable + b.receiving : 0n),
      (e) => {
        console.error(e);
        if (live) setBalance(null);
      },
    );
    return () => {
      live = false;
    };
  }, [method, wallet]);
  const total = sumOf(items);
  const treasury = method === "treasury";
  const available: bigint | null | undefined = treasury
    ? balance
    : allowance.state === "live"
      ? allowance.left
      : allowance.state === "none" || allowance.state === "expired"
        ? 0n
        : null;
  const short = typeof available === "bigint" && available < total ? total - available : null;
  const treasuryLink = <Link to="/treasury" className="underline decoration-current/40 underline-offset-2">Treasury</Link>;
  let source: ReactNode;
  if (treasury) source = balance === undefined ? <span className="text-ink-faint">Checking…</span> : balance === null ? <span className="text-ink-faint">Couldn't read it</span> : <><Amount units={balance} /> tUSDC</>;
  else if (!isOwner) source = null; // only the owner can see the allowance
  else if (allowance.state === "live") source = <><Amount units={allowance.left} /> tUSDC</>;
  else if (allowance.state === "none") source = <span className="text-warn">Nothing set aside</span>;
  else if (allowance.state === "expired") source = <span className="text-warn">Expired</span>;
  else if (allowance.state === "reading") source = <span className="text-ink-faint">Checking…</span>;
  else source = <span className="text-ink-faint">Couldn't read it</span>;
  const row = "flex min-h-10 items-center justify-between gap-4";
  return (
    <Sheet
      open={method !== null}
      onClose={onClose}
      title={`Pay ${period}`}
      description={
        treasury
          ? "From the treasury. You approve each person's payment."
          : "From the money set aside on Treasury. No signature needed."
      }
      footer={
        <>
          <Button variant="quiet" className="max-sm:basis-20!" onClick={onClose}>Cancel</Button>
          <Button className="max-sm:basis-auto!" onClick={onConfirm} disabled={items.length === 0 || (treasury && (balance === undefined || short !== null))}>
            Pay {formatAmount(total)} tUSDC
          </Button>
        </>
      }
    >
      <h3 className="text-[13px] font-medium text-ink-soft">Who gets paid ({items.length})</h3>
      <ul className="m-0 mt-1 list-none divide-y divide-rule p-0 text-sm">
        {items.map((i) => (
          <li key={i.id} className={row}>
            <span className="min-w-0 truncate">{i.display_name}</span>
            <span className="font-medium tabular-nums"><Amount units={i.amount} /></span>
          </li>
        ))}
      </ul>
      <dl className="mt-4 border-t border-rule text-sm">
        <div className={`${row} border-b border-rule`}>
          <dt className="text-ink-soft">Total</dt>
          <dd className="tabular-nums"><span className="font-medium"><Amount units={total} /></span> tUSDC</dd>
        </div>
        {source ? (
          <div className={row}>
            <dt className="text-ink-soft">{treasury ? "Available" : "Set aside"}</dt>
            <dd className="text-right tabular-nums">{source}</dd>
          </div>
        ) : null}
      </dl>
      {short !== null && (
        <div className="mt-4">
          <Notice tone="error">
            {treasury ? (
              <>Short by {formatAmount(short)} tUSDC. Add funds on {treasuryLink} first.</>
            ) : (
              <>
                Short by {formatAmount(short)} tUSDC, so some payments won't go through. Set more aside on {treasuryLink}.
              </>
            )}
          </Notice>
        </div>
      )}
    </Sheet>
  );
}

/**
 * The owner approves a run on chain: every person, wallet and amount, checked by this browser first. One signature,
 * then the contract pays exactly these.
 */
function ApprovePay({ open, run, onClose, onApproved }: { open: boolean; run: Run; onClose: () => void; onApproved: (items: string[]) => Promise<void> }) {
  const { workspace, wallet, identity } = useSession();
  const [checked, setChecked] = useState<CheckedPayRun | null>(null);
  const [part, setPart] = useState<string | null>(null);
  const setAside = useOperatorAllowance(open ? workspace?.sealed?.contract : undefined);
  const opened = useRef(0);
  const check = useAction(async () => {
    const mine = opened.current;
    const c = await checkPayRun(wallet!, workspace!, run);
    if (opened.current === mine) setChecked(c);
  });
  const sign = useAction(async (c: CheckedPayRun) => {
    await approvePayRun(wallet!, workspace!, run.id, c, (n, of) => setPart(of > 1 ? ` (${n} of ${of})` : ""));
    await onApproved(c.slips.map((s) => s.item));
  });
  useEffect(() => {
    opened.current++;
    setChecked(null);
    setPart(null);
    check.setError(null);
    sign.setError(null);
    if (!open) return;
    // Not at once: React's dev mode runs this twice, and the second check would be skipped while the first, now out of date, is going.
    const start = window.setTimeout(() => void check.run());
    return () => clearTimeout(start);
  }, [open, run.id]); // once per opening: the list being signed must not change under the owner
  const total = checked?.slips.reduce((a, s) => a + BigInt(s.amount), 0n) ?? 0n;
  const left = setAside.read.state === "live" ? setAside.read.left : setAside.read.state === "none" || setAside.read.state === "expired" ? 0n : null;
  const short = checked && left !== null && left < total ? total - left : null;
  const row = "flex min-h-10 items-center justify-between gap-4";
  return (
    <Sheet
      open={open}
      onClose={() => !sign.busy && onClose()}
      title={`Approve ${run.period_label}`}
      description="Once you sign, exactly these people are paid exactly these amounts."
      error={sign.error ?? check.error}
      tx={sign.error ? sign.tx : check.tx}
      footer={
        <>
          {/* Beside the button it turns off, so a long list can't push it out of sight. */}
          {short !== null && (
            <div className="basis-full max-sm:basis-full!">
              <Notice tone="error">
                Short by {formatAmount(short)} tUSDC. Set more aside for sealed claims and pay on <Link to="/treasury" className="underline decoration-current/40 underline-offset-2">Treasury</Link> first.
              </Notice>
            </div>
          )}
          <Button variant="quiet" className="max-sm:basis-20!" disabled={sign.busy} onClick={onClose}>Cancel</Button>
          <Button className="max-sm:basis-auto!" busy={sign.busy} disabled={!checked || checked.slips.length === 0 || short !== null} onClick={() => checked && void sign.run(checked)}>
            {checked ? `Approve ${formatAmount(total)} tUSDC` : "Approve"}
          </Button>
        </>
      }
    >
      {check.busy && <p role="status" className="text-sm text-ink-soft">Checking every payslip…</p>}
      {checked && (
        <>
          <ul className="m-0 list-none divide-y divide-rule p-0 text-sm">
            {checked.slips.map((s) => (
              <li key={s.item} className="py-2.5">
                <div className="flex items-center justify-between gap-4">
                  <span className="min-w-0 truncate">{s.name}</span>
                  <span className="font-medium tabular-nums"><Amount units={s.amount} /></span>
                </div>
                <div className="mt-2"><Address value={s.payee} /></div>
              </li>
            ))}
          </ul>
          <dl className="mt-2 border-t border-rule text-sm">
            <div className={`${row} border-b border-rule`}>
              <dt className="text-ink-soft">Total</dt>
              <dd className="tabular-nums"><span className="font-medium"><Amount units={total} /></span> tUSDC</dd>
            </div>
            <div className={row}>
              <dt className="text-ink-soft">Set aside</dt>
              <dd className="text-right tabular-nums">{left !== null ? <><Amount units={left} /> tUSDC</> : <span className="text-ink-faint">{setAside.read.state === "reading" ? "Checking…" : "Couldn't read it"}</span>}</dd>
            </div>
          </dl>
          <div className="mt-4 space-y-3 empty:hidden">
            {!isRegular(run) && <Notice tone="info">This is extra pay, on top of the month's.</Notice>}
            {checked.leftOut.length > 0 && <Notice tone="info">Not included, no longer on payroll: {checked.leftOut.join(", ")}.</Notice>}
          </div>
        </>
      )}
      {sign.busy && <p role="status" className="mt-3 text-sm text-ink-soft">{identity?.kind === "wallet" ? `Approve this in your wallet${part ?? ""}…` : `Signing${part ?? ""}…`}</p>}
    </Sheet>
  );
}

/** Another unfinished run: its payslips and, while anything is unpaid, the ways to pay it. */
function RunBlock({ run, main, isOwner, reload, allowance, onSigning }: { run: Run; main: boolean; isOwner: boolean; reload: () => Promise<Run[] | undefined>; allowance: OperatorAllowance; onSigning: OnSigning }) {
  const pay = useRunPayment(run, isOwner, reload, allowance, onSigning, main);
  return (
    <Card as="section" className="mt-4 sm:mt-6" aria-labelledby={`run-${run.id}`}>
      <PanelTitle
        id={`run-${run.id}`}
        title={run.period_label}
        aside={
          <span className="flex items-center gap-3 text-sm">
            <RunStatus run={run} />
            <span className="text-ink-soft tabular-nums"><span className="font-medium text-ink"><Amount units={run.total} /></span> tUSDC</span>
          </span>
        }
      />
      <div className="mt-2"><PayslipTable items={run.items} /></div>
      {pay.controls}
    </Card>
  );
}

function ScheduleForm({ open, onDone, onCancel }: { open: boolean; onDone: () => void; onCancel: () => void }) {
  const id = useId();
  const { workspace, refresh } = useSession();
  const toast = useToast();
  const [date, setDate] = useState(() => toLocalInput(workspace?.nextPayrollAt));
  const [auto, setAuto] = useState(workspace?.payrollAuto ?? false);
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Saved in another time zone, the time here differs from the one on the card: say whose it is.
  const elsewhere = !!workspace?.nextPayrollAt && !!workspace.paydayZone && workspace.paydayZone !== own;
  // Paying automatically needs a day to do it on.
  const [noDate, setNoDate] = useState(false);
  const save = useAction(async () => {
    // With the time zone, so the server keeps the day and hour picked here. A browser that can't tell its zone sends none: UTC.
    const timeZone = own === "Etc/Unknown" ? undefined : own;
    await api(`/api/workspaces/${workspace!.id}/payroll/schedule`, { method: "PUT", body: { nextPayrollAt: date ? new Date(date).toISOString() : null, auto, timeZone } });
    onDone();
    // Saved is saved: a slow or failed re-read of the company doesn't hold the dialog open.
    void refresh().catch((e) => console.error(e));
    toast({
      text: date ? `Payday saved: ${fmtDateTime(new Date(date))}, ${auto ? "paid automatically" : "with a reminder to pay"}.` : "Payday cleared.",
    });
  });
  return (
    <Sheet
      open={open}
      onClose={onCancel}
      title="Payday"
      help="Automatic payment uses the money you set aside on Treasury. Without it, you get a reminder."
      error={save.error}
      footer={
        <>
          <Button type="button" variant="quiet" onClick={onCancel} disabled={save.busy}>Cancel</Button>
          <Button type="submit" form={id} busy={save.busy}>Save</Button>
        </>
      }
    >
      <form id={id} className="space-y-5" onSubmit={(e) => { e.preventDefault(); if (auto && !date) setNoDate(true); else void save.run(); }}>
        <Field label="Next payday" error={noDate && auto && !date ? "Pick a date, or turn off automatic payment." : null} hint={elsewhere ? `Repeats every month. This is your own time, ${own.replaceAll("_", " ")}.` : "Repeats every month."}><Input type="datetime-local" min={toLocalInput(new Date().toISOString())} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} className="size-4" />
          Pay automatically
        </label>
      </form>
    </Sheet>
  );
}

/** ISO timestamp -> the local "YYYY-MM-DDTHH:mm" a datetime-local input expects, so saving unchanged does not shift the time. */
function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
