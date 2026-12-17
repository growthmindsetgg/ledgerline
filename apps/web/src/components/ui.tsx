import { useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { InsufficientBalanceError, TESTNET, formatAmount } from "@ledgerline/core";

export function Button({
  variant = "primary",
  busy,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "quiet" | "danger"; busy?: boolean }) {
  const styles = {
    primary: "bg-intaglio font-semibold text-[#1a1405] shadow-[0_0_0_1px_rgb(240_195_106/0.4),0_6px_20px_-8px_rgb(240_195_106/0.55)] hover:bg-intaglio-deep disabled:bg-lift disabled:text-ink-soft disabled:hover:bg-lift",
    quiet: "border border-edge bg-sheet/60 text-ink hover:border-ink-soft hover:bg-lift disabled:opacity-45 disabled:hover:border-edge disabled:hover:bg-sheet/60",
    danger: "border border-alert/70 text-alert hover:bg-alert-soft disabled:opacity-45",
  }[variant];
  return (
    <button
      {...rest}
      disabled={rest.disabled || busy}
      className={`inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:shadow-none ${styles} ${className}`}
    >
      {busy ? <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden /> : null}
      {children}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="text-sm font-medium text-ink">{label}</span>
      <div className="mt-1.5">{children}</div>
      {hint ? <span className="mt-1 block text-xs text-ink-soft">{hint}</span> : null}
    </label>
  );
}

export const inputCls =
  "w-full rounded-lg border border-edge bg-[#0d1430] px-3 py-2 text-sm text-ink transition-colors hover:border-ink-soft focus:border-intaglio focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-intaglio disabled:opacity-60";
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={`${inputCls} ${p.className ?? ""}`} />;
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={`${inputCls} ${p.className ?? ""}`} />;

/** A tUSDC amount you are allowed to see. */
export function Amount({ units, className = "" }: { units: bigint | string | null | undefined; className?: string }) {
  if (units === null || units === undefined) return <span className="text-ink-soft">–</span>;
  return <span className={`tabular-nums ${className}`}>{formatAmount(BigInt(units))}</span>;
}

/**
 * A confidential amount. Sealed (guilloché strip) until decrypted in this
 * browser; then it opens. `units` undefined = not decrypted.
 */
export function Sealed({ units, label = "sealed on chain" }: { units?: bigint | null; label?: string }) {
  if (units === undefined || units === null) {
    return (
      <span className="sealed inline-flex min-w-24 items-center justify-center rounded-md px-2.5 py-0.5 align-middle text-xs font-medium text-seal" title="Encrypted on chain. Only the holder and the workspace auditor can read it.">
        {label}
      </span>
    );
  }
  return (
    <span className="unseal inline-flex items-baseline gap-1.5 tabular-nums" title="Decrypted in this browser">
      {formatAmount(units)}
      <span className="text-xs font-normal tracking-normal text-seal">decrypted here</span>
    </span>
  );
}

export function TxLink({ hash, label }: { hash?: string | null; label?: string }) {
  if (!hash) return null;
  return (
    <a className="tabular-nums text-intaglio underline decoration-intaglio/35 underline-offset-[3px] hover:decoration-intaglio" href={TESTNET.explorerTx(hash)} target="_blank" rel="noreferrer">
      {label ?? `${hash.slice(0, 8)}…`}
    </a>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "error" | "ok"; children: ReactNode }) {
  const styles = {
    info: "border-rule border-l-ink-soft bg-sheet/80 text-ink",
    error: "border-alert/40 border-l-alert bg-alert-soft text-[#ffc2b9]",
    ok: "border-ok/35 border-l-ok bg-ok-soft text-[#b5f0d8]",
  }[tone];
  return <div role={tone === "error" ? "alert" : "status"} className={`rounded-lg border border-l-[3px] px-3.5 py-2.5 text-sm ${styles}`}>{children}</div>;
}

export function StatusPill({ status }: { status: string }) {
  const tone: Record<string, string> = {
    paid: "bg-ok-soft text-ok ring-ok/25",
    completed: "bg-ok-soft text-ok ring-ok/25",
    registered: "bg-ok-soft text-ok ring-ok/25",
    ready: "bg-ok-soft text-ok ring-ok/25",
    accepted: "bg-ok-soft text-ok ring-ok/25",
    anchored: "bg-ok-soft text-ok ring-ok/25",
    approved: "bg-seal-soft text-seal ring-seal/25",
    flagged: "bg-seal-soft text-seal ring-seal/25",
    failed: "bg-alert-soft text-alert ring-alert/25",
    rejected: "bg-alert-soft text-alert ring-alert/25",
    partial: "bg-alert-soft text-alert ring-alert/25",
  };
  const label: Record<string, string> = { flagged: "needs review", in_progress: "in progress", allowlisted: "allowlisted" };
  return (
    <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${tone[status] ?? "bg-lift text-ink-soft ring-edge/40"}`}>
      {label[status] ?? status.replace(/_/g, " ")}
    </span>
  );
}

export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-12 first:mt-0">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-rule pb-2.5">
        <h2>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function PageHeader({ title, lede, actions }: { title: string; lede?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-10 flex flex-wrap items-end justify-between gap-4">
      <div className="max-w-2xl">
        <h1>{title}</h1>
        {lede ? <p className="mt-3 max-w-[62ch] text-[1.02rem] leading-relaxed text-ink-soft">{lede}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

/** Run an async action with busy + error state. */
export function useAction<A extends unknown[], R>(fn: (...a: A) => Promise<R>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (...a: A): Promise<R | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn(...a);
    } catch (e) {
      console.error(e);
      setError(humanError(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error, setError };
}

/** Turn chain and API errors into a sentence that says what to do. */
export function humanError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/Error\(Contract, #3504\)|DelegationNotFound/.test(m)) return "No live allowance for this operator. The owner needs to grant one on the Treasury page.";
  if (/Error\(Contract, #3505\)|DelegationExpired/.test(m)) return "The operator's allowance has expired. The owner needs to grant a new one.";
  if (e instanceof InsufficientBalanceError)
    return `Not enough confidential balance: this needs ${formatAmount(e.needed)} and ${formatAmount(e.available)} is available. Wrap more tUSDC first.`;
  if (/op_underfunded|underfunded/i.test(m)) return "Not enough public tUSDC in this account.";
  if (/op_no_trust|trustline/i.test(m)) return "This account needs a tUSDC trustline first.";
  if (/Failed to fetch|NetworkError/i.test(m)) return "Could not reach the server or the Stellar network. Check that the API is running and try again.";
  return m.split("\n")[0]!.slice(0, 240);
}

export const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
