import { Fragment, useState } from "react";
import { TESTNET, auditWorkspace, formatAmount, paidTwice, type AuditedEntry, type PaidRun } from "@ledgerline/core";
import {
  Amount,
  Button,
  Empty,
  LoadError,
  LockIcon,
  Notice,
  PageHeader,
  PanelTitle,
  Person,
  Scramble,
  Sealed,
  SkeletonRows,
  TxLink,
  fmtDateTime,
  humanError,
  rowHover,
  sentence,
  shortAddr,
  tableCls,
  tableWrap,
  td,
  th,
  useAction,
  useLoad,
  useToast,
} from "../components/ui";
import { api, eventArchive } from "../lib/api";
import { loadAuditorSecret } from "../lib/identity";
import { can, useSession } from "../lib/session";

interface AuditRow { seq: number; hash: string; anchoredTx: string | null; body: { actor: string; action: string; subject: string; data: Record<string, unknown>; at: string } }
interface AuditResp { verify: { ok: boolean; brokenAt: number | null; head: string }; lastAnchored: { seq: number; tx: string; hash: string } | null; rows: AuditRow[] }
type BookRecord = { what: string; name: string; amount: string };

const LATEST = 20;

/** How one decrypted on-chain movement compares with the books. Every movement falls in exactly one bucket. */
type Verdict = "match" | "differs" | "unbooked" | "public" | "unchecked";
const isPublic = (e: AuditedEntry) => e.type === "deposit" || e.type === "withdraw";
/** `books` null = the app's records didn't load, so nothing can be called missing from them. */
function verdictOf(e: AuditedEntry, books: Map<string, BookRecord> | null): Verdict {
  if (isPublic(e) && !books?.get(e.txHash)) return "public";
  if (!books) return "unchecked";
  const rec = books.get(e.txHash);
  if (rec) return BigInt(rec.amount) === e.amount ? "match" : "differs";
  return "unbooked";
}

/** A confidential amount the auditor key just opened: scrambles into place in seal violet's lock (a fade under reduced motion). */
function Revealed({ units }: { units: bigint }) {
  return (
    <span className="inline-flex items-baseline justify-end gap-1.5 tabular-nums" title="Private amount, opened with the auditor key">
      <Scramble text={formatAmount(units)} />
      <LockIcon className="size-3 shrink-0 self-center text-seal" />
    </span>
  );
}

export function Audit() {
  const { workspace, identity } = useSession();
  const toast = useToast();
  const [chain, setChain] = useState<AuditedEntry[] | null>(null);
  const [runNo, setRunNo] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const [openSeq, setOpenSeq] = useState<number | null>(null);
  const ws = workspace?.id;

  const { data, error, reload } = useLoad(async () => {
    if (!ws || !workspace) return null;
    const [log, members, runs, expenses] = await Promise.all([
      api<AuditResp>(`/api/workspaces/${ws}/audit`),
      api<{ display_name: string; stellar_address: string }[]>(`/api/workspaces/${ws}/members`),
      api<(PaidRun & { items: { amount: string }[] })[]>(`/api/workspaces/${ws}/payroll/runs`),
      api<{ tx_hash: string | null; amount: string; vendor: string; employee_name: string }[]>(`/api/workspaces/${ws}/expenses`),
    ]);
    const names: Record<string, string> = Object.fromEntries(members.map((m) => [m.stellar_address, m.display_name]));
    names[workspace.payrollOperator] = "Automatic payroll";
    names[workspace.expenseOperator] = "Automatic expenses";
    if (workspace.sealed) names[workspace.sealed.contract] = workspace.sealed.payroll ? "Sealed claims and pay" : "Sealed claims";
    const appTx = new Map<string, BookRecord>();
    for (const r of runs) for (const i of r.items) if (i.tx_hash) appTx.set(i.tx_hash, { what: `Payroll ${r.period_label}`, name: i.display_name, amount: i.amount });
    for (const e of expenses) if (e.tx_hash) appTx.set(e.tx_hash, { what: `Expense ${e.vendor}`, name: e.employee_name, amount: e.amount });
    return { log, names, appTx, twice: paidTwice(runs) };
  }, [ws, workspace]);
  const log = data?.log ?? null;
  const names = data?.names ?? {};
  const appTx = data?.appTx ?? null;
  const twice = data?.twice ?? [];

  const secret = identity && ws ? loadAuditorSecret(identity.publicKey, ws) : null;
  const decrypt = useAction(async () => {
    if (!workspace || !secret) return;
    const entries = await auditWorkspace(workspace.deployments, workspace.contracts.token, BigInt(`0x${secret}`), workspace.fromLedger, TESTNET, eventArchive);
    setChain(entries);
    setRunNo((n) => n + 1);
    const v = entries.map((e) => verdictOf(e, appTx));
    const matched = v.filter((x) => x === "match").length;
    const attention = v.filter((x) => x === "differs" || x === "unbooked").length;
    toast(
      entries.length === 0
        ? { tone: "info", text: "No payments yet." }
        : !appTx
          ? { tone: "info", text: `Opened ${entries.length} ${entries.length === 1 ? "payment" : "payments"}. Your records didn't load, so they aren't compared yet.` }
          : {
            tone: attention ? "info" : "ok",
            text: `Opened ${entries.length} ${entries.length === 1 ? "payment" : "payments"}: ${matched} ${matched === 1 ? "matches" : "match"} your records${attention ? `, ${attention} ${attention === 1 ? "needs" : "need"} a look` : ""}.`,
          },
    );
  });
  const anchor = useAction(async () => {
    const r = await api<{ tx: string | null }>(`/api/workspaces/${ws}/audit/anchor`, { method: "POST" });
    await reload();
    toast({ text: "Stamped the log on Stellar.", tx: r?.tx ?? null });
  });
  if (!workspace) return null;
  const who = (a: string) => names[a] ?? shortAddr(a);
  const canAnchor = can(workspace, "owner", "auditor");

  // Newest first; the latest 20 unless the full log is asked for.
  const rows = log ? log.rows : []; // the API returns newest first
  const shown = showAll ? rows : rows.slice(0, LATEST);

  const results = chain ? chain.map((e) => ({ e, rec: appTx?.get(e.txHash), verdict: verdictOf(e, appTx) })) : null;
  const count = (v: Verdict) => results?.filter((r) => r.verdict === v).length ?? 0;
  const matched = count("match");
  const differs = count("differs");
  const unbooked = count("unbooked");
  const publicMoves = count("public");
  const typeLabel = (e: AuditedEntry) =>
    e.type === "spender_transfer"
      ? `From ${who(e.from)}, paid automatically`
      : e.type === "withdraw"
        ? "Cashed out"
        : e.type === "deposit"
          ? "Money added"
          : `From ${who(e.from)}`;

  return (
    <div>
      <PageHeader
        title="Audit"
        primary={secret ? <Button onClick={() => decrypt.run()} busy={decrypt.busy}>{chain ? "Refresh" : "Show amounts"}</Button> : undefined}
      />
      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12 xl:gap-6">
        <div className="min-w-0 xl:col-span-8">
          <section aria-labelledby="onchain-title">
            <PanelTitle
              id="onchain-title"
              title="Payments"
              help="Opens each private amount with the auditor key and checks it against your records."
            />
            <div className="mt-2">
              {twice.map((t) => (
                <div key={t.txs[0]} className="mb-3">
                  <Notice>
                    {t.name} was paid {t.txs.length} times for {t.period}. Check that this was meant.{" "}
                    {t.txs.map((h, i) => <span key={h} className="mr-3"><TxLink hash={h} label={`Payment ${i + 1}`} /></span>)}
                  </Notice>
                </div>
              ))}
              {results !== null && eventArchive.missingBefore !== null && (
                <div className="mb-3"><Notice>Some of this company's first payments are missing here: the network had already dropped them when Ledgerline started keeping copies.</Notice></div>
              )}
              {!secret ? (
                <Notice>This browser doesn't have the auditor key, so it can't show private amounts. The key comes with the auditor's invite link.</Notice>
              ) : decrypt.busy ? (
                <div aria-live="polite">
                  <p role="status" className="flex flex-wrap items-center gap-2 border-t border-rule py-3 text-sm text-ink-soft">
                    <Sealed label="decrypting…" />
                    Reading the payments…
                  </p>
                  <SkeletonRows rows={3} label="Decrypting payments" />
                </div>
              ) : results === null ? (
                <p className="border-y border-rule py-4 text-sm text-ink-soft">Choose Show amounts to check recent payments against your records.</p>
              ) : results.length === 0 ? (
                <Empty>{eventArchive.missingBefore ? "No payments found in the history Ledgerline has saved." : "No payments yet."}</Empty>
              ) : (
                <div className={tableWrap}>
                  <table className={tableCls}>
                    <thead>
                      <tr>
                        <th className={th}>To</th>
                        <th className={`${th} hidden md:table-cell`}>Your records</th>
                        <th className={`${th} text-right`}>Amount</th>
                        <th className={`${th} hidden sm:table-cell`}><span className="sr-only">Transaction</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {results.map(({ e, rec, verdict }, i) => {
                        // The name only when it isn't already in the row's first column.
                        const booked = rec ? (rec.name === who(e.to) ? rec.what : `${rec.what}, ${rec.name}`) : "";
                        const books =
                          verdict === "match" || verdict === "differs" ? (
                            <span className={verdict === "match" ? "text-ok" : "text-alert"}>
                              <MatchIcon ok={verdict === "match"} />
                              {verdict === "match" ? booked : `Amount differs: ${booked} (${formatAmount(BigInt(rec!.amount))} in your records)`}
                            </span>
                          ) : verdict === "unchecked" ? (
                            <span className="text-ink-soft">Not compared: your records didn't load</span>
                          ) : verdict === "unbooked" ? (
                            <span className="font-medium text-warn">
                              <WarnIcon />
                              Not in your records
                            </span>
                          ) : (
                            <span className="text-ink-soft">Public amount</span>
                          );
                        return (
                          <tr key={`${runNo}-${i}`} className={`${rowHover} ${verdict === "unbooked" ? "bg-warn-soft" : ""}`}>
                            <td className={`${td} h-[60px]`}>
                              <Person name={who(e.to)} meta={typeLabel(e)} />
                            </td>
                            <td className={`${td} hidden md:table-cell`}>{books}</td>
                            <td className={`${td} text-right`}>
                              <div className="font-medium">{isPublic(e) ? <Amount units={e.amount} /> : <Revealed units={e.amount} />}</div>
                              <div className="mt-1 text-xs md:hidden">{books}</div>
                              <div className="mt-1 text-xs sm:hidden"><TxLink hash={e.txHash} label="View" /></div>
                            </td>
                            <td className={`${td} hidden text-right sm:table-cell`}><TxLink hash={e.txHash} label="View" /></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {decrypt.error && <div className="mt-3"><Notice tone="error">{decrypt.error}</Notice></div>}
            </div>
          </section>

          <section className="mt-10" aria-labelledby="log-title">
            <PanelTitle id="log-title" title="Activity log" />
            {anchor.error && <div className="mt-2"><Notice tone="error">{humanError(anchor.error)}</Notice></div>}
            {error && <div className="mt-2"><LoadError what="the activity log" error={error} onRetry={() => void reload()} /></div>}
            {!log ? (
              error ? null : <div className="mt-2"><SkeletonRows rows={5} label="Loading the activity log" /></div>
            ) : (
              <div className={`${tableWrap} mt-2`}>
                <table className={tableCls}>
                  <thead>
                    <tr><th className={`${th} w-16`}>#</th><th className={`${th} hidden sm:table-cell`}>Who</th><th className={th}>What</th><th className={`${th} hidden md:table-cell`}>When</th><th className={`${th} w-12`}><span className="sr-only">Details</span></th></tr>
                  </thead>
                  <tbody>
                    {shown.map((r) => {
                      const tx = typeof r.body.data.tx === "string" ? r.body.data.tx : null;
                      const details = detailText(r.body.data, who);
                      const expandable = !!(tx || details || r.anchoredTx);
                      const isOpen = openSeq === r.seq;
                      const toggle = () => setOpenSeq(isOpen ? null : r.seq);
                      const when = fmtDateTime(r.body.at);
                      const actor = actorName(r.body.actor);
                      return (
                        <Fragment key={r.seq}>
                          <tr className={`${expandable ? `cursor-pointer ${rowHover}` : ""} ${isOpen ? "bg-lift" : ""}`} onClick={expandable ? toggle : undefined}>
                            <td className={`${td} whitespace-nowrap text-ink-faint tabular-nums`}>
                              {r.seq}
                            </td>
                            <td className={`${td} hidden sm:table-cell`}>
                              <Person name={actor} meta={<span className="tabular-nums md:hidden">{when}</span>} size={24} />
                            </td>
                            <td className={td}>
                              {actionText(r.body.action)}
                              <div className="text-xs text-ink-faint sm:hidden">{actor}, <span className="tabular-nums">{when}</span></div>
                            </td>
                            <td className={`${td} hidden whitespace-nowrap text-ink-soft tabular-nums md:table-cell`}>{when}</td>
                            <td className={`${td} text-right`}>
                              {expandable && (
                                <button
                                  type="button"
                                  aria-expanded={isOpen}
                                  aria-label={`${isOpen ? "Hide" : "Show"} details for event ${r.seq}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggle();
                                  }}
                                  className="-m-1.5 grid size-7 place-items-center rounded-full text-ink-faint hover:bg-lift-2 hover:text-ink"
                                >
                                  <svg viewBox="0 0 16 16" className={`size-3.5 transition-transform ${isOpen ? "rotate-180" : ""}`} fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
                                    <path d="M4 6l4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
                                  </svg>
                                </button>
                              )}
                            </td>
                          </tr>
                          {isOpen && (
                            <tr className="bg-lift">
                              <td colSpan={5} className="border-b border-rule px-3 pt-0 pb-4">
                                <div className="space-y-1.5 border-l border-rule pl-4 text-sm text-ink-soft [overflow-wrap:anywhere]">
                                  {details && <p>{details}</p>}
                                  {tx && <p><TxLink hash={tx} label="View transaction" /></p>}
                                  {r.anchoredTx && <p><TxLink hash={r.anchoredTx} label="View stamp on Stellar" /></p>}
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {rows.length > LATEST && (
              <button type="button" onClick={() => setShowAll((v) => !v)} className="mt-3 min-h-9 text-sm font-medium text-ink-soft hover:text-ink">
                {showAll ? `Show latest ${LATEST}` : `Show all ${rows.length}`}
              </button>
            )}
          </section>
        </div>

        {/* On tablets the cards sit above the tables, side by side, so nobody scrolls past the log to find them. */}
        <div className="flex min-w-0 flex-col gap-4 sm:gap-6 sm:max-xl:order-first sm:max-xl:flex-row sm:max-xl:*:flex-1 xl:col-span-4">
          <section className="surface rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="integrity-title">
            <PanelTitle id="integrity-title" title="Tamper check" help="The log's fingerprint is saved on Stellar every few minutes, so nobody can quietly change past entries." />
            {log ? (
              <>
                <div className="mt-3"><VerifyLine log={log} /></div>
                <dl className="mt-2 text-sm">
                  <div className="flex min-h-11 items-center justify-between gap-4">
                    <dt className="text-ink-soft">Last stamped on Stellar</dt>
                    <dd className="text-right">{log.lastAnchored ? <TxLink hash={log.lastAnchored.tx} label="View" /> : <span className="text-ink-faint">Not yet</span>}</dd>
                  </div>
                </dl>
              </>
            ) : error ? (
              <p className="mt-3 text-sm text-ink-soft">Couldn't check the log. Try again in the activity log.</p>
            ) : (
              <span className="skeleton mt-3 block h-5 w-48 rounded" aria-hidden />
            )}
            {canAnchor && log && (
              <div className="mt-3"><Button variant="quiet" onClick={() => anchor.run()} busy={anchor.busy}>Stamp on Stellar now</Button></div>
            )}
          </section>
          {results && results.length > 0 && appTx && (
            <section className="surface rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="result-title">
              <PanelTitle id="result-title" title="Payment check" />
              <dl className="mt-2 text-sm">
                {(
                  [
                    ["Match your records", matched, "text-ok"],
                    ["Amount differs", differs, "text-alert"],
                    ["Not in your records", unbooked, "text-warn"],
                    ["Added or cashed out, public", publicMoves, ""],
                  ] as const
                )
                  // "Match" always shows; the rest only when there is something to look at.
                  .filter(([, n], i) => i === 0 || n > 0)
                  .map(([label, n, tone]) => (
                    <div key={label} className="flex min-h-11 items-center justify-between gap-4 border-b border-rule last:border-b-0">
                      <dt className="text-ink-soft">{label}</dt>
                      <dd className={`font-medium tabular-nums ${tone}`}>{n}</dd>
                    </div>
                  ))}
              </dl>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

/** The log's verification status in one line: intact, or where it broke. */
function VerifyLine({ log }: { log: AuditResp }) {
  return (
    <span role="status" className="flex items-baseline gap-2 text-sm">
      <span className={`size-2 shrink-0 translate-y-[-1px] self-center rounded-full ${log.verify.ok ? "bg-ok" : "bg-alert"}`} aria-hidden />
      <span>
        {log.verify.ok ? (
          <span className="text-ink">No past entry has been changed</span>
        ) : (
          <span className="text-alert">Entry {log.verify.brokenAt} was changed after it was written</span>
        )}
      </span>
    </span>
  );
}

function MatchIcon({ ok }: { ok: boolean }) {
  return (
    <svg viewBox="0 0 16 16" className="mr-1.5 inline size-3.5 align-[-2px]" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      {ok ? <path d="M3.5 8.5l3 3 6-7" strokeLinecap="round" strokeLinejoin="round" /> : <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" strokeLinecap="round" />}
    </svg>
  );
}

function WarnIcon() {
  return (
    <svg viewBox="0 0 16 16" className="mr-1.5 inline size-3.5 align-[-2px]" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
      <path d="M8 2.5l6 11H2l6-11z" strokeLinejoin="round" />
      <path d="M8 6.5v3" strokeLinecap="round" />
      <circle cx="8" cy="11.6" r=".6" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Who did it: the name without the address, and the app's own helpers by a name people know. */
function actorName(actor: string): string {
  if (actor === "workspace-agent" || actor === "payment-check") return "Ledgerline";
  if (actor === "expense-agent (money set aside)") return "Automatic payment";
  if (actor.startsWith("expense-agent")) return "Automatic approval";
  return actor.replace(/ <G[A-Z0-9]+>$/, "");
}

/** The few event names that don't read as plain words on their own. */
const ACTIONS: Record<string, string> = {
  "member.allowlisted": "Wallet can now be paid",
  "member.registered": "Wallet set up",
  "payroll.item_paid": "Payslip paid",
  "payroll.item_failed": "Payslip payment failed",
  "payroll.run_created": "Pay run prepared",
  "payroll.run_closed": "Pay run closed",
  "payroll.approved": "Pay run approved on chain",
  "workspace.operators_retried": "Automatic payments set up again",
  "expense.submitted": "Claim submitted",
  "expense.approved": "Claim approved",
  "expense.rejected": "Claim rejected",
  "expense.paid": "Claim paid",
  "expense.payment_failed": "Claim payment failed",
  "expense.sealed": "Claim sealed",
  "expense.approval_cancelled": "Claim needs approval again",
  "sealed.enabled": "Sealed claims turned on",
  "workspace.created": "Company created",
};
const actionText = (action: string) => ACTIONS[action] ?? sentence(action.replace(/[._]/g, " "));

const HIDDEN_KEYS = new Set(["tx", "run", "userId", "uploadId"]);
const STELLAR_ADDR = /\bG[A-Z2-7]{55}\b/g;
const CONTRACT_ID = /\bC[A-Z2-7]{55}\b/g;

/** Audit details in plain words: addresses become names, internal ids are hidden. */
function detailText(data: Record<string, unknown>, who: (a: string) => string): string {
  return Object.entries(data)
    .filter(([k, v]) => !HIDDEN_KEYS.has(k) && v !== null && v !== undefined)
    .map(([k, v]) => {
      const text = Array.isArray(v) ? v.join(", ") || "none" : String(v);
      return `${k.replace(/([A-Z])/g, " $1").toLowerCase()}: ${text.replace(STELLAR_ADDR, (a) => who(a)).replace(CONTRACT_ID, (c) => shortAddr(c))}`;
    })
    .join("; ");
}
