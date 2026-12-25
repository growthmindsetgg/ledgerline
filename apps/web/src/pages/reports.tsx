import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { formatAmount } from "@ledgerline/core";
import { CategoryBar, StackedBars } from "../components/charts";
import {
  Amount,
  AmountInput,
  Button,
  Card,
  Empty,
  Field,
  FigureText,
  Initials,
  Input,
  LoadError,
  Notice,
  PageHeader,
  PanelTitle,
  RowEnd,
  Select,
  Sheet,
  Skeleton,
  SkeletonRows,
  Status,
  cols,
  fmtDate,
  fmtDayMonth,
  pageGrid,
  parseAmountInput,
  rowHover,
  sentence,
  tableCls,
  tableWrap,
  td,
  th,
  useAction,
  useChanged,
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
  /** This month's claims still in another currency: in no amount here. */
  expensesPendingForeign: number;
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
    <div role="group" aria-label="Month" className="flex items-center gap-1 max-sm:basis-full! max-sm:justify-between">
      <Button variant="ghost" className="px-2 max-sm:min-h-11 max-sm:min-w-11" aria-label="Previous month" onClick={() => onChange(shiftMonth(month, -1))}>
        <ChevronLeft className="size-4" aria-hidden />
      </Button>
      <span aria-live="polite" className="min-w-32 text-center text-sm font-medium">{monthLabel(month, true)}</span>
      <Button variant="ghost" className="px-2 max-sm:min-h-11 max-sm:min-w-11" aria-label="Next month" disabled={month >= monthOf(new Date())} onClick={() => onChange(shiftMonth(month, 1))}>
        <ChevronRight className="size-4" aria-hidden />
      </Button>
    </div>
  );
}

/** The four figures share one card. In one row they are told apart by a line, two by two by the space between them. */
const statGrid = "grid grid-cols-2 gap-x-6 gap-y-6 xl:grid-cols-4 xl:gap-x-0";
const statCell = "min-w-0 xl:border-l xl:border-rule xl:px-6 xl:first:border-l-0 xl:first:pl-0 xl:last:pr-0";

function Stat({ label, units, meta }: { label: string; units: string; meta?: string }) {
  return (
    <div className={statCell}>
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
    s.expensesPendingForeign > 0 && `${s.expensesPendingForeign} in another currency, not in the amount`,
  ];
  return parts.filter(Boolean).join(", ") || undefined;
}

function StatSkeleton() {
  return (
    <div className={statCell} aria-hidden>
      <Skeleton className="h-3.5 w-24 rounded" />
      <Skeleton className="mt-3 h-7 w-28 rounded" />
      <Skeleton className="mt-2 h-3 w-20 rounded" />
    </div>
  );
}

export function Reports() {
  const { workspace } = useSession();
  const [month, setMonth] = useState(() => monthOf(new Date()));
  const download = useAction(async (only: string | null) => {
    const res = await fetch(`/api/workspaces/${workspace!.id}/reports/ledger.csv?zone=${encodeURIComponent(ownZone())}${only ? `&month=${only}` : ""}`, { headers: { authorization: `Bearer ${getSessionToken()}` } });
    if (!res.ok) throw new Error(`The server couldn't build the ledger file (${res.status}). Try again.`);
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: `ledgerline-${workspace!.name}${only ? `-${only}` : ""}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  });
  if (!workspace) return null;
  return (
    <div>
      <PageHeader
        title="Reports"
        actions={<MonthPicker month={month} onChange={setMonth} />}
        primary={<Button busy={download.busy} onClick={() => void download.run(month)}>Export {monthLabel(month)} CSV</Button>}
      />
      {download.error && <div className="mb-4"><Notice tone="error" tx={download.tx}>{download.error}</Notice></div>}
      {/* A new month starts empty, so another month's figures or error never show under its name. */}
      <MonthReport key={`${workspace.id} ${month}`} month={month} onExportAll={() => void download.run(null)} exporting={download.busy} />
      {can(workspace, "owner", "manager", "auditor") && <Subscriptions />}
    </div>
  );
}

function MonthReport({ month, onExportAll, exporting }: { month: string; onExportAll: () => void; exporting: boolean }) {
  const { data: s, error, reload } = useSummaryLoad(month);
  return (
    <>
      {error && <div className="mb-4"><LoadError what={`the report for ${monthLabel(month, true)}`} error={error} onRetry={() => void reload()} /></div>}
      {s === undefined && !error ? (
        <div role="status" aria-label="Loading the report">
          <Card raised>
            <div className={statGrid}>
              <StatSkeleton />
              <StatSkeleton />
              <StatSkeleton />
              <StatSkeleton />
            </div>
          </Card>
          <div className={`mt-4 sm:mt-6 ${pageGrid}`}>
            <Skeleton className="h-[300px] rounded-[14px] xl:col-span-8" />
            <Skeleton className="h-[300px] rounded-[14px] xl:col-span-4" />
          </div>
        </div>
      ) : s ? (
        <div>
          <section aria-labelledby="month-title">
            <h2 id="month-title" className="sr-only">{monthLabel(s.month, true)}</h2>
            <Card raised>
              <dl className={statGrid}>
                <Stat label="Payroll paid" units={s.payrollPaid} meta={s.payrollPeople > 0 ? `${s.payrollPeople} ${s.payrollPeople === 1 ? "person" : "people"}` : undefined} />
                <Stat label="Expenses reimbursed" units={s.expensesPaid} />
                <Stat label="Expenses waiting" units={(BigInt(s.expensesPending) + BigInt(s.expensesToPay)).toString()} meta={waitingMeta(s)} />
                <Stat label="Subscriptions per month" units={s.subscriptionsMonthly} meta={s.subscriptionsActive > 0 ? `${s.subscriptionsActive} active` : undefined} />
              </dl>
            </Card>
            <p className="mt-3 text-xs text-ink-faint">
              Payments count on the day they were paid, here and in the ledger CSV (time zone: {s.zone.replaceAll("_", " ")}). Claims not paid yet count on their receipt date.{" "}
              <button type="button" disabled={exporting} onClick={onExportAll} className="relative font-medium text-ink underline decoration-ink/30 underline-offset-[3px] before:absolute before:-inset-x-1 before:-inset-y-3.5 hover:decoration-ink">
                Export every month
              </button>
            </p>
          </section>
          <div className={`mt-4 sm:mt-6 ${pageGrid}`}>
            <Card as="section" className="xl:col-span-8" aria-labelledby="trend-title">
              <PanelTitle id="trend-title" title="Paid out, last 6 months" />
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
            </Card>
            <Card as="section" className="xl:col-span-4" aria-labelledby="cat-title">
              <PanelTitle id="cat-title" title="By category" help="Expenses reimbursed in the month shown." />
              <div className="mt-4">
                <CategoryBar compact data={s.expensesByCategory} empty={<p className="text-sm text-ink-soft">Nothing reimbursed in {monthLabel(s.month, true)}.</p>} />
              </div>
            </Card>
          </div>
        </div>
      ) : null}
    </>
  );
}

interface Sub { id: string; vendor: string; amount: string; cycle: string; next_renewal: string; status: string; owner_name: string | null }

/** "28 Dec", or "2 Jan 2027" when it isn't this year. */
const renewalDate = (d: string) => (d.slice(0, 4) === monthOf(new Date()).slice(0, 4) ? fmtDayMonth(d) : fmtDate(d));

const EMPTY_SUB = { vendor: "", amount: "", cycle: "monthly", nextRenewal: "" };

function Subscriptions() {
  const { workspace } = useSession();
  const toast = useToast();
  const ws = workspace!.id;
  // The auditor reads the list; the company's owner and managers keep it.
  const editor = can(workspace!, "owner", "manager");
  // Without the actions column the amount is the last one shown below 1024: it and its line stop at the edge of the text.
  const lastCol = editor ? "" : "max-sm:pr-3! max-lg:bg-[length:calc(100%-12px)_1px]!";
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
  // The row being changed goes quiet, and the menus of the others wait their turn.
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
  const working = cancel.busy || remove.busy;
  const changed = useChanged(subs, (s) => s.id, (s) => s.status);
  const openSheet = () => {
    add.setError(null);
    setTried(false);
    setOpen(true);
  };
  const addButton = editor ? <Button variant="quiet" onClick={openSheet}>Add subscription</Button> : undefined;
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
                  <th scope="col" className={`${th} ${cols.name}`}>Vendor</th>
                  <th scope="col" className={`${th} ${cols.extra}`}>Renews</th>
                  <th scope="col" className={`${th} ${cols.amount} ${lastCol}`}>Amount</th>
                  <th scope="col" className={`${th} ${cols.status}`}>Status</th>
                  {editor && <th scope="col" className={`${th} ${cols.slot}`}><span className="sr-only">Actions</span></th>}
                </tr>
              </thead>
              <tbody>
                {subs.map((s) => {
                  const active = s.status === "active";
                  const saving = working && changing === s.id;
                  return (
                    <tr key={s.id} aria-busy={saving || undefined} className={`${rowHover} ${changed.has(s.id) ? "row-changed" : ""} ${saving ? "opacity-60" : ""}`}>
                      <td className={`${td} ${cols.name}`}>
                        <span className="flex min-w-0 items-center gap-3">
                          <span className="shrink-0 max-sm:hidden"><Initials name={s.vendor} square /></span>
                          <span className="min-w-0">
                            <span className={`font-medium max-sm:line-clamp-2 sm:block sm:truncate ${active ? "text-ink" : "text-ink-soft"}`}>{s.vendor}</span>
                            <span className="block text-xs text-ink-faint">
                              {sentence(s.cycle)}
                              {active ? <span className="xl:hidden">, renews <span className="whitespace-nowrap tabular-nums">{renewalDate(s.next_renewal)}</span></span> : null}
                            </span>
                          </span>
                        </span>
                      </td>
                      <td className={`${td} ${cols.extra} whitespace-nowrap text-ink-soft tabular-nums`}>
                        {active ? renewalDate(s.next_renewal) : <><span aria-hidden>–</span><span className="sr-only">Does not renew</span></>}
                      </td>
                      <td className={`${td} ${cols.amount} ${lastCol}`}>
                        <div className={`font-medium tabular-nums ${active ? "" : "text-ink-soft"}`}><Amount units={s.amount} /></div>
                        <div className="mt-1 lg:hidden"><Status status={s.status} /></div>
                      </td>
                      <td className={`${td} ${cols.status}`}><Status status={s.status} /></td>
                      {editor && (
                        <td className={`${td} ${cols.slot}`}>
                          <RowEnd
                            name={s.vendor}
                            menu={[
                              ...(active
                                ? [{
                                    label: "Mark cancelled",
                                    disabled: working,
                                    onSelect: () =>
                                      ask({
                                        title: `Mark ${s.vendor} as cancelled?`,
                                        body: "It stays in this list, but no longer counts in your monthly total. This can't be undone. Cancel it with the vendor yourself.",
                                        yes: "Mark cancelled",
                                        no: "Keep subscription",
                                        onYes: () => void cancel.run(s),
                                      }),
                                  }]
                                : []),
                              {
                                label: "Remove",
                                danger: true,
                                disabled: working,
                                onSelect: () =>
                                  ask({
                                    title: `Remove ${s.vendor}?`,
                                    body: "It leaves this list and your reports. Use this for an entry added by mistake.",
                                    yes: "Remove",
                                    no: "Keep subscription",
                                    onYes: () => void remove.run(s),
                                  }),
                              },
                            ]}
                          />
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {(cancel.error ?? remove.error) && <div className="mt-3"><Notice tone="error" tx={cancel.tx ?? remove.tx}>{cancel.error ?? remove.error}</Notice></div>}
      {dialog}
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Add subscription"
        error={add.error}
        tx={add.tx}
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
          <Field label="Amount" error={show("amount")}><AmountInput value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          <Field label="Billed"><Select value={f.cycle} onChange={(e) => setF({ ...f, cycle: e.target.value })}><option value="monthly">Monthly</option><option value="yearly">Yearly</option></Select></Field>
          <div className="sm:col-span-2"><Field label="Next renewal" error={show("nextRenewal")}><Input type="date" value={f.nextRenewal} onChange={(e) => setF({ ...f, nextRenewal: e.target.value })} /></Field></div>
        </form>
      </Sheet>
    </section>
  );
}
