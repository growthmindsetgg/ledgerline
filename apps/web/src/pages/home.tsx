import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CalendarClock, ChevronRight, CircleCheck, Repeat } from "lucide-react";
import { formatAmount, type Balances } from "@ledgerline/core";
import { CategoryBar, StackedBars, monthShort, useCountUp } from "../components/charts";
import { useGuided } from "../components/guide-mode";
import { SetupProgress, useSetupTasks } from "../components/setup-checklist";
import { Amount, Button, FigureText, Info, LockIcon, PageHeader, Scramble, buttonCls, fmtDayMonth, useAction } from "../components/ui";
import { ApiError, api } from "../lib/api";
import { useSession, type WorkspaceInfo } from "../lib/session";
import { useBalances } from "./money";
import { useSummary, type Summary } from "./reports";

type Tone = "warn" | "alert" | "neutral";
interface Need { key: string; text: string; meta?: string; to?: string; tone: Tone; action?: ReactNode; error?: string | null }

const cardCls = "surface rounded-[14px] p-5 min-[1600px]:p-6";

export function Home() {
  const { workspace, user } = useSession();
  const summary = useSummary();
  const { balances } = useBalances();
  const setup = useSetupTasks({ balances });
  // During the guided demo the guide is the one progress tracker, so the setup bar stays hidden.
  const guided = useGuided();
  const operators = useOperatorSetup();
  if (!workspace || !user) return null;
  const role = workspace.me.role;
  const needsSetup = role !== "auditor" && workspace.me.onchain_status !== "registered";
  // Employees never get the company summary; for everyone else null means it is still loading.
  const expectsSummary = role !== "employee";
  const setupOpen = role === "owner" && !!setup?.incomplete;
  const setupHero = setupOpen && !guided;

  const needs: Need[] = [];
  if (role === "owner" && workspace.operatorsStatus !== "ready") {
    const failed = workspace.operatorsStatus.startsWith("failed");
    needs.push(
      failed
        ? {
            key: "operators",
            tone: "alert",
            text: "Payment operators could not be set up",
            meta: workspace.operatorsStatus.replace(/^failed:\s*/, "") || undefined,
            action: (
              <Button variant="quiet" size="sm" busy={operators.busy} onClick={() => void operators.run()}>
                Try again
              </Button>
            ),
            error: operators.error,
          }
        : {
            key: "operators",
            tone: "neutral",
            text: workspace.operatorsStatus === "pending" ? "Setting up payment operators" : `Payment operators: ${workspace.operatorsStatus}`,
            meta: workspace.operatorsStatus === "pending" ? "About a minute" : undefined,
          },
    );
  }
  if (needsSetup && role !== "owner") needs.push({ key: "setup", tone: "warn", text: "Set up your private wallet", to: "/setup" });
  if ((role === "owner" || role === "manager") && summary && summary.expensesPendingCount > 0)
    needs.push({
      key: "claims",
      tone: "warn",
      text: `Review ${summary.expensesPendingCount} expense ${summary.expensesPendingCount === 1 ? "claim" : "claims"}`,
      meta: `${formatAmount(BigInt(summary.expensesPending))} awaiting review or payment`,
      to: "/expenses",
    });
  if ((role === "owner" || role === "manager") && workspace.nextPayrollAt && !workspace.payrollAuto) {
    const days = (new Date(workspace.nextPayrollAt).getTime() - Date.now()) / 86_400_000;
    if (days <= 7) needs.push({ key: "payday", tone: "neutral", text: `Pay run due ${fmtDayMonth(workspace.nextPayrollAt)}`, meta: "Manual pay run", to: "/payroll" });
  }
  if (role === "employee" && !needsSetup) needs.push({ key: "claim", tone: "neutral", text: "Claim an expense", to: "/expenses" });
  if (role === "auditor") needs.push({ key: "audit", tone: "neutral", text: "Check on-chain payments against the books", to: "/audit" });

  const details = (
    <>
      <span className="block font-medium text-ink">On chain</span>
      <span className="mt-2 block">
        Token{" "}
        <a
          className="font-mono break-all text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink"
          target="_blank"
          rel="noreferrer"
          href={`https://stellar.expert/explorer/testnet/contract/${workspace.contracts.token}`}
        >
          {workspace.contracts.token.slice(0, 10)}…
        </a>
      </span>
      <span className="mt-1 block">
        Auditor <span className="font-mono text-ink">#{workspace.contracts.auditorId}</span>
      </span>
    </>
  );

  // While setup is open (or still being checked) the setup bar's button is the one action on the page.
  // A company that has paid payroll once is up and running: revoking or letting an allowance expire
  // later reopens that checklist step but doesn't take the page's actions away.
  const paidOnce = !!setup && setup.tasks.some((t) => t.key === "payroll" && t.done === true);
  const setupDone = !!setup && (paidOnce || setup.tasks.every((t) => t.done === true));
  const showActions = role === "owner" && !needsSetup && setupDone;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        help={details}
        actions={showActions ? <Link to="/treasury" className={buttonCls("quiet")}>Add funds</Link> : undefined}
        primary={showActions ? <Link to="/payroll" className={buttonCls("primary")}>Prepare pay run</Link> : undefined}
      />

      {setupHero && setup ? <SetupProgress setup={setup} /> : null}

      {/* One grid. Wide: balance (8) beside Needs you and Coming up (4), then the KPI row, then categories.
          Narrow: Needs you, balance, KPIs, Coming up, categories. */}
      <div className="grid grid-cols-1 gap-3 sm:gap-6 lg:grid-cols-12 lg:grid-rows-[auto_1fr]">
        <div className="order-2 min-w-0 lg:order-none lg:col-span-8 lg:row-span-2">
          {role === "auditor" ? (
            <section className={`${cardCls} h-full`} aria-labelledby="paid-title">
              <CardHead id="paid-title" title="Paid out, last 6 months" />
              <div className="mt-5">
                <TrendBlock summary={summary} role={role} />
              </div>
            </section>
          ) : (
            <BalanceCard role={role} balances={balances} needsSetup={needsSetup} summary={summary} expectsSummary={expectsSummary} />
          )}
        </div>
        <div className={`order-1 min-w-0 lg:order-none lg:col-span-4 ${expectsSummary ? "" : "lg:row-span-2"}`}>
          <NeedsYou needs={needs} loading={expectsSummary && !summary && role !== "auditor"} setupFirst={setupOpen && !paidOnce} />
        </div>
        {expectsSummary ? (
          <div className="order-4 min-w-0 lg:order-none lg:col-span-4 lg:self-start">
            <ComingUp workspace={workspace} summary={summary} canSchedule={role === "owner" || role === "manager"} />
          </div>
        ) : null}
        {expectsSummary && !(summary && kpisAllZero(summary)) ? (
          <div className="order-3 min-w-0 lg:order-none lg:col-span-12">
            <Kpis summary={summary} />
          </div>
        ) : null}
        {expectsSummary ? (
          <div className="order-5 min-w-0 lg:order-none lg:col-span-12">
            <section className={cardCls} aria-labelledby="cat-title">
              <CardHead id="cat-title" title="Spend by category" meta={summary ? monthShort(summary.month, true) : undefined} />
              <div className="mt-5">
                {summary ? (
                  <CategoryBar
                    data={summary.expensesByCategory}
                    empty={
                      <>
                        <p className="text-sm text-ink-soft">Reimbursed expenses this month, by category, show up here.</p>
                        <Link to="/expenses" className={`${buttonCls("quiet")} min-h-8 text-[13px]`}>Open Expenses</Link>
                      </>
                    }
                  />
                ) : (
                  <Skeleton className="h-2 w-full" />
                )}
              </div>
            </section>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The owner's retry for a failed background operator setup. While setup runs, the workspace is
 * re-read every few seconds (for up to three minutes; a run takes about one) so Overview moves on
 * to ready, or the new error, without a reload.
 */
function useOperatorSetup() {
  const { workspace, refresh } = useSession();
  const running = workspace?.me.role === "owner" && workspace.operatorsStatus === "pending";
  useEffect(() => {
    if (!running) return;
    const until = Date.now() + 180_000;
    const h = setInterval(() => {
      if (Date.now() > until) return clearInterval(h);
      if (document.visibilityState === "visible") void refresh().catch(() => {});
    }, 4000);
    return () => clearInterval(h);
  }, [running, refresh]);
  return useAction(async () => {
    if (!workspace) return;
    try {
      await api(`/api/workspaces/${workspace.id}/operators/retry`, { method: "POST" });
    } catch (e) {
      // Already running or already set up (another tab, or a second click): show where it is now.
      if (!(e instanceof ApiError && e.status === 409)) throw e;
    }
    await refresh();
  });
}

function CardHead({ id, title, meta, info, icon, action }: { id: string; title: string; meta?: ReactNode; info?: ReactNode; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-3">
      <h2 id={id} className="flex items-center gap-1.5 text-sm font-medium text-ink">
        {title}
        {icon}
        {info}
      </h2>
      {meta ? <span className="text-xs text-ink-faint">{meta}</span> : null}
      {action}
    </div>
  );
}

function Skeleton({ className = "" }: { className?: string }) {
  return <span className={`skeleton block ${className}`} aria-hidden />;
}

function ViewLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="-mr-2 inline-flex min-h-8 items-center gap-0.5 rounded-full px-2 text-[13px] text-ink-soft transition-colors duration-[120ms] hover:bg-veil hover:text-ink">
      {children}
      <ChevronRight className="size-3.5" aria-hidden />
    </Link>
  );
}

/** The balance, hero figure first, then six months of payroll and expenses. */
function BalanceCard({
  role,
  balances,
  needsSetup,
  summary,
  expectsSummary,
}: {
  role: string;
  balances: Balances | null;
  needsSetup: boolean;
  summary: Summary | null;
  expectsSummary: boolean;
}) {
  const owner = role === "owner";
  const ready = !!balances?.registered && !needsSetup;
  const total = ready ? balances!.spendable + balances!.receiving : null;
  // The decrypt reveal plays once per workspace per browser session, not on every visit to Overview.
  const { workspace } = useSession();
  const revealKey = `ll.revealed.${workspace?.id ?? ""}`;
  const [reveal] = useState(() => {
    try {
      return !sessionStorage.getItem(revealKey);
    } catch {
      return true;
    }
  });
  useEffect(() => {
    if (total === null || !reveal) return;
    try {
      sessionStorage.setItem(revealKey, "1");
    } catch {
      /* ignore */
    }
  }, [total, reveal, revealKey]);
  const heroCls = "block text-[32px] leading-[40px] sm:text-[40px] sm:leading-[44px]";
  return (
    <section className={`${cardCls} h-full`} aria-labelledby="balance-title">
      <CardHead
        id="balance-title"
        title={owner ? "Treasury" : "My balance"}
        icon={<LockIcon className="size-3.5 text-seal" />}
        info={<Info label="About this balance">Confidential tUSDC. Anyone can see this account exists; only you and the workspace auditor can read the amount.</Info>}
        action={<ViewLink to={owner ? "/treasury" : "/wallet"}>{owner ? "Open treasury" : "Open my wallet"}</ViewLink>}
      />
      <div className="mt-3 min-h-11">
        {total !== null && reveal ? (
          <Scramble text={formatAmount(total)} className={heroCls} render={(t) => <FigureText text={t} suffix="tUSDC" />} />
        ) : total !== null ? (
          <span className={`${heroCls} tabular-nums`}>
            <FigureText text={formatAmount(total)} suffix="tUSDC" />
          </span>
        ) : (
          <span className="inline-flex items-center gap-2.5 text-[32px] leading-[40px] font-medium text-seal sm:text-[40px] sm:leading-[44px]">
            <LockIcon className="size-6 sm:size-7" />
            <span aria-hidden className="tracking-[0.08em]">••••</span>
            <span className="text-[0.4em] tracking-normal">tUSDC</span>
            <span className="sr-only">{needsSetup ? "Sealed: wallet not set up" : "Sealed: decrypting"}</span>
          </span>
        )}
      </div>
      <p className="mt-2 text-xs text-ink-faint">
        {needsSetup ? (
          <>
            Sealed until your private wallet is set up.{" "}
            <Link to="/setup" className="text-ink-soft underline decoration-ink-faint/50 underline-offset-[3px] hover:text-ink">
              Set up your private wallet
            </Link>
          </>
        ) : total === null ? (
          "Decrypting in this browser…"
        ) : (
          <BalanceContext balances={balances!} owner={owner} />
        )}
      </p>
      {expectsSummary ? (
        <div className="mt-6 border-t border-rule pt-5">
          <div className="mb-4 text-[13px] font-medium text-ink-soft">{owner ? "Paid out, last 6 months" : "Company payroll and expenses, last 6 months"}</div>
          <TrendBlock summary={summary} role={role} />
        </div>
      ) : null}
    </section>
  );
}

function BalanceContext({ balances, owner }: { balances: Balances; owner: boolean }) {
  const parts: ReactNode[] = [];
  if (balances.receiving > 0n) parts.push(<span key="r">Includes {formatAmount(balances.receiving)} just received.</span>);
  if (balances.publicBalance !== null && balances.publicBalance > 0n)
    parts.push(<span key="p">{formatAmount(balances.publicBalance)} public tUSDC not yet in the private balance.</span>);
  if (parts.length === 0)
    parts.push(
      <span key="z">
        {balances.spendable === 0n
          ? owner
            ? "Nothing in the private balance yet. Add funds on Treasury to pay people."
            : "Nothing received yet."
          : "Spendable, encrypted on chain and decrypted in this browser."}
      </span>,
    );
  return <span className="inline-flex flex-wrap gap-x-2">{parts}</span>;
}

function TrendBlock({ summary, role }: { summary: Summary | null; role: string }) {
  if (!summary) return <Skeleton className="h-[208px] w-full" />;
  const months = summary.trend.map((t) => t.month);
  const first = months[0];
  const last = months[months.length - 1];
  return (
    <StackedBars
      months={months}
      rangeLabel={first && last ? `${monthShort(first, true)} to ${monthShort(last, true)}` : undefined}
      series={[
        { key: "payroll", label: "Payroll", color: "seal" },
        { key: "expenses", label: "Expenses", color: "series-2" },
      ]}
      values={[summary.trend.map((t) => BigInt(t.payroll)), summary.trend.map((t) => BigInt(t.expenses))]}
      empty={
        <>
          <p className="max-w-[40ch] text-sm text-ink-soft">Your payroll and expenses appear here, month by month, after the first payment.</p>
          {role === "owner" || role === "manager" ? (
            <Link to="/payroll" className={`${buttonCls("quiet")} min-h-8 text-[13px]`}>Open Payroll</Link>
          ) : null}
        </>
      }
    />
  );
}

const DOT: Record<Tone, string> = { warn: "bg-warn", alert: "bg-alert", neutral: "bg-ink-faint" };

function NeedsYou({ needs, loading, setupFirst }: { needs: Need[]; loading: boolean; setupFirst: boolean }) {
  return (
    <section className={`${cardCls} h-full`} aria-labelledby="needs-title">
      <CardHead id="needs-title" title="Needs you" meta={needs.length > 0 ? <span className="tabular-nums">{needs.length}</span> : undefined} />
      {needs.length > 0 ? (
        <ul className="m-0 mt-3 list-none p-0">
          {needs.slice(0, 5).map((n) => {
            const body = (
              <>
                <span className={`size-1.5 shrink-0 rounded-full ${DOT[n.tone]}`} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className={`block text-sm ${n.tone === "alert" ? "text-alert" : "text-ink"}`}>{n.text}</span>
                  {n.meta ? <span className="block text-xs break-words text-ink-faint">{n.meta}</span> : null}
                  {n.error ? <span role="alert" className="mt-1 block text-xs text-alert">{n.error}</span> : null}
                </span>
                {n.action ? <span className="shrink-0">{n.action}</span> : null}
                {n.to ? <ChevronRight className="size-4 shrink-0 text-ink-faint transition-colors group-hover:text-ink" aria-hidden /> : null}
              </>
            );
            return (
              <li key={n.key} className="border-t border-rule first:border-t-0">
                {n.to ? (
                  <Link to={n.to} className="group -mx-2 flex min-h-11 items-center gap-3 rounded-lg px-2 py-2 transition-colors duration-[120ms] hover:bg-veil">
                    {body}
                  </Link>
                ) : (
                  <div className="flex min-h-11 items-center gap-3 py-2">{body}</div>
                )}
              </li>
            );
          })}
        </ul>
      ) : loading ? (
        <div className="mt-4 space-y-3">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : (
        <div className="mt-3 flex items-start gap-3 py-2">
          <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />
          <div>
            <p className="text-sm text-ink">{setupFirst ? "Nothing else needs you yet." : "Nothing needs you right now."}</p>
            <p className="mt-0.5 text-xs text-ink-faint">
              {setupFirst ? "Finish setup first. After that, claims to review and due pay runs show up here." : "Claims to review and due pay runs show up here."}
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

function deltaLine(cur: bigint, prev: bigint, prevMonth: string | undefined) {
  if (!prevMonth) return null;
  const m = monthShort(prevMonth);
  if (prev === 0n) return cur === 0n ? null : `None in ${m}`;
  const pct = Number(((cur - prev) * 1000n) / prev) / 10;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(Math.abs(pct) < 10 ? 1 : 0)}% vs ${m}`;
}

function kpisAllZero(s: Summary) {
  return [s.payrollPaid, s.expensesPaid, s.expensesPending, s.subscriptionsMonthly].every((v) => BigInt(v) === 0n) && s.expensesPendingCount === 0;
}

/** Four tiles for this month. Collapsed entirely while every one of them is zero. */
function Kpis({ summary }: { summary: Summary | null }) {
  if (!summary)
    return (
      <div className="grid grid-cols-2 gap-3 sm:gap-6 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className={`${cardCls} space-y-3`}>
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-7 w-32" />
            <Skeleton className="h-3 w-20" />
          </div>
        ))}
      </div>
    );
  if (kpisAllZero(summary)) return null;
  const vals = [summary.payrollPaid, summary.expensesPaid, summary.expensesPending, summary.subscriptionsMonthly].map((v) => BigInt(v));
  const prev = summary.trend[summary.trend.length - 2];
  const cur = summary.trend[summary.trend.length - 1];
  return (
    <section aria-label="This month" className="grid grid-cols-2 gap-3 sm:gap-6 lg:grid-cols-4">
      <Kpi
        label="Payroll paid"
        units={vals[0]!}
        context={summary.payrollPeople > 0 ? `To ${summary.payrollPeople} ${summary.payrollPeople === 1 ? "person" : "people"} this month` : "None this month"}
        delta={cur && prev ? deltaLine(BigInt(cur.payroll), BigInt(prev.payroll), prev.month) : null}
      />
      <Kpi
        label="Reimbursed"
        units={vals[1]!}
        context="This month"
        delta={cur && prev ? deltaLine(BigInt(cur.expenses), BigInt(prev.expenses), prev.month) : null}
      />
      <Kpi
        label="Awaiting review"
        dot={summary.expensesPendingCount > 0 ? "bg-warn" : undefined}
        units={vals[2]!}
        context={
          summary.expensesPendingCount > 0
            ? `${summary.expensesPendingCount} ${summary.expensesPendingCount === 1 ? "claim needs" : "claims need"} review`
            : "Nothing flagged"
        }
      />
      <Kpi
        label="Subscriptions"
        units={vals[3]!}
        per="/mo"
        context={`${summary.subscriptionsActive} active`}
      />
    </section>
  );
}

function Kpi({ label, units, context, delta, dot, per }: { label: string; units: bigint; context: string; delta?: string | null; dot?: string; per?: string }) {
  const shown = useCountUp(units);
  return (
    <div className={`${cardCls} min-w-0`}>
      <div className="flex items-center gap-2 text-[13px] font-medium text-ink-soft">
        {dot ? <span className={`size-1.5 rounded-full ${dot}`} aria-hidden /> : null}
        {label}
      </div>
      <div className="mt-2 text-[22px] leading-7 sm:text-[28px] sm:leading-8">
        <FigureText text={formatAmount(shown ?? units)} className="tracking-[-0.02em]" />
        {per ? <span className="ml-1 text-sm text-ink-faint">{per}</span> : null}
        <span className="sr-only"> ({formatAmount(units)})</span>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-xs">
        <span className="text-ink-faint">{context}</span>
        {delta ? <span className="text-ink-soft tabular-nums">{delta}</span> : null}
      </div>
    </div>
  );
}

function ComingUp({ workspace, summary, canSchedule }: { workspace: WorkspaceInfo; summary: Summary | null; canSchedule: boolean }) {
  const renewals = summary?.upcomingRenewals.slice(0, 3) ?? [];
  const payday = workspace.nextPayrollAt;
  const empty = summary && !payday && renewals.length === 0;
  return (
    <section className={`${cardCls} h-full`} aria-labelledby="coming-title">
      <CardHead id="coming-title" title="Coming up" />
      {!summary ? (
        <div className="mt-4 space-y-3">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : empty ? (
        <div className="mt-3">
          <p className="text-sm text-ink-soft">No payday or renewals scheduled.</p>
          {canSchedule ? (
            <Link to="/payroll" className={`${buttonCls("quiet")} mt-3 min-h-8 text-[13px]`}>
              Set a payday
            </Link>
          ) : null}
        </div>
      ) : (
        <ul className="m-0 mt-3 list-none p-0">
          {payday ? (
            <li className="flex min-h-12 items-center gap-3 py-2">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-lift text-ink-soft" aria-hidden>
                <CalendarClock className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm text-ink">Payday</span>
                <span className="block text-xs text-ink-faint">{workspace.payrollAuto ? "Automatic" : "Manual pay run"}</span>
              </span>
              <span className="text-sm text-ink tabular-nums">{fmtDayMonth(payday)}</span>
            </li>
          ) : null}
          {renewals.map((r) => (
            <li key={r.vendor + r.date} className="flex min-h-12 items-center gap-3 border-t border-rule py-2 first:border-t-0">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-lift text-ink-soft" aria-hidden>
                <Repeat className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-ink">{r.vendor}</span>
                <span className="block text-xs text-ink-faint">Renews {fmtDayMonth(r.date)}</span>
              </span>
              <Amount units={r.amount} className="text-sm text-ink" />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
