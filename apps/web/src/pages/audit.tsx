import { Fragment, useState } from "react";
import { auditWorkspace, formatAmount, type AuditedEntry } from "@ledgerline/core";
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
  StatusPill,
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
import { api } from "../lib/api";
import { loadAuditorSecret } from "../lib/identity";
import { can, useSession } from "../lib/session";

interface AuditRow { seq: number; hash: string; anchoredTx: string | null; body: { actor: string; action: string; subject: string; data: Record<string, unknown>; at: string } }
interface AuditResp { verify: { ok: boolean; brokenAt: number | null; head: string }; lastAnchored: { seq: number; tx: string; hash: string } | null; rows: AuditRow[] }
type BookRecord = { what: string; amount: string };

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
    <span className="inline-flex items-baseline justify-end gap-1.5 tabular-nums" title="Encrypted on chain, decrypted in this browser with the auditor key">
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
      api<{ period_label: string; items: { tx_hash: string | null; amount: string; display_name: string }[] }[]>(`/api/workspaces/${ws}/payroll/runs`),
      api<{ tx_hash: string | null; amount: string; vendor: string; employee_name: string }[]>(`/api/workspaces/${ws}/expenses`),
    ]);
    const names: Record<string, string> = Object.fromEntries(members.map((m) => [m.stellar_address, m.display_name]));
    names[workspace.payrollOperator] = "Payroll operator";
    names[workspace.expenseOperator] = "Expense operator";
    if (workspace.sealed) names[workspace.sealed.contract] = "Sealed claims contract";
    const appTx = new Map<string, BookRecord>();
    for (const r of runs) for (const i of r.items) if (i.tx_hash) appTx.set(i.tx_hash, { what: `Payroll ${r.period_label}, ${i.display_name}`, amount: i.amount });
    for (const e of expenses) if (e.tx_hash) appTx.set(e.tx_hash, { what: `Expense ${e.vendor}, ${e.employee_name}`, amount: e.amount });
    return { log, names, appTx };
  }, [ws, workspace]);
  const log = data?.log ?? null;
  const names = data?.names ?? {};
  const appTx = data?.appTx ?? null;

  const secret = identity && ws ? loadAuditorSecret(identity.publicKey, ws) : null;
  const decrypt = useAction(async () => {
    if (!workspace || !secret) return;
    const entries = await auditWorkspace(workspace.deployments, workspace.contracts.token, BigInt(`0x${secret}`), workspace.fromLedger);
    setChain(entries);
    setRunNo((n) => n + 1);
    const v = entries.map((e) => verdictOf(e, appTx));
    const matched = v.filter((x) => x === "match").length;
    const attention = v.filter((x) => x === "differs" || x === "unbooked").length;
    toast(
      entries.length === 0
        ? { tone: "info", text: "Decrypted with the auditor key: no payments in the last 7 days of events." }
        : !appTx
          ? { tone: "info", text: `Decrypted ${entries.length} ${entries.length === 1 ? "payment" : "payments"} with the auditor key. The books didn't load, so they aren't matched yet.` }
          : {
            tone: attention ? "info" : "ok",
            text: `Decrypted ${entries.length} ${entries.length === 1 ? "payment" : "payments"} with the auditor key: ${matched} ${matched === 1 ? "matches" : "match"} the books${attention ? `, ${attention} ${attention === 1 ? "needs" : "need"} a look` : ""}.`,
          },
    );
  });
  const anchor = useAction(async () => {
    const r = await api<{ tx: string | null }>(`/api/workspaces/${ws}/audit/anchor`, { method: "POST" });
    const fresh = await reload();
    const seq = fresh?.log.lastAnchored?.seq;
    toast({ text: seq ? `Anchored the log on Stellar, up to event ${seq}.` : "Anchored the log on Stellar.", tx: r?.tx ?? null });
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
    e.type === "spender_transfer" ? `Operator payment (${who(e.spender!)})` : e.type === "withdraw" ? "Withdrawal" : sentence(e.type);

  return (
    <div>
      <PageHeader
        title="Audit"
        help="Every amount on the company token is encrypted to the workspace auditor key, so it can be checked against this app's books without trusting the server."
        primary={secret ? <Button onClick={() => decrypt.run()} busy={decrypt.busy}>{chain ? "Decrypt again" : "Decrypt with auditor key"}</Button> : undefined}
      />
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12 lg:gap-6">
        <div className="min-w-0 lg:col-span-8">
          <section aria-labelledby="onchain-title">
            <PanelTitle
              id="onchain-title"
              title="On-chain payments"
              help={
                <>
                  Each payment on the company token is decrypted in this browser with the auditor key and matched to its payroll or expense record. The public RPC
                  keeps about 7 days of events. The owner creates the auditor key with the workspace and shares it only inside the auditor invite link.
                </>
              }
            />
            <div className="mt-2">
              {!secret ? (
                <Notice>This browser does not hold the auditor key for {workspace.name}.</Notice>
              ) : decrypt.busy ? (
                <div aria-live="polite">
                  <p role="status" className="flex flex-wrap items-center gap-2 border-t border-rule py-3 text-sm text-ink-soft">
                    <Sealed label="decrypting…" />
                    Reading the last 7 days of token events and decrypting each amount in this browser with the auditor key…
                  </p>
                  <SkeletonRows rows={3} label="Decrypting payments" />
                </div>
              ) : results === null ? (
                <p className="border-y border-rule py-4 text-sm text-ink-soft">Decrypt with the auditor key to list the payments from the last 7 days of events and match them to the books.</p>
              ) : results.length === 0 ? (
                <Empty>No payments in the last 7 days of events.</Empty>
              ) : (
                <div className={tableWrap}>
                  <table className={tableCls}>
                    <thead>
                      <tr>
                        <th className={th}>To</th>
                        <th className={`${th} hidden md:table-cell`}>In the app's books</th>
                        <th className={`${th} text-right`}>Amount</th>
                        <th className={`${th} hidden sm:table-cell`}>Tx</th>
                      </tr>
                    </thead>
                    <tbody>
                      {results.map(({ e, rec, verdict }, i) => {
                        const books =
                          verdict === "match" || verdict === "differs" ? (
                            <span className={`inline-flex items-baseline gap-1.5 ${verdict === "match" ? "text-ok" : "text-alert"}`}>
                              <MatchIcon ok={verdict === "match"} />
                              {verdict === "match" ? rec!.what : `Amount differs: ${rec!.what} (${formatAmount(BigInt(rec!.amount))} in the books)`}
                            </span>
                          ) : verdict === "unchecked" ? (
                            <span className="text-ink-soft">Not matched yet: the books didn't load</span>
                          ) : verdict === "unbooked" ? (
                            <span className="inline-flex items-baseline gap-1.5 font-medium text-warn">
                              <WarnIcon />
                              Not in the books: no payroll or expense record
                            </span>
                          ) : (
                            <span className="text-ink-soft">{e.type === "withdraw" ? `Withdrawal by ${who(e.from)}, public amount` : "Deposit, public amount"}</span>
                          );
                        return (
                          <tr key={`${runNo}-${i}`} className={`${rowHover} ${verdict === "unbooked" ? "bg-warn-soft" : ""}`}>
                            <td className={`${td} h-[60px]`}>
                              <Person name={who(e.to)} meta={`${typeLabel(e)}, from ${who(e.from)}`} />
                            </td>
                            <td className={`${td} hidden md:table-cell`}>{books}</td>
                            <td className={`${td} text-right`}>
                              <div className="font-medium">{isPublic(e) ? <Amount units={e.amount} /> : <Revealed units={e.amount} />}</div>
                              <div className="mt-1 text-xs md:hidden">{books}</div>
                              <div className="mt-1 text-xs sm:hidden"><TxLink hash={e.txHash} label="View transaction" /></div>
                            </td>
                            <td className={`${td} hidden sm:table-cell`}><TxLink hash={e.txHash} /></td>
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
            <PanelTitle id="log-title" title="Activity log" help="Each event is hashed together with the one before it, so any later edit breaks the chain. Anchoring writes the latest hash to Stellar." />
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
                      const actor = r.body.actor.replace(/ <G[A-Z0-9]+>$/, "");
                      return (
                        <Fragment key={r.seq}>
                          <tr className={`${expandable ? `cursor-pointer ${rowHover}` : ""} ${isOpen ? "bg-lift" : ""}`} onClick={expandable ? toggle : undefined}>
                            <td className={`${td} whitespace-nowrap text-ink-faint tabular-nums`}>
                              <span className="inline-flex items-center gap-2.5">
                                <span
                                  className={`size-2 shrink-0 rounded-full ${r.anchoredTx ? "bg-ok" : "border border-edge"}`}
                                  title={r.anchoredTx ? "Anchored on chain" : undefined}
                                  role={r.anchoredTx ? "img" : undefined}
                                  aria-label={r.anchoredTx ? "Anchored on chain" : undefined}
                                  aria-hidden={r.anchoredTx ? undefined : true}
                                />
                                {r.seq}
                              </span>
                            </td>
                            <td className={`${td} hidden sm:table-cell`}>
                              <Person name={actor} meta={<span className="tabular-nums md:hidden">{when}</span>} size={24} />
                            </td>
                            <td className={td}>
                              {sentence(r.body.action.replace(/[._]/g, " "))}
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
                                  {tx && <p>Transaction <TxLink hash={tx} /></p>}
                                  {r.anchoredTx && <p className="flex items-center gap-2"><StatusPill status="anchored" /><TxLink hash={r.anchoredTx} label="anchor transaction" /></p>}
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

        <div className="flex min-w-0 flex-col gap-4 sm:gap-6 lg:col-span-4">
          <section className="surface rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="integrity-title">
            <PanelTitle id="integrity-title" title="Log integrity" />
            {log ? (
              <>
                <div className="mt-3"><VerifyLine log={log} /></div>
                <dl className="mt-3 text-sm">
                  <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                    <dt className="text-ink-soft">Events</dt>
                    <dd className="font-medium tabular-nums">{log.rows.length}</dd>
                  </div>
                  <div className="flex min-h-11 items-center justify-between gap-4">
                    <dt className="text-ink-soft">Last anchored</dt>
                    <dd className="text-right">{log.lastAnchored ? <>Event {log.lastAnchored.seq}, <TxLink hash={log.lastAnchored.tx} label="view transaction" /></> : <span className="text-ink-faint">Not yet</span>}</dd>
                  </div>
                </dl>
              </>
            ) : error ? (
              <p className="mt-3 text-sm text-ink-soft">Couldn't check the log. Try again on the left.</p>
            ) : (
              <span className="skeleton mt-3 block h-5 w-48 rounded" aria-hidden />
            )}
            {canAnchor && log && (
              <div className="mt-4"><Button variant="quiet" onClick={() => anchor.run()} busy={anchor.busy}>Anchor on chain now</Button></div>
            )}
          </section>
          <section className="surface rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="key-title">
            <PanelTitle id="key-title" title="Auditor key" />
            <p className="mt-2 text-sm text-ink-soft">
              {secret ? "Held in this browser. Decrypting happens here; the key never reaches the server." : `Not in this browser. It arrives inside the auditor invite link for ${workspace.name}.`}
            </p>
            {results && results.length > 0 && !appTx && (
              <p className="mt-3 text-sm text-ink-soft">Couldn't load the books, so the {results.length} decrypted {results.length === 1 ? "payment isn't" : "payments aren't"} matched yet.</p>
            )}
            {results && results.length > 0 && appTx && (
              <dl className="mt-3 text-sm">
                <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                  <dt className="text-ink-soft">Payments decrypted</dt>
                  <dd className="font-medium tabular-nums">{results.length}</dd>
                </div>
                <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                  <dt className="text-ink-soft">Match the books</dt>
                  <dd className="font-medium text-ok tabular-nums">{matched}</dd>
                </div>
                <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                  <dt className="text-ink-soft">Amount differs</dt>
                  <dd className={`font-medium tabular-nums ${differs ? "text-alert" : ""}`}>{differs}</dd>
                </div>
                <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                  <dt className={unbooked ? "font-medium text-warn" : "text-ink-soft"}>Not in the books</dt>
                  <dd className={`font-medium tabular-nums ${unbooked ? "text-warn" : ""}`}>{unbooked}</dd>
                </div>
                <div className="flex min-h-11 items-center justify-between gap-4">
                  <dt className="text-ink-soft">Deposits and withdrawals (public)</dt>
                  <dd className="font-medium tabular-nums">{publicMoves}</dd>
                </div>
              </dl>
            )}
          </section>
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
          <span className="text-ink">Log intact across {log.rows.length} {log.rows.length === 1 ? "event" : "events"}</span>
        ) : (
          <span className="text-alert">Log broken at event {log.verify.brokenAt}: altered after it was written</span>
        )}
      </span>
    </span>
  );
}

function MatchIcon({ ok }: { ok: boolean }) {
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 self-center" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      {ok ? <path d="M3.5 8.5l3 3 6-7" strokeLinecap="round" strokeLinejoin="round" /> : <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" strokeLinecap="round" />}
    </svg>
  );
}

function WarnIcon() {
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 self-center" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
      <path d="M8 2.5l6 11H2l6-11z" strokeLinejoin="round" />
      <path d="M8 6.5v3" strokeLinecap="round" />
      <circle cx="8" cy="11.6" r=".6" fill="currentColor" stroke="none" />
    </svg>
  );
}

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
