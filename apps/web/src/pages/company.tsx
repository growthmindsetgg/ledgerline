import { useState, type ReactNode } from "react";
import { TESTNET } from "@ledgerline/core";
import { CompanyPolicyCard } from "../components/company-policy";
import { AuditorKeyCopies, AuditorKeyPaste, KEY_WARNING } from "../components/auditor-key";
import { Amount, Button, Card, CardLink, CardRow, LoadError, PageHeader, PanelTitle, SkeletonRows, StatusPill, claimStatus, colMain, colSide, fmtDate, fmtPayday, pageGrid, tableCls, tableWrap, td, th, useLoad } from "../components/ui";
import { SpendingCaps } from "../components/spending-caps";
import { TwoPersonSigning } from "../components/two-person";
import { api } from "../lib/api";
import { categoryName, type AutoMonth } from "../lib/claim-form";
import { auditorKeyText, findAuditorKey } from "../lib/auditor-key";
import { useSession, type WorkspaceInfo } from "../lib/session";
import { NetworkFees } from "./money";

interface Member { display_name: string; role: string; status: string }
interface Claim { id: string; employee_name: string; vendor: string; expense_date: string; amount: string; status: string; payment_error: string | null; foreign_currency: string | null }
interface Policy { category: string; perClaimMax: string; monthlyMax: string; receiptRequiredOver: string; autoApproveUnder: string }

/** The last cell a phone shows: the row's line stops level with its text, as it does in a table's real last cell. */
const phoneEnd = "max-sm:[background-size:calc(100%-12px)_1px]";

/** Up to what amount a claim in this category is approved without a person. */
function Automatic({ p, phone = false }: { p: Policy; phone?: boolean }) {
  if (BigInt(p.autoApproveUnder) === 0n) return phone ? "Never automatic" : "Never";
  if (BigInt(p.autoApproveUnder) >= BigInt(p.perClaimMax)) return phone ? "Automatic within the limit" : "Within the limit";
  return <>{phone ? "Automatic under" : "Under"} <Amount units={p.autoApproveUnder} /></>;
}

/** How many names a row of the details gives, and how many claims the latest card lists; the rest are on Team and Expenses. */
const NAMES = 6;
const LATEST = 5;

/** Company settings: the key details with the team, the spending limits, the latest claims, who pays network fees and the owner's auditor key. Changes are made on Team and Expenses. */
export function Company() {
  const { workspace, identity } = useSession();
  const ws = workspace?.id;
  const team = useLoad(() => api<Member[]>(`/api/workspaces/${ws}/members`), [ws]);
  const claims = useLoad(() => api<Claim[]>(`/api/workspaces/${ws}/expenses`), [ws]);
  const limits = useLoad(() => api<Policy[]>(`/api/workspaces/${ws}/expense-policies`), [ws]);
  const auto = useLoad(() => api<AutoMonth>(`/api/workspaces/${ws}/auto-approval`), [ws]);
  if (!workspace) return null;
  const isOwner = workspace.me.role === "owner";
  // Someone being offboarded has no access any more, so they are not the auditor here now.
  const members = team.data?.filter((m) => m.status === "active");
  // With every category paid automatically within its limit, that column would repeat what the "i" says.
  const someReviewed = !!limits.data?.some((p) => BigInt(p.autoApproveUnder) === 0n || BigInt(p.autoApproveUnder) < BigInt(p.perClaimMax));
  const unread = team.error ? <span className="text-ink-soft">Couldn't load</span> : "…";
  const named = (role: string) => {
    const all = members?.filter((m) => m.role === role).map((m) => m.display_name) ?? [];
    return all.length > NAMES ? `${all.slice(0, NAMES).join(", ")} and ${all.length - NAMES} more` : all.join(", ");
  };

  return (
    <div>
      <PageHeader title="Settings" />

      <div className={pageGrid}>
        <div className={colMain}>
          <Card as="section" aria-labelledby="limits-title">
            <PanelTitle
              id="limits-title"
              title="Spending limits"
              help="Per person. A claim over a limit goes to a manager."
              aside={<span className="flex shrink-0"><CardLink to="/claim-rules">Rules</CardLink>{isOwner ? <CardLink to="/expenses?policy=1">Edit limits</CardLink> : null}</span>}
            />
            {limits.error && !limits.data ? (
              <div className="mt-3"><LoadError what="the spending limits" error={limits.error} onRetry={() => void limits.reload()} /></div>
            ) : !limits.data ? (
              <div className="mt-3"><SkeletonRows rows={5} label="Loading the spending limits" /></div>
            ) : (
              <div className={`mt-2 ${tableWrap}`}>
                <table className={tableCls} aria-labelledby="limits-title">
                  <thead>
                    <tr>
                      <th scope="col" className={th}>Category</th>
                      <th scope="col" className={`${th} text-right`}>Per claim</th>
                      <th scope="col" className={`${th} text-right ${someReviewed ? phoneEnd : ""}`}>Per month</th>
                      {someReviewed ? <th scope="col" className={`${th} hidden w-48 text-right sm:table-cell`}>Approved automatically</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {limits.data.map((p) => (
                      <tr key={p.category}>
                        <td className={td}>
                          <span className="font-medium">{categoryName(p.category)}</span>
                          {someReviewed ? <span className="block text-xs text-ink-faint sm:hidden"><Automatic p={p} phone /></span> : null}
                        </td>
                        <td className={`${td} text-right tabular-nums`}><Amount units={p.perClaimMax} /></td>
                        <td className={`${td} text-right tabular-nums ${someReviewed ? phoneEnd : ""}`}><Amount units={p.monthlyMax} /></td>
                        {someReviewed ? <td className={`${td} hidden w-48 text-right text-ink-soft tabular-nums sm:table-cell`}><Automatic p={p} /></td> : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {auto.data?.ownerOver ? <p className="mt-3 text-sm text-ink-soft">Claims over <span className="tabular-nums text-ink"><Amount units={auto.data.ownerOver} /> tUSDC</span> need the owner's approval.</p> : null}
          </Card>

          <CompanyPolicyCard />

          <Card as="section" aria-labelledby="claims-title">
            <PanelTitle id="claims-title" title="Latest invoices and receipts" aside={<CardLink to="/expenses">All expenses</CardLink>} />
            {claims.error && !claims.data ? (
              <div className="mt-3"><LoadError what="the claims" error={claims.error} onRetry={() => void claims.reload()} /></div>
            ) : !claims.data ? (
              <div className="mt-3"><SkeletonRows rows={3} label="Loading the claims" /></div>
            ) : claims.data.length === 0 ? (
              <p className="mt-2 flex min-h-11 items-center text-sm text-ink-soft">Nothing claimed yet.</p>
            ) : (
              <div className="mt-2">
                {claims.data.slice(0, LATEST).map((c) => (
                  <CardRow key={c.id} label={<span className="font-medium [overflow-wrap:anywhere]">{c.vendor}</span>} meta={`${c.employee_name}, ${fmtDate(c.expense_date)}`}>
                    <span className="flex shrink-0 flex-col items-end gap-1 text-sm">
                      <span className="font-medium tabular-nums"><Amount units={c.amount} /> {c.foreign_currency ?? "tUSDC"}</span>
                      <StatusPill status={claimStatus(c)} />
                    </span>
                  </CardRow>
                ))}
              </div>
            )}
          </Card>
        </div>

        <div className={colSide}>
          <Card as="section" aria-labelledby="details-title">
            <PanelTitle id="details-title" title="Details" aside={<CardLink to="/people">Team</CardLink>} />
            <dl className="m-0 mt-2 text-sm">
              <Detail label="Company">{workspace.name}</Detail>
              <Detail label="Owner">{members ? named("owner") : unread}</Detail>
              <Detail label="Managers">{members ? named("manager") || <span className="text-ink-soft">None yet</span> : unread}</Detail>
              <Detail label="Employees">{members ? named("employee") || <span className="text-ink-soft">None yet</span> : unread}</Detail>
              <Detail label="Auditor">{members ? named("auditor") || <span className="text-ink-soft">Not added</span> : unread}</Detail>
              <Detail label="Next payday">
                {workspace.nextPayrollAt ? `${fmtPayday(workspace.nextPayrollAt, workspace.paydayZone, true)}${workspace.payrollAuto ? ", paid automatically" : ""}` : <span className="text-ink-soft">Not scheduled</span>}
              </Detail>
              {workspace.operatorsStatus !== "ready" ? (
                <Detail label="Automatic payments"><StatusPill status={workspace.operatorsStatus === "pending" ? "setting_up" : "failed"} /></Detail>
              ) : null}
              <Detail label="Contract">
                <a className="relative underline decoration-ink/25 underline-offset-[3px] before:absolute before:-inset-x-2 before:-inset-y-3.5 hover:decoration-ink" href={TESTNET.explorerContract(workspace.contracts.token)} target="_blank" rel="noreferrer">
                  View
                </a>
              </Detail>
              {isOwner ? <Detail label="Testing tools"><CardLink to="/admin">Open</CardLink></Detail> : null}
            </dl>
          </Card>
          {isOwner ? <NetworkFees wsId={workspace.id} /> : null}
        </div>

        <div className="min-w-0 xl:col-span-12"><SpendingCaps wsId={workspace.id} isOwner={isOwner} /></div>

        {isOwner && identity ? <div className="min-w-0 xl:col-span-12"><TwoPersonSigning key={`${identity.publicKey}:${workspace.id}`} identity={identity} workspace={workspace} /></div> : null}
        {isOwner && identity ? <div className="min-w-0 xl:col-span-12"><AuditorKey key={`${identity.publicKey}:${workspace.id}`} address={identity.publicKey} workspace={workspace} /></div> : null}
      </div>
    </div>
  );
}

/** The owner's copy of the auditor key: on screen only when asked for, or a way to paste it when this browser has none. */
function AuditorKey({ address, workspace }: { address: string; workspace: WorkspaceInfo }) {
  const [secret, setSecret] = useState(() => findAuditorKey(address, workspace));
  const [shown, setShown] = useState(false);
  return (
    <Card as="section" aria-labelledby="auditor-key-title">
      <PanelTitle
        id="auditor-key-title"
        title="Auditor key"
        aside={secret ? <Button variant="quiet" size="sm" className="max-sm:min-h-11" aria-expanded={shown} onClick={() => setShown((s) => !s)}>{shown ? "Hide key" : "Show key"}</Button> : undefined}
      />
      {!secret ? (
        <>
          <p className="mt-1 mb-4 text-sm text-ink-soft">This browser doesn't have the key, so it can't show private amounts on Audit. Paste the copy you saved.</p>
          <AuditorKeyPaste address={address} workspace={workspace} onSaved={() => setSecret(findAuditorKey(address, workspace))} />
        </>
      ) : (
        <>
          <p className="mt-1 text-sm text-ink-soft">{KEY_WARNING}</p>
          {shown ? (
            <>
              <div className="well mt-4 mb-3 rounded-[10px] px-3 py-2.5 font-mono text-xs leading-relaxed break-all text-ink">{auditorKeyText(secret)}</div>
              <AuditorKeyCopies company={workspace.name} secret={secret} />
            </>
          ) : null}
        </>
      )}
    </Card>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule last:border-b-0">
      <dt className="shrink-0 text-ink-soft">{label}</dt>
      <dd className="m-0 min-w-0 text-right break-words">{children}</dd>
    </div>
  );
}

