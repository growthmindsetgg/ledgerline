import { useCallback, useEffect, useState } from "react";
import { Amount, Button, Field, Input, Notice, PageHeader, Section, StatusPill, TxLink, humanError, useAction } from "../components/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";

interface Item { id: string; recipient_address: string; amount: string; status: string; tx_hash: string | null; error: string | null; display_name: string }
interface Run { id: string; period_label: string; status: string; method: string | null; created_at: string; items: Item[]; total: string }

export function Payroll() {
  const { workspace, wallet } = useSession();
  const [runs, setRuns] = useState<Run[]>([]);
  const [period, setPeriod] = useState(() => new Date().toLocaleString("en", { month: "long", year: "numeric" }));
  const ws = workspace?.id;
  const load = useCallback(async () => {
    if (ws) setRuns(await api<Run[]>(`/api/workspaces/${ws}/payroll/runs`));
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

  const create = useAction(async () => {
    await api(`/api/workspaces/${ws}/payroll/runs`, { body: { periodLabel: period } });
    await load();
  });
  if (!workspace || !wallet) return null;
  const isOwner = workspace.me.role === "owner";

  return (
    <div>
      <PageHeader
        title="Payroll"
        lede="Each payslip is a confidential transfer: the chain records who was paid and when, never how much. Your auditor can decrypt every amount."
      />
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void create.run(); }}>
        <div className="w-56"><Field label="Pay period"><Input value={period} onChange={(e) => setPeriod(e.target.value)} /></Field></div>
        <Button busy={create.busy}>Prepare pay run</Button>
        {create.error && <span className="pb-2 text-sm text-alert">{create.error}</span>}
      </form>

      {runs.length === 0 && <p className="mt-8 text-ink-soft">No pay runs yet. Add pay for registered team members on the People page, then prepare a run.</p>}
      {runs.map((r) => <RunBlock key={r.id} run={r} isOwner={isOwner} onChange={load} />)}

      {isOwner && <Schedule />}
    </div>
  );
}

function RunBlock({ run, isOwner, onChange }: { run: Run; isOwner: boolean; onChange: () => Promise<void> }) {
  const { workspace, wallet } = useSession();
  const [progress, setProgress] = useState<string | null>(null);
  const unpaid = run.items.filter((i) => i.status === "pending" || i.status === "failed");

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
          <span>Total <Amount units={run.total} /> tUSDC</span>
        </span>
      }
    >
      <div className="table-wrap"><table className="ledger">
        <thead><tr><th>Employee</th><th className="num">Amount</th><th>Status</th><th>On chain</th></tr></thead>
        <tbody>
          {run.items.map((i) => (
            <tr key={i.id}>
              <td>{i.display_name}</td>
              <td className="num"><Amount units={i.amount} /></td>
              <td><StatusPill status={i.status} />{i.error && <div className="mt-1 text-xs text-alert">{i.error}</div>}</td>
              <td>{i.tx_hash ? <TxLink hash={i.tx_hash} /> : "–"}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      {unpaid.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {isOwner && <Button onClick={() => paySigned.run()} busy={paySigned.busy} disabled={payOperator.busy}>Pay {unpaid.length} now from treasury</Button>}
          <Button variant="quiet" onClick={() => payOperator.run()} busy={payOperator.busy} disabled={paySigned.busy}>Pay with payroll operator</Button>
          <span className="text-xs text-ink-soft">The operator can only spend the allowance granted on the Treasury page.</span>
        </div>
      )}
      {progress && paySigned.busy && <p className="mt-3 text-sm text-ink-soft">{progress}</p>}
      {(paySigned.error || payOperator.error) && <div className="mt-3"><Notice tone="error">{paySigned.error ?? payOperator.error}</Notice></div>}
    </Section>
  );
}

function Schedule() {
  const { workspace, refresh } = useSession();
  const [date, setDate] = useState(workspace?.nextPayrollAt?.slice(0, 16) ?? "");
  const [auto, setAuto] = useState(workspace?.payrollAuto ?? false);
  const save = useAction(async () => {
    await api(`/api/workspaces/${workspace!.id}/payroll/schedule`, { method: "PUT", body: { nextPayrollAt: date ? new Date(date).toISOString() : null, auto } });
    await refresh();
  });
  return (
    <Section title="Schedule">
      <form className="flex flex-wrap items-end gap-4" onSubmit={(e) => { e.preventDefault(); void save.run(); }}>
        <div className="w-60"><Field label="Next payday" hint="Repeats monthly"><Input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} /></Field></div>
        <label className="flex items-center gap-2 pb-2 text-sm">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} className="size-4 accent-intaglio" />
          Pay automatically with the payroll operator
        </label>
        <Button variant="quiet" busy={save.busy}>Save schedule</Button>
      </form>
      <p className="mt-2 text-sm text-ink-soft">
        Without automatic payment, a run is prepared on payday and you are notified to pay it. With it, the operator pays from its allowance and
        stops if the allowance runs short.
      </p>
      {save.error && <div className="mt-3"><Notice tone="error">{save.error}</Notice></div>}
    </Section>
  );
}
