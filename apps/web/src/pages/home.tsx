import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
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
        <ul className="mb-8 space-y-1">
          {todo.map((t) => <li key={t.to + t.text}><Link className="text-intaglio underline decoration-rule underline-offset-2 hover:decoration-intaglio" to={t.to}>{t.text}</Link></li>)}
        </ul>
      )}

      <div className="grid gap-10 lg:grid-cols-[1fr_20rem]">
        <div>
          {role !== "auditor" && (
            <Section title={role === "owner" ? "Treasury" : "My balance"}>
              <div className="text-4xl font-semibold">{balances?.registered ? <Sealed units={balances.spendable + balances.receiving} /> : <Sealed label={needsSetup ? "wallet not set up" : "decrypting…"} />}</div>
              <p className="mt-1 text-sm text-ink-soft">Confidential tUSDC. Anyone can see this account exists; only you and the workspace auditor can read the amount.</p>
            </Section>
          )}
          {summary && (
            <Section title="This month">
              <dl className="mb-6 grid gap-6 sm:grid-cols-3">
                <div><dt className="text-sm text-ink-soft">Payroll paid</dt><dd className="text-xl font-semibold"><Amount units={summary.payrollPaid} /></dd></div>
                <div><dt className="text-sm text-ink-soft">Expenses reimbursed</dt><dd className="text-xl font-semibold"><Amount units={summary.expensesPaid} /></dd></div>
                <div><dt className="text-sm text-ink-soft">Subscriptions</dt><dd className="text-xl font-semibold"><Amount units={summary.subscriptionsMonthly} /><span className="text-sm font-normal text-ink-soft"> /mo</span></dd></div>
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
                  <li key={n.id} className={n.read_at ? "text-ink-soft" : ""}>
                    {n.link ? <Link to={n.link} className="hover:text-intaglio">{n.message}</Link> : n.message}
                    <div className="text-xs text-ink-soft">{new Date(n.created_at).toLocaleString()}</div>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="On chain">
            <dl className="space-y-1 text-sm">
              <div><dt className="inline text-ink-soft">Token </dt><dd className="inline break-all"><a className="text-intaglio underline" target="_blank" rel="noreferrer" href={`https://stellar.expert/explorer/testnet/contract/${workspace.contracts.token}`}>{workspace.contracts.token.slice(0, 10)}…</a></dd></div>
              <div><dt className="inline text-ink-soft">Auditor </dt><dd className="inline">#{workspace.contracts.auditorId}</dd></div>
            </dl>
          </Section>
        </aside>
      </div>
    </div>
  );
}
