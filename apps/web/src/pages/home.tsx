import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { OrbitArc } from "../components/brand";
import { SetupChecklist } from "../components/setup-checklist";
import { Amount, Info, Notice, PageHeader, Sealed, Section } from "../components/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { useBalances } from "./money";
import { useSummary } from "./reports";

interface Notification { id: string; kind: string; message: string; link: string | null; read_at: string | null; created_at: string }

export function Home() {
  const { workspace, user } = useSession();
  const summary = useSummary();
  const { balances } = useBalances();
  const [notes, setNotes] = useState<Notification[]>([]);
  useEffect(() => {
    if (!workspace) return;
    api<Notification[]>(`/api/workspaces/${workspace.id}/notifications`).then(setNotes, () => {});
    void api(`/api/workspaces/${workspace.id}/notifications/read`, { method: "POST" }).catch(() => {});
  }, [workspace]);
  if (!workspace || !user) return null;
  const role = workspace.me.role;
  const needsSetup = role !== "auditor" && workspace.me.onchain_status !== "registered";

  const todo: { text: string; to: string }[] = [];
  if (needsSetup) todo.push({ text: "Set up your confidential wallet", to: "/setup" });
  // Owners get the setup checklist instead of this list.
  if (role === "manager" && summary && summary.expensesPendingCount > 0) todo.push({ text: `Review ${summary.expensesPendingCount} expense claims`, to: "/expenses" });
  if (role === "employee" && !needsSetup) todo.push({ text: "Claim an expense", to: "/expenses" });
  if (role === "auditor") todo.push({ text: "Check on-chain payments against the books", to: "/audit" });

  const details = (
    <>
      <span className="block font-medium text-ink">Workspace on chain</span>
      <span className="mt-2 block">
        Token{" "}
        <a
          className="break-all text-intaglio underline decoration-intaglio/35 underline-offset-[3px] hover:decoration-intaglio"
          target="_blank"
          rel="noreferrer"
          href={`https://stellar.expert/explorer/testnet/contract/${workspace.contracts.token}`}
        >
          {workspace.contracts.token.slice(0, 10)}…
        </a>
      </span>
      <span className="mt-1 block">
        Auditor <span className="tabular-nums text-ink">#{workspace.contracts.auditorId}</span>
      </span>
    </>
  );

  const operatorsPending = workspace.operatorsStatus !== "ready" && role === "owner";

  return (
    <div>
      <PageHeader title={workspace.name} help={details} />
      {operatorsPending && (
        <div className="-mt-3 mb-6">
          <Notice tone={workspace.operatorsStatus.startsWith("failed") ? "error" : "info"}>
            {workspace.operatorsStatus === "pending" ? "Payment operators are being registered on your token (about a minute)." : `Payment operators: ${workspace.operatorsStatus}`}
          </Notice>
        </div>
      )}
      {role === "owner" && <SetupChecklist balances={balances} />}
      {role !== "owner" && todo.length > 0 && (
        <ul className="-mt-4 mb-10 flex flex-wrap gap-2">
          {todo.map((t) => (
            <li key={t.to + t.text}>
              <Link
                className="inline-flex items-center gap-2.5 rounded-full border border-intaglio/35 bg-intaglio/[0.07] px-3.5 py-1.5 text-sm text-intaglio transition-colors hover:border-intaglio hover:bg-intaglio/[0.12]"
                to={t.to}
              >
                <span className="size-1.5 rounded-full bg-intaglio shadow-[0_0_8px_var(--color-intaglio)]" aria-hidden />
                {t.text}
              </Link>
            </li>
          ))}
        </ul>
      )}

      <div className="grid gap-12 lg:grid-cols-[1fr_18rem]">
        <div className="min-w-0">
          {role !== "auditor" && (
            <section className="relative mb-12 rounded-2xl border border-rule bg-gradient-to-br from-[#16204a] via-sheet to-[#0f1633] px-6 py-7 shadow-[0_24px_60px_-30px_rgb(0_0_0/0.8)] sm:px-8 sm:py-8">
              {/* Only the graphic is clipped, so the Info popover can overflow the card. */}
              <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl" aria-hidden>
                <OrbitArc className="absolute -top-10 -right-16 hidden h-56 w-[26rem] opacity-50 sm:block" />
              </div>
              <div className="relative">
                <h2 className="flex items-center gap-1.5 text-base font-medium text-ink-soft">
                  {role === "owner" ? "Treasury" : "My balance"}
                  <Info label="About this balance">Confidential tUSDC. Anyone can see this account exists; only you and the workspace auditor can read the amount.</Info>
                </h2>
                <div className="mt-3 text-[2.6rem] leading-none font-[650] tracking-[-0.02em] tabular-nums sm:text-5xl">
                  {balances?.registered ? <Sealed units={balances.spendable + balances.receiving} /> : <Sealed label={needsSetup ? "wallet not set up" : "decrypting…"} />}
                </div>
              </div>
            </section>
          )}
          {summary && (
            <Section title="This month">
              <dl className="grid gap-6 sm:grid-cols-3 sm:gap-0 sm:divide-x sm:divide-rule">
                <div className="sm:pr-6"><dt className="text-sm text-ink-soft">Payroll paid</dt><dd className="mt-1 text-xl font-semibold tracking-tight"><Amount units={summary.payrollPaid} /></dd></div>
                <div className="sm:px-6"><dt className="text-sm text-ink-soft">Expenses reimbursed</dt><dd className="mt-1 text-xl font-semibold tracking-tight"><Amount units={summary.expensesPaid} /></dd></div>
                <div className="sm:pl-6"><dt className="text-sm text-ink-soft">Subscriptions</dt><dd className="mt-1 text-xl font-semibold tracking-tight"><Amount units={summary.subscriptionsMonthly} /><span className="text-sm font-normal text-ink-soft"> /mo</span></dd></div>
              </dl>
            </Section>
          )}
        </div>
        <aside>
          <Section title="Updates">
            {notes.length === 0 ? (
              <p className="text-sm text-ink-soft">Nothing new.</p>
            ) : (
              <ul className="space-y-4 text-sm">
                {notes.slice(0, 5).map((n) => (
                  <li key={n.id} className="flex gap-2.5">
                    <span className={`mt-[0.45rem] size-1.5 shrink-0 rounded-full ${n.read_at ? "bg-transparent" : "bg-intaglio"}`} aria-hidden />
                    <div className="min-w-0">
                      <div className={n.read_at ? "text-ink-soft" : "text-ink"}>
                        {n.link ? <Link to={n.link} className="hover:text-intaglio">{n.message}</Link> : n.message}
                        {n.read_at ? null : <span className="sr-only"> (new)</span>}
                      </div>
                      <div className="mt-0.5 text-xs text-ink-faint tabular-nums">{new Date(n.created_at).toLocaleString()}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </aside>
      </div>
    </div>
  );
}
