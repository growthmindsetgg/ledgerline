import { useCallback, useEffect, useState } from "react";
import { Amount, Button, Field, Input, Notice, PageHeader, Section, Select, StatusPill, useAction } from "../components/ui";
import { api, getSessionToken } from "../lib/api";
import { can, useSession } from "../lib/session";

export interface Summary {
  month: string; payrollPaid: string; payrollPeople: number; expensesPaid: string; expensesPending: string; expensesPendingCount: number;
  expensesByCategory: Record<string, string>; subscriptionsMonthly: string; subscriptionsActive: number;
  upcomingRenewals: { vendor: string; date: string; amount: string }[]; trend: { month: string; payroll: string; expenses: string }[];
}

export function useSummary(month?: string) {
  const { workspace } = useSession();
  const [s, setS] = useState<Summary | null>(null);
  useEffect(() => {
    if (workspace && can(workspace, "owner", "manager", "auditor")) {
      api<Summary>(`/api/workspaces/${workspace.id}/reports/summary${month ? `?month=${month}` : ""}`).then(setS, () => setS(null));
    }
  }, [workspace, month]);
  return s;
}

/** Monthly spend, payroll vs expenses, as stacked horizontal bars (no chart library). */
export function Trend({ trend }: { trend: Summary["trend"] }) {
  const max = Math.max(1, ...trend.map((t) => Number(BigInt(t.payroll) + BigInt(t.expenses))));
  return (
    <div className="space-y-1.5" role="img" aria-label="Monthly payroll and expenses for the last six months">
      {trend.map((t) => {
        const p = Number(BigInt(t.payroll));
        const e = Number(BigInt(t.expenses));
        return (
          <div key={t.month} className="grid grid-cols-[4.5rem_1fr_7rem] items-center gap-3 text-sm">
            <span className="text-ink-soft tabular-nums">{t.month}</span>
            <span className="flex h-2.5 overflow-hidden rounded-full bg-lift/70">
              <span className="bg-intaglio" style={{ width: `${(p / max) * 100}%` }} />
              <span className="bg-seal" style={{ width: `${(e / max) * 100}%` }} />
            </span>
            <Amount units={BigInt(t.payroll) + BigInt(t.expenses)} className="text-right" />
          </div>
        );
      })}
      <div className="flex gap-4 pt-1 text-xs text-ink-soft">
        <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-full bg-intaglio" />Payroll</span>
        <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-full bg-seal" />Expenses</span>
      </div>
    </div>
  );
}

export function Reports() {
  const { workspace } = useSession();
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const s = useSummary(month);
  const [modules, setModules] = useState<{ key: string; name: string; status: string; interface: string; note: string }[]>([]);
  useEffect(() => {
    api<typeof modules>("/api/modules").then(setModules, () => {});
  }, []);
  if (!workspace) return null;
  const download = async () => {
    const res = await fetch(`/api/workspaces/${workspace.id}/reports/ledger.csv`, { headers: { authorization: `Bearer ${getSessionToken()}` } });
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: `ledgerline-${workspace.name}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div>
      <PageHeader title="Reports" lede="Your books in plain numbers. These come from the app's encrypted records; the auditor can check them against the chain." actions={<Button variant="quiet" onClick={download}>Export ledger CSV</Button>} />
      <div className="w-44"><Field label="Month"><Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></Field></div>
      {s && (
        <>
          <Section title={`Spending in ${s.month}`}>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-6 lg:grid-cols-4 lg:gap-0 lg:divide-x lg:divide-rule [&>div]:lg:px-6 [&>div:first-child]:lg:pl-0">
              <div><dt className="text-sm text-ink-soft">Payroll paid</dt><dd className="mt-1 text-2xl font-semibold tracking-tight"><Amount units={s.payrollPaid} /></dd><dd className="text-xs text-ink-soft">{s.payrollPeople} {s.payrollPeople === 1 ? "person" : "people"}</dd></div>
              <div><dt className="text-sm text-ink-soft">Expenses reimbursed</dt><dd className="mt-1 text-2xl font-semibold tracking-tight"><Amount units={s.expensesPaid} /></dd></div>
              <div><dt className="text-sm text-ink-soft">Expenses waiting</dt><dd className="mt-1 text-2xl font-semibold tracking-tight"><Amount units={s.expensesPending} /></dd><dd className="text-xs text-ink-soft">{s.expensesPendingCount} to review</dd></div>
              <div><dt className="text-sm text-ink-soft">Subscriptions per month</dt><dd className="mt-1 text-2xl font-semibold tracking-tight"><Amount units={s.subscriptionsMonthly} /></dd><dd className="text-xs text-ink-soft">{s.subscriptionsActive} active</dd></div>
            </dl>
            {Object.keys(s.expensesByCategory).length > 0 && (
              <div className="table-wrap"><table className="ledger mt-6 max-w-md">
                <thead><tr><th>Expense category</th><th className="num">Reimbursed</th></tr></thead>
                <tbody>{Object.entries(s.expensesByCategory).map(([k, v]) => <tr key={k}><td>{k}</td><td className="num"><Amount units={v} /></td></tr>)}</tbody>
              </table></div>
            )}
          </Section>
          <Section title="Last six months"><Trend trend={s.trend} /></Section>
        </>
      )}
      {can(workspace, "owner", "manager") && <Subscriptions />}
      <Section title="Planned modules">
        <p className="mb-3 text-sm text-ink-soft">Designed but not built. No partner protocol is called.</p>
        <div className="table-wrap"><table className="ledger min-w-[36rem]">
          <thead><tr><th>Module</th><th>Status</th><th>Interface</th></tr></thead>
          <tbody>{modules.map((m) => <tr key={m.key}><td>{m.name}<div className="text-xs text-ink-soft">{m.note}</div></td><td><StatusPill status="not integrated" /></td><td className="text-sm">{m.interface}</td></tr>)}</tbody>
        </table></div>
      </Section>
    </div>
  );
}

interface Sub { id: string; vendor: string; amount: string; cycle: string; next_renewal: string; status: string; owner_name: string | null }

function Subscriptions() {
  const { workspace } = useSession();
  const [subs, setSubs] = useState<Sub[]>([]);
  const [f, setF] = useState({ vendor: "", amount: "", cycle: "monthly", nextRenewal: "" });
  const load = useCallback(async () => setSubs(await api<Sub[]>(`/api/workspaces/${workspace!.id}/subscriptions`)), [workspace]);
  useEffect(() => {
    void load();
  }, [load]);
  const add = useAction(async () => {
    await api(`/api/workspaces/${workspace!.id}/subscriptions`, { body: f });
    setF({ vendor: "", amount: "", cycle: "monthly", nextRenewal: "" });
    await load();
  });
  const cancel = useAction(async (id: string) => {
    await api(`/api/workspaces/${workspace!.id}/subscriptions/${id}/cancel`, { method: "POST" });
    await load();
  });
  return (
    <Section title="Software subscriptions">
      <p className="mb-3 text-sm text-ink-soft">Tracked here for budgeting and renewals. Vendors are paid outside Ledgerline.</p>
      <form className="mb-4 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void add.run(); }}>
        <div className="w-40"><Field label="Vendor"><Input value={f.vendor} onChange={(e) => setF({ ...f, vendor: e.target.value })} placeholder="Figma" /></Field></div>
        <div className="w-28"><Field label="Amount"><Input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value.replace(/[^\d.]/g, "") })} /></Field></div>
        <div className="w-32"><Field label="Billed"><Select value={f.cycle} onChange={(e) => setF({ ...f, cycle: e.target.value })}><option value="monthly">Monthly</option><option value="yearly">Yearly</option></Select></Field></div>
        <div className="w-40"><Field label="Next renewal"><Input type="date" value={f.nextRenewal} onChange={(e) => setF({ ...f, nextRenewal: e.target.value })} /></Field></div>
        <Button variant="quiet" busy={add.busy} disabled={!f.vendor || !f.amount || !f.nextRenewal}>Add subscription</Button>
      </form>
      {add.error && <Notice tone="error">{add.error}</Notice>}
      {subs.length > 0 && (
        <div className="table-wrap"><table className="ledger min-w-[36rem]">
          <thead><tr><th>Vendor</th><th className="num">Amount</th><th>Billed</th><th>Renews</th><th>Status</th><th /></tr></thead>
          <tbody>
            {subs.map((s) => (
              <tr key={s.id} className={s.status === "cancelled" ? "text-ink-soft" : ""}>
                <td>{s.vendor}</td><td className="num"><Amount units={s.amount} /></td><td>{s.cycle}</td><td>{s.next_renewal}</td><td><StatusPill status={s.status} /></td>
                <td className="text-right">{s.status === "active" && <button className="text-xs text-ink-soft hover:text-alert" onClick={() => cancel.run(s.id)}>Mark cancelled</button>}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </Section>
  );
}
