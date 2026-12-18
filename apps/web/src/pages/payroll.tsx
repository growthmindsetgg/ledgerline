import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { formatAmount } from "@ledgerline/core";
import { StackedBars, monthShort } from "../components/charts";
import {
  Amount,
  Button,
  Field,
  FigureText,
  Info,
  Input,
  Lifecycle,
  Notice,
  PageHeader,
  PanelTitle,
  Person,
  Sheet,
  StatusPill,
  TxLink,
  humanError,
  rowHover,
  shortAddr,
  tableCls,
  tableWrap,
  td,
  th,
  useAction,
  type LifeStep,
} from "../components/ui";
import { api } from "../lib/api";
import { useSession, type WorkspaceInfo } from "../lib/session";

interface Item { id: string; recipient_address: string; amount: string; status: string; tx_hash: string | null; error: string | null; display_name: string }
interface Run { id: string; period_label: string; status: string; method: string | null; created_at: string; completed_at?: string | null; items: Item[]; total: string }

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric" });
const fmtDateTime = (iso: string) => new Date(iso).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" });
const unpaidOf = (r: Run) => r.items.filter((i) => i.status === "pending" || i.status === "failed");

/** The last six calendar months as "YYYY-MM", oldest first. */
function lastSixMonths(now = new Date()): string[] {
  return Array.from({ length: 6 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - 5 + i, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  });
}

export function Payroll() {
  const { workspace, wallet } = useSession();
  const [runs, setRuns] = useState<Run[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [sheet, setSheet] = useState<"prepare" | "schedule" | null>(null);
  const ws = workspace?.id;
  const load = useCallback(async () => {
    if (!ws) return;
    setRuns(await api<Run[]>(`/api/workspaces/${ws}/payroll/runs`));
    setLoaded(true);
  }, [ws]);
  useEffect(() => {
    void load();
  }, [load]);
  // Poll while any run is moving.
  useEffect(() => {
    if (!runs.some((r) => r.status === "in_progress")) return;
    const h = setInterval(() => void load(), 3000);
    return () => clearInterval(h);
  }, [runs, load]);

  if (!workspace || !wallet) return null;
  const isOwner = workspace.me.role === "owner";
  // One primary action per view: an unpaid run owns it; otherwise the header button does.
  const runNeedsPaying = runs.some((r) => unpaidOf(r).length > 0);
  const closeSheet = () => setSheet(null);
  // The newest run and anything unfinished stay open; older completed runs collapse to one line each.
  const open = runs.filter((r, i) => i === 0 || r.status !== "completed");
  const earlier = runs.filter((r) => !open.includes(r));
  const current = open[0];
  const others = open.slice(1);
  const prepare = <Button variant={!runNeedsPaying ? "primary" : "quiet"} onClick={() => setSheet("prepare")}>Prepare pay run</Button>;

  // Paid per month, from the payslips the page already has.
  const months = lastSixMonths();
  const perMonth = months.map((m) =>
    runs.reduce((a, r) => ((r.completed_at ?? r.created_at).slice(0, 7) === m ? a + r.items.filter((i) => i.status === "paid").reduce((b, i) => b + BigInt(i.amount), 0n) : a), 0n),
  );

  return (
    <div>
      <PageHeader
        title="Payroll"
        help="Each payslip is a confidential transfer: the chain records who was paid and when, never how much. Your auditor can decrypt every amount."
        actions={
          <>
            {isOwner && <Button variant="quiet" onClick={() => setSheet("schedule")}>Schedule</Button>}
            {runNeedsPaying ? prepare : null}
          </>
        }
        primary={runNeedsPaying ? undefined : prepare}
      />

      {loaded ? <RunLifecycle run={current} workspace={workspace} /> : null}

      <div className="mt-8 grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-8">
          {current ? (
            <CurrentRun run={current} isOwner={isOwner} onChange={load} months={months} perMonth={perMonth} />
          ) : (
            <section className="surface h-full rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="run-title">
              <PanelTitle id="run-title" title="Pay runs" />
              <p className="mt-2 text-sm text-ink-soft">{loaded ? "No pay runs yet. Set pay on People, then prepare a run here." : "Loading…"}</p>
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
        <ScheduleCard workspace={workspace} />
      </div>

      {current && current.items.length > 0 && (
        <section className="mt-10" aria-labelledby="slips-title">
          <PanelTitle id="slips-title" title={`Payslips, ${current.period_label}`} />
          <div className="mt-2"><PayslipTable items={current.items} /></div>
        </section>
      )}

      {others.map((r) => (
        <RunBlock key={r.id} run={r} isOwner={isOwner} onChange={load} />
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
        <PrepareForm ws={workspace.id} onDone={async () => { await load(); closeSheet(); }} onCancel={closeSheet} />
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

/** The newest run's lifecycle, from state the page already has: prepared, paying, paid, next payday. */
function RunLifecycle({ run, workspace }: { run: Run | undefined; workspace: WorkspaceInfo }) {
  const n = run?.items.length ?? 0;
  const paid = run?.items.filter((i) => i.status === "paid").length ?? 0;
  const allPaid = !!run && n > 0 && paid === n;
  const completed = run?.status === "completed";
  const payday = workspace.nextPayrollAt ? `${fmtDateTime(workspace.nextPayrollAt)}, ${workspace.payrollAuto ? "automatic" : "manual"}` : "Not scheduled";
  const steps: LifeStep[] = [
    {
      title: "Prepared",
      state: run ? "done" : "current",
      meta: run ? `${run.period_label}, ${n} ${n === 1 ? "person" : "people"}` : <>Pay set on <Link to="/people" className="underline decoration-ink/30 underline-offset-2 hover:text-ink">People</Link>, then prepare a run</>,
    },
    { title: "Paying", state: !run ? "todo" : completed || allPaid ? "done" : "current", meta: run ? `${paid} of ${n} paid` : "–" },
    { title: "Paid", state: completed || allPaid ? "done" : "todo", meta: run && (completed || allPaid) ? fmtDate(run.completed_at ?? run.created_at) : "–" },
    { title: "Next payday", state: run && (completed || allPaid) ? "current" : "todo", meta: payday },
  ];
  return <Lifecycle steps={steps} label="Pay run progress" />;
}

/** The current run as the hero: total, progress, the ways to pay it, and paid per month. */
function CurrentRun({ run, isOwner, onChange, months, perMonth }: { run: Run; isOwner: boolean; onChange: () => Promise<void>; months: string[]; perMonth: bigint[] }) {
  const pay = useRunPayment(run, isOwner, onChange);
  const n = run.items.length;
  return (
    <section className="surface h-full rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="run-title">
      <PanelTitle id="run-title" title={run.period_label} aside={<StatusPill status={run.status} />} />
      <div className="mt-3 flex flex-wrap items-baseline gap-x-2 text-[2rem] leading-10 font-medium tracking-[-0.03em] sm:text-[2.5rem] sm:leading-[48px]">
        <FigureText text={formatAmount(BigInt(run.total))} suffix="tUSDC" />
      </div>
      <p className="mt-1.5 text-sm text-ink-soft">
        {n} {n === 1 ? "payslip" : "payslips"}, each a confidential transfer. Prepared {fmtDate(run.created_at)}.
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

/** Next payday and how runs get paid. */
function ScheduleCard({ workspace }: { workspace: WorkspaceInfo }) {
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
          <dd><StatusPill status={workspace.operatorsStatus} /></dd>
        </div>
      </dl>
      <p className="mt-4 text-xs leading-relaxed text-ink-faint">
        The operator can only spend the allowance granted on <Link to="/treasury" className="text-ink-soft underline decoration-ink/30 underline-offset-2 hover:text-ink">Treasury</Link>.
      </p>
    </section>
  );
}

function PrepareForm({ ws, onDone, onCancel }: { ws: string; onDone: () => Promise<void>; onCancel: () => void }) {
  const [period, setPeriod] = useState(() => new Date().toLocaleString("en", { month: "long", year: "numeric" }));
  const create = useAction(async () => {
    await api(`/api/workspaces/${ws}/payroll/runs`, { body: { periodLabel: period } });
    await onDone();
  });
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void create.run(); }}>
      <Field label="Pay period"><Input value={period} onChange={(e) => setPeriod(e.target.value)} autoFocus /></Field>
      {create.error && <Notice tone="error">{create.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onCancel} disabled={create.busy}>Cancel</Button>
        <Button type="submit" busy={create.busy}>Prepare pay run</Button>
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
        <StatusPill status={run.status} />
        <span className="hidden w-28 text-right text-ink-faint tabular-nums sm:inline">{fmtDate(run.completed_at ?? run.created_at)}</span>
      </button>
      {toggled && <div className="px-3 pb-4"><PayslipTable items={run.items} /></div>}
    </div>
  );
}

/** Paying a run: owner signs each payslip here, or the payroll operator pays from its allowance. */
function useRunPayment(run: Run, isOwner: boolean, onChange: () => Promise<void>) {
  const { workspace, wallet } = useSession();
  const [progress, setProgress] = useState<string | null>(null);
  const unpaid = unpaidOf(run);

  // Owner signs: one proof + transfer per person, made in this browser, each reported and checked on chain.
  const paySigned = useAction(async () => {
    if (!wallet || !workspace) return;
    for (const [n, item] of unpaid.entries()) {
      setProgress(`Proving payment ${n + 1} of ${unpaid.length} (${item.display_name})…`);
      await api(`/api/workspaces/${workspace.id}/payroll/runs/${run.id}/items/${item.id}/start`, { method: "POST" });
      try {
        const tx = await wallet.pay(item.recipient_address, BigInt(item.amount));
        await api(`/api/workspaces/${workspace.id}/payroll/runs/${run.id}/items/${item.id}/result`, { body: { tx } });
      } catch (e) {
        await api(`/api/workspaces/${workspace.id}/payroll/runs/${run.id}/items/${item.id}/result`, { body: { error: humanError(e) } });
        await onChange();
        throw e;
      }
      await onChange();
    }
    setProgress(null);
  });
  const payOperator = useAction(async () => {
    await api(`/api/workspaces/${workspace!.id}/payroll/runs/${run.id}/execute-operator`, { method: "POST" });
    await onChange();
  });

  const controls = (
    <>
      {unpaid.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          {isOwner && <Button onClick={() => paySigned.run()} busy={paySigned.busy} disabled={payOperator.busy}>Pay {unpaid.length} now from treasury</Button>}
          <Button variant={isOwner ? "quiet" : "primary"} onClick={() => payOperator.run()} busy={payOperator.busy} disabled={paySigned.busy}>Pay with payroll operator</Button>
          <Info label="About the payroll operator">The operator can only spend the allowance granted on the Treasury page.</Info>
        </div>
      )}
      {progress && paySigned.busy && <p className="mt-3 text-sm text-ink-soft">{progress}</p>}
      {(paySigned.error || payOperator.error) && <div className="mt-3"><Notice tone="error">{paySigned.error ?? payOperator.error}</Notice></div>}
    </>
  );
  return { controls };
}

/** Another unfinished run: its payslips and, while anything is unpaid, the ways to pay it. */
function RunBlock({ run, isOwner, onChange }: { run: Run; isOwner: boolean; onChange: () => Promise<void> }) {
  const pay = useRunPayment(run, isOwner, onChange);
  return (
    <section className="mt-10" aria-labelledby={`run-${run.id}`}>
      <PanelTitle
        id={`run-${run.id}`}
        title={run.period_label}
        aside={
          <span className="flex items-center gap-3 text-sm">
            <StatusPill status={run.status} />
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
  const [date, setDate] = useState(() => toLocalInput(workspace?.nextPayrollAt));
  const [auto, setAuto] = useState(workspace?.payrollAuto ?? false);
  const save = useAction(async () => {
    await api(`/api/workspaces/${workspace!.id}/payroll/schedule`, { method: "PUT", body: { nextPayrollAt: date ? new Date(date).toISOString() : null, auto } });
    await refresh();
    onDone();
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
