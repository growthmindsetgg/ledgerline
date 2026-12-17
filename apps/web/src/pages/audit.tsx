import { useCallback, useEffect, useState } from "react";
import { auditWorkspace, type AuditedEntry } from "@ledgerline/core";
import { Amount, Button, Notice, PageHeader, Section, StatusPill, TxLink, humanError, shortAddr, useAction } from "../components/ui";
import { api } from "../lib/api";
import { loadAuditorSecret } from "../lib/identity";
import { useSession } from "../lib/session";

interface AuditRow { seq: number; hash: string; anchoredTx: string | null; body: { actor: string; action: string; subject: string; data: Record<string, unknown>; at: string } }
interface AuditResp { verify: { ok: boolean; brokenAt: number | null; head: string }; lastAnchored: { seq: number; tx: string; hash: string } | null; rows: AuditRow[] }

export function Audit() {
  const { workspace, identity } = useSession();
  const [log, setLog] = useState<AuditResp | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [appTx, setAppTx] = useState<Map<string, { what: string; amount: string }>>(new Map());
  const [chain, setChain] = useState<AuditedEntry[] | null>(null);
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

  return (
    <div>
      <PageHeader
        title="Audit"
        lede="Every amount on the company token is encrypted to the workspace auditor key, so it can be checked against this app's books without trusting the server."
      />
      <Section
        title="On-chain payments, decrypted"
        aside={secret ? <Button onClick={() => decrypt.run()} busy={decrypt.busy}>{chain ? "Decrypt again" : "Decrypt with auditor key"}</Button> : undefined}
      >
        {!secret ? (
          <Notice>
            This browser does not hold the auditor key for {workspace.name}. The owner creates it with the workspace and shares it only inside the
            auditor invite link.
          </Notice>
        ) : chain === null ? (
          <p className="text-ink-soft">Decryption happens in this browser; the key never leaves it. The public RPC keeps about 7 days of events.</p>
        ) : chain.length === 0 ? (
          <p className="text-ink-soft">No payments in the retained event window.</p>
        ) : (
          <div className="table-wrap"><table className="ledger min-w-[42rem]">
            <thead><tr><th>Type</th><th>From</th><th>To</th><th className="num">Amount</th><th>In the app's books</th><th>Tx</th></tr></thead>
            <tbody>
              {chain.map((e, i) => {
                const rec = appTx.get(e.txHash);
                const match = rec ? BigInt(rec.amount) === e.amount : null;
                return (
                  <tr key={i}>
                    <td>{e.type === "spender_transfer" ? `operator payment (${who(e.spender!)})` : e.type}</td>
                    <td>{who(e.from)}</td>
                    <td>{who(e.to)}</td>
                    <td className="num"><Amount units={e.amount} /></td>
                    <td>
                      {rec ? (
                        <span className={match ? "text-ok" : "text-alert"}>{match ? "✓ " : "✕ amount differs: "}{rec.what}</span>
                      ) : (
                        <span className="text-ink-soft">{e.type === "deposit" || e.type === "withdraw" ? "treasury movement (public amount)" : "no matching record"}</span>
                      )}
                    </td>
                    <td><TxLink hash={e.txHash} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        )}
        {decrypt.error && <div className="mt-3"><Notice tone="error">{decrypt.error}</Notice></div>}
      </Section>

      <Section
        title="Activity log"
        aside={workspace.me.role !== "manager" ? <Button variant="quiet" onClick={() => anchor.run()} busy={anchor.busy}>Anchor on chain now</Button> : undefined}
      >
        {log && (
          <div className="mb-4">
            <Notice tone={log.verify.ok ? "ok" : "error"}>
              {log.verify.ok
                ? `Hash chain intact across ${log.rows.length} events.`
                : `Hash chain broken at event ${log.verify.brokenAt}: the log was altered after it was written.`}{" "}
              {log.lastAnchored ? <>Last anchored at event {log.lastAnchored.seq}: <TxLink hash={log.lastAnchored.tx} label="anchor transaction" />.</> : "Not anchored on chain yet."}
            </Notice>
          </div>
        )}
        {anchor.error && <div className="mb-3"><Notice tone="error">{humanError(anchor.error)}</Notice></div>}
        <div className="table-wrap"><table className="ledger chain min-w-[58rem] lg:min-w-0">
          <thead><tr><th>#</th><th>When</th><th>Who</th><th>What</th><th>Details</th></tr></thead>
          <tbody>
            {log?.rows.map((r) => (
              <tr key={r.seq}>
                <td className="whitespace-nowrap text-ink-soft tabular-nums"><span className={`chain-node ${r.anchoredTx ? "is-anchored" : ""}`} aria-hidden />{r.seq}{r.anchoredTx && <> <StatusPill status="anchored" /></>}</td>
                <td className="whitespace-nowrap">{new Date(r.body.at).toLocaleString()}</td>
                <td>{r.body.actor.replace(/ <G[A-Z0-9]+>$/, "")}</td>
                <td>{r.body.action.replace(/[._]/g, " ")}</td>
                <td className="max-w-sm text-sm text-ink-soft [overflow-wrap:anywhere]">
                  {typeof r.body.data.tx === "string" ? <TxLink hash={r.body.data.tx} /> : null}{" "}
                  {detailText(r.body.data, who)}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </Section>
    </div>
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
