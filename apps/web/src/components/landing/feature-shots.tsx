import type { ReactNode } from "react";
import { Sealed } from "../ui";
import { TX, TxHash } from "./evidence";

const OPERATOR_SPENDS_30 = "3fdf3090378a3d9606885ae629730e0bec97257da785d249a5c479306f503812";

function Shot({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <figure className="m-0 rounded-2xl border border-rule bg-sheet p-5 text-sm shadow-[inset_0_1px_0_rgb(255_255_255/0.04)]">
      <ul className="m-0 list-none p-0">{children}</ul>
      <figcaption className="mt-3 border-t border-rule pt-3 text-[13px] text-ink-soft">{caption}</figcaption>
    </figure>
  );
}

function Row({ label, value, tx }: { label: ReactNode; value?: ReactNode; tx?: string }) {
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-rule py-2.5 last:border-b-0">
      <span className="min-w-0">
        {label}
        {tx ? (
          <span className="ml-2 text-[13px] text-ink-soft">
            tx <TxHash hash={tx} />
          </span>
        ) : null}
      </span>
      {value ? <span className="text-right">{value}</span> : null}
    </li>
  );
}

const Refused = ({ code }: { code: number }) => <span className="text-[13px] text-alert">refused by the contract ({code})</span>;
const Check = ({ children }: { children: ReactNode }) => <span className="text-[13px] text-ok">✓ {children}</span>;
const Pill = ({ tone, children }: { tone: "ok" | "alert"; children: ReactNode }) => (
  <span className={`rounded-full px-2 py-0.5 text-[13px] ring-1 ring-inset ${tone === "ok" ? "bg-ok-soft text-ok ring-ok/30" : "bg-alert-soft text-alert ring-alert/30"}`}>{children}</span>
);

export function PayrollShot() {
  return (
    <Shot caption="From the evidence run of 17 Dec 2026. Refused attempts fail in simulation, so they never land on chain.">
      <Row label="Owner pays Ana" value={<Sealed />} tx={TX.payAna} />
      <Row label="Owner grants the operator an allowance" tx={TX.grant} />
      <Row label="Operator pays Ana from it, without the owner" value={<Sealed />} tx={TX.operatorPaysAna} />
      <Row label="Operator replays a payment against the same allowance" value={<Refused code={3506} />} />
      <Row label="Operator submits a payment it proved before the revoke" value={<Refused code={3504} />} />
    </Shot>
  );
}

export function ExpenseShot() {
  return (
    <Shot caption="Illustration of the checks one claim goes through. The rules live in packages/core/src/policy.ts.">
      <Row label={<span className="font-medium text-ink">Blue Bottle Coffee · meals</span>} />
      <Row label="Within the per-claim and monthly limits" value={<Check>pass</Check>} />
      <Row label="Receipt file attached, not a duplicate" value={<Check>pass</Check>} />
      <Row label="Confidence at least 0.8, no field edited" value={<Check>pass</Check>} />
      <Row label="Auto-approved, paid from the expense operator's allowance" value={<Pill tone="ok">paid</Pill>} />
    </Shot>
  );
}

export function AuditorShot() {
  const rows: { tx: string; who: string; amount: string }[] = [
    { tx: TX.payAna, who: "owner → Ana", amount: "300.00" },
    { tx: TX.payRavi, who: "owner → Ravi", amount: "250.00" },
    { tx: TX.operatorPaysAna, who: "operator → Ana", amount: "300.00" },
    { tx: TX.operatorPaysRavi, who: "operator → Ravi", amount: "250.00" },
    { tx: OPERATOR_SPENDS_30, who: "operator → Ana", amount: "30.00" },
  ];
  return (
    <Shot caption="What the auditor decrypted in the evidence run of 17 Dec 2026, in tUSDC.">
      {rows.map((r) => (
        <Row key={r.tx} label={<><TxHash hash={r.tx} /> <span className="ml-1">{r.who}</span></>} value={<span className="tabular-nums">{r.amount} <span className="text-ok">✓</span></span>} />
      ))}
      <Row label="5 of 5 confidential payments decrypted" value={<span className="text-[13px] text-ok">totals match the payroll ledger</span>} />
    </Shot>
  );
}

export function AuditLogShot() {
  return (
    <Shot caption="From the evidence run of 17 Dec 2026.">
      <Row label="Audit stream registered on AuditAnchor" tx={TX.registerStream} />
      <Row label="Log head anchored at entry 43" value={<Pill tone="ok">anchored</Pill>} tx={TX.anchor} />
    </Shot>
  );
}

export function OffboardShot() {
  return (
    <Shot caption="From the evidence run of 17 Dec 2026.">
      <Row label="Ravi removed from the company allowlist" value={<Pill tone="alert">removed on chain</Pill>} tx={TX.removeRavi} />
      <Row label="Ravi tries to unwrap his balance" value={<Refused code={3602} />} />
      <Row label="Owner tries to pay Ravi" value={<Refused code={3602} />} />
    </Shot>
  );
}
