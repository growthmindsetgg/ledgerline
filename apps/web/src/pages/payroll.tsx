import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { formatAmount } from "@ledgerline/core";
import { StackedBars, monthShort } from "../components/charts";
import {
  Amount,
  Button,
  Empty,
  Field,
  FigureText,
  Info,
  Input,
  LoadError,
  Notice,
  PageHeader,
  PanelTitle,
  Person,
  Sheet,
  Skeleton,
  SkeletonRows,
  StatusPill,
  TxLink,
  buttonCls,
  fmtDate,
  fmtDateTime,
  humanError,
  rowHover,
  sentence,
  shortAddr,
  tableCls,
  tableWrap,
  td,
  th,
  txHashIn,
  useAction,
  useLoad,
  useToast,
} from "../components/ui";
import { api, ApiError } from "../lib/api";
import { useSession, type WorkspaceInfo } from "../lib/session";

interface Item {
  id: string;
  recipient_address: string;
  amount: string;
  status: string;
  tx_hash: string | null;
  error: string | null;
  display_name: string;
  /** When the item was last claimed for payment; tells a fresh operator attempt from an old failure. */
  paying_since?: string | null;
}
interface Run { id: string; period_label: string; status: string; method: string | null; created_at: string; completed_at?: string | null; items: Item[]; total: string }
interface Member { user_id: string; display_name: string; role: string; status: string; onchain_status: string }
interface Employee { id: string; user_id: string; salary: string; active: number }

const LEDGERS_PER_DAY = 17_280; // ~5 s per ledger
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
const sumOf = (items: Item[]) => items.reduce((a, i) => a + BigInt(i.amount), 0n);
const sameLabel = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const monthLabel = (d: Date) => d.toLocaleString("en", { month: "long", year: "numeric" });

/** The first month from this one on that has no run yet, so the default never repeats a paid period. */
function nextFreePeriod(runs: Run[], now = new Date()): string {
  for (let i = 0; i < 36; i++) {
    const label = monthLabel(new Date(now.getFullYear(), now.getMonth() + i, 1));
    if (!runs.some((r) => sameLabel(r.period_label, label))) return label;
  }
  return monthLabel(now);
}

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
type Exclusion = "Wallet not set up" | "No pay set" | "Off payroll" | "Auditor";
interface Team { included: { id: string; name: string; amount: string }[]; excluded: { id: string; name: string; reason: Exclusion }[] }
function teamFor(members: Member[], employees: Employee[]): Team {
  const team: Team = { included: [], excluded: [] };
  for (const m of members) {
    if (m.status !== "active") continue;
    const e = employees.find((x) => x.user_id === m.user_id);
    if (e?.active && m.onchain_status === "registered") {
      team.included.push({ id: m.user_id, name: m.display_name, amount: e.salary });
      continue;
    }
    if (m.role === "owner" && !e) continue; // the owner is listed only if they put themselves on payroll
    team.excluded.push({
      id: m.user_id,
      name: m.display_name,
      reason: m.role === "auditor" ? "Auditor" : !e ? "No pay set" : !e.active ? "Off payroll" : "Wallet not set up",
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
      setRead({ state: "error" });
    }
  }, [wallet, spender]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { read, reload };
}
type OperatorAllowance = ReturnType<typeof useOperatorAllowance>;

/** The last six calendar months as "YYYY-MM", oldest first. */
function lastSixMonths(now = new Date()): string[] {
  return Array.from({ length: 6 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - 5 + i, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  });
}

export function Payroll() {
  const { workspace, wallet } = useSession();
  const toast = useToast();
  const [sheet, setSheet] = useState<"prepare" | "schedule" | null>(null);
  const ws = workspace?.id;
  const runsQ = useLoad(() => (ws ? api<Run[]>(`/api/workspaces/${ws}/payroll/runs`) : new Promise<Run[]>(() => {})), [ws]);
  const teamQ = useLoad(
    async () => {
      if (!ws) return new Promise<Team>(() => {});
      const [members, employees] = await Promise.all([api<Member[]>(`/api/workspaces/${ws}/members`), api<Employee[]>(`/api/workspaces/${ws}/employees`)]);
      return teamFor(members, employees);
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

  if (!workspace || !wallet) return null;
  const list = runs ?? [];
  const team = teamQ.data;
  const nobodyToPay = !!team && team.included.length === 0;
  // One primary action per view: an unpaid run owns it; otherwise the header does.
  const runNeedsPaying = list.some((r) => unpaidOf(r).length > 0);
  // A run still being prepared or paid blocks a new one: finishing it is the next step.
  const moving = list.find((r) => r.status === "draft" || r.status === "in_progress");
  const thisMonthPaid = list.some((r) => sameLabel(r.period_label, monthLabel(new Date())) && r.status === "completed");
  const prepareIsPrimary = runs !== undefined && !nobodyToPay && !runNeedsPaying && !moving && !thisMonthPaid;
  const closeSheet = () => setSheet(null);
  // The newest run and anything unfinished stay open; older completed runs collapse to one line each.
  const open = list.filter((r, i) => i === 0 || r.status !== "completed");
  const earlier = list.filter((r) => !open.includes(r));
  const current = open[0];
  const others = open.slice(1);
  const prepare = <Button variant={prepareIsPrimary ? "primary" : "quiet"} onClick={() => setSheet("prepare")}>Prepare pay run</Button>;
  const setPay = <Link to="/people" className={buttonCls("primary")}>Set pay on People</Link>;
  const primary = runs === undefined || moving ? undefined : prepareIsPrimary ? prepare : nobodyToPay && !runNeedsPaying ? setPay : undefined;

  // Paid per month, from the payslips the page already has.
  const months = lastSixMonths();
  const perMonth = months.map((m) =>
    list.reduce((a, r) => ((r.completed_at ?? r.created_at).slice(0, 7) === m ? a + r.items.filter((i) => i.status === "paid").reduce((b, i) => b + BigInt(i.amount), 0n) : a), 0n),
  );

  return (
    <div>
      <PageHeader
        title="Payroll"
        help="Each payslip is a confidential transfer: the chain records who was paid and when, never how much. Your auditor can decrypt every amount."
        lede={
          moving
            ? moving.status === "in_progress"
              ? `${moving.period_label} is being paid. Prepare the next run once it's done.`
              : `Pay ${moving.period_label} before preparing another run.`
            : undefined
        }
        actions={
          <>
            {isOwner && <Button variant="quiet" onClick={() => setSheet("schedule")}>Schedule</Button>}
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
      {runs ? <RunLifecycle run={current} workspace={workspace} team={team} /> : runsQ.error ? null : <RunSteps steps={LOADING_STEPS} label="Pay run progress, loading" />}

      <div className="mt-8 grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-8">
          {current ? (
            <CurrentRun run={current} isOwner={isOwner} reload={reloadRuns} months={months} perMonth={perMonth} allowance={allowance} workspace={workspace} />
          ) : (
            <section className="surface h-full rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="run-title">
              <PanelTitle id="run-title" title="Pay runs" />
              {runs === undefined ? (
                <div className="mt-3 space-y-3" role="status" aria-label="Loading pay runs">
                  <Skeleton className="h-10 w-48" />
                  <Skeleton className="h-3.5 w-72" />
                </div>
              ) : (
                <p className="mt-2 text-sm text-ink-soft">
                  {nobodyToPay ? "No pay runs yet. Set pay on People for someone whose wallet is set up, then prepare a run here." : "No pay runs yet. Prepare the first one when payday comes."}
                </p>
              )}
              <div className="mt-6 border-t border-rule pt-5">
                <StackedBars
                  months={months}
                  series={[{ key: "payroll", label: "Payroll", color: "seal" }]}
                  values={[perMonth]}
                  empty={<p className="max-w-[40ch] text-sm text-ink-soft">Payroll appears here, month by month, after the first pay run.</p>}
                />
              </div>
            </section>
          )}
        </div>
        <ScheduleCard workspace={workspace} isOwner={isOwner} allowance={allowance.read} />
      </div>

      {current && current.items.length > 0 && (
        <section className="mt-10" aria-labelledby="slips-title">
          <PanelTitle id="slips-title" title={`Payslips, ${current.period_label}`} />
          <div className="mt-2"><PayslipTable items={current.items} /></div>
        </section>
      )}

      {others.map((r) => (
        <RunBlock key={r.id} run={r} isOwner={isOwner} reload={reloadRuns} allowance={allowance} />
      ))}

      {earlier.length > 0 && (
        <section className="mt-10" aria-labelledby="earlier-title">
          <PanelTitle id="earlier-title" title="Earlier runs" />
          <div className={`${tableWrap} mt-2 border-t border-rule`}>
            {earlier.map((r) => <RunRow key={r.id} run={r} />)}
          </div>
        </section>
      )}

      <Sheet open={sheet === "prepare"} onClose={closeSheet} title="Prepare pay run" description="Everyone on payroll with a set-up wallet.">
        {sheet === "prepare" && (
          <PrepareForm
            ws={workspace.id}
            runs={list}
            team={team}
            teamError={teamQ.error}
            onRetryTeam={() => void teamQ.reload()}
            onDone={async (run) => {
              await reloadRuns();
              closeSheet();
              toast({ text: `Prepared ${run.period_label}: ${run.items.length} ${run.items.length === 1 ? "payslip" : "payslips"}, ${formatAmount(BigInt(run.total))} tUSDC.`, tone: "info" });
            }}
            onCancel={closeSheet}
          />
        )}
      </Sheet>
      {isOwner && (
        <Sheet
          open={sheet === "schedule"}
          onClose={closeSheet}
          title="Payroll schedule"
          description={
            <span className="inline-flex items-center gap-1">
              Repeats monthly.
              <Info label="How the schedule works">
                Without automatic payment, a run is prepared on payday and you are notified to pay it. With it, the operator pays from its allowance and
                stops if the allowance runs short.
              </Info>
            </span>
          }
        >
          <ScheduleForm onDone={closeSheet} onCancel={closeSheet} />
        </Sheet>
      )}
    </div>
  );
}

type Step = { title: string; meta?: ReactNode; state: "done" | "current" | "todo" };
const LOADING_STEPS: Step[] = ["Prepared", "Paying", "Paid", "Next payday"].map((title) => ({ title, state: "todo", meta: <Skeleton className="mt-1 h-3 w-24" /> }));

/**
 * The run's lifecycle as equal 3px segments with a title and a meta line under each.
 * Finished steps recede (ink-faint), the current one is ink, upcoming ones veil; yellow stays for the primary action.
 */
function RunSteps({ steps, label }: { steps: Step[]; label: string }) {
  const word = { done: "Done", current: "Current step", todo: "Not yet" };
  return (
    <ol
      aria-label={label}
      className="m-0 grid list-none grid-cols-2 gap-x-2 gap-y-5 p-0 md:[grid-template-columns:repeat(var(--n),minmax(0,1fr))]"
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

/** The newest run's lifecycle, from state the page already has: prepared, paying, paid, next payday. */
function RunLifecycle({ run, workspace, team }: { run: Run | undefined; workspace: WorkspaceInfo; team: Team | undefined }) {
  const n = run?.items.length ?? 0;
  const paid = run?.items.filter((i) => i.status === "paid").length ?? 0;
  const allPaid = !!run && n > 0 && paid === n;
  const completed = run?.status === "completed";
  const payday = workspace.nextPayrollAt ? `${fmtDateTime(workspace.nextPayrollAt)}, ${workspace.payrollAuto ? "automatic" : "manual"}` : "Not scheduled";
  const peopleLink = <Link to="/people" className="underline decoration-ink/30 underline-offset-2 hover:text-ink">People</Link>;
  const steps: Step[] = [
    {
      title: "Prepared",
      state: run ? "done" : "current",
      meta: run ? (
        `${run.period_label}, ${people(n)}`
      ) : team && team.included.length > 0 ? (
        `${people(team.included.length)} can be paid`
      ) : (
        <>Set pay on {peopleLink}, then prepare a run</>
      ),
    },
    { title: "Paying", state: !run ? "todo" : completed || allPaid ? "done" : "current", meta: run ? `${paid} of ${n} paid` : "–" },
    { title: "Paid", state: completed || allPaid ? "done" : "todo", meta: run && (completed || allPaid) ? fmtDate(run.completed_at ?? run.created_at) : "–" },
    { title: "Next payday", state: run && (completed || allPaid) ? "current" : "todo", meta: payday },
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
  return run.status === "partial" ? <Pill tone="warn">{runStatusText(run)}</Pill> : <StatusPill status={run.status} />;
}

/** The current run as the hero: total, progress, the ways to pay it, and paid per month. */
function CurrentRun({
  run,
  isOwner,
  reload,
  months,
  perMonth,
  allowance,
  workspace,
}: {
  run: Run;
  isOwner: boolean;
  reload: () => Promise<Run[] | undefined>;
  months: string[];
  perMonth: bigint[];
  allowance: OperatorAllowance;
  workspace: WorkspaceInfo;
}) {
  const pay = useRunPayment(run, isOwner, reload, allowance);
  const n = run.items.length;
  const completed = run.status === "completed";
  return (
    <section className="surface h-full rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="run-title">
      <PanelTitle id="run-title" title={run.period_label} aside={<RunStatus run={run} />} />
      <div className="mt-3 flex flex-wrap items-baseline gap-x-2 text-[2rem] leading-10 font-medium tracking-[-0.03em] sm:text-[2.5rem] sm:leading-[48px]">
        <FigureText text={formatAmount(BigInt(run.total))} suffix="tUSDC" />
      </div>
      <p className="mt-1.5 text-sm text-ink-soft">
        {completed ? (
          <>
            {n === 1 ? "1 payslip" : `All ${n} payslips`} paid {fmtDate(run.completed_at ?? run.created_at)}, each a confidential transfer.{" "}
            {workspace.nextPayrollAt ? `Next payday ${fmtDate(workspace.nextPayrollAt)}.` : "No next payday scheduled."}
          </>
        ) : (
          <>
            {n} {n === 1 ? "payslip" : "payslips"}, each a confidential transfer. Prepared {fmtDate(run.created_at)}.
          </>
        )}
      </p>
      {pay.controls}
      <div className="mt-6 border-t border-rule pt-5">
        <h3 className="mb-4 text-[13px] font-medium text-ink-soft">Payroll paid, last 6 months</h3>
        <StackedBars
          months={months}
          series={[{ key: "payroll", label: "Payroll", color: "seal" }]}
          values={[perMonth]}
          rangeLabel={`${monthShort(months[0]!, true)} to ${monthShort(months[5]!, true)}`}
          empty={<p className="max-w-[40ch] text-sm text-ink-soft">Payroll appears here, month by month, once this run is paid.</p>}
        />
      </div>
    </section>
  );
}

/** Next payday and how runs get paid. The operator is "Ready" only with an allowance to spend. */
function ScheduleCard({ workspace, isOwner, allowance }: { workspace: WorkspaceInfo; isOwner: boolean; allowance: AllowanceRead }) {
  const treasury = <Link to="/treasury" className="text-ink-soft underline decoration-ink/30 underline-offset-2 hover:text-ink">Treasury</Link>;
  let pill: ReactNode;
  let note: ReactNode = <>The operator can only spend the allowance granted on {treasury}.</>;
  if (workspace.operatorsStatus !== "ready") pill = <StatusPill status={workspace.operatorsStatus} />;
  else if (!isOwner) {
    pill = <Pill tone="neutral">Set up</Pill>;
    note = <>The operator can only spend the allowance the owner grants on Treasury. Its allowance is visible to the owner.</>;
  } else if (allowance.state === "live") pill = <Pill tone={allowance.left > 0n ? "ok" : "warn"}>Allowance {formatAmount(allowance.left)} left</Pill>;
  else if (allowance.state === "none" || allowance.state === "expired") {
    pill = <Pill tone="warn">{allowance.state === "none" ? "No allowance" : "Allowance expired"}</Pill>;
    note = <>The operator can't pay anyone until you grant it an allowance on {treasury}.</>;
  } else if (allowance.state === "reading") pill = <span className="text-xs text-ink-faint">Checking…</span>;
  else pill = <StatusPill status="registered" />;
  return (
    <section className="surface min-w-0 self-start rounded-[14px] p-5 min-[1600px]:p-6 lg:col-span-4" aria-labelledby="sched-title">
      <PanelTitle id="sched-title" title="Payday" />
      <dl className="mt-3 text-sm">
        <div className="flex min-h-12 items-center justify-between gap-4 border-b border-rule">
          <dt className="text-ink-soft">Next payday</dt>
          <dd className="text-right font-medium">{workspace.nextPayrollAt ? fmtDateTime(workspace.nextPayrollAt) : <span className="font-normal text-ink-faint">Not scheduled</span>}</dd>
        </div>
        <div className="flex min-h-12 items-center justify-between gap-4 border-b border-rule">
          <dt className="text-ink-soft">On payday</dt>
          <dd className="text-right">{workspace.payrollAuto ? "Operator pays automatically" : "Run is prepared, you pay it"}</dd>
        </div>
        <div className="flex min-h-12 items-center justify-between gap-4">
          <dt className="text-ink-soft">Payroll operator</dt>
          <dd>{pill}</dd>
        </div>
      </dl>
      <p className="mt-4 text-xs leading-relaxed text-ink-faint">{note}</p>
    </section>
  );
}

function PrepareForm({
  ws,
  runs,
  team,
  teamError,
  onRetryTeam,
  onDone,
  onCancel,
}: {
  ws: string;
  runs: Run[];
  team: Team | undefined;
  teamError: string | null;
  onRetryTeam: () => void;
  onDone: (run: Run) => Promise<void>;
  onCancel: () => void;
}) {
  const [period, setPeriod] = useState(() => nextFreePeriod(runs));
  // The explicit "second run" confirmation belongs to the label it was given for.
  const [secondFor, setSecondFor] = useState<string | null>(null);
  const label = period.trim();
  const clash = label ? runs.find((r) => sameLabel(r.period_label, label)) : undefined;
  const secondConfirmed = !!clash && secondFor !== null && sameLabel(secondFor, label);
  const nobody = !!team && team.included.length === 0;
  const create = useAction(async () => {
    const run = await api<Run>(`/api/workspaces/${ws}/payroll/runs`, { body: { periodLabel: label } });
    await onDone(run);
  });
  const total = team?.included.reduce((a, p) => a + BigInt(p.amount), 0n) ?? 0n;
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void create.run(); }}>
      <Field label="Pay period" hint={clash ? undefined : "The next month without a pay run."}>
        <Input value={period} onChange={(e) => setPeriod(e.target.value)} autoFocus />
      </Field>
      {clash && (
        <div className="space-y-3">
          <Notice tone="error">
            <span className="font-medium">{clash.period_label} already has a pay run</span> ({runStatusText(clash).toLowerCase()},{" "}
            {clash.items.filter((i) => i.status === "paid").length} of {clash.items.length} paid). Preparing another pays everyone in it again.
          </Notice>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={secondConfirmed} onChange={(e) => setSecondFor(e.target.checked ? label : null)} className="mt-0.5 size-4" />
            This is a second run for {clash.period_label}
          </label>
        </div>
      )}
      <div>
        {teamError ? (
          <LoadError what="who is on payroll" error={teamError} onRetry={onRetryTeam} />
        ) : !team ? (
          <SkeletonRows rows={2} label="Loading who is on payroll" />
        ) : nobody ? (
          <Empty action={<Link to="/people" className={buttonCls("quiet", "sm")}>Open People</Link>}>No one can be paid yet. Set pay on People for someone whose wallet is set up.</Empty>
        ) : (
          <>
            <h3 className="text-[13px] font-medium text-ink-soft">Included ({team.included.length})</h3>
            <ul className="m-0 mt-1 list-none divide-y divide-rule p-0 text-sm">
              {team.included.map((p) => (
                <li key={p.id} className="flex min-h-10 items-center justify-between gap-4">
                  <span className="min-w-0 truncate">{p.name}</span>
                  <span className="font-medium tabular-nums"><Amount units={p.amount} /></span>
                </li>
              ))}
              <li className="flex min-h-10 items-center justify-between gap-4 text-ink-soft">
                <span>Total</span>
                <span className="tabular-nums"><span className="font-medium text-ink"><Amount units={total} /></span> tUSDC</span>
              </li>
            </ul>
            {team.excluded.length > 0 && (
              <>
                <h3 className="mt-5 text-[13px] font-medium text-ink-soft">Not included ({team.excluded.length})</h3>
                <ul className="m-0 mt-1 list-none divide-y divide-rule p-0 text-sm">
                  {team.excluded.map((p) => (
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
      {create.error && <Notice tone="error">{create.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onCancel} disabled={create.busy}>Cancel</Button>
        <Button type="submit" busy={create.busy} disabled={!label || (!!clash && !secondConfirmed) || nobody}>Prepare pay run</Button>
      </div>
    </form>
  );
}

/** The payslips of a run: calm table, initials avatars, two-line rows; stacked on a phone. */
function PayslipTable({ items }: { items: Item[] }) {
  return (
    <div className={tableWrap}>
      <table className={tableCls}>
        <thead>
          <tr>
            <th className={th}>Employee</th>
            <th className={`${th} text-right`}>Amount</th>
            <th className={`${th} hidden sm:table-cell`}>Status</th>
            <th className={`${th} hidden md:table-cell`}>On chain</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id} className={rowHover}>
              <td className={`${td} h-[60px]`}>
                <Person name={i.display_name} meta={<span className="tabular-nums">{shortAddr(i.recipient_address)}</span>} />
                {i.error && <div className="mt-1 max-w-72 pl-10 text-xs text-alert">{i.error}</div>}
                {i.tx_hash && <div className="mt-1 pl-10 text-xs text-ink-soft md:hidden"><TxLink hash={i.tx_hash} /></div>}
              </td>
              <td className={`${td} text-right`}>
                <div className="font-medium tabular-nums"><Amount units={i.amount} /></div>
                <div className="mt-1 sm:hidden"><StatusPill status={i.status} /></div>
              </td>
              <td className={`${td} hidden sm:table-cell`}><StatusPill status={i.status} /></td>
              <td className={`${td} hidden text-ink-soft md:table-cell`}>{i.tx_hash ? <TxLink hash={i.tx_hash} /> : "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A completed earlier run as one line; expands to its payslips. */
function RunRow({ run }: { run: Run }) {
  const [toggled, setToggled] = useState(false);
  return (
    <div className="border-b border-rule">
      <button
        type="button"
        aria-expanded={toggled}
        onClick={() => setToggled((t) => !t)}
        className="flex min-h-[52px] w-full flex-wrap items-center gap-x-6 gap-y-1 px-3 py-2.5 text-left text-sm transition-colors duration-[120ms] hover:bg-lift"
      >
        <svg viewBox="0 0 16 16" className={`size-3.5 shrink-0 text-ink-faint transition-transform ${toggled ? "rotate-90" : ""}`} fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <path d="M6 4l4 4-4 4" />
        </svg>
        <span className="min-w-36 flex-1 font-medium">{run.period_label}</span>
        <span className="font-medium tabular-nums"><Amount units={run.total} /></span>
        <RunStatus run={run} />
        <span className="hidden w-28 text-right text-ink-faint tabular-nums sm:inline">{fmtDate(run.completed_at ?? run.created_at)}</span>
      </button>
      {toggled && <div className="px-3 pb-4"><PayslipTable items={run.items} /></div>}
    </div>
  );
}

type Method = "treasury" | "operator";

/**
 * Paying a run: the owner signs each payslip here, or the payroll operator pays from its allowance.
 * Both start from a review of who gets paid, the total and what it is paid from.
 */
function useRunPayment(run: Run, isOwner: boolean, reload: () => Promise<Run[] | undefined>, allowance: OperatorAllowance) {
  const { workspace, wallet } = useSession();
  const toast = useToast();
  const [progress, setProgress] = useState<string | null>(null);
  const [review, setReview] = useState<Method | null>(null);
  const [, bump] = useState(0);
  const base = `/api/workspaces/${workspace?.id}/payroll/runs/${run.id}`;
  const unpaid = unpaidOf(run);
  const unrecorded = run.items.flatMap((item) => {
    const tx = item.status === "paid" ? null : savedHash(run.id, item.id);
    return tx ? [{ item, tx }] : [];
  });
  // Once the server shows an item paid, its kept hash has done its job.
  useEffect(() => {
    for (const i of run.items) if (i.status === "paid") clearHash(run.id, i.id);
  }, [run]);

  /** Report a tx hash. If the server had set the item aside (an interrupted payment), claim it again first. */
  const record = async (itemId: string, tx: string) => {
    try {
      await api(`${base}/items/${itemId}/result`, { body: { tx } });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409) throw e;
      if (/item is paid/i.test(e.message)) return;
      await api(`${base}/items/${itemId}/start`, { method: "POST" });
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
    for (const [n, item] of todo.entries()) {
      setProgress(`Proving payment ${n + 1} of ${todo.length} (${item.display_name})…`);
      await api(`${base}/items/${item.id}/start`, { method: "POST" });
      let tx: string;
      try {
        tx = await wallet.pay(item.recipient_address, BigInt(item.amount));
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
      setProgress(`Recording payment ${n + 1} of ${todo.length} (${item.display_name})…`);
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
  });

  const recordAgain = useAction(async (item: Item, tx: string) => {
    try {
      await record(item.id, tx);
    } catch (e) {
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
  const payOperator = useAction(async () => {
    const targets = unpaidOf(run);
    await api(`${base}/execute-operator`, { method: "POST" });
    setWatch({ ids: targets.map((i) => i.id), since: Object.fromEntries(targets.map((i) => [i.id, i.paying_since])), at: Date.now() });
  });
  const latest = useRef({ reload, toast, allowance, runId: run.id });
  latest.current = { reload, toast, allowance, runId: run.id };
  useEffect(() => {
    if (!watch) return;
    let stopped = false;
    let timer = 0;
    const finish = () => {
      setWatch(null);
      void latest.current.allowance.reload();
    };
    const tick = async () => {
      const { reload, toast, runId } = latest.current;
      const fresh = (await reload())?.find((r) => r.id === runId);
      if (stopped) return;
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
              text: `Payroll operator stopped: ${failed[0]?.error ?? "a payment failed"}${paid.length > 0 ? ` Paid ${paid.length} of ${t.length}, ${formatAmount(sum)} tUSDC.` : ""}`,
            });
          return;
        }
      }
      if (elapsed > 90_000) {
        finish();
        toast({ tone: "info", text: "The payroll operator is still working. This page updates when it finishes." });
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

  const busy = paySigned.busy || payOperator.busy || recordAgain.busy || !!watch;
  const watched = watch ? run.items.filter((i) => watch.ids.includes(i.id)) : [];
  const error = paySigned.error ?? payOperator.error ?? recordAgain.error;

  const controls = (
    <>
      {unrecorded.length > 0 && (
        <div className="mt-5 space-y-2">
          {unrecorded.map(({ item, tx }) => (
            <div key={item.id} role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn-soft px-3.5 py-2.5 text-sm text-warn">
              <span>
                <span className="font-medium">{item.display_name}: paid on chain, not yet recorded.</span> Don't pay {item.display_name} again.{" "}
                <TxLink hash={tx} label="View transaction" />
              </span>
              <Button variant="quiet" size="sm" busy={recordAgain.busy} disabled={busy} onClick={() => void recordAgain.run(item, tx)}>Record again</Button>
            </div>
          ))}
        </div>
      )}
      {unpaid.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          {isOwner && <Button onClick={() => setReview("treasury")} busy={paySigned.busy} disabled={busy}>Pay {unpaid.length} now from treasury</Button>}
          <Button variant={isOwner ? "quiet" : "primary"} onClick={() => setReview("operator")} busy={payOperator.busy || !!watch} disabled={busy}>Pay with payroll operator</Button>
          <Info label="About the payroll operator">The operator can only spend the allowance granted on the Treasury page.</Info>
        </div>
      )}
      {progress && paySigned.busy && <p className="mt-3 text-sm text-ink-soft" role="status">{progress}</p>}
      {watch && (
        <p className="mt-3 text-sm text-ink-soft" role="status">
          Payroll operator is paying… {watched.filter((i) => i.status === "paid").length} of {watched.length} paid
        </p>
      )}
      {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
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
  else if (!isOwner) source = <span className="text-ink-faint">Visible to the owner</span>;
  else if (allowance.state === "live") source = <><Amount units={allowance.left} /> tUSDC, ~{allowance.days} {allowance.days === 1 ? "day" : "days"} left</>;
  else if (allowance.state === "none") source = <span className="text-warn">No allowance</span>;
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
          ? "From the treasury. You approve each payment in this browser, one private proof per person."
          : "From the payroll operator's allowance. No signature needed; the chain refuses anything past the allowance."
      }
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>Cancel</Button>
          <Button onClick={onConfirm} disabled={items.length === 0 || (treasury && (balance === undefined || short !== null))}>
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
        <div className={`${row} border-b border-rule`}>
          <dt className="text-ink-soft">Paid from</dt>
          <dd>{treasury ? "Treasury, you sign" : "Payroll operator"}</dd>
        </div>
        <div className={row}>
          <dt className="text-ink-soft">{treasury ? "Private balance" : "Allowance left"}</dt>
          <dd className="text-right tabular-nums">{source}</dd>
        </div>
      </dl>
      {short !== null && (
        <div className="mt-4">
          <Notice tone="error">
            {treasury ? (
              <>Short by {formatAmount(short)} tUSDC. Add funds on {treasuryLink} first.</>
            ) : (
              <>
                The allowance is short by {formatAmount(short)} tUSDC, so the chain will refuse the payments past it. Raise it on {treasuryLink}.
              </>
            )}
          </Notice>
        </div>
      )}
    </Sheet>
  );
}

/** Another unfinished run: its payslips and, while anything is unpaid, the ways to pay it. */
function RunBlock({ run, isOwner, reload, allowance }: { run: Run; isOwner: boolean; reload: () => Promise<Run[] | undefined>; allowance: OperatorAllowance }) {
  const pay = useRunPayment(run, isOwner, reload, allowance);
  return (
    <section className="mt-10" aria-labelledby={`run-${run.id}`}>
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
    </section>
  );
}

function ScheduleForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const { workspace, refresh } = useSession();
  const toast = useToast();
  const [date, setDate] = useState(() => toLocalInput(workspace?.nextPayrollAt));
  const [auto, setAuto] = useState(workspace?.payrollAuto ?? false);
  const save = useAction(async () => {
    await api(`/api/workspaces/${workspace!.id}/payroll/schedule`, { method: "PUT", body: { nextPayrollAt: date ? new Date(date).toISOString() : null, auto } });
    await refresh();
    onDone();
    toast({
      text: date ? `Payday saved: ${fmtDateTime(new Date(date))}, ${auto ? "paid automatically by the payroll operator" : "you pay it"}.` : "Payday cleared. No pay run is scheduled.",
    });
  });
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void save.run(); }}>
      <Field label="Next payday"><Input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} className="size-4" />
        Pay automatically with the payroll operator
      </label>
      {save.error && <Notice tone="error">{save.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onCancel} disabled={save.busy}>Cancel</Button>
        <Button type="submit" busy={save.busy}>Save schedule</Button>
      </div>
    </form>
  );
}

/** ISO timestamp -> the local "YYYY-MM-DDTHH:mm" a datetime-local input expects, so saving unchanged does not shift the time. */
function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
