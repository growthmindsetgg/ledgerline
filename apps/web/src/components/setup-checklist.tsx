import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { Balances } from "@ledgerline/core";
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

/**
 * Owner's getting-started checklist on Home. Every done-state comes from data
 * the app already has: the membership, decrypted balances, the expense
 * operator's on-chain allowance, members, and pay runs.
 *
 * Pass `balances` when the page already decrypts them (Home does), so the
 * wallet is not synced twice; without the prop the checklist reads them itself.
 */
export function SetupChecklist(props: { balances?: Balances | null }) {
  const { workspace, wallet } = useSession();
  const provided = "balances" in props;
  const [ownBalances, setOwnBalances] = useState<Balances | null>(null);
  const [allowanceLive, setAllowanceLive] = useState<boolean | undefined>(undefined);
  const [members, setMembers] = useState<number | undefined>(undefined);
  const [paidRun, setPaidRun] = useState<boolean | undefined>(undefined);
  const [open, setOpen] = useState(false);

  const wsId = workspace?.id;
  const registered = workspace?.me.onchain_status === "registered";
  const expenseOperator = workspace?.expenseOperator;

  useEffect(() => {
    if (provided || !wallet || !registered) return;
    let live = true;
    wallet.balances().then((b) => live && setOwnBalances(b), () => {});
    return () => {
      live = false;
    };
  }, [provided, wallet, registered]);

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
    api<unknown[]>(`/api/workspaces/${wsId}/members`).then(
      (m) => live && setMembers(m.length),
      () => live && setMembers(0),
    );
    api<RunLite[]>(`/api/workspaces/${wsId}/payroll/runs`).then(
      (runs) => live && setPaidRun(runs.some((r) => r.items.some((i) => i.status === "paid"))),
      () => live && setPaidRun(false),
    );
    return () => {
      live = false;
    };
  }, [wsId]);

  if (!workspace || workspace.me.role !== "owner") return null;

  const balances = provided ? props.balances : ownBalances;
  const confidential = balances ? balances.spendable + balances.receiving : undefined;
  // An allowance is escrowed out of the balance, so granting one also proves the treasury was funded.
  let funded: boolean | undefined;
  if (!registered) funded = false;
  else if (allowanceLive === true) funded = true;
  else if (confidential !== undefined) funded = confidential > 0n;

  const tasks: Task[] = [
    {
      key: "company",
      title: "Create the company",
      done: true,
    },
    {
      key: "wallet",
      title: "Set up your private wallet",
      done: registered,
      to: "/setup",
      cta: "Set up wallet",
    },
    {
      key: "fund",
      title: "Fund the treasury",
      done: funded,
      to: "/treasury",
      cta: "Fund treasury",
    },
    {
      key: "allowance",
      title: "Give the expense operator an allowance",
      done: allowanceLive,
      to: "/treasury",
      cta: "Grant allowance",
    },
    {
      key: "team",
      title: "Invite your team and your auditor",
      done: members === undefined ? undefined : members > 1,
      to: "/people",
      cta: "Invite people",
    },
    {
      key: "payroll",
      title: "Run your first payroll",
      done: paidRun,
      to: "/payroll",
      cta: "Run payroll",
    },
  ];

  const doneCount = tasks.filter((t) => t.done === true).length;
  // The next step to take: the first one not done, once its state is known.
  const firstOpen = tasks.find((t) => t.done !== true);
  // Shown only once some step is known to be undone, so a set-up owner never sees it flash; nothing once all are done.
  if (!tasks.some((t) => t.done === false)) return null;
  const next = firstOpen?.done === false ? firstOpen : undefined;

  return (
    <section aria-labelledby="setup-title" className="surface mb-8 rounded-xl px-5 py-5 sm:px-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="setup-title" className="text-base font-semibold text-ink">Set up {workspace.name}</h2>
        <span className="text-sm text-ink-soft tabular-nums">{doneCount} of {tasks.length} done</span>
      </div>
      <div
        role="progressbar"
        aria-label="Setup progress"
        aria-valuemin={0}
        aria-valuemax={tasks.length}
        aria-valuenow={doneCount}
        aria-valuetext={`${doneCount} of ${tasks.length} done`}
        className="mt-3 h-1 overflow-hidden rounded-full bg-lift"
      >
        <span className="block h-full rounded-full bg-seal transition-[width] duration-500" style={{ width: `${(doneCount / tasks.length) * 100}%` }} />
      </div>
      <div className="mt-4 flex min-h-10 flex-wrap items-center justify-between gap-3">
        <p className="text-[0.95rem] text-ink">
          <span className="text-ink-soft">Next: </span>
          {next ? next.title : "Checking…"}
        </p>
        {next?.to ? (
          <Link
            to={next.to}
            className="inline-flex min-h-10 items-center justify-center rounded-lg bg-intaglio px-3.5 text-sm font-medium whitespace-nowrap text-white shadow-[0_1px_2px_rgb(20_22_26/0.2)] transition-colors hover:bg-intaglio-deep"
          >
            {next.cta}
          </Link>
        ) : null}
      </div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls="setup-steps"
        onClick={() => setOpen((o) => !o)}
        className="mt-2 -ml-1 inline-flex min-h-9 items-center rounded-lg px-1 text-sm text-ink-soft hover:text-ink"
      >
        {open ? "Hide steps" : "Show all steps"}
      </button>
      {open && (
        <ol id="setup-steps" className="m-0 mt-2 list-none p-0">
          {tasks.map((t) => {
            const isNext = t.key === next?.key;
            return (
              <li key={t.key} className="grid grid-cols-[1.5rem_1fr] items-center gap-x-3 gap-y-2 border-t border-rule py-2.5 sm:grid-cols-[1.5rem_1fr_auto]">
                <span
                  aria-hidden
                  className={`mt-0.5 grid size-5 place-items-center rounded-full text-[11px] ${
                    t.done === true
                      ? "bg-ok text-white"
                      : isNext
                        ? "border-[1.5px] border-seal"
                        : t.done === undefined
                          ? "border-[1.5px] border-dashed border-edge"
                          : "border-[1.5px] border-edge"
                  }`}
                >
                  {t.done === true ? "\u2713" : null}
                </span>
                <div className="min-w-0">
                  <h3 className={`text-sm font-medium ${t.done ? "text-ink-faint line-through decoration-ink-faint/50" : "text-ink"}`}>
                    {t.title}
                    <span className="sr-only">{t.done === true ? ", done" : t.done === undefined ? ", checking" : ", to do"}</span>
                  </h3>
                </div>
                {t.done === false && t.to && !isNext ? (
                  <div className="col-start-2 sm:col-start-3 sm:row-start-1">
                    <Link to={t.to} className="inline-flex min-h-9 items-center rounded-lg border border-[#d5d8dd] bg-sheet px-3 text-sm whitespace-nowrap text-ink hover:bg-lift">
                      {t.cta}
                    </Link>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
