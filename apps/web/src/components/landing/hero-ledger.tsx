import { useState } from "react";
import { Sealed } from "../ui";
import { DOCS, Ext, TX, TxHash } from "./evidence";

type View = "public" | "auditor";

/**
 * The hero visual: three real transfers from the evidence run, seen two ways.
 * Values are from deployments/judge-run.json; this is a record, not live data.
 */
const ROWS: { who: string; kind: string; tx: string; amount: string; sealed: boolean }[] = [
  { who: "Owner → Ana", kind: "Confidential transfer", tx: TX.payAna, amount: "300.00", sealed: true },
  { who: "Operator → Ana, from the owner's allowance", kind: "Spender transfer", tx: TX.operatorPaysAna, amount: "300.00", sealed: true },
  { who: "Ana unwraps to public tUSDC", kind: "Withdraw, public by design", tx: TX.anaUnwraps, amount: "100.00", sealed: false },
];

export function HeroLedger() {
  const [view, setView] = useState<View>("public");
  const opts: { v: View; label: string }[] = [
    { v: "public", label: "Public explorer" },
    { v: "auditor", label: "Your auditor" },
  ];
  return (
    <figure className="m-0 overflow-hidden rounded-2xl border border-rule bg-sheet shadow-[inset_0_1px_0_rgb(255_255_255/0.04),0_30px_80px_-40px_rgb(0_0_0/0.9)]">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-4 sm:px-5">
        <div className="flex gap-1 rounded-xl border border-rule bg-paper p-1" role="group" aria-label="View the payments as">
          {opts.map((o) => (
            <button
              key={o.v}
              type="button"
              aria-pressed={view === o.v}
              onClick={() => setView(o.v)}
              className={`min-h-[44px] cursor-pointer rounded-lg px-3.5 text-sm transition-colors ${
                view === o.v ? "bg-lift font-medium text-ink" : "text-ink-soft hover:text-ink"
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
        <span className="rounded-full border border-edge px-2.5 py-1 text-[13px] text-ink-soft">From our 17 Dec 2026 testnet evidence run</span>
      </div>
      <p className="px-4 pt-3 pb-3 text-sm text-ink-soft sm:px-5">
        {view === "public"
          ? "What anyone sees on a block explorer: who paid whom, and when."
          : "What the auditor's browser shows after decrypting with the company's auditor key."}
      </p>
      <ul className="m-0 list-none p-0">
        {ROWS.map((r) => (
          <li key={r.tx} className="grid grid-cols-[1fr_auto] items-start gap-x-4 gap-y-1 border-t border-rule px-4 py-3.5 sm:px-5">
            <span className="text-[0.95rem] text-ink">{r.who}</span>
            <span className="text-right">
              {r.sealed && view === "public" ? (
                <Sealed label="amount sealed" />
              ) : (
                <span key={view} className={`tabular-nums text-[0.95rem] font-medium ${r.sealed ? "unseal inline-block text-ink" : "text-ink"}`}>
                  {r.amount} tUSDC
                </span>
              )}
            </span>
            <span className="text-[13px] text-ink-soft">
              {r.kind} · tx <TxHash hash={r.tx} />
            </span>
            <span className="text-right text-[13px]">
              {r.sealed && view === "auditor" ? <span className="text-ok">✓ decrypted</span> : !r.sealed ? <span className="text-ink-soft">public</span> : null}
            </span>
          </li>
        ))}
      </ul>
      <figcaption className="border-t border-rule bg-rail/50 px-4 py-3 text-[13px] leading-relaxed text-ink-soft sm:px-5">
        Recorded transactions, not live data. In that run the auditor decrypted all 5 confidential payments and the totals matched the payroll ledger.{" "}
        <Ext href={DOCS.judgeRun}>Every hash from the run</Ext>
      </figcaption>
    </figure>
  );
}
