import { Fragment, useMemo, useState } from "react";
import { Settings } from "lucide-react";
import { TESTNET, archiveOverHttp, auditWorkspace, formatAmount, type ArchivePage, type AuditedEntry } from "@ledgerline/core";
import { AuditorKeyPaste } from "../components/auditor-key";
import {
  Amount,
  Button,
  Card,
  CardRow,
  Empty,
  LoadError,
  LockIcon,
  Notice,
  PageHeader,
  PanelTitle,
  Person,
  RowEnd,
  Scramble,
  Sealed,
  Skeleton,
  SkeletonRows,
  TxLink,
  cols,
  fmtDate,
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
import { checkedCsv, paidTwiceIn, recordsByTx, type BookRecord, type BookRow } from "../lib/audit-books";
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
  // One light across the card when every payment matches or a stamp lands; never when something is wrong.
  const [shine, setShine] = useState(0);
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
    async () => (ws && newest !== null ? api<{ user_id: string; display_name: string; stellar_address: string }[]>(`/api/workspaces/${ws}/members`) : null),
    [ws, newest],
    { live: false },
  );
  const check = useLoad(
    async () => (ws && workspace && log ? checkWithStellar(ws, log.rows, () => readStamp(workspace.deployments.auditAnchor, ws), async () => (await fetchLog()).rows) : null),
    [ws, log],
    { live: false },
  );
  const recheck = useAction(async () => void (await check.reload()));
  const names: Record<string, string> = Object.fromEntries((people.data ?? []).flatMap((m) => [[m.stellar_address, m.display_name], [m.user_id, m.display_name]]));
  if (workspace) {
    names[workspace.payrollOperator] = "Automatic payroll";
    names[workspace.expenseOperator] = "Automatic expenses";
    if (workspace.sealed) names[workspace.sealed.contract] = workspace.sealed.payroll ? "Sealed claims and pay" : "Sealed claims";
  }
  const appTx = useMemo(() => (bookLoad.data ? recordsByTx(bookLoad.data) : null), [bookLoad.data]);
  const bookByTx = useMemo(() => new Map((bookLoad.data ?? []).map((b) => [b.hash, b])), [bookLoad.data]);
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
    const compared = matched + attention; // money added or cashed out has no record to compare with
    if (books && matched > 0 && !attention && check.data && mayStamp(check.data)) setShine((n) => n + 1);
    toast(
      entries.length === 0
        ? { tone: "info", text: "No payments yet." }
        : !books
          ? { tone: "info", text: `Opened ${entries.length} ${entries.length === 1 ? "payment" : "payments"}. Your records didn't load, so they aren't compared yet.` }
          : {
            tone: attention ? "info" : "ok",
            text: `Opened ${entries.length} ${entries.length === 1 ? "payment" : "payments"}.${compared ? ` ${matched} of ${compared} ${compared === 1 ? "matches" : "match"} your records${attention ? `, ${attention} ${attention === 1 ? "needs" : "need"} a look` : ""}.` : ""}`,
          },
    );
  });
  const anchor = useAction(async () => {
    const r = await api<{ tx: string | null }>(`/api/workspaces/${ws}/audit/anchor`, { method: "POST" });
    await reload();
    if (r?.tx) setShine((n) => n + 1);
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
  const compared = matched + differs + unbooked;
  // What the payment check found besides matches; only what there is.
  const others = (
    [
      ["Amount differs", differs, "text-alert"],
      ["Not in your records", unbooked, "text-warn"],
      ["Added or cashed out, public", publicMoves, "text-ink"],
    ] as const
  ).filter(([, n]) => n > 0);
  /** How it was sent, to go after what it was for. */
  const sentBy = (e: AuditedEntry) =>
    e.type === "spender_transfer" ? "paid automatically" : e.type === "withdraw" ? "cashed out" : e.type === "deposit" ? "money added" : `from ${who(e.from)}`;
  // A payment on chain carries no date of its own here: its record has one, and so does its entry in the log.
  const dateOf = (hash: string) => bookByTx.get(hash)?.date ?? rows.find((r) => r.body.data.tx === hash)?.body.at;
  // Every entry about a claim or payslip names the same subject, so the paid one tells what the others were for.
  const bookBySubject = new Map(rows.flatMap((r) => { const b = typeof r.body.data.tx === "string" ? bookByTx.get(r.body.data.tx) : undefined; return b ? [[r.body.subject, b] as const] : []; }));
  /** The table below as a file. It is made here: the server never sees the amounts the auditor key opened. */
  const saveCsv = () => {
    const said: Record<Verdict, string> = { match: "Matches", differs: "Amount differs", unbooked: "Not in your records", public: "Added or cashed out, public", unchecked: "Not checked" };
    const type = { deposit: "Money added", withdraw: "Cashed out" } as Record<string, string>;
    const csv = checkedCsv((results ?? []).map(({ e, rec, verdict }) => ({ date: dateOf(e.txHash)?.slice(0, 10) ?? "", type: type[e.type] ?? "Private payment", from: e.from, to: e.to, chain: e.amount, record: rec, result: said[verdict], tx: e.txHash })));
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    Object.assign(document.createElement("a"), { href: url, download: `${workspace.name} payment check.csv` }).click();
    URL.revokeObjectURL(url);
  };
  /** What an entry was about, in a few words: who was paid for what, whose wallet, which pay run or category. */
  const about = (r: AuditRow, actor: string) => {
    const d = r.body.data;
    const said = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : null);
    const book = bookBySubject.get(r.body.subject);
    if (book) return [book.label, book.name].filter(Boolean).join(", ");
    const person = names[r.body.subject];
    if (person) return person === actor ? null : person;
    return said("periodLabel") ?? said("vendor") ?? said("label") ?? (r.body.action === "policy.updated" ? sentence(r.body.subject) : null);
  };

  return (
    <div>
      <PageHeader
        title="Audit"
        primary={secret ? <Button onClick={() => decrypt.run()} busy={decrypt.busy}>{chain ? "Refresh" : "Show amounts"}</Button> : undefined}
      />

      <Card raised as="section" shine={shine} aria-labelledby="integrity-title">
        <PanelTitle
          id="integrity-title"
          title="Tamper check"
          help="A fingerprint of the log is saved on Stellar every few minutes. Your browser reads the last one there and compares it with this log. Entries newer than that aren't covered yet."
          aside={
            log && (check.error || check.data?.state === "unreachable") ? (
              <Button variant="quiet" size="sm" className="max-sm:min-h-11" onClick={() => recheck.run()} busy={recheck.busy}>Check again</Button>
            ) : canAnchor && log && check.data && mayStamp(check.data) && !(check.data.state === "matches" && check.data.after === 0 && !anchor.busy) ? (
              <Button variant="quiet" size="sm" className="max-sm:min-h-11" onClick={() => anchor.run()} busy={anchor.busy}>Stamp on Stellar now</Button>
            ) : undefined
          }
        />
        <div className="mt-3 grid gap-x-10 gap-y-4 lg:grid-cols-2">
          <div className="lg:min-h-11">
            {!log ? (
              error ? <p className="text-sm text-ink-soft">Couldn't check the log. Try again in the activity log.</p> : <Skeleton className="h-5 w-64 max-w-full" />
            ) : check.error ? (
              <CheckResult tone="open" title="Couldn't check the log" detail={check.error} />
            ) : check.data ? (
              <CheckResult {...checkWords(check.data)} />
            ) : (
              <span role="status" className="text-sm text-ink-soft">Comparing the log with Stellar…</span>
            )}
            {anchor.error && <div className="mt-3"><Notice tone="error">{humanError(anchor.error)}</Notice></div>}
          </div>
          <div className="-my-2 max-lg:border-t max-lg:border-rule max-lg:pt-2">
            <CardRow label="Last stamp on Stellar" meta={log?.lastAnchored ? `Entry ${log.lastAnchored.seq}` : undefined}>
              {log?.lastAnchored ? <TxLink hash={log.lastAnchored.tx} label="View" /> : <span className="text-ink-soft">{log ? "Not yet" : "–"}</span>}
            </CardRow>
            {secret && (
              <CardRow
                label="Payment check"
                meta={
                  others.length > 0 && appTx
                    ? others.map(([label, n, tone]) => (
                        <span key={label} className="block">
                          {label}: <span className={`font-medium tabular-nums ${tone}`}>{n}</span>
                        </span>
                      ))
                    : undefined
                }
              >
                {!results ? (
                  <span className="text-ink-soft">Not checked yet</span>
                ) : !appTx ? (
                  <span className="text-ink-soft">Not compared</span>
                ) : compared === 0 ? (
                  <span className="text-ink-soft">Nothing to compare</span>
                ) : (
                  <span className={`font-medium tabular-nums ${matched === compared ? "text-ok" : "text-ink"}`}>{matched} of {compared} match your records</span>
                )}
              </CardRow>
            )}
          </div>
        </div>
      </Card>

      <section className="mt-10" aria-labelledby="onchain-title">
        <PanelTitle id="onchain-title" title="Payments" help="Opens each private amount with the auditor key and checks it against your records."
          aside={results?.length && !decrypt.busy ? <Button variant="quiet" size="sm" className="max-sm:min-h-11" onClick={saveCsv}>Download CSV</Button> : undefined}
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
          {decrypt.error && <div className="mb-3"><Notice tone="error">{decrypt.error}</Notice></div>}
          {!secret ? (
            identity && canAnchor ? (
              <Card>
                <p className="mb-4 max-w-xl text-sm text-ink-soft">
                  This browser doesn't have the auditor key, so it can't show private amounts.{" "}
                  {workspace.me.role === "owner" ? "Paste the copy you saved when you created the company." : "Paste the key, or the invite link you were sent."}
                </p>
                <AuditorKeyPaste address={identity.publicKey} workspace={workspace} onSaved={() => setKeySaved(true)} />
              </Card>
            ) : (
              <Notice>This browser doesn't have the auditor key, so it can't show private amounts. The key comes with the auditor's invite link.</Notice>
            )
          ) : decrypt.busy ? (
            <div aria-live="polite">
              <p role="status" className="flex flex-wrap items-center gap-2 py-3 text-sm text-ink-soft">
                <Sealed label="decrypting…" />
                Reading the payments…
              </p>
              <SkeletonRows rows={Math.min(Math.max(results?.length ?? 0, 3), 12)} label="Decrypting payments" />
            </div>
          ) : results === null ? (
            <Empty action={<Button variant="quiet" size="sm" className="max-sm:min-h-11" onClick={() => decrypt.run()}>Show amounts</Button>}>Choose Show amounts to check recent payments against your records.</Empty>
          ) : results.length === 0 ? (
            <Empty>{missing !== null ? "No payments found in the history Ledgerline has saved." : "No payments yet."}</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls} aria-labelledby="onchain-title">
                <thead>
                  <tr>
                    <th scope="col" className={`${th} ${cols.name}`}>To</th>
                    <th scope="col" className={`${th} ${dateCol}`}>Date</th>
                    <th scope="col" className={`${th} ${cols.amount}`}>Amount</th>
                    <th scope="col" className={`${th} ${verdictCol}`}>Your records</th>
                    <th scope="col" className={`${th} ${viewCol}`}><span className="sr-only">Transaction</span></th>
                  </tr>
                </thead>
                <tbody>
                  {results.map(({ e, rec, verdict }, i) => {
                    // The name only when it isn't already in the row's first line.
                    const booked = rec ? (rec.name === who(e.to) ? rec.what : `${rec.what}, ${rec.name}`) : null;
                    const at = dateOf(e.txHash);
                    const date = at ? fmtDate(at) : "–";
                    const found = <Found verdict={verdict} booked={rec?.amount} />;
                    return (
                      <tr key={`${runNo}-${i}`} className={`${rowHover} ${verdict === "unbooked" ? "bg-warn-soft" : ""}`}>
                        <td className={`${td} ${cols.name}`}>
                          <Person name={who(e.to)} meta={booked ? `${booked}, ${sentBy(e)}` : sentence(sentBy(e))}>
                            <span className="block text-xs text-ink-faint tabular-nums md:hidden">{at ? date : ""}</span>
                          </Person>
                        </td>
                        <td className={`${td} ${dateCol} whitespace-nowrap text-ink-soft tabular-nums`}>{date}</td>
                        <td className={`${td} ${cols.amount}`}>
                          <div className="font-medium whitespace-nowrap">{isPublic(e) ? <Amount units={e.amount} /> : <Revealed units={e.amount} />}</div>
                          <div className="mt-0.5 text-xs lg:hidden">{found}</div>
                        </td>
                        <td className={`${td} ${verdictCol} text-[13px]`}>{found}</td>
                        <td className={`${td} ${viewCol}`}><TxLink hash={e.txHash} label="View" /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <section className="mt-10" aria-labelledby="log-title">
        <PanelTitle id="log-title" title="Activity log" />
        {error && <div className="mt-2"><LoadError what="the activity log" error={error} onRetry={() => void reload()} /></div>}
        {!log ? (
          error ? null : <div className="mt-2"><SkeletonRows rows={5} label="Loading the activity log" /></div>
        ) : (
          <div className={`${tableWrap} mt-2`}>
            <table className={tableCls} aria-labelledby="log-title">
              <thead>
                <tr>
                  <th scope="col" className={`${th} ${numberCol}`}>#</th>
                  <th scope="col" className={`${th} ${cols.name} ${phoneStart}`}>What</th>
                  <th scope="col" className={`${th} ${whoCol}`}>Who</th>
                  <th scope="col" className={`${th} ${whenCol}`}>When</th>
                  <th scope="col" className={`${th} ${cols.slot}`}><span className="sr-only">Details</span></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const tx = typeof r.body.data.tx === "string" ? r.body.data.tx : null;
                  const details = detailRows(r.body.data, who);
                  const expandable = !!(tx || details.length || r.anchoredTx);
                  const isOpen = openSeq === r.seq;
                  const toggle = () => setOpenSeq(isOpen ? null : r.seq);
                  const when = fmtDateTime(r.body.at);
                  const { name: actor, app } = actorOf(r.body.actor);
                  const subject = about(r, actor);
                  return (
                    <Fragment key={r.seq}>
                      <tr data-open={isOpen ? "" : undefined} className={`${expandable ? `cursor-pointer ${rowHover}` : ""} ${isOpen ? "bg-lift" : ""}`} onClick={expandable ? toggle : undefined}>
                        <td className={`${td} ${numberCol} whitespace-nowrap text-ink-faint tabular-nums`}>{r.seq}</td>
                        <td className={`${td} ${cols.name} ${phoneStart}`}>
                          <span className="block font-medium text-ink sm:truncate">{actionText(r.body.action)}</span>
                          {subject && <span className="block truncate text-xs text-ink-soft">{subject}</span>}
                          <span className="block text-xs text-ink-faint lg:hidden">
                            <span className="tabular-nums sm:hidden">Entry {r.seq}, </span>{actor}<span className="tabular-nums sm:hidden">, {when}</span>
                          </span>
                        </td>
                        <td className={`${td} ${whoCol}`}>
                          {app ? (
                            <span className="flex items-center gap-3">
                              <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-lift-2 text-ink-soft"><Settings className="size-3.5" /></span>
                              <span className="text-ink-soft">{actor}</span>
                            </span>
                          ) : (
                            <Person name={actor} size={24} />
                          )}
                        </td>
                        <td className={`${td} ${whenCol} whitespace-nowrap text-ink-soft tabular-nums`}>{when}</td>
                        <td className={`${td} ${cols.slot}`}>
                          {expandable && <RowEnd name={`event ${r.seq}`} open={isOpen} onToggle={toggle} controls={`event-${r.seq}`} />}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr id={`event-${r.seq}`} className="bg-lift">
                          <td colSpan={5} className="px-3">
                            <div className="fold">
                              <div>
                                <div className="space-y-2 pb-4 text-[13px] text-ink-soft [overflow-wrap:anywhere] sm:pl-12">
                                  {details.length > 0 && (
                                    <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-1 sm:grid-cols-[11rem_minmax(0,1fr)]">
                                      {details.map(([label, text]) => (
                                        <Fragment key={label}>
                                          <dt>{label}</dt>
                                          <dd className="m-0 text-ink">{text}</dd>
                                        </Fragment>
                                      ))}
                                    </dl>
                                  )}
                                  {(tx || r.anchoredTx) && (
                                    <p className="flex flex-wrap gap-x-6 gap-y-1">
                                      {tx && <TxLink hash={tx} label="View transaction" />}
                                      {r.anchoredTx && <TxLink hash={r.anchoredTx} label="View stamp on Stellar" />}
                                    </p>
                                  )}
                                </div>
                              </div>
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
          <Button variant="ghost" size="sm" className="mt-3 -ml-3 max-sm:min-h-11" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
            {showAll ? `Show latest ${LATEST}` : `Show all ${rows.length}`}
          </Button>
        )}
      </section>
    </div>
  );
}

const dateCol = "hidden w-28 md:table-cell";
const verdictCol = "hidden w-44 lg:table-cell";
const viewCol = "w-16 pl-0 text-right sm:w-24 sm:pl-3";
const numberCol = "w-12 max-sm:hidden";
/** The first cell a phone shows: the row's line starts level with its text, as it does in a table's real first cell. */
const phoneStart = "max-sm:[background-position:12px_100%]";
const whoCol = "hidden w-56 lg:table-cell";
const whenCol = "hidden w-44 sm:table-cell";

/** How one payment compares with the records. `booked` is the amount the records have. */
function Found({ verdict, booked }: { verdict: Verdict; booked?: string }) {
  if (verdict === "match") return <span className="text-ok"><MatchIcon ok />Matches</span>;
  if (verdict === "differs")
    return (
      <span className="text-alert">
        <MatchIcon ok={false} />
        Amount differs
        <span className="block">{formatAmount(BigInt(booked!))} in your records</span>
      </span>
    );
  if (verdict === "unbooked") return <span className="font-medium text-warn"><WarnIcon />Not in your records</span>;
  return <span className="text-ink-soft">{verdict === "unchecked" ? "Not compared" : "Public amount"}</span>;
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

/** Who did it: the name without the address, and the app's own helpers (`app`) by a name people know. */
function actorOf(actor: string): { name: string; app: boolean } {
  // Only a person's entry carries an address, so nobody can pass for the app by choosing one of these names.
  const person = actor.replace(/ <G[A-Z2-7]{55}>$/, "");
  if (person !== actor) return { name: person, app: false };
  if (["workspace-agent", "payment-check", "payroll-scheduler", "ledgerline"].includes(actor)) return { name: "Ledgerline", app: true };
  if (actor === "expense-agent (money set aside)") return { name: "Automatic payment", app: true };
  return { name: actor.startsWith("expense-agent") ? "Automatic approval" : actor, app: true };
}

/** The few event names that don't read as plain words on their own. */
const ACTIONS: Record<string, string> = {
  "member.allowlisted": "Wallet can now be paid",
  "member.registered": "Wallet set up",
  "ownership.changed": "Control of the company changed on Stellar",
  "ownership.restored": "The owner alone controls the company again",
  "pay.requested": "Pay change asked for",
  "pay.request_declined": "Pay change declined",
  "payroll.item_paid": "Payslip paid",
  "payroll.item_failed": "Payslip payment failed",
  "payroll.run_created": "Pay run prepared",
  "payroll.run_closed": "Pay run closed",
  "payroll.deduction_added": "Deduction from pay added",
  "payroll.deduction_removed": "Deduction from pay removed",
  "payroll.approved": "Pay run approved on chain",
  "workspace.operators_retried": "Automatic payments set up again",
  "expense.submitted": "Claim submitted",
  "caps.updated": "Spending caps changed",
  "expense.approved": "Claim approved",
  "expense.rejected": "Claim rejected",
  "expense.asked": "Manager asked to look at a claim",
  "expense.withdrawn": "Claim withdrawn",
  "expense.paid": "Claim paid",
  "expense.payment_failed": "Claim payment failed",
  "expense.sealed": "Claim sealed",
  "expense.approval_cancelled": "Claim needs approval again",
  "sealed.enabled": "Sealed claims turned on",
  "workspace.created": "Company created",
};
const actionText = (action: string) => ACTIONS[action] ?? sentence(action.replace(/[._]/g, " "));

const HIDDEN_KEYS = new Set(["tx", "run", "user", "userId", "uploadId"]);
/** The few detail names that don't read as plain words on their own. */
const DETAILS: Record<string, string> = {
  perClaimMax: "Limit per claim",
  monthlyMax: "Limit per month",
  monthlyMaxPerPerson: "Automatic limit per person a month",
  receiptRequiredOver: "Receipt needed over",
  autoApproveUnder: "Approved automatically under",
  periodLabel: "Pay run",
  payFrequency: "Paid",
  convertedFrom: "Converted from",
  failedChecks: "Checks that failed",
  aiSource: "Read by",
  cancelledInvites: "Invites cancelled",
};
const STELLAR_ADDR = /\bG[A-Z2-7]{55}\b/g;
const CONTRACT_ID = /\bC[A-Z2-7]{55}\b/g;

/** Audit details in plain words: addresses become names, internal ids are hidden. */
function detailRows(data: Record<string, unknown>, who: (a: string) => string): [label: string, text: string][] {
  return Object.entries(data)
    .filter(([k, v]) => !HIDDEN_KEYS.has(k) && v !== null && v !== undefined)
    .map(([k, v]) => {
      const text = Array.isArray(v) ? v.join(", ") || "None" : typeof v === "boolean" ? (v ? "Yes" : "No") : String(v);
      return [DETAILS[k] ?? sentence(k.replace(/([A-Z])/g, " $1").toLowerCase()), text.replace(STELLAR_ADDR, (a) => who(a)).replace(CONTRACT_ID, (c) => shortAddr(c))];
    });
}
