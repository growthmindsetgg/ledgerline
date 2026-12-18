import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Check } from "lucide-react";
import type { Balances } from "@ledgerline/core";
import { buttonCls } from "./ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";

interface Task {
  key: string;
  title: string;
  /** undefined while the signal is still loading. */
  done: boolean | undefined;
  to?: string;
  cta?: string;
}

interface RunLite { items: { status: string }[] }
interface MemberLite { user_id: string; role: string; status: string; onchain_status: string }
interface EmployeeLite { user_id: string; active: number }

export interface SetupState {
  tasks: Task[];
  doneCount: number;
  /** The next step to take, once its state is known. */
  next: Task | undefined;
  /** True once some step is known to be undone: setup is incomplete and the progress shows. */
  incomplete: boolean;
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
export function useSetupTasks(props: { balances?: Balances | null } = {}): SetupState | null {
  const { workspace, wallet } = useSession();
  const provided = "balances" in props;
  const owner = workspace?.me.role === "owner";
  const [ownBalances, setOwnBalances] = useState<Balances | null>(null);
  const [allowanceLive, setAllowanceLive] = useState<boolean | undefined>(undefined);
  // Someone other than the owner and the auditor has joined: an auditor alone is not a team to pay.
  const [teamJoined, setTeamJoined] = useState<boolean | undefined>(undefined);
  // Someone can be paid: on payroll, active, wallet registered (what a pay run needs).
  const [payable, setPayable] = useState<boolean | undefined>(undefined);
  const [paidRun, setPaidRun] = useState<boolean | undefined>(undefined);

  const wsId = owner ? workspace?.id : undefined;
  const registered = workspace?.me.onchain_status === "registered";
  const expenseOperator = owner ? workspace?.expenseOperator : undefined;

  useEffect(() => {
    if (provided || !owner || !wallet || !registered) return;
    let live = true;
    wallet.balances().then((b) => live && setOwnBalances(b), () => {});
    return () => {
      live = false;
    };
  }, [provided, owner, wallet, registered]);

  useEffect(() => {
    if (!wallet || !expenseOperator) return;
    if (!registered) {
      setAllowanceLive(false);
      return;
    }
    let live = true;
    setAllowanceLive(undefined);
    wallet
      .delegation(expenseOperator)
      .then((a) => live && setAllowanceLive(!!a && a.status !== "expired"))
      .catch(() => live && setAllowanceLive(false));
    return () => {
      live = false;
    };
  }, [wallet, expenseOperator, registered]);

  useEffect(() => {
    if (!wsId) return;
    let live = true;
    Promise.all([api<MemberLite[]>(`/api/workspaces/${wsId}/members`), api<EmployeeLite[]>(`/api/workspaces/${wsId}/employees`)]).then(
      ([members, employees]) => {
        if (!live) return;
        setTeamJoined(members.some((m) => m.role !== "owner" && m.role !== "auditor"));
        setPayable(
          employees.some((e) => e.active && members.some((m) => m.user_id === e.user_id && m.status === "active" && m.onchain_status === "registered")),
        );
      },
      () => {
        if (!live) return;
        setTeamJoined(false);
        setPayable(false);
      },
    );
    api<RunLite[]>(`/api/workspaces/${wsId}/payroll/runs`).then(
      (runs) => live && setPaidRun(runs.some((r) => r.items.some((i) => i.status === "paid"))),
      () => live && setPaidRun(false),
    );
    return () => {
      live = false;
    };
  }, [wsId]);

  if (!workspace || !owner) return null;

  const balances = provided ? props.balances : ownBalances;
  const confidential = balances ? balances.spendable + balances.receiving : undefined;
  // An allowance is escrowed out of the balance, so granting one also proves the treasury was funded.
  let funded: boolean | undefined;
  if (!registered) funded = false;
  else if (allowanceLive === true) funded = true;
  else if (confidential !== undefined) funded = confidential > 0n;

  const tasks: Task[] = [
    { key: "company", title: "Create the company", done: true },
    { key: "wallet", title: "Set up your private wallet", done: registered, to: "/setup", cta: "Set up wallet" },
    { key: "fund", title: "Fund the treasury", done: funded, to: "/treasury", cta: "Fund treasury" },
    { key: "allowance", title: "Give the expense operator an allowance", done: allowanceLive, to: "/treasury", cta: "Grant allowance" },
    { key: "team", title: "Invite your team and your auditor", done: teamJoined, to: "/people", cta: "Invite people" },
    { key: "pay", title: "Set pay for your team", done: payable === true || paidRun === true ? true : payable, to: "/people", cta: "Set pay on People" },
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
  };
}

const SHORT: Record<string, string> = {
  company: "Company created",
  wallet: "Private wallet",
  fund: "Fund treasury",
  allowance: "Expense allowance",
  team: "Invite team",
  pay: "Set pay",
  payroll: "First payroll",
};

/**
 * The setup progress, the hero of a new company's Overview: one segment per step
 * (done in ink, the next step in yellow, upcoming faint), "N of 7 done", and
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
            <span className="font-medium text-ink tabular-nums">{doneCount} of {tasks.length} done.</span>{" "}
            {next ? <>Next: {next.title.charAt(0).toLowerCase() + next.title.slice(1)}.</> : "Checking your progress…"}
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
        className="mt-6 grid grid-cols-7 gap-2"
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
      <ol className="m-0 mt-3 hidden list-none grid-cols-7 gap-2 p-0 md:grid">
        {tasks.map((t) => {
          const isNext = t.key === next?.key;
          const state = t.done === true ? "Done" : isNext ? "Next" : t.done === undefined ? "Checking" : "To do";
          const label = SHORT[t.key] ?? t.title;
          return (
            <li key={t.key} className="min-w-0">
              {t.done === false && t.to ? (
                <Link to={t.to} className="block truncate text-[13px] font-medium text-ink hover:underline" title={t.title}>
                  {label}
                </Link>
              ) : (
                <span className={`block truncate text-[13px] font-medium ${t.done ? "text-ink-soft" : "text-ink"}`} title={t.title}>
                  {label}
                </span>
              )}
              <span className={`mt-0.5 flex items-center gap-1 text-xs ${isNext ? "text-ink" : "text-ink-faint"}`}>
                {t.done === true ? <Check className="size-3" aria-hidden /> : null}
                {state}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** The checklist on its own (kept for any page that shows it without the Overview). */
export function SetupChecklist(props: { balances?: Balances | null }) {
  const setup = useSetupTasks(props);
  if (!setup?.incomplete) return null;
  return <SetupProgress setup={setup} />;
}
