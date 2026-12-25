import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CalendarClock, ChevronRight, CircleCheck, Repeat } from "lucide-react";
import { formatAmount, type Balances } from "@ledgerline/core";
import { StackedBars } from "../components/charts";
import { useGuided } from "../components/guide-mode";
import { SetupProgress, usePayRuns, useSetupTasks } from "../components/setup-checklist";
import { Amount, Button, FigureText, Info, LoadError, LockIcon, PageHeader, Scramble, buttonCls, fmtDayMonth, useAction } from "../components/ui";
import { ApiError, api } from "../lib/api";
import { balanceHelp } from "../lib/money";
import { comingUp, runsToPay, waitingNeeds } from "../lib/overview";
import { useSession, type WorkspaceInfo } from "../lib/session";
import { useBalances } from "./money";
import { useSummaryLoad, type Summary } from "./reports";

type Tone = "warn" | "alert" | "neutral";
interface Need { key: string; text: string; meta?: string; to?: string; tone: Tone; action?: ReactNode; error?: string | null }

const cardCls = "surface rounded-[14px] p-5 min-[1600px]:p-6";

export function Home() {
  const { workspace, user } = useSession();
  const report = useSummaryLoad();
  const summary = report.data ?? null;
  const { balances, error: balanceError, reload: reloadBalance } = useBalances();
  const runs = usePayRuns();
  const setup = useSetupTasks({ balances, runs });
  // During the guided demo the guide is the one progress tracker, so the setup bar stays hidden.
  const guided = useGuided();
  const operators = useOperatorSetup();
  if (!workspace || !user) return null;
  const role = workspace.me.role;
  const needsSetup = role !== "auditor" && workspace.me.onchain_status !== "registered";
  // Employees never get the company summary; for everyone else null means it is loading or didn't load.
  const expectsSummary = role !== "employee";
  const summaryFailed = !summary && !!report.error;
  const runsFailed = !runs.data && !!runs.error;
  const setupOpen = role === "owner" && !!setup?.incomplete;
  const setupHero = setupOpen && !guided;
  const setupFailed = setupHero && !!setup?.error && setup.tasks.some((t) => t.done === undefined);

  const needs: Need[] = [];
  if (role === "owner" && workspace.operatorsStatus !== "ready") {
    const failed = workspace.operatorsStatus.startsWith("failed");
    needs.push(
      failed
        ? {
            key: "operators",
            tone: "alert",
            text: "Automatic payments couldn't be set up",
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
            text: workspace.operatorsStatus === "pending" ? "Setting up automatic payments" : `Automatic payments: ${workspace.operatorsStatus}`,
            meta: workspace.operatorsStatus === "pending" ? "About a minute" : undefined,
          },
    );
  }
  // An automatic payday with nothing set aside pays nobody. With sealed pay the owner approves each run instead.
  const paydayUnfunded = role === "owner" && workspace.payrollAuto && setup?.paydayFunded === false;
  if (paydayUnfunded && !workspace.sealed?.payroll && workspace.operatorsStatus === "ready")
    needs.push({ key: "payday-money", tone: "warn", text: "Set money aside for payday", meta: "Automatic pay has nothing to pay from.", to: "/treasury" });
  // Offered once setup is done: claims work without it, but someone has to pay each one.
  if (role === "owner" && setup && !setup.incomplete && setup.autoPay === false && workspace.operatorsStatus === "ready")
    needs.push({ key: "autopay", tone: "neutral", text: "Turn on automatic expense payments", to: "/treasury" });
  if (needsSetup && role !== "owner") needs.push({ key: "setup", tone: "warn", text: "Set up your private wallet", to: "/setup" });
  if (role === "owner" || role === "manager")
    needs.push(...waitingNeeds(summary?.waiting, runsToPay(runs.data ?? [], role === "owner", workspace.operatorsStatus === "ready"), role === "owner").map((n) => ({ ...n, tone: "warn" as const })));
  if ((role === "owner" || role === "manager") && workspace.nextPayrollAt && !workspace.payrollAuto) {
    const days = (new Date(workspace.nextPayrollAt).getTime() - Date.now()) / 86_400_000;
    if (days <= 7) needs.push({ key: "payday", tone: "neutral", text: `Pay run due ${fmtDayMonth(workspace.nextPayrollAt)}`, to: "/payroll" });
  }
  if (role === "employee" && !needsSetup) needs.push({ key: "claim", tone: "neutral", text: "Claim an expense", to: "/expenses" });
  if (role === "auditor") needs.push({ key: "audit", tone: "neutral", text: "Check payments against your records", to: "/audit" });

  // While setup is open (or still being checked) the setup bar's button is the one action on the page.
  // A company that has paid payroll once is up and running: revoking or letting an allowance expire
  // later reopens that checklist step but doesn't take the page's actions away.
  const paidOnce = !!setup && setup.tasks.some((t) => t.key === "payroll" && t.done === true);
  // A step that couldn't be checked doesn't take them away either, as long as none is known to be open.
  const setupDone = !!setup && (paidOnce || (!setup.incomplete && (!!setup.error || setup.tasks.every((t) => t.done === true))));
  const showActions = role === "owner" && !needsSetup && setupDone;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        actions={showActions ? <Link to="/treasury" className={buttonCls("quiet")}>Add funds</Link> : undefined}
        primary={showActions ? <Link to="/payroll" className={buttonCls("primary")}>Prepare pay run</Link> : undefined}
      />

      {/* One message for all of them, with one button: they usually fail together. The cards below say which part is missing. */}
      {summaryFailed || runsFailed || setupFailed ? (
        <LoadError
          what="everything on this page"
          error={(summaryFailed ? report.error : runsFailed ? runs.error : setup?.error) ?? ""}
          onRetry={() => {
            if (summaryFailed) void report.reload();
            // The owner's setup steps read the pay runs too, so their retry covers both.
            if (setup) setup.retry();
            else if (runsFailed) void runs.reload();
          }}
        />
      ) : null}

      {setupHero && setup ? <SetupProgress setup={setup} /> : null}

      {/* One grid. Wide: balance (8) beside Needs you and Coming up (4). Narrow: Needs you, balance, Coming up.
          Totals by month and category are on Reports. */}
      <div className="grid grid-cols-1 gap-3 sm:gap-6 lg:grid-cols-12 lg:grid-rows-[auto_1fr]">
        <div className="order-2 min-w-0 lg:order-none lg:col-span-8 lg:row-span-2">
          {role === "auditor" ? (
            <section className={`${cardCls} h-full`} aria-labelledby="paid-title">
              <CardHead id="paid-title" title="Paid out, last 6 months" />
              <div className="mt-5">
                <TrendBlock summary={summary} failed={summaryFailed} />
              </div>
            </section>
          ) : (
            <BalanceCard
              role={role}
              balances={balances}
              error={balanceError}
              onRetry={() => void reloadBalance()}
              needsSetup={needsSetup}
              summary={summary}
              summaryFailed={summaryFailed}
              expectsSummary={expectsSummary}
            />
          )}
        </div>
        <div className={`order-1 min-w-0 lg:order-none lg:col-span-4 ${expectsSummary ? "" : "lg:row-span-2"}`}>
          <NeedsYou
            needs={needs}
            loading={(role === "owner" || role === "manager") && ((!summary && !summaryFailed) || (!runs.data && !runsFailed))}
            failed={(role === "owner" || role === "manager") && (summaryFailed || runsFailed)}
            setupFirst={setupOpen && !paidOnce}
          />
        </div>
        {expectsSummary ? (
          <div className="order-3 min-w-0 lg:order-none lg:col-span-4 lg:self-start">
            <ComingUp workspace={workspace} summary={summary} failed={summaryFailed} unfunded={paydayUnfunded} canSchedule={role === "owner"} />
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
      <div className="flex items-center gap-1">
        <h2 id={id} className="flex items-center gap-1.5 text-sm font-medium text-ink">
          {title}
          {icon}
        </h2>
        {info}
      </div>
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
  error,
  onRetry,
  needsSetup,
  summary,
  summaryFailed,
  expectsSummary,
}: {
  role: string;
  balances: Balances | null;
  error: string | null;
  onRetry: () => void;
  needsSetup: boolean;
  summary: Summary | null;
  summaryFailed: boolean;
  expectsSummary: boolean;
}) {
  const owner = role === "owner";
  // The network can say there is no private wallet even when the company's records say there is one.
  const noWallet = needsSetup || (!!balances && !balances.registered);
  const ready = !!balances && !noWallet;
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
        info={<Info label="About this balance">{balanceHelp(owner)}</Info>}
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
            <span className="sr-only">{noWallet ? "Sealed: wallet not set up" : error ? "Sealed: couldn't be read" : "Sealed: decrypting"}</span>
          </span>
        )}
      </div>
      {total === null && !noWallet && error ? (
        <div className="mt-2"><LoadError what="your balance" error={error} onRetry={onRetry} /></div>
      ) : null}
      <p className="mt-2 text-xs text-ink-faint empty:hidden">
        {noWallet ? (
          <>
            <Link to="/setup" className="text-ink-soft underline decoration-ink-faint/50 underline-offset-[3px] hover:text-ink">
              Set up your private wallet
            </Link>{" "}
            to see it.
          </>
        ) : total === null ? (
          error ? null : "Reading your balance…"
        ) : (
          <BalanceContext balances={balances!} owner={owner} />
        )}
      </p>
      {expectsSummary ? (
        <div className="mt-6 border-t border-rule pt-5">
          <div className="mb-4 text-[13px] font-medium text-ink-soft">{owner ? "Paid out, last 6 months" : "Company payroll and expenses, last 6 months"}</div>
          <TrendBlock summary={summary} failed={summaryFailed} />
        </div>
      ) : null}
    </section>
  );
}

function BalanceContext({ balances, owner }: { balances: Balances; owner: boolean }) {
  const parts: ReactNode[] = [];
  if (balances.publicBalance !== null && balances.publicBalance > 0n)
    parts.push(<span key="p">{formatAmount(balances.publicBalance)} more is still public. {owner ? "Move it in on Treasury." : ""}</span>);
  if (parts.length === 0 && balances.spendable + balances.receiving === 0n) parts.push(<span key="z">{owner ? "Add funds on Treasury to pay people." : "Nothing received yet."}</span>);
  if (parts.length === 0) return null;
  return <span className="inline-flex flex-wrap gap-x-2">{parts}</span>;
}

function TrendBlock({ summary, failed }: { summary: Summary | null; failed: boolean }) {
  if (failed) return <p className="text-sm text-ink-soft">These figures didn't load.</p>;
  if (!summary) return <Skeleton className="h-[208px] w-full" />;
  const months = summary.trend.map((t) => t.month);
  return (
    <StackedBars
      months={months}
      series={[
        { key: "payroll", label: "Payroll", color: "seal" },
        { key: "expenses", label: "Expenses", color: "series-2" },
      ]}
      values={[summary.trend.map((t) => BigInt(t.payroll)), summary.trend.map((t) => BigInt(t.expenses))]}
      empty={<p className="max-w-[40ch] text-sm text-ink-soft">Your first payment will show up here.</p>}
    />
  );
}

const DOT: Record<Tone, string> = { warn: "bg-warn", alert: "bg-alert", neutral: "bg-ink-faint" };

function NeedsYou({ needs, loading, failed, setupFirst }: { needs: Need[]; loading: boolean; failed: boolean; setupFirst: boolean }) {
  return (
    <section className={`${cardCls} h-full`} aria-labelledby="needs-title">
      <CardHead id="needs-title" title="Needs you" meta={needs.length > 0 ? <span className="tabular-nums">{needs.length}</span> : undefined} />
      {needs.length > 0 ? (
        <ul className="m-0 mt-3 list-none p-0">
          {needs.map((n) => {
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
      ) : failed ? null : (
        <div className="mt-3 flex items-start gap-3 py-2">
          <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />
          <p className="text-sm text-ink">{setupFirst ? "Nothing besides setup." : "Nothing right now."}</p>
        </div>
      )}
      {failed ? <p className="mt-3 text-sm text-ink-soft">Some of this list didn't load, so more may be waiting.</p> : null}
    </section>
  );
}

/** `unfunded`: the owner's automatic payday has no money set aside, so nobody is paid by itself. */
function ComingUp({ workspace, summary, failed, unfunded, canSchedule }: { workspace: WorkspaceInfo; summary: Summary | null; failed: boolean; unfunded: boolean; canSchedule: boolean }) {
  const items = comingUp(workspace.nextPayrollAt, summary?.upcomingRenewals ?? []);
  const how = !workspace.payrollAuto ? "Manual pay run" : !unfunded ? "Automatic" : workspace.sealed?.payroll ? "You approve, then it's paid" : "Automatic, but no money is set aside";
  return (
    <section className={`${cardCls} h-full`} aria-labelledby="coming-title">
      <CardHead id="coming-title" title="Coming up" />
      {!summary && !failed ? (
        <div className="mt-4 space-y-3">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : items.length === 0 ? (
        failed ? null : <div className="mt-3">
          <p className="text-sm text-ink-soft">No payday or renewals scheduled.</p>
          {canSchedule ? (
            <Link to="/payroll" className={`${buttonCls("quiet")} mt-3 min-h-8 text-[13px]`}>
              Set a payday
            </Link>
          ) : null}
        </div>
      ) : (
        <ul className="m-0 mt-3 list-none p-0">
          {items.map((i) => (
            <li key={i.kind === "payday" ? "payday" : i.vendor + i.date} className="flex min-h-12 items-center gap-3 border-t border-rule py-2 first:border-t-0">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-lift text-ink-soft" aria-hidden>
                {i.kind === "payday" ? <CalendarClock className="size-4" /> : <Repeat className="size-4" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-ink">{i.kind === "payday" ? "Payday" : i.vendor}</span>
                <span className="block text-xs text-ink-faint">{i.kind === "payday" ? how : `Renews ${fmtDayMonth(i.date)}`}</span>
              </span>
              {i.kind === "payday" ? <span className="text-sm text-ink tabular-nums">{fmtDayMonth(i.date)}</span> : <Amount units={i.amount} className="text-sm text-ink" />}
            </li>
          ))}
        </ul>
      )}
      {failed ? <p className="mt-3 text-sm text-ink-soft">Upcoming renewals didn't load.</p> : null}
    </section>
  );
}
