import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { TESTNET } from "@ledgerline/core";
import {
  Amount,
  Button,
  LoadError,
  PageHeader,
  PanelTitle,
  Person,
  SkeletonRows,
  StatusPill,
  Tabs,
  TxLink,
  buttonCls,
  fmtDate,
  rowHover,
  sentence,
  shortAddr,
  tableCls,
  tableWrap,
  td,
  th,
  useLoad,
} from "../components/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";

interface Member { user_id: string; display_name: string; stellar_address: string; role: string; status: string; onchain_status: string; approved_address: string | null }
interface Employee { user_id: string; title: string; salary: string; pay_frequency: string; active: number }
interface Claim {
  id: string; employee_name: string; vendor: string; expense_date: string; amount: string; category: string; status: string;
  decision_reason: string | null; decided_by_name: string | null; tx_hash: string | null; file_name: string | null; created_at: string;
}
interface Policy { category: string; perClaimMax: string; monthlyMax: string; receiptRequiredOver: string; autoApproveUnder: string }

const cardCls = "surface min-w-0 rounded-[14px] p-5 min-[1600px]:p-6";
const linkCls = "inline-flex min-h-8 items-center text-[13px] text-ink-soft underline decoration-ink/25 underline-offset-[3px] hover:text-ink";
const FEW = 8;

type Filter = "all" | "open" | "paid" | "rejected";
const IN: Record<Filter, (c: Claim) => boolean> = {
  all: () => true,
  open: (c) => !["paid", "rejected"].includes(c.status),
  paid: (c) => c.status === "paid",
  rejected: (c) => c.status === "rejected",
};

/** Company settings: who is in it, every invoice, the spending limits and the key details, on one page. Changes are made on the page each part links to. */
export function Company() {
  const { workspace } = useSession();
  const ws = workspace?.id;
  const team = useLoad(
    async () =>
      Promise.all([api<Member[]>(`/api/workspaces/${ws}/members`), api<Employee[]>(`/api/workspaces/${ws}/employees`)]).then(([members, employees]) => ({
        members: members.filter((m) => m.status !== "offboarded"),
        employees,
      })),
    [ws],
  );
  const claims = useLoad(() => api<Claim[]>(`/api/workspaces/${ws}/expenses`), [ws]);
  const limits = useLoad(() => api<Policy[]>(`/api/workspaces/${ws}/expense-policies`), [ws]);
  if (!workspace) return null;
  const isOwner = workspace.me.role === "owner";
  const members = team.data?.members;
  const named = (role: string) => members?.filter((m) => m.role === role).map((m) => m.display_name).join(", ");

  return (
    <div className="space-y-6">
      <PageHeader title="Company" lede={`${workspace.name}'s team, invoices, spending limits and details.`} />

      <div className="grid grid-cols-1 gap-3 sm:gap-6 xl:grid-cols-12">
        <section className={`${cardCls} self-start xl:col-span-4`} aria-labelledby="details-title">
          <PanelTitle id="details-title" title="Details" />
          <dl className="m-0 mt-2 text-sm">
            <Detail label="Company">{workspace.name}</Detail>
            <Detail label="Owner">{members ? named("owner") : "…"}</Detail>
            <Detail label="Auditor">{members ? named("auditor") || <span className="text-ink-soft">Not added</span> : "…"}</Detail>
            <Detail label="Next payday">
              {workspace.nextPayrollAt ? `${fmtDate(workspace.nextPayrollAt)}${workspace.payrollAuto ? ", paid automatically" : ""}` : <span className="text-ink-soft">Not scheduled</span>}
            </Detail>
            <Detail label="Payment operators"><StatusPill status={["ready", "pending"].includes(workspace.operatorsStatus) ? workspace.operatorsStatus : "failed"} /></Detail>
            <Detail label="Token contract" last>
              <a className="tabular-nums underline decoration-ink/25 underline-offset-[3px] hover:decoration-ink" href={TESTNET.explorerContract(workspace.contracts.token)} target="_blank" rel="noreferrer" title={workspace.contracts.token}>
                {shortAddr(workspace.contracts.token)}
              </a>
            </Detail>
          </dl>
        </section>

        <section className={`${cardCls} xl:col-span-8`} aria-labelledby="team-title">
          <PanelTitle id="team-title" title={members ? `Team (${members.length})` : "Team"} aside={<Link to="/people" className={linkCls}>Manage team</Link>} />
          {team.error && !team.data ? (
            <div className="mt-3"><LoadError what="the team" error={team.error} onRetry={() => void team.reload()} /></div>
          ) : !members ? (
            <div className="mt-3"><SkeletonRows rows={3} label="Loading the team" /></div>
          ) : (
            <div className={`mt-2 ${tableWrap}`}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    <th className={th}>Name</th>
                    <th className={`${th} text-right`}>Pay</th>
                    <th className={`${th} hidden text-right sm:table-cell`}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((m) => {
                    const pay = team.data?.employees.find((e) => e.user_id === m.user_id && e.active);
                    return (
                      <tr key={m.user_id} className={rowHover}>
                        <td className={td}><Person name={m.display_name} meta={pay?.title ? `${sentence(m.role)}, ${pay.title}` : sentence(m.role)} /></td>
                        <td className={`${td} text-right whitespace-nowrap`}>
                          {pay ? <><span className="font-medium tabular-nums"><Amount units={pay.salary} /></span> <span className="text-xs text-ink-faint">{pay.pay_frequency}</span></> : <span className="text-ink-faint">–</span>}
                        </td>
                        <td className={`${td} hidden text-right sm:table-cell`}><StatusPill status={statusOf(m)} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <Invoices claims={claims.data} error={claims.error} onRetry={() => void claims.reload()} />

      <section className={cardCls} aria-labelledby="limits-title">
        <PanelTitle
          id="limits-title"
          title="Spending limits"
          help="Per person. A claim over a limit is rejected. One under the auto-approve amount is paid without review."
          aside={isOwner ? <Link to="/expenses?policy=1" className={linkCls}>Edit limits</Link> : undefined}
        />
        {limits.error && !limits.data ? (
          <div className="mt-3"><LoadError what="the spending limits" error={limits.error} onRetry={() => void limits.reload()} /></div>
        ) : !limits.data ? (
          <div className="mt-3"><SkeletonRows rows={4} label="Loading the spending limits" /></div>
        ) : (
          <div className={`mt-2 ${tableWrap}`}>
            <table className={tableCls}>
              <thead>
                <tr>
                  <th className={th}>Category</th>
                  <th className={`${th} text-right`}>Per claim</th>
                  <th className={`${th} text-right`}>Per month</th>
                  <th className={`${th} hidden text-right sm:table-cell`}>Approved automatically</th>
                </tr>
              </thead>
              <tbody>
                {limits.data.map((p) => (
                  <tr key={p.category}>
                    <td className={`${td} font-medium capitalize`}>{p.category}</td>
                    <td className={`${td} text-right tabular-nums`}><Amount units={p.perClaimMax} /></td>
                    <td className={`${td} text-right tabular-nums`}><Amount units={p.monthlyMax} /></td>
                    <td className={`${td} hidden text-right text-ink-soft tabular-nums sm:table-cell`}>
                      {BigInt(p.autoApproveUnder) === 0n ? "Never" : BigInt(p.autoApproveUnder) >= BigInt(p.perClaimMax) ? "Within budget" : <>Under <Amount units={p.autoApproveUnder} /></>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function statusOf(m: Member): string {
  if (m.status !== "active" || m.role === "auditor") return m.status;
  if (m.onchain_status === "registered") return "active";
  return m.role !== "owner" && m.approved_address !== m.stellar_address ? "needs_approval" : "pending";
}

function Detail({ label, children, last = false }: { label: string; children: ReactNode; last?: boolean }) {
  return (
    <div className={`flex min-h-11 items-center justify-between gap-4 ${last ? "" : "border-b border-rule"}`}>
      <dt className="shrink-0 text-ink-soft">{label}</dt>
      <dd className="m-0 min-w-0 text-right break-words">{children}</dd>
    </div>
  );
}

/** Every invoice and receipt claimed at the company, newest first, with why a rejected one was turned down. */
function Invoices({ claims, error, onRetry }: { claims: Claim[] | undefined; error: string | null; onRetry: () => void }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [all, setAll] = useState(false);
  const count = (f: Filter) => claims?.filter(IN[f]).length;
  const rows = (claims ?? []).filter(IN[filter]);
  const shown = all ? rows : rows.slice(0, FEW);
  return (
    <section className={cardCls} aria-labelledby="invoices-title">
      <PanelTitle id="invoices-title" title="Invoices" aside={<Link to="/expenses" className={linkCls}>Review claims</Link>} />
      {error && !claims ? (
        <div className="mt-3"><LoadError what="the invoices" error={error} onRetry={onRetry} /></div>
      ) : !claims ? (
        <div className="mt-3"><SkeletonRows rows={4} label="Loading the invoices" /></div>
      ) : claims.length === 0 ? (
        <div className="mt-3">
          <p className="text-sm text-ink-soft">No invoices yet. They show up here when someone claims one.</p>
          <Link to="/expenses" className={`${buttonCls("quiet", "sm")} mt-3`}>Open Expenses</Link>
        </div>
      ) : (
        <>
          <div className="mt-3">
            <Tabs<Filter>
              label="Invoices"
              value={filter}
              onChange={(f) => {
                setFilter(f);
                setAll(false);
              }}
              items={[
                { id: "all", label: "All", count: count("all") },
                { id: "open", label: "Open", count: count("open") },
                { id: "paid", label: "Paid", count: count("paid") },
                { id: "rejected", label: "Rejected", count: count("rejected") },
              ]}
            />
          </div>
          {rows.length === 0 ? (
            <p className="mt-4 text-sm text-ink-soft">None.</p>
          ) : (
            <div className={`mt-2 ${tableWrap}`}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    <th className={th}>Invoice</th>
                    <th className={`${th} hidden md:table-cell`}>Claimed by</th>
                    <th className={`${th} hidden sm:table-cell`}>Date</th>
                    <th className={`${th} text-right`}>Amount</th>
                    <th className={`${th} hidden text-right sm:table-cell`}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((c) => (
                    <tr key={c.id} className={rowHover}>
                      <td className={td}>
                        <span className="block font-medium text-ink">{c.vendor}</span>
                        <span className="block text-xs text-ink-faint">
                          <span className="capitalize">{c.category}</span>
                          <span className="md:hidden">, {c.employee_name}</span>
                          {c.tx_hash ? <> · <TxLink hash={c.tx_hash} label="payment" /></> : null}
                        </span>
                        {c.status === "rejected" && c.decision_reason ? (
                          <span className="mt-0.5 block max-w-[40rem] text-[13px] leading-snug text-alert">{c.decided_by_name ? `${c.decided_by_name}: ` : ""}{c.decision_reason}</span>
                        ) : null}
                      </td>
                      <td className={`${td} hidden text-ink-soft md:table-cell`}>{c.employee_name}</td>
                      <td className={`${td} hidden whitespace-nowrap text-ink-soft tabular-nums sm:table-cell`}>{fmtDate(c.expense_date)}</td>
                      <td className={`${td} text-right`}>
                        <span className="font-medium tabular-nums"><Amount units={c.amount} /></span>
                        <span className="mt-1 block sm:hidden"><StatusPill status={c.status} /></span>
                      </td>
                      <td className={`${td} hidden text-right sm:table-cell`}><StatusPill status={c.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {rows.length > shown.length && (
            <Button variant="quiet" size="sm" className="mt-3" onClick={() => setAll(true)}>Show all {rows.length}</Button>
          )}
        </>
      )}
    </section>
  );
}
