import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { OrbitArc } from "../components/brand";
import { Amount, Notice, PageHeader, Sealed, Section } from "../components/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { useBalances } from "./money";
import { Trend, useSummary } from "./reports";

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
  if (role === "owner") {
    if (balances && balances.registered && balances.spendable + balances.receiving === 0n) todo.push({ text: "Fund the treasury with test dollars", to: "/treasury" });
    todo.push({ text: "Invite your team and set their pay", to: "/people" });
  }
  if ((role === "owner" || role === "manager") && summary && summary.expensesPendingCount > 0) todo.push({ text: `Review ${summary.expensesPendingCount} expense claims`, to: "/expenses" });
  if (role === "employee" && !needsSetup) todo.push({ text: "Claim an expense", to: "/expenses" });
  if (role === "auditor") todo.push({ text: "Check on-chain payments against the books", to: "/audit" });

  return (
    <div>
      <PageHeader title={`${workspace.name}`} lede={`Signed in as ${user.display_name}, ${role}.`} />
      {workspace.operatorsStatus !== "ready" && role === "owner" && (
        <div className="mb-6"><Notice tone={workspace.operatorsStatus.startsWith("failed") ? "error" : "info"}>Payment operators: {workspace.operatorsStatus === "pending" ? "being registered on your token (about a minute)." : workspace.operatorsStatus}</Notice></div>
      )}
      {todo.length > 0 && (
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

      <div className="grid gap-12 lg:grid-cols-[1fr_19rem]">
        <div className="min-w-0">
          {role !== "auditor" && (
            <section className="relative mb-12 overflow-hidden rounded-2xl border border-rule bg-gradient-to-br from-[#16204a] via-sheet to-[#0f1633] px-6 py-6 shadow-[0_24px_60px_-30px_rgb(0_0_0/0.8)] sm:px-8 sm:py-7">
              <OrbitArc className="pointer-events-none absolute -top-10 -right-16 hidden h-56 w-[26rem] opacity-80 sm:block" />
              <div className="relative">
                <h2 className="text-ink-soft">{role === "owner" ? "Treasury" : "My balance"}</h2>
                <div className="mt-3 text-[2.6rem] leading-none font-[650] tracking-[-0.02em] tabular-nums sm:text-5xl">
                  {balances?.registered ? <Sealed units={balances.spendable + balances.receiving} /> : <Sealed label={needsSetup ? "wallet not set up" : "decrypting…"} />}
                </div>
                <p className="mt-4 max-w-md text-sm text-ink-soft">Confidential tUSDC. Anyone can see this account exists; only you and the workspace auditor can read the amount.</p>
              </div>
            </section>
          )}
          {summary && (
            <Section title="This month">
              <dl className="mb-8 grid gap-6 sm:grid-cols-3 sm:gap-0 sm:divide-x sm:divide-rule">
                <div className="sm:pr-6"><dt className="text-sm text-ink-soft">Payroll paid</dt><dd className="mt-1 text-2xl font-semibold tracking-tight"><Amount units={summary.payrollPaid} /></dd></div>
                <div className="sm:px-6"><dt className="text-sm text-ink-soft">Expenses reimbursed</dt><dd className="mt-1 text-2xl font-semibold tracking-tight"><Amount units={summary.expensesPaid} /></dd></div>
                <div className="sm:pl-6"><dt className="text-sm text-ink-soft">Subscriptions</dt><dd className="mt-1 text-2xl font-semibold tracking-tight"><Amount units={summary.subscriptionsMonthly} /><span className="text-sm font-normal text-ink-soft"> /mo</span></dd></div>
              </dl>
              <Trend trend={summary.trend} />
            </Section>
          )}
        </div>
        <aside>
          <Section title="Updates">
            {notes.length === 0 ? (
              <p className="text-sm text-ink-soft">Nothing new.</p>
            ) : (
              <ul className="space-y-3 text-sm">
                {notes.slice(0, 8).map((n) => (
                  <li key={n.id} className={`border-l-2 pl-3 ${n.read_at ? "border-rule text-ink-soft" : "border-intaglio/70"}`}>
                    {n.link ? <Link to={n.link} className="hover:text-intaglio">{n.message}</Link> : n.message}
                    <div className="mt-0.5 text-xs text-ink-soft tabular-nums">{new Date(n.created_at).toLocaleString()}</div>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="On chain">
            <dl className="space-y-1.5 text-sm">
              <div><dt className="inline text-ink-soft">Token </dt><dd className="inline break-all"><a className="text-intaglio underline decoration-intaglio/35 underline-offset-[3px] hover:decoration-intaglio" target="_blank" rel="noreferrer" href={`https://stellar.expert/explorer/testnet/contract/${workspace.contracts.token}`}>{workspace.contracts.token.slice(0, 10)}…</a></dd></div>
              <div><dt className="inline text-ink-soft">Auditor </dt><dd className="inline tabular-nums">#{workspace.contracts.auditorId}</dd></div>
            </dl>
          </Section>
        </aside>
      </div>
    </div>
  );
}
