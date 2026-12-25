import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { formatAmount } from "@ledgerline/core";
import { CategoryBar, StackedBars } from "../components/charts";
import {
  Amount,
  Button,
  Empty,
  Field,
  FigureText,
  Initials,
  Input,
  LoadError,
  Notice,
  PageHeader,
  PanelTitle,
  Select,
  Sheet,
  SkeletonRows,
  StatusPill,
  fmtDate,
  parseAmountInput,
  rowHover,
  tableCls,
  tableWrap,
  td,
  th,
  useAction,
  useConfirm,
  useLoad,
  useToast,
} from "../components/ui";
import { api, getSessionToken } from "../lib/api";
import { monthOf, ownZone, shiftMonth } from "../lib/month";
import { can, useSession } from "../lib/session";

export interface Summary {
  month: string;
  /** The time zone the days were counted in. */
  zone: string;
  payrollPaid: string; payrollPeople: number; expensesPaid: string;
  /** Claims to review, and claims approved but not paid yet. */
  expensesPending: string; expensesPendingCount: number; expensesToPay: string; expensesToPayCount: number;
  expensesByCategory: Record<string, string>; subscriptionsMonthly: string; subscriptionsActive: number;
  upcomingRenewals: { vendor: string; date: string; amount: string }[]; trend: { month: string; payroll: string; expenses: string }[];
  /** What waits for the person reading, whichever month is open. */
  waiting: { claimsToReview: number; claimsToPay: number; walletsToApprove: { userId: string; name: string }[] };
}

/**
 * The month summary with load state: `data` is undefined while loading, null for roles that can't read
 * reports, and `error` is set when the request failed (so a failure is never a blank page).
 */
export function useSummaryLoad(month?: string) {
  const { workspace } = useSession();
  const allowed = !!workspace && can(workspace, "owner", "manager", "auditor");
  const ws = workspace?.id;
  return useLoad<Summary | null>(
    () => (ws && allowed ? api<Summary>(`/api/workspaces/${ws}/reports/summary?zone=${encodeURIComponent(ownZone())}${month ? `&month=${month}` : ""}`) : Promise.resolve(null)),
    [ws, allowed, month],
  );
}

const MONTH_LONG = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" });
const MONTH_SHORT = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric" });

/** "2026-07" -> "Jul 2026" (or "July 2026" with `long`). Falls back to the raw value. */
function monthLabel(ym: string, long = false) {
  const d = new Date(`${ym}-01T00:00:00`);
  return Number.isNaN(d.getTime()) ? ym : (long ? MONTH_LONG : MONTH_SHORT).format(d);
}

/** The month on show, with a button either side. Not the browser's month field: Firefox and Safari on a Mac have none. */
function MonthPicker({ month, onChange }: { month: string; onChange: (month: string) => void }) {
  return (
    <div role="group" aria-label="Month" className="flex items-center gap-1">
      <Button variant="ghost" className="px-2" aria-label="Previous month" onClick={() => onChange(shiftMonth(month, -1))}>
        <ChevronLeft className="size-4" aria-hidden />
      </Button>
      <span aria-live="polite" className="min-w-32 text-center text-sm font-medium">{monthLabel(month, true)}</span>
      <Button variant="ghost" className="px-2" aria-label="Next month" disabled={month >= monthOf(new Date())} onClick={() => onChange(shiftMonth(month, 1))}>
        <ChevronRight className="size-4" aria-hidden />
      </Button>
    </div>
  );
}

function Stat({ label, units, meta }: { label: string; units: string; meta?: string }) {
  return (
    <div className="surface rounded-[14px] p-4 sm:p-5 min-[1600px]:p-6">
      <dt className="text-[13px] text-ink-soft">{label}</dt>
      <dd className="mt-2 text-[1.375rem] leading-7 font-medium tracking-[-0.02em] sm:text-[1.75rem] sm:leading-8"><FigureText text={formatAmount(BigInt(units))} /></dd>
      {meta ? <dd className="mt-1 text-xs text-ink-faint">{meta}</dd> : null}
    </div>
  );
}

/** "1 to review (100.00), 2 to pay (400.00)": what the waiting amount is made of. */
function waitingMeta(s: Summary) {
  const parts = [
    s.expensesPendingCount > 0 && `${s.expensesPendingCount} to review (${formatAmount(BigInt(s.expensesPending))})`,
    s.expensesToPayCount > 0 && `${s.expensesToPayCount} to pay (${formatAmount(BigInt(s.expensesToPay))})`,
  ];
  return parts.filter(Boolean).join(", ") || undefined;
}

function StatSkeleton() {
  return (
    <div className="surface rounded-[14px] p-4 sm:p-5 min-[1600px]:p-6" aria-hidden>
      <span className="skeleton block h-3.5 w-24 rounded" />
      <span className="skeleton mt-3 block h-7 w-32 rounded" />
      <span className="skeleton mt-2 block h-3 w-20 rounded" />
    </div>
  );
}

export function Reports() {
  const { workspace } = useSession();
  const [month, setMonth] = useState(() => monthOf(new Date()));
  const download = useAction(async () => {
    const res = await fetch(`/api/workspaces/${workspace!.id}/reports/ledger.csv?zone=${encodeURIComponent(ownZone())}`, { headers: { authorization: `Bearer ${getSessionToken()}` } });
    if (!res.ok) throw new Error(`The server couldn't build the ledger file (${res.status}). Try again.`);
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: `ledgerline-${workspace!.name}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  });
  if (!workspace) return null;
  return (
    <div>
      <PageHeader
        title="Reports"
        actions={<MonthPicker month={month} onChange={setMonth} />}
        primary={<Button busy={download.busy} onClick={() => void download.run()}>Export ledger CSV</Button>}
      />
      {download.error && <div className="mb-4"><Notice tone="error">{download.error}</Notice></div>}
      {/* A new month starts empty, so another month's figures or error never show under its name. */}
      <MonthReport key={`${workspace.id} ${month}`} month={month} />
      {can(workspace, "owner", "manager") && <Subscriptions />}
    </div>
  );
}

function MonthReport({ month }: { month: string }) {
  const { data: s, error, reload } = useSummaryLoad(month);
  return (
    <>
      {error && <div className="mb-4"><LoadError what={`the report for ${monthLabel(month, true)}`} error={error} onRetry={() => void reload()} /></div>}
      {s === undefined && !error ? (
        <div role="status" aria-label="Loading the report">
          <div className="grid grid-cols-2 gap-3 sm:gap-6 lg:grid-cols-4">
            <StatSkeleton />
            <StatSkeleton />
            <StatSkeleton />
            <StatSkeleton />
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 sm:mt-6 sm:gap-6 xl:grid-cols-12">
            <span className="skeleton block h-[280px] rounded-[14px] xl:col-span-8" aria-hidden />
            <span className="skeleton block h-[280px] rounded-[14px] xl:col-span-4" aria-hidden />
          </div>
        </div>
      ) : s ? (
        <div>
          <section aria-labelledby="month-title">
            <h2 id="month-title" className="sr-only">{monthLabel(s.month, true)}</h2>
            <dl className="grid grid-cols-2 gap-3 sm:gap-6 lg:grid-cols-4">
              <Stat label="Payroll paid" units={s.payrollPaid} meta={s.payrollPeople > 0 ? `${s.payrollPeople} ${s.payrollPeople === 1 ? "person" : "people"}` : undefined} />
              <Stat label="Expenses reimbursed" units={s.expensesPaid} />
              <Stat label="Expenses waiting" units={(BigInt(s.expensesPending) + BigInt(s.expensesToPay)).toString()} meta={waitingMeta(s)} />
              <Stat label="Subscriptions per month" units={s.subscriptionsMonthly} meta={s.subscriptionsActive > 0 ? `${s.subscriptionsActive} active` : undefined} />
            </dl>
            <p className="mt-3 text-xs text-ink-faint">
              Payments count on the day they were paid, here and in the ledger CSV (time zone: {s.zone.replaceAll("_", " ")}). Claims not paid yet count on their receipt date.
            </p>
          </section>
          <div className="mt-4 grid grid-cols-1 gap-4 sm:mt-6 sm:gap-6 xl:grid-cols-12">
            <section className="surface min-w-0 rounded-[14px] p-5 min-[1600px]:p-6 xl:col-span-8" aria-labelledby="trend-title">
              <PanelTitle id="trend-title" title="Last six months" />
              <div className="mt-4">
                <StackedBars
                  months={s.trend.map((t) => t.month)}
                  series={[
                    { key: "payroll", label: "Payroll", color: "seal" },
                    { key: "expenses", label: "Expenses", color: "series-2" },
                  ]}
                  values={[s.trend.map((t) => BigInt(t.payroll)), s.trend.map((t) => BigInt(t.expenses))]}
                  empty={<p className="max-w-[40ch] text-sm text-ink-soft">Your payroll and expenses appear here, month by month, after the first payment.</p>}
                />
              </div>
            </section>
            <section className="surface min-w-0 rounded-[14px] p-5 min-[1600px]:p-6 xl:col-span-4" aria-labelledby="cat-title">
              <PanelTitle id="cat-title" title="Reimbursed by category" />
              <div className="mt-4">
                <CategoryBar compact data={s.expensesByCategory} empty={<p className="text-sm text-ink-soft">Nothing reimbursed in {monthLabel(s.month, true)}.</p>} />
              </div>
            </section>
          </div>
        </div>
      ) : null}
    </>
  );
}

interface Sub { id: string; vendor: string; amount: string; cycle: string; next_renewal: string; status: string; owner_name: string | null }

const EMPTY_SUB = { vendor: "", amount: "", cycle: "monthly", nextRenewal: "" };

function Subscriptions() {
  const { workspace } = useSession();
  const toast = useToast();
  const ws = workspace!.id;
  const { data: subs, error, reload } = useLoad(() => api<Sub[]>(`/api/workspaces/${ws}/subscriptions`), [ws]);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState(EMPTY_SUB);
  const [tried, setTried] = useState(false);
  const typed = parseAmountInput(f.amount);
  const amount = typed.value;
  const amountError = typed.error ?? ((amount.split(".")[1] ?? "").length > 2 ? "Use at most 2 decimal places." : null);
  const errors = {
    vendor: !f.vendor.trim() ? "Enter the vendor." : f.vendor.trim().length > 60 ? "Use at most 60 characters." : null,
    amount: amountError ?? (Number(amount) > 0 ? null : "Enter the amount, above 0."),
    nextRenewal: f.nextRenewal ? null : "Enter the next renewal date.",
  };
  const show = (k: keyof typeof errors) => (k === "amount" && amountError ? amountError : tried ? errors[k] : null);
  const add = useAction(async () => {
    await api(`/api/workspaces/${ws}/subscriptions`, { body: { ...f, amount } });
    toast({ text: `Added ${f.vendor}, ${amount} tUSDC ${f.cycle === "yearly" ? "a year" : "a month"}.` });
    setF(EMPTY_SUB);
    setTried(false);
    await reload();
    return true;
  });
  // The row being changed: only its button spins, and the others wait their turn.
  const [changing, setChanging] = useState<string | null>(null);
  const cancel = useAction(async (s: Sub) => {
    setChanging(s.id);
    await api(`/api/workspaces/${ws}/subscriptions/${s.id}/cancel`, { method: "POST" });
    toast({ text: `${s.vendor} marked as cancelled.` });
    await reload();
  });
  const [ask, dialog] = useConfirm();
  const remove = useAction(async (s: Sub) => {
    setChanging(s.id);
    await api(`/api/workspaces/${ws}/subscriptions/${s.id}`, { method: "DELETE" });
    toast({ text: `${s.vendor} removed.` });
    await reload();
  });
  const openSheet = () => {
    add.setError(null);
    setTried(false);
    setOpen(true);
  };
  const addButton = <Button variant="quiet" onClick={openSheet}>Add subscription</Button>;
  return (
    <section className="mt-10" aria-labelledby="subs-title">
      <PanelTitle
        id="subs-title"
        title="Subscriptions"
        help="A list to help you budget. Ledgerline doesn't pay these for you."
        aside={subs && subs.length > 0 ? addButton : undefined}
      />
      <div className="mt-2">
        {error && <div className="mb-3"><LoadError what="subscriptions" error={error} onRetry={() => void reload()} /></div>}
        {subs === undefined ? (
          error ? null : <SkeletonRows rows={3} label="Loading subscriptions" />
        ) : subs.length === 0 ? (
          <Empty action={addButton}>No subscriptions yet.</Empty>
        ) : (
          <div className={tableWrap}>
            <table className={tableCls}>
              <thead>
                <tr>
                  <th className={th}>Vendor</th>
                  <th className={`${th} hidden sm:table-cell`}>Billed</th>
                  <th className={`${th} hidden sm:table-cell`}>Renews</th>
                  <th className={`${th} text-right`}>Amount</th>
                  <th className={`${th} hidden sm:table-cell`}>Status</th>
                  <th className={`${th} hidden sm:table-cell`} aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {subs.map((s) => {
                  const actions = (
                    <span className="inline-flex gap-2">
                      {s.status === "active" && (
                        <Button size="sm" variant="quiet" busy={cancel.busy && changing === s.id} disabled={cancel.busy || remove.busy} onClick={() => void cancel.run(s)}>
                          Mark cancelled
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="quiet"
                        busy={remove.busy && changing === s.id}
                        disabled={cancel.busy || remove.busy}
                        aria-label={`Remove ${s.vendor}`}
                        onClick={() =>
                          ask({
                            title: `Remove ${s.vendor}?`,
                            body: "It leaves this list and your reports. Use this for an entry added by mistake.",
                            yes: "Remove",
                            onYes: () => void remove.run(s),
                          })
                        }
                      >
                        Remove
                      </Button>
                    </span>
                  );
                  return (
                    <tr key={s.id} className={`${rowHover} ${s.status === "cancelled" ? "text-ink-soft" : ""}`}>
                      <td className={`${td} h-[60px]`}>
                        <span className="flex min-w-0 items-center gap-3">
                          <Initials name={s.vendor} square />
                          <span className="min-w-0">
                            <span className="block font-medium">{s.vendor}</span>
                            <span className="block text-xs text-ink-faint sm:hidden">
                              <span className="capitalize">{s.cycle}</span>{s.status === "active" ? <>, renews <span className="tabular-nums">{fmtDate(s.next_renewal)}</span></> : null}
                            </span>
                          </span>
                        </span>
                        <div className="mt-2 pl-10 sm:hidden">{actions}</div>
                      </td>
                      <td className={`${td} hidden capitalize text-ink-soft sm:table-cell`}>{s.cycle}</td>
                      <td className={`${td} hidden whitespace-nowrap text-ink-soft tabular-nums sm:table-cell`}>{s.status === "active" ? fmtDate(s.next_renewal) : "—"}</td>
                      <td className={`${td} text-right`}>
                        <div className="font-medium tabular-nums"><Amount units={s.amount} /></div>
                        <div className="mt-1 sm:hidden"><StatusPill status={s.status} /></div>
                      </td>
                      <td className={`${td} hidden sm:table-cell`}><StatusPill status={s.status} /></td>
                      <td className={`${td} hidden text-right sm:table-cell`}>{actions}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {(cancel.error ?? remove.error) && <div className="mt-3"><Notice tone="error">{cancel.error ?? remove.error}</Notice></div>}
      {dialog}
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Add subscription"
        footer={
          <>
            <Button variant="quiet" type="button" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" form="add-subscription" busy={add.busy}>Add subscription</Button>
          </>
        }
      >
        <form
          id="add-subscription"
          noValidate
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={async (e) => {
            e.preventDefault();
            setTried(true);
            if (errors.vendor || errors.amount || errors.nextRenewal) return;
            if (await add.run()) setOpen(false);
          }}
        >
          <div className="sm:col-span-2"><Field label="Vendor" error={show("vendor")}><Input value={f.vendor} onChange={(e) => setF({ ...f, vendor: e.target.value })} placeholder="Figma" /></Field></div>
          <Field label="Amount (tUSDC)" error={show("amount")}><Input inputMode="decimal" className="text-right" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          <Field label="Billed"><Select value={f.cycle} onChange={(e) => setF({ ...f, cycle: e.target.value })}><option value="monthly">Monthly</option><option value="yearly">Yearly</option></Select></Field>
          <div className="sm:col-span-2"><Field label="Next renewal" error={show("nextRenewal")}><Input type="date" value={f.nextRenewal} onChange={(e) => setF({ ...f, nextRenewal: e.target.value })} /></Field></div>
          {add.error && <div className="sm:col-span-2"><Notice tone="error">{add.error}</Notice></div>}
        </form>
      </Sheet>
    </section>
  );
}
