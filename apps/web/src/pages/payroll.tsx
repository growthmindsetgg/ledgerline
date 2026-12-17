import { useCallback, useEffect, useState } from "react";
import { Amount, Button, Card, Field, Info, Input, Notice, PageHeader, Section, Sheet, StatusPill, TxLink, humanError, useAction } from "../components/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";

interface Item { id: string; recipient_address: string; amount: string; status: string; tx_hash: string | null; error: string | null; display_name: string }
interface Run { id: string; period_label: string; status: string; method: string | null; created_at: string; completed_at?: string | null; items: Item[]; total: string }

const th = "px-5 py-3 text-left text-xs font-medium whitespace-nowrap text-ink-faint";
const td = "border-t border-rule/70 px-5 py-3 align-top";
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric" });
const fmtDateTime = (iso: string) => new Date(iso).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" });
const unpaidOf = (r: Run) => r.items.filter((i) => i.status === "pending" || i.status === "failed");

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
  // One gold action per view: the empty state or an unpaid run owns it; otherwise the header button does.
  const runNeedsPaying = runs.some((r) => unpaidOf(r).length > 0);
  const closeSheet = () => setSheet(null);
  // The newest run and anything unfinished stay open; older completed runs collapse to one line each.
  const open = runs.filter((r, i) => i === 0 || r.status !== "completed");
  const earlier = runs.filter((r) => !open.includes(r));

  return (
    <div>
      <PageHeader
        title="Payroll"
        help="Each payslip is a confidential transfer: the chain records who was paid and when, never how much. Your auditor can decrypt every amount."
        lede={
          workspace.nextPayrollAt
            ? `Next payday: ${fmtDateTime(workspace.nextPayrollAt)}, paid ${workspace.payrollAuto ? "automatically" : "manually"}`
            : "No schedule"
        }
        actions={
          <>
            {isOwner && <Button variant="quiet" onClick={() => setSheet("schedule")}>Schedule</Button>}
            <Button variant={runs.length > 0 && !runNeedsPaying ? "primary" : "quiet"} onClick={() => setSheet("prepare")}>Prepare pay run</Button>
          </>
        }
      />

      {loaded && runs.length === 0 && (
        <div className="mt-4 flex flex-col items-start gap-4">
          <p className="text-ink-soft">No pay runs yet. Set pay for your team on People, then prepare a run.</p>
          <Button onClick={() => setSheet("prepare")}>Prepare pay run</Button>
        </div>
      )}

      <div>
        {open.map((r) => (
          <RunBlock key={r.id} run={r} isOwner={isOwner} onChange={load} />
        ))}
        {earlier.length > 0 && (
          <Section title="Earlier runs">
            <Card flush className="overflow-hidden">
              {earlier.map((r) => <RunRow key={r.id} run={r} />)}
            </Card>
          </Section>
        )}
      </div>

      <Sheet open={sheet === "prepare"} onClose={closeSheet} title="Prepare pay run" description="Adds everyone on payroll with a registered wallet.">
        <PrepareForm ws={workspace.id} onDone={async () => { await load(); closeSheet(); }} onCancel={closeSheet} />
      </Sheet>
      {isOwner && (
        <Sheet
          open={sheet === "schedule"}
          onClose={closeSheet}
          title="Payroll schedule"
          description={
            <span className="inline-flex items-center gap-1">
              Set the next payday and how it is paid.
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

function RunItems({ items }: { items: Item[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[34rem] text-sm">
        <thead>
          <tr><th className={th}>Employee</th><th className={`${th} text-right`}>Amount</th><th className={th}>Status</th><th className={th}>On chain</th></tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id}>
              <td className={`${td} font-medium`}>{i.display_name}</td>
              <td className={`${td} text-right`}><Amount units={i.amount} /></td>
              <td className={td}><StatusPill status={i.status} />{i.error && <div className="mt-1 max-w-72 text-xs text-alert">{i.error}</div>}</td>
              <td className={`${td} text-ink-soft`}>{i.tx_hash ? <TxLink hash={i.tx_hash} /> : "–"}</td>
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
    <div className="border-t border-rule/70 first:border-t-0">
      <button
        type="button"
        aria-expanded={toggled}
        onClick={() => setToggled((t) => !t)}
        className="flex w-full flex-wrap items-center gap-x-6 gap-y-1 px-5 py-3.5 text-left text-sm transition-colors hover:bg-lift/50"
      >
        <svg viewBox="0 0 16 16" className={`size-3.5 shrink-0 text-ink-faint transition-transform ${toggled ? "rotate-90" : ""}`} fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <path d="M6 4l4 4-4 4" />
        </svg>
        <span className="min-w-36 flex-1 font-medium">{run.period_label}</span>
        <span className="tabular-nums"><Amount units={run.total} /> <span className="text-ink-faint">tUSDC</span></span>
        <StatusPill status={run.status} />
        <span className="w-28 text-right text-ink-faint tabular-nums">{fmtDate(run.completed_at ?? run.created_at)}</span>
      </button>
      {toggled && <div className="pb-2"><RunItems items={run.items} /></div>}
    </div>
  );
}

/** An open pay run: its payslips and, while anything is unpaid, the ways to pay it. */
function RunBlock({ run, isOwner, onChange }: { run: Run; isOwner: boolean; onChange: () => Promise<void> }) {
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

  return (
    <Section
      title={run.period_label}
      aside={
        <span className="flex items-center gap-3 text-sm">
          <StatusPill status={run.status} />
          <span className="text-ink-soft">Total <span className="text-ink"><Amount units={run.total} /></span> tUSDC</span>
        </span>
      }
    >
      <Card flush><div className="py-1"><RunItems items={run.items} /></div></Card>
      {unpaid.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {isOwner && <Button onClick={() => paySigned.run()} busy={paySigned.busy} disabled={payOperator.busy}>Pay {unpaid.length} now from treasury</Button>}
          <Button variant={isOwner ? "quiet" : "primary"} onClick={() => payOperator.run()} busy={payOperator.busy} disabled={paySigned.busy}>Pay with payroll operator</Button>
          <Info label="About the payroll operator">The operator can only spend the allowance granted on the Treasury page.</Info>
        </div>
      )}
      {progress && paySigned.busy && <p className="mt-3 text-sm text-ink-soft">{progress}</p>}
      {(paySigned.error || payOperator.error) && <div className="mt-3"><Notice tone="error">{paySigned.error ?? payOperator.error}</Notice></div>}
    </Section>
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
      <Field label="Next payday" hint="Repeats monthly"><Input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} className="size-4 accent-intaglio" />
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
