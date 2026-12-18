import { Fragment, useCallback, useEffect, useState } from "react";
import { auditWorkspace, type AuditedEntry } from "@ledgerline/core";
import { Amount, Button, Empty, Notice, PageHeader, PanelTitle, Person, StatusPill, TxLink, humanError, rowHover, sentence, shortAddr, tableCls, tableWrap, td, th, useAction } from "../components/ui";
import { api } from "../lib/api";
import { loadAuditorSecret } from "../lib/identity";
import { useSession } from "../lib/session";

interface AuditRow { seq: number; hash: string; anchoredTx: string | null; body: { actor: string; action: string; subject: string; data: Record<string, unknown>; at: string } }
interface AuditResp { verify: { ok: boolean; brokenAt: number | null; head: string }; lastAnchored: { seq: number; tx: string; hash: string } | null; rows: AuditRow[] }

const LATEST = 20;

export function Audit() {
  const { workspace, identity } = useSession();
  const [log, setLog] = useState<AuditResp | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [appTx, setAppTx] = useState<Map<string, { what: string; amount: string }>>(new Map());
  const [chain, setChain] = useState<AuditedEntry[] | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [openSeq, setOpenSeq] = useState<number | null>(null);
  const ws = workspace?.id;

  const load = useCallback(async () => {
    if (!ws) return;
    const [a, members, runs, expenses] = await Promise.all([
      api<AuditResp>(`/api/workspaces/${ws}/audit`),
      api<{ display_name: string; stellar_address: string }[]>(`/api/workspaces/${ws}/members`),
      api<{ period_label: string; items: { tx_hash: string | null; amount: string; display_name: string }[] }[]>(`/api/workspaces/${ws}/payroll/runs`),
      api<{ tx_hash: string | null; amount: string; vendor: string; employee_name: string }[]>(`/api/workspaces/${ws}/expenses`),
    ]);
    setLog(a);
    const n: Record<string, string> = Object.fromEntries(members.map((m) => [m.stellar_address, m.display_name]));
    if (workspace) {
      n[workspace.payrollOperator] = "Payroll operator";
      n[workspace.expenseOperator] = "Expense operator";
    }
    setNames(n);
    const m = new Map<string, { what: string; amount: string }>();
    for (const r of runs) for (const i of r.items) if (i.tx_hash) m.set(i.tx_hash, { what: `Payroll ${r.period_label}, ${i.display_name}`, amount: i.amount });
    for (const e of expenses) if (e.tx_hash) m.set(e.tx_hash, { what: `Expense ${e.vendor}, ${e.employee_name}`, amount: e.amount });
    setAppTx(m);
  }, [ws, workspace]);
  useEffect(() => {
    void load();
  }, [load]);

  const secret = identity && ws ? loadAuditorSecret(identity.publicKey, ws) : null;
  const decrypt = useAction(async () => {
    if (!workspace || !secret) return;
    setChain(await auditWorkspace(workspace.deployments, workspace.contracts.token, BigInt(`0x${secret}`), workspace.fromLedger));
  });
  const anchor = useAction(async () => {
    await api(`/api/workspaces/${ws}/audit/anchor`, { method: "POST" });
    await load();
  });
  if (!workspace) return null;
  const who = (a: string) => names[a] ?? shortAddr(a);

  // Newest first; the latest 20 unless the full log is asked for.
  const rows = log ? log.rows : []; // the API returns newest first
  const shown = showAll ? rows : rows.slice(0, LATEST);

  const results = chain
    ? chain.map((e) => {
        const rec = appTx.get(e.txHash);
        return { e, rec, match: rec ? BigInt(rec.amount) === e.amount : null };
      })
    : null;
  const matched = results?.filter((r) => r.match === true).length ?? 0;
  const differs = results?.filter((r) => r.match === false).length ?? 0;
  const typeLabel = (e: AuditedEntry) => (e.type === "spender_transfer" ? `Operator payment (${who(e.spender!)})` : sentence(e.type));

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
                      {results.map(({ e, rec, match }, i) => {
                        const books = rec ? (
                          <span className={`inline-flex items-baseline gap-1.5 ${match ? "text-ok" : "text-alert"}`}>
                            <MatchIcon ok={!!match} />
                            {match ? rec.what : `Amount differs: ${rec.what}`}
                          </span>
                        ) : (
                          <span className="text-ink-faint">{e.type === "deposit" || e.type === "withdraw" ? "Treasury movement, public amount" : "No matching record"}</span>
                        );
                        return (
                          <tr key={i} className={rowHover}>
                            <td className={`${td} h-[60px]`}>
                              <Person name={who(e.to)} meta={`${typeLabel(e)}, from ${who(e.from)}`} />
                            </td>
                            <td className={`${td} hidden md:table-cell`}>{books}</td>
                            <td className={`${td} text-right`}>
                              <div className="font-medium tabular-nums"><Amount units={e.amount} /></div>
                              <div className="mt-1 text-xs md:hidden">{books}</div>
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
            <div className={`${tableWrap} mt-2`}>
              <table className={tableCls}>
                <thead>
                  <tr><th className={`${th} w-16`}>#</th><th className={`${th} hidden sm:table-cell`}>Who</th><th className={th}>What</th><th className={`${th} hidden md:table-cell`}>When</th><th className={`${th} w-12`} aria-label="Details" /></tr>
                </thead>
                <tbody>
                  {shown.map((r) => {
                    const tx = typeof r.body.data.tx === "string" ? r.body.data.tx : null;
                    const details = detailText(r.body.data, who);
                    const expandable = !!(tx || details || r.anchoredTx);
                    const isOpen = openSeq === r.seq;
                    const toggle = () => setOpenSeq(isOpen ? null : r.seq);
                    const when = new Date(r.body.at).toLocaleString();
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
                                className="-m-1.5 grid size-7 place-items-center rounded-md text-ink-faint hover:bg-lift-2 hover:text-ink"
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
                    <dd className="text-right">{log.lastAnchored ? <>Event {log.lastAnchored.seq}, <TxLink hash={log.lastAnchored.tx} label="tx" /></> : <span className="text-ink-faint">Not yet</span>}</dd>
                  </div>
                </dl>
              </>
            ) : (
              <span className="skeleton mt-3 block h-5 w-48 rounded" aria-hidden />
            )}
            {workspace.me.role !== "manager" && (
              <div className="mt-4"><Button variant="quiet" onClick={() => anchor.run()} busy={anchor.busy}>Anchor on chain now</Button></div>
            )}
          </section>
          <section className="surface rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="key-title">
            <PanelTitle id="key-title" title="Auditor key" />
            <p className="mt-2 text-sm text-ink-soft">
              {secret ? "Held in this browser. Decrypting happens here; the key never reaches the server." : `Not in this browser. It arrives inside the auditor invite link for ${workspace.name}.`}
            </p>
            {results && results.length > 0 && (
              <dl className="mt-3 text-sm">
                <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                  <dt className="text-ink-soft">Payments decrypted</dt>
                  <dd className="font-medium tabular-nums">{results.length}</dd>
                </div>
                <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                  <dt className="text-ink-soft">Match the books</dt>
                  <dd className="font-medium text-ok tabular-nums">{matched}</dd>
                </div>
                <div className="flex min-h-11 items-center justify-between gap-4">
                  <dt className="text-ink-soft">Amount differs</dt>
                  <dd className={`font-medium tabular-nums ${differs ? "text-alert" : ""}`}>{differs}</dd>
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
