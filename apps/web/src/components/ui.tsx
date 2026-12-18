import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { InsufficientBalanceError, TESTNET, formatAmount } from "@ledgerline/core";

export function Button({
  variant = "primary",
  busy,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "quiet" | "danger"; busy?: boolean }) {
  const styles = {
    primary: "bg-intaglio text-white shadow-[0_1px_2px_rgb(20_22_26/0.2)] hover:bg-intaglio-deep active:bg-intaglio-press disabled:bg-lift disabled:text-ink-faint disabled:shadow-none disabled:hover:bg-lift",
    quiet: "border border-[#d5d8dd] bg-sheet text-ink shadow-[0_1px_2px_rgb(20_22_26/0.05)] hover:bg-lift disabled:opacity-50 disabled:hover:bg-sheet",
    danger: "border border-[#f1c4be] bg-sheet text-alert hover:bg-alert-soft disabled:opacity-50",
  }[variant];
  return (
    <button
      {...rest}
      disabled={rest.disabled || busy}
      className={`inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm font-medium transition-colors duration-150 disabled:cursor-not-allowed ${styles} ${className}`}
    >
      {busy ? <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden /> : null}
      {children}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="text-[13px] font-medium text-ink-soft">{label}</span>
      <div className="mt-1.5">{children}</div>
      {hint ? <span className="mt-1 block text-xs text-ink-faint">{hint}</span> : null}
    </label>
  );
}

export const inputCls =
  "w-full rounded-lg border border-edge bg-sheet px-3 py-2 text-sm text-ink transition-colors hover:border-ink-soft focus:border-seal focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-seal/40 disabled:bg-lift disabled:opacity-70";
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
export function Sealed({ units, label = "sealed on chain", className = "" }: { units?: bigint | null; label?: string; className?: string }) {
  if (units === undefined || units === null) {
    return (
      <span className={`sealed inline-flex min-w-24 items-center justify-center gap-1.5 rounded-md px-2.5 py-0.5 align-middle text-xs font-medium tracking-normal text-seal ${className}`} title="Encrypted on chain. Only the holder and the workspace auditor can read it.">
        <LockIcon className="size-3 shrink-0" />
        {label}
      </span>
    );
  }
  return (
    <span className="unseal inline-flex items-baseline gap-1.5 tabular-nums" title="Encrypted on chain, decrypted in this browser">
      {formatAmount(units)}
      <LockIcon className="size-[max(0.5em,12px)] shrink-0 self-center text-seal" />
    </span>
  );
}

export function TxLink({ hash, label }: { hash?: string | null; label?: string }) {
  if (!hash) return null;
  return (
    <a className="tabular-nums text-ink underline decoration-ink/25 underline-offset-[3px] hover:decoration-ink" href={TESTNET.explorerTx(hash)} target="_blank" rel="noreferrer">
      {label ?? `${hash.slice(0, 8)}…`}
    </a>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "error" | "ok"; children: ReactNode }) {
  const styles = {
    info: "border-rule bg-sheet text-ink-soft",
    error: "border-[#f6cdc7] bg-alert-soft text-alert",
    ok: "border-[#bfe6d1] bg-ok-soft text-ok",
  }[tone];
  return <div role={tone === "error" ? "alert" : "status"} className={`rounded-lg border px-3.5 py-2.5 text-sm ${styles}`}>{children}</div>;
}

const OK = "bg-ok-soft text-ok before:bg-ok";
const SEAL = "bg-seal-soft text-seal before:bg-seal";
const AMBER = "bg-[#fdf3e1] text-[#8a4b00] before:bg-[#c77700]";
const BAD = "bg-alert-soft text-alert before:bg-alert";

export const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

export function StatusPill({ status }: { status: string }) {
  const tone: Record<string, string> = {
    paid: OK,
    active: OK,
    live: OK,
    completed: OK,
    registered: OK,
    ready: OK,
    accepted: OK,
    anchored: OK,
    approved: SEAL,
    flagged: AMBER,
    failed: BAD,
    rejected: BAD,
    partial: BAD,
  };
  const label: Record<string, string> = { flagged: "needs review", in_progress: "in progress", allowlisted: "allowlisted" };
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium before:size-1.5 before:rounded-full before:content-[''] ${tone[status] ?? "bg-lift text-ink-soft before:bg-ink-faint"}`}>
      {sentence(label[status] ?? status.replace(/_/g, " "))}
    </span>
  );
}

export function Section({ title, help, aside, children }: { title: string; help?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-10 first:mt-0">
      <div className="mb-3 flex min-h-10 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="flex items-center gap-1.5">
          {title}
          {help ? <Info label={`About ${title}`}>{help}</Info> : null}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** Page title, an optional one-line subtitle, an optional "?" explanation, and the page's actions. */
export function PageHeader({ title, lede, help, actions }: { title: string; lede?: ReactNode; help?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-7 flex flex-wrap items-center justify-between gap-4">
      <div className="min-w-0 max-w-2xl">
        <h1 className="flex items-center gap-1.5">
          {title}
          {help ? <Info label={`About ${title}`}>{help}</Info> : null}
        </h1>
        {lede ? <div className="mt-1 text-sm text-ink-soft">{lede}</div> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export function LockIcon({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" className={className} aria-hidden>
      <rect x="3" y="7" width="10" height="7" rx="1.6" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </svg>
  );
}

/** A small "?" button that reveals an explanation. Closes on Escape, outside click or a second press. */
export function Info({ label, children, align = "start" }: { label: string; children: ReactNode; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const id = useId();
  // Fixed positioning, clamped to the viewport, so scrolling containers and dialogs never clip it.
  const place = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    const width = Math.min(352, window.innerWidth - 24);
    const preferred = align === "end" ? r.right - width : r.left - 8;
    setPos({ top: r.bottom + 8, left: Math.max(12, Math.min(preferred, window.innerWidth - width - 12)), width });
  };
  useEffect(() => {
    if (!open) return;
    place();
    const onMove = () => setOpen(false);
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  return (
    <span ref={ref} className="relative inline-flex align-middle text-base font-normal tracking-normal">
      <button
        ref={btn}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
        className="grid size-6 place-items-center rounded-full text-ink-faint transition-colors hover:bg-lift hover:text-ink"
      >
        <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
          <circle cx="8" cy="8" r="6.25" />
          <path d="M6.4 6.3a1.7 1.7 0 0 1 3.2.6c0 1.1-1.6 1.4-1.6 2.4" strokeLinecap="round" />
          <circle cx="8" cy="11.4" r=".55" fill="currentColor" stroke="none" />
        </svg>
      </button>
      {open && pos ? (
        <span
          id={id}
          role="note"
          style={{ top: pos.top, left: pos.left, width: pos.width }}
          className="pop fixed z-[60] block rounded-xl border border-rule bg-sheet p-4 text-left text-sm leading-relaxed text-ink-soft shadow-[0_12px_32px_-8px_rgb(20_22_26/0.18)]"
        >
          {children}
        </span>
      ) : null}
    </span>
  );
}

/**
 * A modal sheet built on <dialog>: focus is trapped, Escape closes, the page
 * behind is inert. `side` slides it in from the right as a drawer.
 */
export function Sheet({
  open,
  onClose,
  title,
  description,
  side = false,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  side?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // showModal focuses the Close button; start in the first field instead, as the forms' autoFocus intends.
      requestAnimationFrame(() => d.querySelector<HTMLElement>("input:not([type=file]):not([type=checkbox]), select, textarea")?.focus());
    }
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => e.target === ref.current && onClose()}
      aria-labelledby={titleId}
      className={`sheet m-0 max-h-none bg-transparent p-0 text-ink backdrop:bg-[#14161a]/30 backdrop:backdrop-blur-[1px] ${
        side ? "sheet-side ml-auto h-dvh w-full max-w-[30rem]" : "sheet-center mx-auto mt-[12vh] w-[calc(100%-2rem)] max-w-lg"
      }`}
    >
      {open ? (
        <div className={`flex flex-col border border-rule bg-sheet shadow-[0_24px_60px_-16px_rgb(20_22_26/0.28)] ${side ? "h-full border-y-0 border-r-0" : "max-h-[76vh] rounded-xl"}`}>
          <div className="flex items-start justify-between gap-4 px-6 pt-5 pb-4">
            <div>
              <h2 id={titleId} className="text-[1.05rem]">{title}</h2>
              {description ? <div className="mt-1 text-sm text-ink-soft">{description}</div> : null}
            </div>
            <button type="button" onClick={onClose} aria-label="Close" className="-mr-2 grid size-9 shrink-0 place-items-center rounded-lg text-ink-soft hover:bg-lift hover:text-ink">
              <svg viewBox="0 0 16 16" className="size-4" stroke="currentColor" strokeWidth="1.6" aria-hidden><path d="M4 4l8 8M12 4l-8 8" /></svg>
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">{children}</div>
          {footer ? <div className="flex flex-wrap justify-end gap-2 border-t border-rule bg-rail px-6 py-4">{footer}</div> : null}
        </div>
      ) : null}
    </dialog>
  );
}

/** Segmented tabs. Purely visual state: the caller renders the selected panel. */
export function Tabs<T extends string>({ value, onChange, items, label }: { value: T; onChange: (v: T) => void; items: { id: T; label: string; count?: number }[]; label: string }) {
  return (
    <div role="tablist" aria-label={label} className="inline-flex rounded-lg bg-[#e7e9ed] p-0.5">
      {items.map((it) => {
        const on = it.id === value;
        return (
          <button
            key={it.id}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(it.id)}
            className={`inline-flex min-h-9 items-center gap-2 rounded-md px-3.5 text-sm transition-colors ${on ? "bg-sheet font-medium text-ink shadow-[0_1px_2px_rgb(20_22_26/0.12)]" : "text-ink-soft hover:text-ink"}`}
          >
            {it.label}
            {it.count ? <span className={`rounded-full px-1.5 text-xs tabular-nums ${on ? "bg-intaglio text-white" : "bg-sheet text-ink-soft"}`}>{it.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/** A quiet card surface for grouping, with optional padding off for tables. */
export function Card({ children, className = "", flush = false }: { children: ReactNode; className?: string; flush?: boolean }) {
  return <div className={`surface rounded-xl ${flush ? "" : "p-5 sm:p-6"} ${className}`}>{children}</div>;
}

/** Shared table cells for tables that sit flush inside a Card. */
export const th = "px-4 py-2.5 text-left text-xs font-medium whitespace-nowrap text-ink-faint first:pl-5 last:pr-5 bg-rail";
export const td = "border-t border-rule px-4 py-3 align-top first:pl-5 last:pr-5";

/** An empty state: one line and, optionally, one action. */
export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-dashed border-[#cdd1d7] bg-sheet/70 px-5 py-5 text-sm text-ink-soft">
      <span>{children}</span>
      {action}
    </div>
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
