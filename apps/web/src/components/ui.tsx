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
    primary: "bg-intaglio text-sheet hover:bg-intaglio-deep",
    quiet: "border border-rule bg-sheet text-ink hover:border-ink",
    danger: "border border-alert text-alert hover:bg-alert-soft",
  }[variant];
  return (
    <button
      {...rest}
      disabled={rest.disabled || busy}
      className={`inline-flex items-center gap-2 rounded-md px-3.5 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${styles} ${className}`}
    >
      {busy ? <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden /> : null}
      {children}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="text-sm font-medium">{label}</span>
      <div className="mt-1">{children}</div>
      {hint ? <span className="mt-1 block text-xs text-ink-soft">{hint}</span> : null}
    </label>
  );
}

const inputCls = "w-full rounded-md border border-rule bg-sheet px-3 py-2 text-sm outline-none focus:border-intaglio";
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
      <span className="sealed inline-flex min-w-24 items-center justify-center rounded px-2 py-0.5 text-xs text-seal" title="Encrypted on chain. Only the holder and the workspace auditor can read it.">
        {label}
      </span>
    );
  }
  return (
    <span className="unseal inline-flex items-baseline gap-1.5 tabular-nums" title="Decrypted in this browser">
      {formatAmount(units)}
      <span className="text-xs text-seal">decrypted here</span>
    </span>
  );
}

export function TxLink({ hash, label }: { hash?: string | null; label?: string }) {
  if (!hash) return null;
  return (
    <a className="text-intaglio underline decoration-rule underline-offset-2 hover:decoration-intaglio" href={TESTNET.explorerTx(hash)} target="_blank" rel="noreferrer">
      {label ?? `${hash.slice(0, 8)}…`}
    </a>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "error" | "ok"; children: ReactNode }) {
  const styles = { info: "border-rule bg-sheet", error: "border-alert bg-alert-soft text-alert", ok: "border-ok bg-ok-soft text-ok" }[tone];
  return <div role={tone === "error" ? "alert" : "status"} className={`rounded-md border px-3.5 py-2.5 text-sm ${styles}`}>{children}</div>;
}

export function StatusPill({ status }: { status: string }) {
  const tone: Record<string, string> = {
    paid: "bg-ok-soft text-ok",
    completed: "bg-ok-soft text-ok",
    registered: "bg-ok-soft text-ok",
    ready: "bg-ok-soft text-ok",
    approved: "bg-seal-soft text-seal",
    flagged: "bg-seal-soft text-seal",
    failed: "bg-alert-soft text-alert",
    rejected: "bg-alert-soft text-alert",
    partial: "bg-alert-soft text-alert",
  };
  const label: Record<string, string> = { flagged: "needs review", in_progress: "in progress", allowlisted: "allowlisted" };
  return (
    <span className={`inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium ${tone[status] ?? "bg-paper text-ink-soft"}`}>
      {label[status] ?? status.replace(/_/g, " ")}
    </span>
  );
}

export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-10 first:mt-0">
      <div className="mb-3 flex items-end justify-between gap-4 border-b border-ink pb-2">
        <h2>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function PageHeader({ title, lede, actions }: { title: string; lede?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-wrap items-start justify-between gap-4">
      <div className="max-w-2xl">
        <h1>{title}</h1>
        {lede ? <p className="mt-2 text-ink-soft">{lede}</p> : null}
      </div>
      {actions ? <div className="flex gap-2">{actions}</div> : null}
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
