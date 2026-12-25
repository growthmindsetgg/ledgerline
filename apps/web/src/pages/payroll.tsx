import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { formatAmount } from "@ledgerline/core";
import {
  Amount,
  Button,
  Empty,
  Field,
  FigureText,
  Input,
  LoadError,
  Notice,
  PageHeader,
  PanelTitle,
  Person,
  Select,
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
  tableStill,
  tableWrap,
  td,
  th,
  txHashIn,
  useAction,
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
}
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
interface Team { included: { id: string; employeeId: string; name: string; amount: string }[]; excluded: { id: string; name: string; reason: Exclusion }[] }
function teamFor(members: Member[], employees: Employee[]): Team {
  const team: Team = { included: [], excluded: [] };
  for (const m of members) {
    if (m.status !== "active") continue;
    const e = employees.find((x) => x.user_id === m.user_id);
    if (e?.active && m.onchain_status === "registered") {
      team.included.push({ id: m.user_id, employeeId: e.id, name: m.display_name, amount: e.salary });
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
  const thisMonthPaid = list.some((r) => isRegular(r) && monthOf(r) === monthFrom(0) && r.status === "completed");
  const prepareIsPrimary = runs !== undefined && !nobodyToPay && !runNeedsPaying && !moving && !thisMonthPaid;
  const closeSheet = () => setSheet(null);
  // The newest run and anything unfinished stay open; older completed runs collapse to one line each.
  const open = list.filter((r, i) => i === 0 || r.status !== "completed");
  const earlier = list.filter((r) => !open.includes(r));
  const current = open[0];
  const others = open.slice(1);
  const prepare = <Button variant={prepareIsPrimary ? "primary" : "quiet"} onClick={() => setSheet("prepare")}>Prepare pay run</Button>;
  const setPay = <Link to="/people" className={buttonCls("primary")}>Set pay on Team</Link>;
  const primary = runs === undefined || moving ? undefined : prepareIsPrimary ? prepare : nobodyToPay && !runNeedsPaying ? setPay : undefined;

  return (
    <div>
      <PageHeader
        title="Payroll"
        help="Others can see who was paid, never how much. Your auditor can."
        lede={
          moving
            ? moving.status === "in_progress"
              ? `${moving.period_label} is being paid. Prepare the next run once it's done.`
              : `Pay ${moving.period_label} before preparing another run.`
            : undefined
        }
        actions={
          <>
            {isOwner && <Button variant="quiet" onClick={() => setSheet("schedule")}>Set payday</Button>}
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
      {current && current.status !== "completed" ? <RunLifecycle run={current} /> : null}

      <div className="grid grid-cols-1 gap-4 sm:gap-6 xl:grid-cols-12">
        <div className="min-w-0 xl:col-span-8">
          {current ? (
            <CurrentRun run={current} isOwner={isOwner} reload={reloadRuns} allowance={allowance} />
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
                  {nobodyToPay ? "No pay runs yet. First set pay on Team for someone whose wallet is set up." : "No pay runs yet."}
                </p>
              )}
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

      <Sheet open={sheet === "prepare"} onClose={closeSheet} title="Prepare pay run">
        {sheet === "prepare" && (
          <PrepareForm
            ws={workspace.id}
            isOwner={isOwner}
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
          title="Payday"
          help="Automatic payment uses the money you set aside on Treasury. Without it, you get a reminder."
        >
          <ScheduleForm onDone={closeSheet} onCancel={closeSheet} />
        </Sheet>
      )}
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
      className="m-0 mb-8 grid list-none gap-x-2 p-0 [grid-template-columns:repeat(var(--n),minmax(0,1fr))]"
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
  return run.status === "partial" ? <Pill tone="warn">{runStatusText(run)}</Pill> : <StatusPill status={run.status} />;
}

/** The current run as the hero: total, progress and the ways to pay it. */
function CurrentRun({
  run,
  isOwner,
  reload,
  allowance,
}: {
  run: Run;
  isOwner: boolean;
  reload: () => Promise<Run[] | undefined>;
  allowance: OperatorAllowance;
}) {
  const pay = useRunPayment(run, isOwner, reload, allowance);
  const completed = run.status === "completed";
  return (
    <section className="surface h-full rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="run-title">
      <PanelTitle id="run-title" title={run.period_label} aside={<RunStatus run={run} />} />
      <div className="mt-3 flex flex-wrap items-baseline gap-x-2 text-[2rem] leading-10 font-medium tracking-[-0.03em] sm:text-[2.5rem] sm:leading-[48px]">
        <FigureText text={formatAmount(BigInt(run.total))} suffix="tUSDC" />
      </div>
      <p className="mt-1.5 text-sm text-ink-soft">
        {people(run.items.length)}
        {completed ? `, paid ${fmtDate(run.completed_at ?? run.created_at)}` : null}
      </p>
      {pay.controls}
    </section>
  );
}

/** Next payday and how runs get paid. The owner's row for automatic payments links to where they are turned on and changed. */
function ScheduleCard({ workspace, isOwner, allowance }: { workspace: WorkspaceInfo; isOwner: boolean; allowance: AllowanceRead }) {
  let pill: ReactNode = null;
  if (workspace.operatorsStatus !== "ready") pill = <StatusPill status={workspace.operatorsStatus.startsWith("failed") ? "failed" : workspace.operatorsStatus} />;
  else if (!isOwner) pill = null; // only the owner can see the allowance
  else if (allowance.state === "live" || allowance.state === "none" || allowance.state === "expired") {
    // The amount is set on Treasury, so say so here too: this is where people look for it.
    pill = (
      <span className="flex items-center gap-3">
        {allowance.state === "live" ? <Pill tone={allowance.left > 0n ? "ok" : "warn"}>{formatAmount(allowance.left)} left</Pill> : <span className="text-ink-faint">{allowance.state === "none" ? "Off" : "Ended"}</span>}
        <Link to="/treasury" className="text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink">
          {allowance.state === "live" ? "Change" : "Turn on"}<span className="sr-only"> automatic payroll payments</span>
        </Link>
      </span>
    );
  } else if (allowance.state === "reading") pill = <span className="text-xs text-ink-faint">Checking…</span>;
  else pill = <StatusPill status="registered" />;
  // Automatic is what was asked for; without money set aside nobody is paid until the owner acts.
  const onPayday = !workspace.payrollAuto
    ? isOwner ? "You get a reminder" : "Paid by hand"
    : !isOwner ? "Set to pay automatically"
    : allowance.state === "live" ? "Paid automatically"
    : workspace.sealed?.payroll ? "You approve, then it's paid"
    : "Only if automatic payments are on";
  return (
    <section className="surface min-w-0 self-start rounded-[14px] p-5 min-[1600px]:p-6 xl:col-span-4" aria-labelledby="sched-title">
      <PanelTitle id="sched-title" title="Payday" />
      <dl className="mt-3 text-sm">
        <div className="flex min-h-12 items-center justify-between gap-4 border-b border-rule last:border-b-0">
          <dt className="text-ink-soft">Next payday</dt>
          <dd className="text-right font-medium">{workspace.nextPayrollAt ? fmtDateTime(workspace.nextPayrollAt) : <span className="font-normal text-ink-faint">Not scheduled</span>}</dd>
        </div>
        {workspace.nextPayrollAt ? (
          <div className="flex min-h-12 items-center justify-between gap-4 border-b border-rule last:border-b-0">
            <dt className="text-ink-soft">On payday</dt>
            <dd className="text-right">{onPayday}</dd>
          </div>
        ) : null}
        {pill ? (
          <div className="flex min-h-12 items-center justify-between gap-4">
            <dt className="text-ink-soft">Automatic payments</dt>
            <dd>{pill}</dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}

function PrepareForm({
  ws,
  isOwner,
  runs,
  team,
  teamError,
  onRetryTeam,
  onDone,
  onCancel,
}: {
  ws: string;
  isOwner: boolean;
  runs: Run[];
  team: Team | undefined;
  teamError: string | null;
  onRetryTeam: () => void;
  onDone: (run: Run) => Promise<void>;
  onCancel: () => void;
}) {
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
  const create = useAction(async () => {
    const run = await api<Run>(`/api/workspaces/${ws}/payroll/runs`, { body: { periodLabel: label, period: month, kind: bonus ? "bonus" : "regular" } });
    await onDone(run);
  });
  const total = included.reduce((a, p) => a + BigInt(p.amount), 0n);
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void create.run(); }}>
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
          <Notice tone="error">Everyone listed gets a full month's pay again, even if {monthLabel(month)} is already paid.</Notice>
        </>
      )}
      {allPaid && <Notice tone="info">Everyone already has a payslip for {monthLabel(month)}.{isOwner ? " Choose another month, or make this an extra run." : ""}</Notice>}
      <div>
        {teamError ? (
          <LoadError what="who is on payroll" error={teamError} onRetry={onRetryTeam} />
        ) : !team ? (
          <SkeletonRows rows={2} label="Loading who is on payroll" />
        ) : noTeam ? (
          <Empty action={<Link to="/people" className={buttonCls("quiet", "sm")}>Open Team</Link>}>No one can be paid yet. Set pay on Team for someone whose wallet is set up.</Empty>
        ) : (
          <>
            <h3 className="text-[13px] font-medium text-ink-soft">Included ({included.length})</h3>
            <ul className="m-0 mt-1 list-none divide-y divide-rule p-0 text-sm">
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
            </ul>
            {excluded.length > 0 && (
              <>
                <h3 className="mt-5 text-[13px] font-medium text-ink-soft">Not included ({excluded.length})</h3>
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
      {create.error && <Notice tone="error">{create.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onCancel} disabled={create.busy}>Cancel</Button>
        <Button type="submit" busy={create.busy} disabled={!team || included.length === 0}>Prepare pay run</Button>
      </div>
    </form>
  );
}

/** The payslips of a run: calm table, initials avatars, two-line rows; stacked on a phone. */
function PayslipTable({ items }: { items: Item[] }) {
  const role = useSession().workspace?.me.role;
  return (
    <div className={tableWrap}>
      <table className={tableStill}>
        <thead>
          <tr>
            <th className={th}>Employee</th>
            <th className={`${th} w-38 text-right`}>Amount</th>
            <th className={`${th} hidden w-44 sm:table-cell`}>Status</th>
            <th className={`${th} hidden w-24 md:table-cell`}><span className="sr-only">Transaction</span></th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id} className={rowHover}>
              <td className={`${td} h-[60px]`}>
                <Person name={i.display_name} />
                {i.error && <div className="mt-1 max-w-72 pl-10 text-xs text-alert">{humanError(i.error, role)}</div>}
                {i.tx_hash && <div className="mt-1 pl-10 text-xs text-ink-soft md:hidden"><TxLink hash={i.tx_hash} label="View" /></div>}
              </td>
              <td className={`${td} text-right`}>
                <div className="font-medium tabular-nums"><Amount units={i.amount} /></div>
                <div className="mt-1 sm:hidden"><StatusPill status={i.status} /></div>
              </td>
              <td className={`${td} hidden sm:table-cell`}><StatusPill status={i.status} /></td>
              <td className={`${td} hidden text-right text-ink-soft md:table-cell`}><TxLink hash={i.tx_hash} label="View" /></td>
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
  const approves = isOwner && !!workspace?.sealed?.payroll;
  const [approving, setApproving] = useState(false);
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
      setProgress(`Paying ${n + 1} of ${todo.length} (${item.display_name})…`);
      await api(`${base}/items/${item.id}/start`, { method: "POST" });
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
              text: `Payment stopped. ${sentence(humanError(failed[0]?.error ?? "A payment failed.", workspace?.me.role))}${paid.length > 0 ? ` Paid ${paid.length} of ${t.length}, ${formatAmount(sum)} tUSDC.` : ""}`,
            });
          return;
        }
      }
      if (elapsed > 90_000) {
        finish();
        toast({ tone: "info", text: "Still paying. This page updates when it finishes." });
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

  const busy = paySigned.busy || payOperator.busy || payApproved.busy || recordAgain.busy || closeRun.busy || !!watch;
  const watched = watch ? run.items.filter((i) => watch.ids.includes(i.id)) : [];
  const error = paySigned.error ?? payOperator.error ?? payApproved.error ?? recordAgain.error ?? closeRun.error;

  const controls = (
    <>
      {unrecorded.length > 0 && !paySigned.busy && (
        <div className="mt-5 space-y-2">
          {unrecorded.map(({ item, tx }) => (
            <div key={item.id} role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn-soft px-3.5 py-2.5 text-sm text-warn">
              <span>
                <span className="font-medium">{item.display_name} was paid, but it isn't recorded here yet.</span> Don't pay {item.display_name} again.{" "}
                <TxLink hash={tx} label="View transaction" />
              </span>
              <Button variant="quiet" size="sm" busy={recordAgain.busy} disabled={busy} onClick={() => void recordAgain.run(item, tx)}>Record again</Button>
            </div>
          ))}
        </div>
      )}
      {unpaid.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          {approves && signedFor.length < unpaid.length && <Button onClick={() => setApproving(true)} disabled={busy}>Approve and pay {people(unpaid.length)}</Button>}
          {approves && signedFor.length === unpaid.length && <Button onClick={() => void payApproved.run()} busy={payApproved.busy || !!watch} disabled={busy}>Pay {people(unpaid.length)}</Button>}
          {isOwner && !approves && <Button onClick={() => setReview("treasury")} busy={paySigned.busy} disabled={busy}>Pay {people(unpaid.length)}</Button>}
          {approves && !signedFor.length && <Button variant="quiet" onClick={() => setReview("treasury")} busy={paySigned.busy} disabled={busy}>Pay from the treasury</Button>}
          {/* The owner sees this only with money set aside; a manager can't read that, so it is always there. */}
          {!isOwner || (!signedFor.length && allowance.read.state !== "none" && allowance.read.state !== "expired") ? (
            <Button variant={isOwner ? "quiet" : "primary"} onClick={() => setReview("operator")} busy={payOperator.busy || !!watch} disabled={busy}>Pay from set-aside money</Button>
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
      {progress && paySigned.busy && (
        <p className="mt-3 text-sm text-ink-soft" role="status">
          {progress}
          {/* Only while a payment's proof is being made, not while it is recorded. */}
          {progress.startsWith("Paying ") && <span className="mt-1 block">{PROOF_WHY.payment}</span>}
        </p>
      )}
      {watch && (
        <p className="mt-3 text-sm text-ink-soft" role="status">
          Paying… {watched.filter((i) => i.status === "paid").length} of {watched.length} paid
        </p>
      )}
      {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
      {dialog}
      {approves && (
        <ApprovePay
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
    if (open) void check.run();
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
      footer={
        <>
          <Button variant="quiet" disabled={sign.busy} onClick={onClose}>Cancel</Button>
          <Button busy={sign.busy} disabled={!checked || checked.slips.length === 0 || short !== null} onClick={() => checked && void sign.run(checked)}>
            {checked ? `Approve ${formatAmount(total)} tUSDC` : "Approve"}
          </Button>
        </>
      }
    >
      {check.busy && <p role="status" className="text-sm text-ink-soft">Checking every payslip…</p>}
      {check.error && <Notice tone="error">{check.error}</Notice>}
      {checked && (
        <>
          <ul className="m-0 list-none divide-y divide-rule p-0 text-sm">
            {checked.slips.map((s) => (
              <li key={s.item} className="py-2.5">
                <div className="flex items-center justify-between gap-4">
                  <span className="min-w-0 truncate">{s.name}</span>
                  <span className="font-medium tabular-nums"><Amount units={s.amount} /></span>
                </div>
                <div className="mt-0.5 font-mono text-xs leading-relaxed break-all text-ink-faint">{s.payee}</div>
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
            {short !== null && (
              <Notice tone="error">
                Short by {formatAmount(short)} tUSDC. Set more aside for sealed claims and pay on <Link to="/treasury" className="underline decoration-current/40 underline-offset-2">Treasury</Link> first.
              </Notice>
            )}
          </div>
        </>
      )}
      {sign.busy && <p role="status" className="mt-3 text-sm text-ink-soft">{identity?.kind === "wallet" ? `Approve this in your wallet${part ?? ""}…` : `Signing${part ?? ""}…`}</p>}
      {sign.error && <div className="mt-3"><Notice tone="error">{sign.error}</Notice></div>}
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
      text: date ? `Payday saved: ${fmtDateTime(new Date(date))}, ${auto ? "paid automatically" : "with a reminder to pay"}.` : "Payday cleared.",
    });
  });
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void save.run(); }}>
      <Field label="Next payday" hint="Repeats every month."><Input type="datetime-local" min={toLocalInput(new Date().toISOString())} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} className="size-4" />
        Pay automatically
      </label>
      {save.error && <Notice tone="error">{save.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onCancel} disabled={save.busy}>Cancel</Button>
        <Button type="submit" busy={save.busy}>Save</Button>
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
