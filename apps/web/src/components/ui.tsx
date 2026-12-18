import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { InsufficientBalanceError, TESTNET, formatAmount } from "@ledgerline/core";

/** Pill button classes, shared with links styled as buttons. */
export type ButtonVariant = "primary" | "quiet" | "danger" | "ghost";
const BTN_BASE =
  "inline-flex min-h-9 items-center justify-center gap-2 rounded-full px-3.5 py-1.5 text-sm font-medium whitespace-nowrap transition-colors duration-[120ms] disabled:cursor-not-allowed";
const BTN_VARIANT: Record<ButtonVariant, string> = {
  primary:
    "bg-intaglio text-on-intaglio hover:bg-intaglio-deep active:bg-intaglio-press disabled:bg-veil-2 disabled:text-ink-faint disabled:hover:bg-veil-2",
  quiet: "bg-veil text-ink hover:bg-veil-2 disabled:opacity-50 disabled:hover:bg-veil",
  danger: "bg-alert-soft text-alert hover:bg-alert/20 disabled:opacity-50",
  ghost: "bg-transparent text-ink-soft hover:bg-veil hover:text-ink disabled:opacity-50",
};
export const buttonCls = (variant: ButtonVariant = "primary") => `${BTN_BASE} ${BTN_VARIANT[variant]}`;

export function Button({
  variant = "primary",
  busy,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; busy?: boolean }) {
  return (
    <button {...rest} disabled={rest.disabled || busy} className={`${buttonCls(variant)} ${className}`}>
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
  "min-h-9 w-full rounded-[10px] border border-edge bg-lift px-3 py-1.5 text-sm text-ink transition-colors duration-[120ms] hover:border-ink-faint focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-intaglio disabled:opacity-60";
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={`${inputCls} ${p.className ?? ""}`} />;
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={`${inputCls} ${p.className ?? ""}`} />;

/** A tUSDC amount you are allowed to see. */
export function Amount({ units, className = "" }: { units: bigint | string | null | undefined; className?: string }) {
  if (units === null || units === undefined) return <span className="text-ink-soft">–</span>;
  return <span className={`tabular-nums ${className}`}>{formatAmount(BigInt(units))}</span>;
}

/** A headline figure: whole part in ink, cents at 0.6em in ink-faint, tabular. */
export function Figure({ units, className = "", suffix }: { units: bigint | string; className?: string; suffix?: ReactNode }) {
  return <FigureText text={formatAmount(BigInt(units))} className={className} suffix={suffix} />;
}

/** The same, for an already formatted "1,234.56" (used while a figure scrambles or counts up). */
export function FigureText({ text, className = "", suffix }: { text: string; className?: string; suffix?: ReactNode }) {
  const [whole, cents] = text.split(".");
  return (
    <span className={`figure ${className}`}>
      {whole}
      {cents !== undefined ? <span className="cents">.{cents}</span> : null}
      {suffix ? <span className="ml-1.5 text-[0.4em] font-medium tracking-normal text-ink-faint">{suffix}</span> : null}
    </span>
  );
}

const prefersReducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * Plays a short digit scramble into `text` when mounted (the decrypt reveal),
 * then settles. Under reduced motion it renders the text at once (with a fade).
 */
export function Scramble({
  text,
  duration = 500,
  className = "",
  render,
}: { text: string; duration?: number; className?: string; render?: (shown: string) => ReactNode }) {
  const [shown, setShown] = useState(() => (prefersReducedMotion() ? text : text.replace(/\d/g, "0")));
  useEffect(() => {
    if (prefersReducedMotion()) {
      setShown(text);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      // Settle left to right: characters before the cursor are final.
      const settled = Math.floor(t * text.length);
      setShown(
        text
          .split("")
          .map((ch, i) => (i < settled || !/\d/.test(ch) ? ch : String(Math.floor(Math.random() * 10))))
          .join(""),
      );
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [text, duration]);
  return (
    <span className={`unseal tabular-nums ${className}`}>
      <span aria-hidden>{render ? render(shown) : shown}</span>
      <span className="sr-only">{text}</span>
    </span>
  );
}

/**
 * A confidential amount. Sealed (lock and •••• USDC in seal violet) until
 * decrypted in this browser; then it scrambles open. `units` undefined = not
 * decrypted. `label` replaces "•••• USDC" with a state such as "decrypting…".
 */
export function Sealed({ units, label, className = "" }: { units?: bigint | null; label?: string; className?: string }) {
  const sealed = units === undefined || units === null;
  // Scramble only on the sealed -> revealed transition, not for values that were already readable when mounted.
  const wasSealed = useRef(sealed);
  const reveal = useRef(false);
  if (!sealed && wasSealed.current) reveal.current = true;
  wasSealed.current = sealed;
  if (sealed) {
    return (
      <span
        className={`inline-flex items-center gap-1.5 rounded-full bg-seal-soft px-2.5 py-0.5 align-middle text-xs font-medium tracking-normal whitespace-nowrap text-seal ${className}`}
        title="Encrypted on chain. Only the holder and the workspace auditor can read it."
      >
        <LockIcon className="size-3 shrink-0" />
        {label ?? (
          <>
            <span aria-hidden className="tracking-[0.12em]">••••</span>
            <span className="sr-only">Sealed amount,</span> USDC
          </>
        )}
      </span>
    );
  }
  const text = formatAmount(units);
  return (
    <span className="inline-flex items-baseline gap-1.5 tabular-nums" title="Encrypted on chain, decrypted in this browser">
      {reveal.current ? <Scramble text={text} /> : text}
      <LockIcon className="size-[max(0.5em,12px)] shrink-0 self-center text-seal" />
    </span>
  );
}

export function TxLink({ hash, label }: { hash?: string | null; label?: string }) {
  if (!hash) return null;
  return (
    <a
      className={`${label ? "" : "font-mono text-[0.92em]"} tabular-nums text-ink underline decoration-ink/25 underline-offset-[3px] hover:decoration-ink`}
      href={TESTNET.explorerTx(hash)}
      target="_blank"
      rel="noreferrer"
    >
      {label ?? `${hash.slice(0, 8)}…`}
    </a>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "error" | "ok"; children: ReactNode }) {
  const styles = {
    info: "border-rule bg-card text-ink-soft",
    error: "border-alert/30 bg-alert-soft text-alert",
    ok: "border-ok/30 bg-ok-soft text-ok",
  }[tone];
  return <div role={tone === "error" ? "alert" : "status"} className={`rounded-xl border px-3.5 py-2.5 text-sm ${styles}`}>{children}</div>;
}

const OK = "bg-ok-soft text-ok before:bg-ok";
const WARN = "bg-warn-soft text-warn before:bg-warn";
const BAD = "bg-alert-soft text-alert before:bg-alert";
const NEUTRAL_STRONG = "bg-veil-2 text-ink before:bg-ink";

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
    approved: NEUTRAL_STRONG,
    flagged: WARN,
    pending: WARN,
    failed: BAD,
    rejected: BAD,
    partial: BAD,
  };
  const label: Record<string, string> = { flagged: "needs review", in_progress: "in progress", allowlisted: "allowlisted" };
  return (
    <span
      className={`inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap before:size-1.5 before:rounded-full before:content-[''] ${tone[status] ?? "bg-veil text-ink-soft before:bg-ink-faint"}`}
    >
      {sentence(label[status] ?? status.replace(/_/g, " "))}
    </span>
  );
}

/** An initials avatar on lift-2, its letter tinted by a hue derived from the name. */
export function Initials({ name, size = 28, square = false }: { name: string; size?: number; square?: boolean }) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = ((words[0]?.[0] ?? "?") + (words.length > 1 ? (words[words.length - 1]?.[0] ?? "") : "")).toUpperCase();
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <span
      aria-hidden
      className={`grid shrink-0 place-items-center bg-lift-2 font-medium ${square ? "rounded-lg" : "rounded-full"}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4), color: `oklch(0.84 0.07 ${h})` }}
    >
      {letters}
    </span>
  );
}

export function Section({ title, help, aside, children }: { title: string; help?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-10 first:mt-0">
      <div className="mb-3 flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="flex items-center gap-1.5 text-[15px] font-medium text-ink">
          {title}
          {help ? <Info label={`About ${title}`}>{help}</Info> : null}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/**
 * Page title, an optional "?" explanation, and the page's actions. `primary` is the one yellow action:
 * on a phone it sits full width under the title, with the secondary `actions` as a row of smaller pills.
 */
export function PageHeader({ title, lede, help, actions, primary }: { title: string; lede?: ReactNode; help?: ReactNode; actions?: ReactNode; primary?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 lg:mb-8">
      <div className="min-w-0 max-w-2xl">
        <h1 className="flex items-center gap-1.5">
          {title}
          {help ? <Info label={`About ${title}`}>{help}</Info> : null}
        </h1>
        {lede ? <div className="mt-0.5 text-sm text-ink-soft">{lede}</div> : null}
      </div>
      {actions || primary ? (
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          {primary ? <div className="order-first w-full sm:order-last sm:w-auto max-sm:[&>*]:min-h-11! max-sm:[&>*]:w-full">{primary}</div> : null}
          {actions ? <div className="flex flex-wrap items-center gap-2 max-sm:[&>*]:min-h-8! max-sm:[&>*]:px-3! max-sm:[&>*]:text-[13px]!">{actions}</div> : null}
        </div>
      ) : null}
    </header>
  );
}

/** A card's title row: 14/500 title, optional "?" and something on the right. */
export function PanelTitle({ id, title, help, aside }: { id?: string; title: ReactNode; help?: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <h2 id={id} className="flex items-center gap-1.5 text-sm font-medium text-ink">
        {title}
        {help ? <Info label={`About ${typeof title === "string" ? title : "this"}`}>{help}</Info> : null}
      </h2>
      {aside}
    </div>
  );
}

/** A person in a table row: initials avatar, name, and a second line (role, email or address). */
export function Person({ name, meta, size = 28 }: { name: string; meta?: ReactNode; size?: number }) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <Initials name={name} size={size} />
      <span className="min-w-0">
        <span className="block truncate font-medium text-ink">{name}</span>
        {meta ? <span className="block text-xs text-ink-faint">{meta}</span> : null}
      </span>
    </span>
  );
}

export type LifeStep = { title: string; meta?: ReactNode; state: "done" | "current" | "todo" };

/** A lifecycle as equal 3px segments with a title and a meta line under each (done ink, current yellow, upcoming veil). */
export function Lifecycle({ steps, label }: { steps: LifeStep[]; label: string }) {
  const word = { done: "Done", current: "Current step", todo: "Not yet" };
  return (
    <ol
      aria-label={label}
      className="m-0 grid list-none grid-cols-2 gap-x-2 gap-y-5 p-0 md:[grid-template-columns:repeat(var(--n),minmax(0,1fr))]"
      style={{ "--n": steps.length } as CSSProperties}
    >
      {steps.map((s, i) => (
        <li key={i} aria-current={s.state === "current" ? "step" : undefined} className="min-w-0">
          <span aria-hidden className={`block h-[3px] rounded-full ${s.state === "done" ? "bg-ink" : s.state === "current" ? "bg-intaglio" : "bg-veil-2"}`} />
          <div className={`mt-3 text-[13px] font-medium ${s.state === "todo" ? "text-ink-soft" : "text-ink"}`}>
            {s.title}
            <span className="sr-only">, {word[s.state]}</span>
          </div>
          {s.meta ? <div className="mt-0.5 text-xs text-ink-faint">{s.meta}</div> : null}
        </li>
      ))}
    </ol>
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
        className="grid size-6 place-items-center rounded-full text-ink-faint transition-colors duration-[120ms] hover:bg-veil hover:text-ink"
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
          className="pop fixed z-[60] block rounded-xl border border-edge bg-lift-2 p-4 text-left text-[13px] leading-relaxed text-ink-soft"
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
      className={`sheet m-0 max-h-none bg-transparent p-0 text-ink ${
        side ? "sheet-side ml-auto h-dvh w-full max-w-[30rem]" : "sheet-center mx-auto mt-[12vh] w-[calc(100%-2rem)] max-w-lg"
      }`}
    >
      {open ? (
        <div className={`flex flex-col border border-edge bg-sheet ${side ? "h-full border-y-0 border-r-0 border-l-rule" : "max-h-[76vh] rounded-2xl"}`}>
          <div className={`flex min-h-14 items-start justify-between gap-4 px-6 pt-4 ${side ? "border-b border-rule pb-3.5" : "pb-3"}`}>
            <div className="pt-1">
              <h2 id={titleId} className="text-base font-semibold tracking-[-0.01em] text-ink">{title}</h2>
              {description ? <div className="mt-1 text-sm text-ink-soft">{description}</div> : null}
            </div>
            <button type="button" onClick={onClose} aria-label="Close" className="-mr-2 grid size-9 shrink-0 place-items-center rounded-full text-ink-soft transition-colors duration-[120ms] hover:bg-veil hover:text-ink">
              <svg viewBox="0 0 16 16" className="size-4" stroke="currentColor" strokeWidth="1.6" aria-hidden><path d="M4 4l8 8M12 4l-8 8" /></svg>
            </button>
          </div>
          <div className={`min-h-0 flex-1 overflow-y-auto px-6 pb-6 ${side ? "pt-5" : ""}`}>{children}</div>
          {footer ? <div className="flex flex-wrap justify-end gap-2 border-t border-rule bg-sheet px-6 py-4">{footer}</div> : null}
        </div>
      ) : null}
    </dialog>
  );
}

/** Segmented tabs. Purely visual state: the caller renders the selected panel. */
export function Tabs<T extends string>({ value, onChange, items, label }: { value: T; onChange: (v: T) => void; items: { id: T; label: string; count?: number }[]; label: string }) {
  return (
    <div role="tablist" aria-label={label} className="inline-flex rounded-[10px] bg-lift p-0.5">
      {items.map((it) => {
        const on = it.id === value;
        return (
          <button
            key={it.id}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(it.id)}
            className={`inline-flex min-h-8 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors duration-[120ms] ${on ? "bg-lift-2 text-ink" : "text-ink-soft hover:text-ink"}`}
          >
            {it.label}
            {it.count ? <span className={`rounded-full px-1.5 text-xs tabular-nums ${on ? "bg-veil-2 text-ink" : "bg-veil text-ink-soft"}`}>{it.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/** A card one step above the panel: hairline, radius 14, no shadow. `flush` drops the padding for tables. */
export function Card({ children, className = "", flush = false }: { children: ReactNode; className?: string; flush?: boolean }) {
  return <div className={`surface rounded-[14px] ${flush ? "" : "p-5 min-[1600px]:p-6"} ${className}`}>{children}</div>;
}

/**
 * Calm tables with no outer card: they sit on the panel, 36px header, 52px rows, hairlines between rows.
 * Wrap them in `tableWrap` so the first column lines up with the page edge while row hovers reach past it.
 */
export const tableWrap = "-mx-3";
export const tableCls = "w-full border-collapse text-sm";
export const th = "h-9 border-b border-rule px-3 text-left align-middle text-xs font-medium whitespace-nowrap text-ink-soft";
export const td = "h-[52px] border-b border-rule px-3 py-2.5 align-middle";
export const rowHover = "transition-colors duration-[120ms] hover:bg-lift";

/** An empty state: one line and, optionally, one action. */
export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-[14px] border border-dashed border-edge px-5 py-5 text-sm text-ink-soft">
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
