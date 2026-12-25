import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Check } from "lucide-react";
import type { Balances } from "@ledgerline/core";
import { buttonCls, useLoad } from "./ui";
import { api } from "../lib/api";
import { onLive } from "../lib/live";
import type { PayRun } from "../lib/overview";
import { can, useSession } from "../lib/session";

interface Task {
  key: string;
  title: string;
  /** undefined while the signal is still loading, or when it couldn't be read. */
  done: boolean | undefined;
  to?: string;
  cta?: string;
}

interface MemberLite { user_id: string; role: string; status: string; onchain_status: string }
interface EmployeeLite { user_id: string; active: number }

export interface SetupState {
  tasks: Task[];
  doneCount: number;
  /** The next step to take, once its state is known. */
  next: Task | undefined;
  /** True once some step is known to be undone: setup is incomplete and the progress shows. */
  incomplete: boolean;
  /** Why a step couldn't be checked, when one couldn't. Such a step is never called open. */
  error: string | null;
  retry: () => void;
  /** Whether automatic expense payments are on; undefined until that is read. Optional, so not a step. */
  autoPay: boolean | undefined;
  /** Whether money is set aside for an automatic payday; undefined until that is read, or without one. */
  paydayFunded: boolean | undefined;
}

/** The company's pay runs, for the roles that pay them. Nothing is fetched for anyone else (null). */
export function usePayRuns() {
  const { workspace } = useSession();
  const wsId = workspace && can(workspace, "owner", "manager") ? workspace.id : undefined;
  return useLoad<PayRun[] | null>(() => (wsId ? api<PayRun[]>(`/api/workspaces/${wsId}/payroll/runs`) : Promise.resolve(null)), [wsId]);
}

/** One reading of an allowance the owner granted, kept up to date. undefined until it is read; a failed read is not "none". */
function useAllowance(spender: string | undefined) {
  const { wallet } = useSession();
  const read = useLoad(async () => (wallet && spender ? ((await wallet.delegation(spender)) ?? null) : undefined), [wallet, spender], { live: false });
  const { reload } = read;
  // Waits while this wallet is making a payment, like the balance does.
  useEffect(() => onLive(() => void (wallet?.busy ? undefined : reload())), [reload, wallet]);
  return read;
}

/**
 * Owner's getting-started steps. Every done-state comes from data the app
 * already has: the membership, decrypted balances, the expense operator's
 * on-chain allowance, members, pay records and pay runs.
 *
 * Pass `balances` when the page already decrypts them (Home does), so the
 * wallet is not synced twice; without it the hook reads them itself. Nothing
 * is fetched unless the person is the owner.
 */
export function useSetupTasks(props: { balances?: Balances | null; runs: ReturnType<typeof usePayRuns> }): SetupState | null {
  const { workspace, wallet } = useSession();
  const provided = "balances" in props;
  const owner = workspace?.me.role === "owner";
  const [ownBalances, setOwnBalances] = useState<Balances | null>(null);

  const wsId = owner ? workspace?.id : undefined;
  const registered = workspace?.me.onchain_status === "registered";
  const readable = owner && registered ? workspace : undefined;
  const expenses = useAllowance(readable?.expenseOperator);
  const payday = useAllowance(readable?.payrollAuto && readable.nextPayrollAt ? readable.payrollOperator : undefined);
  const team = useLoad(
    async () => (wsId ? await Promise.all([api<MemberLite[]>(`/api/workspaces/${wsId}/members`), api<EmployeeLite[]>(`/api/workspaces/${wsId}/employees`)]) : undefined),
    [wsId],
  );
  const { runs } = props;

  useEffect(() => {
    if (provided || !owner || !wallet || !registered) return;
    let live = true;
    wallet.balances().then((b) => live && setOwnBalances(b), () => {});
    return () => {
      live = false;
    };
  }, [provided, owner, wallet, registered]);

  if (!workspace || !owner) return null;

  const balances = provided ? props.balances : ownBalances;
  const confidential = balances ? balances.spendable + balances.receiving : undefined;
  const allowanceLive = !registered ? false : expenses.data === undefined ? undefined : !!expenses.data && expenses.data.status !== "expired";
  // Once someone was paid, the money, the team and their pay were all there, whatever is left of them now.
  // So a step is open only when it looks open and it is known that nobody was paid yet.
  const paidRun = runs.data?.some((r) => r.items.some((i) => i.status === "paid"));
  const unlessPaid = (done: boolean | undefined) => (done || paidRun ? true : paidRun === false ? done : undefined);
  const [members, employees] = team.data ?? [];
  // Someone other than the owner and the auditor has joined: an auditor alone is not a team to pay.
  const teamJoined = unlessPaid(members?.some((m) => m.role !== "owner" && m.role !== "auditor"));
  // Someone can be paid: on payroll, active, wallet registered (what a pay run needs).
  const payable = unlessPaid(employees?.some((e) => e.active && members?.some((m) => m.user_id === e.user_id && m.status === "active" && m.onchain_status === "registered")));
  // An allowance is escrowed out of the balance, so granting one also proves the treasury was funded.
  const holds = allowanceLive || (confidential !== undefined && confidential > 0n);
  const funded = !registered ? false : unlessPaid(holds ? true : confidential === undefined || allowanceLive === undefined ? undefined : false);

  const tasks: Task[] = [
    { key: "wallet", title: "Set up your private wallet", done: registered, to: "/setup", cta: "Set up wallet" },
    { key: "fund", title: "Add funds", done: funded, to: "/treasury", cta: "Add funds" },
    { key: "team", title: "Invite your team", done: teamJoined, to: "/people", cta: "Invite people" },
    { key: "pay", title: "Set pay for your team", done: payable, to: "/people", cta: "Set pay" },
    { key: "payroll", title: "Run your first payroll", done: paidRun, to: "/payroll", cta: "Prepare pay run" },
  ];

  const doneCount = tasks.filter((t) => t.done === true).length;
  const firstOpen = tasks.find((t) => t.done !== true);
  return {
    tasks,
    doneCount,
    next: firstOpen?.done === false ? firstOpen : undefined,
    // Shown only once some step is known to be undone, so a set-up owner never sees it flash; nothing once all are done.
    incomplete: tasks.some((t) => t.done === false),
    error: [expenses, team, runs].find((q) => q.data === undefined && q.error)?.error ?? null,
    retry: () => {
      for (const q of [expenses, team, runs]) if (q.data === undefined && q.error) void q.reload();
    },
    autoPay: allowanceLive,
    paydayFunded: payday.data === undefined ? undefined : !!payday.data && payday.data.v > 0n && payday.data.status !== "expired",
  };
}

const SHORT: Record<string, string> = {
  wallet: "Private wallet",
  fund: "Add funds",
  team: "Invite team",
  pay: "Set pay",
  payroll: "First payroll",
};

/**
 * The setup progress, the hero of a new company's Overview: one segment per step
 * (done in ink, the next step in yellow, upcoming faint), "N of 5 done", and
 * one button for the next step. Every open step's name links to its page.
 */
export function SetupProgress({ setup }: { setup: SetupState }) {
  const { workspace } = useSession();
  const { tasks, doneCount, next } = setup;
  if (!workspace) return null;
  return (
    <section aria-labelledby="setup-title" className="surface rounded-[14px] p-5 sm:p-6 min-[1600px]:p-7">
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
        <div className="min-w-0">
          <h2 id="setup-title" className="text-lg leading-7 font-semibold tracking-[-0.015em] text-ink sm:text-xl">
            Set up {workspace.name}
          </h2>
          <p className="mt-1 text-sm text-ink-soft">
            <span className="tabular-nums">{doneCount} of {tasks.length} done</span>
          </p>
        </div>
        {next?.to ? (
          <Link to={next.to} className={`${buttonCls("primary")} min-h-11 w-full px-5 sm:min-h-10 sm:w-auto`}>
            {next.cta}
            <ArrowRight className="size-4" aria-hidden />
          </Link>
        ) : null}
      </div>
      <div
        role="progressbar"
        aria-label="Setup progress"
        aria-valuemin={0}
        aria-valuemax={tasks.length}
        aria-valuenow={doneCount}
        aria-valuetext={`${doneCount} of ${tasks.length} done`}
        className="mt-6 grid grid-cols-5 gap-2"
      >
        {tasks.map((t) => {
          const isNext = t.key === next?.key;
          return (
            <span
              key={t.key}
              className={`h-[3px] rounded-full transition-colors duration-500 ${t.done === true ? "bg-ink" : isNext ? "bg-intaglio" : "bg-veil-2"}`}
            />
          );
        })}
      </div>
      <ol className="m-0 mt-3 hidden list-none grid-cols-5 gap-2 p-0 md:grid">
        {tasks.map((t) => {
          const isNext = t.key === next?.key;
          const state = t.done === true ? "Done" : isNext ? "Next" : t.done === undefined ? (setup.error ? "Couldn't check" : "Checking") : "To do";
          const label = SHORT[t.key] ?? t.title;
          return (
            <li key={t.key} className="min-w-0">
              {t.done === false && t.to ? (
                <Link to={t.to} className={`block truncate text-[13px] hover:underline ${isNext ? "font-medium text-ink" : "text-ink-soft"}`} title={t.title}>
                  {label}
                </Link>
              ) : (
                <span className="flex items-center gap-1 text-[13px] text-ink-faint" title={t.title}>
                  <span className="truncate">{label}</span>
                  {t.done === true ? <Check className="size-3 shrink-0" aria-hidden /> : null}
                </span>
              )}
              <span className="sr-only">{state}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** The checklist on its own (kept for any page that shows it without the Overview). */
export function SetupChecklist(props: { balances?: Balances | null }) {
  const setup = useSetupTasks({ ...props, runs: usePayRuns() });
  if (!setup?.incomplete) return null;
  return <SetupProgress setup={setup} />;
}
