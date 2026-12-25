import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { TESTNET } from "@ledgerline/core";
import { AuditorKeyCopies, AuditorKeyPaste, KEY_WARNING } from "../components/auditor-key";
import { Amount, Button, LoadError, PageHeader, PanelTitle, SkeletonRows, StatusPill, fmtDate, tableCls, tableWrap, td, th, useLoad } from "../components/ui";
import { api } from "../lib/api";
import { auditorKeyText, findAuditorKey } from "../lib/auditor-key";
import { useSession, type WorkspaceInfo } from "../lib/session";
import { NetworkFees } from "./money";

interface Member { display_name: string; role: string; status: string }
interface Policy { category: string; perClaimMax: string; monthlyMax: string; receiptRequiredOver: string; autoApproveUnder: string }

const cardCls = "surface min-w-0 rounded-[14px] p-5 min-[1600px]:p-6";
const linkCls = "inline-flex min-h-8 items-center text-[13px] text-ink-soft underline decoration-ink/25 underline-offset-[3px] hover:text-ink";

/** Company settings: the key details, the spending limits, who pays network fees and the owner's auditor key. People are on Team and claims on Expenses. */
export function Company() {
  const { workspace, identity } = useSession();
  const ws = workspace?.id;
  const team = useLoad(() => api<Member[]>(`/api/workspaces/${ws}/members`), [ws]);
  const limits = useLoad(() => api<Policy[]>(`/api/workspaces/${ws}/expense-policies`), [ws]);
  if (!workspace) return null;
  const isOwner = workspace.me.role === "owner";
  // Someone being offboarded has no access any more, so they are not the auditor here now.
  const members = team.data?.filter((m) => m.status === "active");
  // With every category paid automatically within its limit, that column would repeat what the "i" says.
  const someReviewed = !!limits.data?.some((p) => BigInt(p.autoApproveUnder) === 0n || BigInt(p.autoApproveUnder) < BigInt(p.perClaimMax));
  const unread = team.error ? <span className="text-ink-soft">Couldn't load</span> : "…";
  const named = (role: string) => members?.filter((m) => m.role === role).map((m) => m.display_name).join(", ");

  return (
    <div className="space-y-6">
      <PageHeader title="Settings" />

      <div className="grid grid-cols-1 gap-3 sm:gap-6 xl:grid-cols-12">
        <section className={`${cardCls} self-start xl:col-span-4`} aria-labelledby="details-title">
          <PanelTitle id="details-title" title="Details" />
          <dl className="m-0 mt-2 text-sm">
            <Detail label="Company">{workspace.name}</Detail>
            <Detail label="Owner">{members ? named("owner") : unread}</Detail>
            <Detail label="Auditor">{members ? named("auditor") || <span className="text-ink-soft">Not added</span> : unread}</Detail>
            <Detail label="Next payday">
              {workspace.nextPayrollAt ? `${fmtDate(workspace.nextPayrollAt)}${workspace.payrollAuto ? ", paid automatically" : ""}` : <span className="text-ink-soft">Not scheduled</span>}
            </Detail>
            {workspace.operatorsStatus !== "ready" ? (
              <Detail label="Automatic payments"><StatusPill status={workspace.operatorsStatus === "pending" ? "setting_up" : "failed"} /></Detail>
            ) : null}
            <Detail label="Contract" last>
              <a className="underline decoration-ink/25 underline-offset-[3px] hover:decoration-ink" href={TESTNET.explorerContract(workspace.contracts.token)} target="_blank" rel="noreferrer">
                View
              </a>
            </Detail>
          </dl>
        </section>

        <section className={`${cardCls} xl:col-span-8`} aria-labelledby="limits-title">
          <PanelTitle
            id="limits-title"
            title="Spending limits"
            help="Per person. A claim over a limit is rejected."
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
                    {someReviewed ? <th className={`${th} hidden text-right sm:table-cell`}>Approved automatically</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {limits.data.map((p) => (
                    <tr key={p.category}>
                      <td className={`${td} font-medium capitalize`}>{p.category}</td>
                      <td className={`${td} text-right tabular-nums`}><Amount units={p.perClaimMax} /></td>
                      <td className={`${td} text-right tabular-nums`}><Amount units={p.monthlyMax} /></td>
                      {someReviewed ? (
                        <td className={`${td} hidden text-right text-ink-soft tabular-nums sm:table-cell`}>
                          {BigInt(p.autoApproveUnder) === 0n ? "Never" : BigInt(p.autoApproveUnder) >= BigInt(p.perClaimMax) ? "Within the limit" : <>Under <Amount units={p.autoApproveUnder} /></>}
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {isOwner ? <NetworkFees wsId={workspace.id} /> : null}
      {isOwner && identity ? <AuditorKey key={`${identity.publicKey}:${workspace.id}`} address={identity.publicKey} workspace={workspace} /> : null}
      {isOwner ? (
        <p className="text-sm">
          <Link to="/admin" className={linkCls}>Testing tools</Link>
        </p>
      ) : null}
    </div>
  );
}

/** The owner's copy of the auditor key: on screen only when asked for, or a way to paste it when this browser has none. */
function AuditorKey({ address, workspace }: { address: string; workspace: WorkspaceInfo }) {
  const [secret, setSecret] = useState(() => findAuditorKey(address, workspace));
  const [shown, setShown] = useState(false);
  return (
    <section className={cardCls} aria-labelledby="auditor-key-title">
      <PanelTitle
        id="auditor-key-title"
        title="Auditor key"
        aside={secret ? <Button variant="quiet" size="sm" aria-expanded={shown} onClick={() => setShown((s) => !s)}>{shown ? "Hide key" : "Show key"}</Button> : undefined}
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
    </section>
  );
}

function Detail({ label, children, last = false }: { label: string; children: ReactNode; last?: boolean }) {
  return (
    <div className={`flex min-h-11 items-center justify-between gap-4 ${last ? "" : "border-b border-rule"}`}>
      <dt className="shrink-0 text-ink-soft">{label}</dt>
      <dd className="m-0 min-w-0 text-right break-words">{children}</dd>
    </div>
  );
}

