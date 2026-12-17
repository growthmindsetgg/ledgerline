import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { Balances } from "@ledgerline/core";
import { api } from "../lib/api";
import { useSession } from "../lib/session";

interface Task {
  key: string;
  title: string;
  detail: string;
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
  const publicOnly = !!balances && confidential === 0n && (balances.publicBalance ?? 0n) > 0n;

  const tasks: Task[] = [
    {
      key: "company",
      title: "Create the company",
      detail: "Token and allowlist deployed through the factory; auditor key created in your browser.",
      done: true,
    },
    {
      key: "wallet",
      title: "Set up your private wallet",
      detail: "Trustline, allowlist, then registration on the company token with a proof made in this tab; the registration takes about 10 seconds.",
      done: registered,
      to: "/setup",
      cta: "Set up wallet",
    },
    {
      key: "fund",
      title: "Fund the treasury",
      detail: publicOnly
        ? "You have public tUSDC. Wrap it into the confidential balance to finish this step."
        : "Get test dollars from the faucet, then wrap them into the confidential balance. The wrapped amount is public; the balance after it is not.",
      done: funded,
      to: "/treasury",
      cta: "Fund treasury",
    },
    {
      key: "allowance",
      title: "Give the expense operator an allowance",
      detail: "Approved small claims are paid from it automatically, never beyond it. The token contract enforces the cap and the expiry.",
      done: allowanceLive,
      to: "/treasury",
      cta: "Grant allowance",
    },
    {
      key: "team",
      title: "Invite your team and your auditor",
      detail: "Create an invite link per person. The auditor's link carries their key after the #, which browsers never send to a server.",
      done: members === undefined ? undefined : members > 1,
      to: "/people",
      cta: "Invite people",
    },
    {
      key: "payroll",
      title: "Run your first payroll",
      detail: "Add someone's salary on People, then prepare a pay run and pay it from the treasury or with the payroll operator.",
      done: paidRun,
      to: "/payroll",
      cta: "Run payroll",
    },
  ];

  const known = tasks.every((t) => t.done !== undefined);
  const doneCount = tasks.filter((t) => t.done === true).length;
  // The next step to take: the first one not done, once its state is known.
  const firstOpen = tasks.find((t) => t.done !== true);
  const current = firstOpen?.done === false ? firstOpen.key : undefined;
  const complete = known && doneCount === tasks.length;

  const progress = (
    <div
      role="progressbar"
      aria-label="Setup progress"
      aria-valuemin={0}
      aria-valuemax={tasks.length}
      aria-valuenow={doneCount}
      aria-valuetext={known ? `${doneCount} of ${tasks.length} done` : "Checking your setup"}
      aria-busy={!known}
      className="h-1 overflow-hidden rounded-full bg-lift"
    >
      <span className="block h-full rounded-full bg-intaglio transition-[width] duration-500" style={{ width: `${(doneCount / tasks.length) * 100}%` }} />
    </div>
  );

  if (complete && !open) {
    return (
      <section aria-labelledby="setup-title" className="mb-10 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-rule bg-sheet/70 px-5 py-2">
        <span className="grid size-6 place-items-center rounded-full bg-ok text-[13px] text-paper" aria-hidden>✓</span>
        <h2 id="setup-title" className="text-sm font-medium text-ink">Setup complete</h2>
        <span className="text-sm text-ink-soft">All {tasks.length} steps done.</span>
        <button type="button" onClick={() => setOpen(true)} className="ml-auto inline-flex min-h-[44px] items-center rounded-lg px-2 text-sm text-intaglio hover:underline">
          Show checklist
        </button>
      </section>
    );
  }

  return (
    <section aria-labelledby="setup-title" className="mb-10 rounded-2xl border border-rule bg-sheet/80 px-5 pt-6 pb-2 shadow-[inset_0_1px_0_rgb(255_255_255/0.04)] sm:px-7">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="setup-title" className="text-[1.2rem] font-semibold tracking-[-0.01em] text-ink">Set up {workspace.name}</h2>
        <span className="text-sm text-ink-soft tabular-nums" aria-hidden>
          {known ? `${doneCount} of ${tasks.length} done` : "Checking…"}
        </span>
      </div>
      <div className="mt-4">{progress}</div>
      {complete && (
        <button type="button" onClick={() => setOpen(false)} className="mt-2 inline-flex min-h-[44px] items-center rounded-lg text-sm text-intaglio hover:underline">
          Hide checklist
        </button>
      )}
      <ol className="m-0 mt-4 list-none p-0">
        {tasks.map((t) => {
          const isCurrent = t.key === current;
          return (
            <li key={t.key} className="grid grid-cols-[1.75rem_1fr] items-start gap-x-3.5 gap-y-3 border-t border-rule py-4 sm:grid-cols-[1.75rem_1fr_auto]">
              <span
                aria-hidden
                className={`mt-0.5 grid size-6 place-items-center rounded-full text-[13px] ${
                  t.done === true
                    ? "bg-ok text-paper"
                    : isCurrent
                      ? "border-[1.5px] border-intaglio ring-4 ring-intaglio/15"
                      : t.done === undefined
                        ? "border-[1.5px] border-dashed border-edge"
                        : "border-[1.5px] border-edge"
                }`}
              >
                {t.done === true ? "✓" : null}
              </span>
              <div className="min-w-0">
                <h3 className={`text-[0.98rem] font-semibold ${t.done ? "text-ink-soft line-through decoration-ink-soft/60" : "text-ink"}`}>
                  {t.title}
                  <span className="sr-only">{t.done === true ? ", done" : t.done === undefined ? ", checking" : ", to do"}</span>
                </h3>
                <p className="mt-1 max-w-[62ch] text-sm text-ink-soft">{t.detail}</p>
              </div>
              <div className={`col-start-2 sm:col-start-3 sm:row-start-1 ${t.done === false ? "" : "hidden sm:block"}`}>
                {t.done === true ? (
                  <span className="inline-flex min-h-[44px] items-center text-sm text-ok" aria-hidden>Done</span>
                ) : t.done === undefined ? (
                  <span className="inline-flex min-h-[44px] items-center text-sm text-ink-soft" aria-hidden>Checking…</span>
                ) : t.to ? (
                  <Link
                    to={t.to}
                    className={`inline-flex min-h-[44px] items-center justify-center rounded-xl px-4 text-sm font-semibold whitespace-nowrap transition-colors ${
                      isCurrent ? "bg-intaglio text-paper hover:bg-intaglio-deep" : "border border-edge text-ink hover:border-ink-soft hover:bg-lift"
                    }`}
                  >
                    {t.cta}
                  </Link>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
