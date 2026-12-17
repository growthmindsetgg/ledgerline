import { useCallback, useEffect, useState } from "react";
import { Amount, Button, Card, Field, Input, Notice, PageHeader, Section, Select, Sheet, StatusPill, useAction } from "../components/ui";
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

/** "2026-07" -> "Jul 2026" (or "July 2026" with `long`). Falls back to the raw value. */
function monthLabel(ym: string, long = false) {
  const d = new Date(`${ym}-01T00:00:00`);
  return Number.isNaN(d.getTime()) ? ym : d.toLocaleString(undefined, { month: long ? "long" : "short", year: "numeric" });
}

/** Monthly spend, payroll vs expenses, as stacked horizontal bars (no chart library). */
export function Trend({ trend }: { trend: Summary["trend"] }) {
  const max = Math.max(1, ...trend.map((t) => Number(BigInt(t.payroll) + BigInt(t.expenses))));
  return (
    <div>
      <div className="mb-4 flex justify-end gap-4 text-xs text-ink-faint">
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-ink-soft" />Payroll</span>
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-edge" />Expenses</span>
      </div>
      <div className="space-y-3" role="img" aria-label="Monthly payroll and expenses for the last six months">
        {trend.map((t) => {
          const p = Number(BigInt(t.payroll));
          const e = Number(BigInt(t.expenses));
          return (
            <div key={t.month} className="grid grid-cols-[4.75rem_1fr_6.5rem] items-center gap-4 text-sm">
              <span className="text-xs text-ink-faint tabular-nums">{monthLabel(t.month)}</span>
              <span className="flex h-1.5 overflow-hidden rounded-full bg-lift">
                <span className="bg-ink-soft" style={{ width: `${(p / max) * 100}%` }} />
                <span className="bg-edge" style={{ width: `${(e / max) * 100}%` }} />
              </span>
              <Amount units={BigInt(t.payroll) + BigInt(t.expenses)} className="text-right text-ink-soft" />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* Table styling for tables that sit flush inside a Card. */
const TH = "px-5 py-3 text-left text-xs font-medium whitespace-nowrap text-ink-faint sm:px-6";
const TD = "px-5 py-3 sm:px-6";
const TR = "border-t border-rule/70";

function Stat({ label, units, meta }: { label: string; units: string; meta?: string }) {
  return (
    <div className="px-5 py-5 sm:px-6">
      <dt className="text-xs text-ink-faint">{label}</dt>
      <dd className="mt-1.5 text-xl font-medium tracking-tight"><Amount units={units} /></dd>
      {meta ? <dd className="mt-0.5 text-xs text-ink-faint">{meta}</dd> : null}
    </div>
  );
}

export function Reports() {
  const { workspace } = useSession();
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const s = useSummary(month);
  if (!workspace) return null;
  const download = async () => {
    const res = await fetch(`/api/workspaces/${workspace.id}/reports/ledger.csv`, { headers: { authorization: `Bearer ${getSessionToken()}` } });
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: `ledgerline-${workspace.name}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  };
  const categories = s ? Object.entries(s.expensesByCategory) : [];
  return (
    <div>
      <PageHeader
        title="Reports"
        help="Your books in plain numbers. These come from the app's encrypted records; the auditor can check them against the chain."
        actions={
          <>
            <div className="w-40"><Input type="month" aria-label="Month" value={month} onChange={(e) => setMonth(e.target.value)} /></div>
            <Button onClick={download}>Export ledger CSV</Button>
          </>
        }
      />
      {s && (
        <>
          <Section title={`Spending in ${monthLabel(s.month, true)}`}>
            <Card flush>
              <dl className="grid grid-cols-2 lg:grid-cols-4 [&>div]:border-rule/70 max-lg:[&>div:nth-child(n+3)]:border-t max-lg:[&>div:nth-child(even)]:border-l lg:[&>div+div]:border-l">
                <Stat label="Payroll paid" units={s.payrollPaid} meta={`${s.payrollPeople} ${s.payrollPeople === 1 ? "person" : "people"}`} />
                <Stat label="Expenses reimbursed" units={s.expensesPaid} />
                <Stat label="Expenses waiting" units={s.expensesPending} meta={`${s.expensesPendingCount} to review`} />
                <Stat label="Subscriptions per month" units={s.subscriptionsMonthly} meta={`${s.subscriptionsActive} active`} />
              </dl>
            </Card>
            {categories.length > 0 && (
              <Card flush className="mt-4 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead><tr><th className={TH}>Expense category</th><th className={`${TH} text-right`}>Reimbursed</th></tr></thead>
                    <tbody>
                      {categories.map(([k, v]) => (
                        <tr key={k} className={TR}><td className={TD}>{k}</td><td className={`${TD} text-right tabular-nums`}><Amount units={v} /></td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            )}
          </Section>
          <Section title="Last six months">
            <Card><Trend trend={s.trend} /></Card>
          </Section>
        </>
      )}
      {can(workspace, "owner", "manager") && <Subscriptions />}
    </div>
  );
}

interface Sub { id: string; vendor: string; amount: string; cycle: string; next_renewal: string; status: string; owner_name: string | null }

function Subscriptions() {
  const { workspace } = useSession();
  const [subs, setSubs] = useState<Sub[] | null>(null);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ vendor: "", amount: "", cycle: "monthly", nextRenewal: "" });
  const load = useCallback(async () => setSubs(await api<Sub[]>(`/api/workspaces/${workspace!.id}/subscriptions`)), [workspace]);
  useEffect(() => {
    void load();
  }, [load]);
  const add = useAction(async () => {
    await api(`/api/workspaces/${workspace!.id}/subscriptions`, { body: f });
    setF({ vendor: "", amount: "", cycle: "monthly", nextRenewal: "" });
    await load();
    return true;
  });
  const cancel = useAction(async (id: string) => {
    await api(`/api/workspaces/${workspace!.id}/subscriptions/${id}/cancel`, { method: "POST" });
    await load();
  });
  const openSheet = () => {
    add.setError(null);
    setOpen(true);
  };
  const addButton = <Button variant="quiet" onClick={openSheet}>Add subscription</Button>;
  return (
    <Section title="Software subscriptions" help="Tracked here for budgeting and renewals. Vendors are paid outside Ledgerline." aside={subs && subs.length > 0 ? addButton : undefined}>
      {subs === null ? null : subs.length === 0 ? (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-ink-soft">Add the software you pay for to track monthly cost and renewals.</p>
            {addButton}
          </div>
        </Card>
      ) : (
        <Card flush className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[36rem] text-sm">
              <thead>
                <tr><th className={TH}>Vendor</th><th className={`${TH} text-right`}>Amount</th><th className={TH}>Billed</th><th className={TH}>Renews</th><th className={TH}>Status</th><th className={TH} aria-label="Actions" /></tr>
              </thead>
              <tbody>
                {subs.map((s) => (
                  <tr key={s.id} className={`${TR} ${s.status === "cancelled" ? "text-ink-soft" : ""}`}>
                    <td className={TD}>{s.vendor}</td>
                    <td className={`${TD} text-right tabular-nums`}><Amount units={s.amount} /></td>
                    <td className={`${TD} capitalize text-ink-soft`}>{s.cycle}</td>
                    <td className={`${TD} whitespace-nowrap text-ink-soft tabular-nums`}>{s.next_renewal}</td>
                    <td className={TD}><StatusPill status={s.status} /></td>
                    <td className={`${TD} text-right`}>{s.status === "active" && <button className="text-xs text-ink-soft hover:text-alert" onClick={() => cancel.run(s.id)}>Mark cancelled</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {cancel.error && <div className="mt-3"><Notice tone="error">{cancel.error}</Notice></div>}
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Add subscription"
        description="Tracked for budgeting and renewals. Vendors are paid outside Ledgerline."
        footer={
          <>
            <Button variant="quiet" type="button" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" form="add-subscription" busy={add.busy} disabled={!f.vendor || !f.amount || !f.nextRenewal}>Add subscription</Button>
          </>
        }
      >
        <form
          id="add-subscription"
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await add.run()) setOpen(false);
          }}
        >
          <div className="sm:col-span-2"><Field label="Vendor"><Input value={f.vendor} onChange={(e) => setF({ ...f, vendor: e.target.value })} placeholder="Figma" /></Field></div>
          <Field label="Amount"><Input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value.replace(/[^\d.]/g, "") })} /></Field>
          <Field label="Billed"><Select value={f.cycle} onChange={(e) => setF({ ...f, cycle: e.target.value })}><option value="monthly">Monthly</option><option value="yearly">Yearly</option></Select></Field>
          <div className="sm:col-span-2"><Field label="Next renewal"><Input type="date" value={f.nextRenewal} onChange={(e) => setF({ ...f, nextRenewal: e.target.value })} /></Field></div>
          {add.error && <div className="sm:col-span-2"><Notice tone="error">{add.error}</Notice></div>}
        </form>
      </Sheet>
    </Section>
  );
}
