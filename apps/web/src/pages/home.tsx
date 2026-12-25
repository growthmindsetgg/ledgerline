import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CalendarClock, ChevronRight, CircleCheck, Repeat } from "lucide-react";
import { formatAmount, type Balances } from "@ledgerline/core";
import { StackedBars } from "../components/charts";
import { useGuided } from "../components/guide-mode";
import { SetupProgress, usePayRuns, useSetupTasks } from "../components/setup-checklist";
import {
  Amount,
  BalanceFigure,
  Button,
  Card,
  CardLink,
  LoadError,
  LockIcon,
  PageHeader,
  PanelTitle,
  Skeleton,
  TxLink,
  buttonCls,
  fmtDayMonth,
  fmtPayday,
  pageGrid,
  useAction,
  useLoad,
  useRise,
} from "../components/ui";
import { TourPrompt } from "../components/welcome-tour";
import { ApiError, api } from "../lib/api";
import type { LogCheck, LogEntry } from "../lib/audit-stamp";
import { balanceHelp } from "../lib/money";
import { comingUp, runsToPay, waitingNeeds } from "../lib/overview";
import { useSession, type WorkspaceInfo } from "../lib/session";
import { useBalances } from "./money";
import { useSummaryLoad, type Summary } from "./reports";

type Tone = "warn" | "alert" | "neutral";
interface Need { key: string; text: string; meta?: string; to?: string; tone: Tone; action?: ReactNode; error?: string | null }

/**
 * The order of Needs you: what is broken, then people waiting for a wallet, claims, payday, and the rest. The list is
 * never cut: an owner can have six of these at once, and a manager five.
 */
const ORDER = ["operators-failed", "setup", "wallets", "claims", "claims-pay", "payday-money", "runs", "payday", "operators", "autopay"];
const byOrder = (a: Need, b: Need) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key);

/** The company with its private balance beside what waits for the reader. An auditor has no balance: their plate is the tamper check. */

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
  // No summary means it is loading or didn't load. (Employees never get one; they have an Overview of their own.)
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
            key: "operators-failed",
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
    if (days <= 7) needs.push({ key: "payday", tone: "neutral", text: `Pay run due ${fmtPayday(workspace.nextPayrollAt, workspace.paydayZone)}`, to: "/payroll?prepare=1" });
  }
  needs.sort(byOrder);

  // While setup is open the yellow button is its next step; while it is still being checked there is none.
  // A company that has paid payroll once is up and running: revoking or letting an allowance expire
  // later reopens that checklist step but doesn't take the page's actions away.
  const paidOnce = !!setup && setup.tasks.some((t) => t.key === "payroll" && t.done === true);
  // A step that couldn't be checked doesn't take them away either, as long as none is known to be open.
  const setupDone = !!setup && (paidOnce || (!setup.incomplete && (!!setup.error || setup.tasks.every((t) => t.done === true))));
  const showActions = role === "owner" && !needsSetup && setupDone;
  const next = setupHero ? setup?.next : undefined;
  const primary = showActions
    ? { to: "/payroll?prepare=1", label: "Prepare pay run" }
    : next?.to && next.cta
      ? { to: next.to, label: next.cta }
      : role === "auditor"
        ? { to: "/audit", label: "Check payments" }
        : role === "manager" && summary?.waiting?.claimsToReview
          ? { to: "/expenses", label: "Review claims" }
          : null;
  const trend = <TrendBlock summary={summary} failed={summaryFailed} />;
  const waits = role === "owner" || role === "manager";
  // With one line or none in it, the auditor's Coming up goes beside the short tamper card, not the tall chart.
  const littleAhead = !!summary && comingUp(workspace.nextPayrollAt, summary.upcomingRenewals).length < 2;

  return (
    <div>
      <PageHeader
        title="Overview"
        actions={showActions ? <Link to="/treasury?add=1" className={buttonCls("quiet")}>Add funds</Link> : undefined}
        primary={primary ? <Link to={primary.to} className={buttonCls("primary")}>{primary.label}</Link> : undefined}
      />
      <TourPrompt />

      {/* One message for all of them, with one button: they usually fail together. The cards below say which part is missing. */}
      {summaryFailed || runsFailed || setupFailed ? (
        <div className="mb-4 sm:mb-6">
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
        </div>
      ) : null}

      {setupHero && setup ? <div className="mb-4 sm:mb-6"><SetupProgress setup={setup} /></div> : null}

      {/* Wide: the main column (8) and the side column (4), ending on one line. Tablet: the plate, then the two lists side
          by side, then the chart. Phone: Needs you, balance, Coming up, chart. Totals by month are on Reports. */}
      {role === "auditor" ? (
        <div className={pageGrid}>
          <TamperCard workspace={workspace} className={littleAhead ? "xl:col-span-8" : "xl:col-span-12"} />
          <ComingUp workspace={workspace} summary={summary} failed={summaryFailed} unfunded={false} canSchedule={false} className={`xl:col-span-4 ${littleAhead ? "" : "xl:order-last"}`} />
          <TrendCard title="Paid out, last 6 months" className={littleAhead ? "xl:col-span-12" : "xl:col-span-8"}>{trend}</TrendCard>
        </div>
      ) : (
        <div className={`${pageGrid} md:max-xl:grid-cols-2`}>
          <div className="contents min-w-0 flex-col gap-6 xl:col-span-8 xl:flex">
            <BalanceCard
              role={role}
              balances={balances}
              error={balanceError}
              onRetry={() => void reloadBalance()}
              needsSetup={needsSetup}
              className={`max-md:order-2 md:max-xl:order-1 md:max-xl:col-span-2 ${role === "owner" ? "xl:grow" : ""}`}
            >
              {role === "owner" ? trend : null}
            </BalanceCard>
            {role === "manager" ? (
              <TrendCard title="Company payroll and expenses, last 6 months" className="order-4 md:max-xl:col-span-2 xl:order-none xl:grow">{trend}</TrendCard>
            ) : null}
          </div>
          <div className="contents min-w-0 flex-col gap-6 xl:col-span-4 xl:flex">
            <NeedsYou
              needs={needs}
              loading={waits && ((!summary && !summaryFailed) || (!runs.data && !runsFailed))}
              failed={waits && (summaryFailed || runsFailed)}
              setupFirst={setupOpen && !paidOnce}
              className="max-md:order-1 md:max-xl:order-2"
            />
            <ComingUp
              workspace={workspace}
              summary={summary}
              failed={summaryFailed}
              unfunded={paydayUnfunded}
              canSchedule={role === "owner"}
              className="order-3 xl:order-none xl:grow"
            />
          </div>
        </div>
      )}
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

/** The balance: the figure and, on the owner's, six months of payroll and expenses under it. */
function BalanceCard({
  role,
  balances,
  error,
  onRetry,
  needsSetup,
  className = "",
  children,
}: {
  role: string;
  balances: Balances | null;
  error: string | null;
  onRetry: () => void;
  needsSetup: boolean;
  className?: string;
  children?: ReactNode;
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
  const rises = useRise(total);
  return (
    <Card as="section" raised shine={rises} className={className} aria-labelledby="balance-title">
      <PanelTitle
        id="balance-title"
        title={owner ? "Private balance" : "My balance"}
        icon={<LockIcon className="size-3.5 text-seal" />}
        help={balanceHelp(owner)}
        aside={<CardLink to={owner ? "/treasury" : "/wallet"}>{owner ? "Open treasury" : "Open my wallet"}</CardLink>}
      />
      <div className="mt-3 min-h-11">
        <BalanceFigure units={total} reveal={reveal} state={noWallet ? "Sealed: wallet not set up" : error ? "Sealed: couldn't be read" : "Sealed: decrypting"} />
      </div>
      {total === null && !noWallet && error ? (
        <div className="mt-2"><LoadError what="your balance" error={error} onRetry={onRetry} /></div>
      ) : null}
      <p className="mt-1.5 text-sm text-ink-soft empty:hidden">
        {noWallet ? (
          <>
            <Link to="/setup" className="text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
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
      {children ? (
        <div className="mt-6 border-t border-rule pt-5">
          <h3 className="mb-4 text-[13px] font-medium text-ink-soft">Paid out, last 6 months</h3>
          {children}
        </div>
      ) : null}
    </Card>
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

/** The chart in a card of its own, for the people whose plate isn't the treasury. */
function TrendCard({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  return (
    <Card as="section" className={className} aria-labelledby="trend-title">
      <PanelTitle id="trend-title" title={title} />
      <div className="mt-4">{children}</div>
    </Card>
  );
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

interface StampedLog { lastAnchored: { seq: number; tx: string } | null; rows: LogEntry[] }

/** What the check found, and no more than that. Audit says the same at more length. */
function checked(c: LogCheck): { dot: string; text: string; alert?: boolean } {
  const bad = (text: string) => ({ dot: "bg-alert", text: `${text}. Don't rely on this log until you know why.`, alert: true });
  switch (c.state) {
    case "matches":
      return { dot: "bg-ok", text: "Your browser compared these entries with the stamp, and they match." };
    case "stamp-differs":
      return bad(`Entry ${c.seq} doesn't match its stamp on Stellar`);
    case "stamped-missing":
      return bad(`Entry ${c.seq} was stamped on Stellar but is missing here`);
    case "changed":
      return bad(`Entry ${c.seq} was changed after it was written`);
    case "missing":
      return bad(`Entry ${c.seq} is missing from the log`);
    case "no-stamp":
      return { dot: "bg-warn", text: "Nothing outside Ledgerline confirms the entries yet." };
    case "stamp-gone":
      return { dot: "bg-warn", text: "No stamp found on Stellar, so only the log itself was checked." };
    case "unreachable":
      return { dot: "bg-warn", text: "Couldn't read the stamp on Stellar, so only the log itself was checked." };
  }
}

/** The auditor's plate: how far the log is stamped, and what this browser found when it compared the two. */
function TamperCard({ workspace, className }: { workspace: WorkspaceInfo; className?: string }) {
  const fetchLog = () => api<StampedLog>(`/api/workspaces/${workspace.id}/audit`);
  const log = useLoad(fetchLog, [workspace.id]);
  const rows = log.data?.rows;
  const newest = rows?.[0]?.seq ?? 0;
  const check = useLoad(
    async () => {
      if (!rows) return null;
      const { checkWithStellar, readStamp } = await import("../lib/audit-stamp");
      return checkWithStellar(workspace.id, rows, () => readStamp(workspace.deployments.auditAnchor, workspace.id), async () => (await fetchLog()).rows);
    },
    [workspace.id, rows],
    { live: false },
  );
  const again = useAction(check.reload);
  const stamp = log.data?.lastAnchored ?? null;
  const found = check.data ? checked(check.data) : null;
  // The stamp the browser read counts; the server's own note of it only until then.
  const upTo = check.data?.state === "matches" ? check.data.seq : check.data?.state === "stamp-gone" ? 0 : (stamp?.seq ?? 0);
  return (
    <Card as="section" raised className={className} aria-labelledby="tamper-title">
      <PanelTitle
        id="tamper-title"
        title="Tamper check"
        help="A fingerprint of the log is saved on Stellar every few minutes. Your browser reads the last one there and compares it with this log."
        aside={stamp ? <span className="text-[13px]"><TxLink hash={stamp.tx} label="View" /></span> : undefined}
      />
      {log.error && !log.data ? (
        <div className="mt-3"><LoadError what="the log" error={log.error} onRetry={() => void log.reload()} /></div>
      ) : !log.data ? (
        <div className="mt-3 space-y-3">
          <Skeleton className="h-7 w-3/4 max-w-md" />
          <Skeleton className="h-4 w-1/2 max-w-xs" />
        </div>
      ) : (
        <>
          <p className="mt-3 text-xl leading-7 font-medium tracking-[-0.015em] text-ink tabular-nums sm:text-2xl sm:leading-8">
            {upTo ? `Stamped on Stellar up to entry ${upTo} of ${Math.max(newest, upTo)}` : "Not stamped on Stellar yet"}
          </p>
          <div className="mt-2 flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2 text-sm text-ink-soft" role="status">
            {found ? (
              <span className="flex min-w-0 items-start gap-2">
                <span className={`mt-1.5 size-2 shrink-0 rounded-full ${found.dot}`} aria-hidden />
                <span className={found.alert ? "text-alert" : undefined}>{found.text}</span>
              </span>
            ) : check.error ? (
              <span>Couldn't check the log. {check.error}</span>
            ) : (
              <span>Comparing the log with Stellar…</span>
            )}
            {check.error || check.data?.state === "unreachable" ? (
              <Button variant="quiet" size="sm" className="max-sm:min-h-11" busy={again.busy} onClick={() => void again.run()}>Check again</Button>
            ) : null}
          </div>
        </>
      )}
    </Card>
  );
}

const DOT: Record<Tone, string> = { warn: "bg-warn", alert: "bg-alert", neutral: "bg-ink-faint" };

function NeedsYou({ needs, loading, failed, setupFirst, className }: { needs: Need[]; loading: boolean; failed: boolean; setupFirst: boolean; className?: string }) {
  return (
    <Card as="section" className={className} aria-labelledby="needs-title">
      <PanelTitle id="needs-title" title="Needs you" aside={needs.length > 0 ? <span className="text-[13px] text-ink-soft tabular-nums">{needs.length}</span> : undefined} />
      {needs.length > 0 ? (
        <ul className="m-0 mt-2 list-none p-0">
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
              <li key={n.key} className="border-b border-rule last:border-b-0">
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
        <div className="mt-2 flex min-h-11 items-center gap-3">
          <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />
          <p className="text-sm text-ink-soft">{setupFirst ? "Nothing besides setup." : "Nothing right now."}</p>
        </div>
      )}
      {failed ? <p className="mt-3 text-sm text-ink-soft">Some of this list didn't load, so more may be waiting.</p> : null}
    </Card>
  );
}

/** `unfunded`: the owner's automatic payday has no money set aside, so nobody is paid by itself. */
function ComingUp({
  workspace,
  summary,
  failed,
  unfunded,
  canSchedule,
  className,
}: {
  workspace: WorkspaceInfo;
  summary: Summary | null;
  failed: boolean;
  unfunded: boolean;
  canSchedule: boolean;
  className?: string;
}) {
  const items = comingUp(workspace.nextPayrollAt, summary?.upcomingRenewals ?? []);
  const how = !workspace.payrollAuto ? "Manual pay run" : !unfunded ? "Automatic" : workspace.sealed?.payroll ? "You approve, then it's paid" : "Automatic, but no money is set aside";
  return (
    <Card as="section" className={`xl:flex xl:flex-col ${className ?? ""}`} aria-labelledby="coming-title">
      <PanelTitle id="coming-title" title="Coming up" />
      {!summary && !failed ? (
        <div className="mt-4 space-y-3">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : items.length === 0 ? (
        failed ? null : (
          // Beside a taller card it sits in the middle, like the empty chart's line.
          <div className="mt-2 flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 xl:grow xl:flex-col xl:justify-center xl:gap-y-3">
            <p className="text-sm text-ink-soft">No payday or renewals scheduled.</p>
            {canSchedule ? <Link to="/payroll?payday=1" className={`${buttonCls("quiet", "sm")} max-sm:min-h-11`}>Set a payday</Link> : null}
          </div>
        )
      ) : (
        <ul className="m-0 mt-2 list-none p-0">
          {items.map((i) => (
            <li key={i.kind === "payday" ? "payday" : i.vendor + i.date} className="flex min-h-12 items-center gap-3 border-b border-rule py-2 last:border-b-0">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-lift text-ink-soft" aria-hidden>
                {i.kind === "payday" ? <CalendarClock className="size-4" /> : <Repeat className="size-4" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-ink">{i.kind === "payday" ? "Payday" : i.vendor}</span>
                <span className="block text-xs text-ink-faint">{i.kind === "payday" ? how : `Renews ${fmtDayMonth(i.date)}`}</span>
              </span>
              {i.kind === "payday" ? <span className="text-sm text-ink tabular-nums">{fmtPayday(i.date, workspace.paydayZone)}</span> : <Amount units={i.amount} className="text-sm text-ink" />}
            </li>
          ))}
        </ul>
      )}
      {failed ? <p className="mt-3 text-sm text-ink-soft">Upcoming renewals didn't load.</p> : null}
    </Card>
  );
}
