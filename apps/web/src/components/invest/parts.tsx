/** Small pieces shared by the Invest sheets and the positions card. */
import { useEffect, useId, useState, type ReactNode } from "react";
import { formatAmount, healthLevel, parseAmount } from "@ledgerline/core";
import { Field, Input, parseAmountInput } from "../ui";
import type { Line } from "./types";

const HEALTH = {
  safe: { word: "Safe", cls: "bg-ok-soft text-ok before:bg-ok" },
  watch: { word: "Watch", cls: "bg-warn-soft text-warn before:bg-warn" },
  risk: { word: "At risk", cls: "bg-alert-soft text-alert before:bg-alert" },
} as const;

/** How safe a loan is, in a word. The bands are `healthLevel` in core. */
export function HealthPill({ bps }: { bps: bigint }) {
  const h = HEALTH[healthLevel(bps)];
  return (
    <span className={`inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap shadow-[inset_0_1px_0_var(--pill-hi)] before:size-1.5 before:rounded-full before:content-[''] ${h.cls}`}>
      {h.word}
    </span>
  );
}

/**
 * A worked-out value to the nearest cent. `formatAmount` cuts off instead, and the pool rounds a deposit
 * down by a ten-millionth, so 1,000 just lent would read 999.99.
 */
export const toCent = (units: bigint) => units + 50_000n;
export const valueText = (units: bigint) => formatAmount(toCent(units));

/** The figures a person is about to sign for. */
export function Summary({ lines, label }: { lines: Line[]; label: string }) {
  return (
    <dl aria-label={label} className="well rounded-xl border border-rule bg-well px-3.5 py-1 text-sm">
      {lines.map((l) => (
        <div key={l.label} className="flex min-h-9 items-center justify-between gap-4 border-b border-rule py-1.5 last:border-b-0">
          <dt className="text-ink-soft">{l.label}</dt>
          <dd className={`m-0 text-right tabular-nums ${l.strong ? "font-medium text-ink" : "text-ink"}`}>{l.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Settings most people never touch, folded away. `force` opens it when something inside needs fixing, and it then stays open. */
export function Advanced({ force = false, children }: { force?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(force);
  const id = useId();
  useEffect(() => {
    if (force) setOpen(true);
  }, [force]);
  return (
    <div>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)} className="-ml-1 inline-flex min-h-9 items-center gap-1 rounded px-1 text-[13px] font-medium text-ink-soft hover:text-ink">
        Advanced
        <svg viewBox="0 0 16 16" aria-hidden className={`size-3.5 transition-transform duration-[120ms] ${open ? "rotate-180" : ""}`} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>
      <div id={id} hidden={!open} className="mt-2 space-y-4">
        {children}
      </div>
    </div>
  );
}

/** Units as an editable decimal without trailing zeros: 12500000n is "1.25". */
export function editable(units: bigint): string {
  const s = units.toString().padStart(8, "0");
  return `${s.slice(0, -7)}.${s.slice(-7)}`.replace(/\.?0+$/, "");
}

/** The typed amount in units, or what is wrong with it. Empty is null units and no error. */
export function readAmount(text: string): { units: bigint | null; error: string | null } {
  const p = parseAmountInput(text);
  if (p.error) return { units: null, error: p.error };
  if (!p.value || p.value === ".") return { units: null, error: null };
  try {
    return { units: parseAmount(p.value.startsWith(".") ? `0${p.value}` : p.value.replace(/\.$/, "")), error: null };
  } catch {
    return { units: null, error: "Enter a plain amount, like 250 or 12.50." };
  }
}

/** An amount field with the balance it draws on and a button that fills it in. */
export function AmountField({
  label,
  value,
  onChange,
  error,
  hint,
  max,
  maxLabel = "Max",
  disabled,
  optional,
}: {
  label: string;
  value: string;
  /** `all` is true when the button filled it in: keep that, because a balance with interest moves on. */
  onChange: (v: string, all: boolean) => void;
  error?: string | null;
  hint?: ReactNode;
  max?: bigint | null;
  maxLabel?: string;
  disabled?: boolean;
  optional?: boolean;
}) {
  const [touched, setTouched] = useState(false);
  return (
    <div className="relative">
      <Field label={label} hint={hint} error={touched || value ? error : null} optional={optional}>
        <Input inputMode="decimal" autoComplete="off" placeholder="0" value={value} onChange={(e) => onChange(e.target.value, false)} onBlur={() => setTouched(true)} disabled={disabled} className="tabular-nums" />
      </Field>
      {max !== undefined && max !== null && max > 0n ? (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange(editable(max), true)}
          className="absolute top-0 right-0 min-h-6 rounded px-1 text-[13px] font-medium text-ink-soft underline decoration-ink/25 underline-offset-[3px] hover:text-ink hover:decoration-ink disabled:opacity-60"
        >
          {maxLabel}
          <span className="sr-only"> for {label}</span>
        </button>
      ) : null}
    </div>
  );
}

/** Said when public tUSDC runs short: most people's money sits in the private balance. */
export function NeedPublic({ none, onWithdraw }: { none?: boolean; onWithdraw: () => void }) {
  return (
    <>
      {none ? "You need public tUSDC for this." : "Not enough public tUSDC."}{" "}
      <button type="button" onClick={onWithdraw} className="font-medium underline underline-offset-[3px]">
        Move some from your private balance
      </button>
    </>
  );
}
