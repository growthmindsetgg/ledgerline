import { Fragment, useMemo, useState } from "react";
import { TESTNET, archiveOverHttp, auditWorkspace, formatAmount, type ArchivePage, type AuditedEntry } from "@ledgerline/core";
import { AuditorKeyPaste } from "../components/auditor-key";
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
import { api } from "../lib/api";
import { findAuditorKey } from "../lib/auditor-key";
import { paidTwiceIn, recordsByTx, type BookRecord, type BookRow } from "../lib/audit-books";
import { checkWithStellar, mayStamp, readStamp, type LogCheck, type LogEntry } from "../lib/audit-stamp";
import { can, useSession } from "../lib/session";

interface AuditRow extends LogEntry { anchoredTx: string | null; body: LogEntry["body"] & { data: Record<string, unknown> } }
interface AuditResp { lastAnchored: { seq: number; tx: string; hash: string } | null; rows: AuditRow[] }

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

  // Each part loads on its own, so one that fails doesn't take the others with it.
  const fetchLog = () => api<AuditResp>(`/api/workspaces/${ws}/audit`);
  const fetchBooks = () => api<BookRow[]>(`/api/workspaces/${ws}/books`);
  const { data, error, reload } = useLoad(async () => (ws ? fetchLog() : null), [ws]);
  const log = data ?? null;
  // Every payment and every approved wallet is written to the log, so names and books load again only when it has grown.
  const newest = log ? (log.rows[0]?.hash ?? "") : error ? "" : null;
  const bookLoad = useLoad(async () => (ws && newest !== null ? fetchBooks() : null), [ws, newest], { live: false });
  const people = useLoad(
    async () => (ws && newest !== null ? api<{ display_name: string; stellar_address: string }[]>(`/api/workspaces/${ws}/members`) : null),
    [ws, newest],
    { live: false },
  );
  const check = useLoad(
    async () => (ws && workspace && log ? checkWithStellar(ws, log.rows, () => readStamp(workspace.deployments.auditAnchor, ws), async () => (await fetchLog()).rows) : null),
    [ws, log],
    { live: false },
  );
  const recheck = useAction(async () => void (await check.reload()));
  const names: Record<string, string> = Object.fromEntries((people.data ?? []).map((m) => [m.stellar_address, m.display_name]));
  if (workspace) {
    names[workspace.payrollOperator] = "Automatic payroll";
    names[workspace.expenseOperator] = "Automatic expenses";
    if (workspace.sealed) names[workspace.sealed.contract] = workspace.sealed.payroll ? "Sealed claims and pay" : "Sealed claims";
  }
  const appTx = useMemo(() => (bookLoad.data ? recordsByTx(bookLoad.data) : null), [bookLoad.data]);
  const twice = useMemo(() => paidTwiceIn(bookLoad.data ?? []), [bookLoad.data]);

  const secret = identity && workspace ? findAuditorKey(identity.publicKey, workspace) : null;
  const [, setKeySaved] = useState(false); // draws the page again once a pasted key is stored
  const [missing, setMissing] = useState<number | null>(null);
  const decrypt = useAction(async () => {
    if (!workspace || !secret) return;
    // An archive for this read only: the shared one forgets what was missing when the wallet reads next.
    const history = archiveOverHttp((path) => api<ArchivePage>(path));
    const entries = await auditWorkspace(workspace.deployments, workspace.contracts.token, BigInt(`0x${secret}`), workspace.fromLedger, TESTNET, history);
    // Loaded after the payments, so a payment made a moment ago has its record too.
    const rows = await fetchBooks().catch(() => null);
    if (rows) bookLoad.setData(rows);
    const books = rows ? recordsByTx(rows) : appTx;
    setChain(entries);
    setMissing(history.missingBefore);
    setRunNo((n) => n + 1);
    const v = entries.map((e) => verdictOf(e, books));
    const matched = v.filter((x) => x === "match").length;
    const attention = v.filter((x) => x === "differs" || x === "unbooked").length;
    toast(
      entries.length === 0
        ? { tone: "info", text: "No payments yet." }
        : !books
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
              {bookLoad.error && !bookLoad.data && <div className="mb-3"><LoadError what="your records of payments" error={bookLoad.error} onRetry={() => void bookLoad.reload()} /></div>}
              {people.error && !people.data && <div className="mb-3"><LoadError what="the names of your team, so some show as wallet addresses" error={people.error} onRetry={() => void people.reload()} /></div>}
              {twice.map((t) => (
                <div key={t.txs[0]} className="mb-3">
                  <Notice>
                    {t.name} was paid {t.txs.length} times for {t.period}. Check that this was meant.{" "}
                    {t.txs.map((h, i) => <span key={h} className="mr-3"><TxLink hash={h} label={`Payment ${i + 1}`} /></span>)}
                  </Notice>
                </div>
              ))}
              {results !== null && missing !== null && (
                <div className="mb-3"><Notice>Some of this company's first payments are missing here: the network had already dropped them when Ledgerline started keeping copies.</Notice></div>
              )}
              {!secret ? (
                identity && canAnchor ? (
                  <div className="border-t border-rule pt-4">
                    <p className="mb-4 text-sm text-ink-soft">
                      This browser doesn't have the auditor key, so it can't show private amounts.{" "}
                      {workspace.me.role === "owner" ? "Paste the copy you saved when you created the company." : "Paste the key, or the invite link you were sent."}
                    </p>
                    <AuditorKeyPaste address={identity.publicKey} workspace={workspace} onSaved={() => setKeySaved(true)} />
                  </div>
                ) : (
                  <Notice>This browser doesn't have the auditor key, so it can't show private amounts. The key comes with the auditor's invite link.</Notice>
                )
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
                <Empty>{missing !== null ? "No payments found in the history Ledgerline has saved." : "No payments yet."}</Empty>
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
            <PanelTitle id="integrity-title" title="Tamper check" help="A fingerprint of the log is saved on Stellar every few minutes. Your browser reads the last one there and compares it with this log. Entries newer than that aren't covered yet." />
            {log ? (
              <>
                <div className="mt-3">
                  {check.error ? (
                    <CheckResult tone="open" title="Couldn't check the log" detail={check.error} />
                  ) : check.data ? (
                    <CheckResult {...checkWords(check.data)} />
                  ) : (
                    <span role="status" className="text-sm text-ink-soft">Comparing the log with Stellar…</span>
                  )}
                </div>
                {(check.error || check.data?.state === "unreachable") && (
                  <div className="mt-3"><Button variant="quiet" size="sm" onClick={() => recheck.run()} busy={recheck.busy}>Check again</Button></div>
                )}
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
            {canAnchor && log && check.data && mayStamp(check.data) && (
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

/** What the tamper check found, and no more than it found. "open" = nothing wrong, but nothing confirmed either. */
type CheckWords = { tone: "ok" | "open" | "alert"; title: string; detail?: string };
function checkWords(c: LogCheck): CheckWords {
  const dont = "Don't rely on this log until you know why.";
  switch (c.state) {
    case "matches":
      return {
        tone: "ok",
        title: c.seq === 1 ? "Entry 1 matches the stamp on Stellar" : `Entries 1 to ${c.seq} match the stamp on Stellar`,
        detail: c.after === 0 ? undefined : c.after === 1 ? `Entry ${c.seq + 1} is newer and not stamped yet.` : `Entries ${c.seq + 1} to ${c.seq + c.after} are newer and not stamped yet.`,
      };
    case "stamp-differs":
      return { tone: "alert", title: `Entry ${c.seq} doesn't match its stamp on Stellar`, detail: `That entry, or one before it, isn't what was stamped. ${dont}` };
    case "stamped-missing":
      return { tone: "alert", title: `Entry ${c.seq} was stamped on Stellar but is missing here`, detail: `This log stops before the entry that was stamped. ${dont}` };
    case "changed":
      return { tone: "alert", title: `Entry ${c.seq} was changed after it was written`, detail: dont };
    case "missing":
      return { tone: "alert", title: `Entry ${c.seq} is missing from the log`, detail: dont };
    case "no-stamp":
      return { tone: "open", title: "Not stamped on Stellar yet", detail: "The entries agree with each other, but nothing outside Ledgerline confirms them yet." };
    case "stamp-gone":
      return { tone: "open", title: "No stamp found on Stellar", detail: `This log says entry ${c.seq} was stamped, but the stamp contract has none for this company. Only the log itself was checked: its entries agree with each other.` };
    case "unreachable":
      return { tone: "open", title: "Couldn't read the stamp on Stellar", detail: "Only the log itself was checked: its entries agree with each other." };
  }
}

function CheckResult({ tone, title, detail }: CheckWords) {
  return (
    <div role="status" className="text-sm">
      <span className="flex items-baseline gap-2">
        <span className={`size-2 shrink-0 translate-y-[-1px] self-center rounded-full ${tone === "ok" ? "bg-ok" : tone === "alert" ? "bg-alert" : "bg-warn"}`} aria-hidden />
        <span className={tone === "alert" ? "text-alert" : "text-ink"}>{title}</span>
      </span>
      {detail && <p className="mt-1 text-ink-soft">{detail}</p>}
    </div>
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
  // Only a person's entry carries an address, so nobody can pass for the app by choosing one of these names.
  const person = actor.replace(/ <G[A-Z2-7]{55}>$/, "");
  if (person !== actor) return person;
  if (["workspace-agent", "payment-check", "payroll-scheduler"].includes(actor)) return "Ledgerline";
  return actor.startsWith("expense-agent") ? "Automatic approval" : actor;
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
