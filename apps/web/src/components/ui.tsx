import { cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, type SelectHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Check, ChevronDown, ChevronRight, Copy, Ellipsis } from "lucide-react";
import { Link } from "react-router-dom";
import { InsufficientBalanceError, TESTNET, formatAmount } from "@ledgerline/core";
import { onLive, sameData } from "../lib/live";

/**
 * Pill button classes, shared with links styled as buttons. The finish (bevel, press-down,
 * the yellow key's sweep, disabled, busy and forced-colours states) lives in `.btn` / `.btn-*` in index.css,
 * in the components layer, so sizing utilities a caller adds still win.
 */
export type ButtonVariant = "primary" | "quiet" | "danger" | "ghost";
const BTN_BASE = "btn inline-flex items-center justify-center gap-2 rounded-full font-medium whitespace-nowrap disabled:cursor-not-allowed aria-disabled:cursor-not-allowed";
const BTN_SIZE = { md: "min-h-9 px-3.5 py-1.5 text-sm", sm: "min-h-8 px-3 py-1 text-[13px]" } as const;
export type ButtonSize = keyof typeof BTN_SIZE;
const BTN_VARIANT: Record<ButtonVariant, string> = {
  primary: "btn-primary",
  quiet: "btn-quiet",
  danger: "btn-danger",
  ghost: "btn-ghost",
};
export const buttonCls = (variant: ButtonVariant = "primary", size: ButtonSize = "md") => `${BTN_BASE} ${BTN_SIZE[size]} ${BTN_VARIANT[variant]}`;

/**
 * `busy` keeps the focus: the button stays in the page's order as aria-disabled and swallows presses, where a
 * disabled one would throw the focus back to the top. The press is cancelled too, so it can't submit a form.
 */
export function Button({
  variant = "primary",
  size = "md",
  busy,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize; busy?: boolean }) {
  const { onClick, disabled, ...b } = rest;
  return (
    <button
      {...b}
      disabled={disabled}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={
        busy
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
            }
          : onClick
      }
      className={`${buttonCls(variant, size)} ${className}`}
    >
      {busy ? <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden /> : null}
      {children}
    </button>
  );
}

const CONTROLS = new Set(["input", "select", "textarea", "button"]);
/**
 * A labelled form field. The label holds only its own words, tied to the control by id, so a press on the hint or
 * the error does nothing. `error` is announced and tied to the control with aria-describedby and aria-invalid (the
 * single child gets those props). A child that wraps several controls becomes a named group instead: label each one inside.
 */
export function Field({ label, hint, error, optional, children }: { label: string; hint?: ReactNode; error?: string | null; optional?: boolean; children: ReactNode }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const describedBy = [errId, hintId].filter(Boolean).join(" ") || undefined;
  const el = isValidElement<{ id?: string; role?: string; "aria-labelledby"?: string; "aria-describedby"?: string; "aria-invalid"?: boolean }>(children) ? children : null;
  const group = !el || (typeof el.type === "string" && !CONTROLS.has(el.type));
  const controlId = el?.props.id ?? id;
  const labelId = `${id}-label`;
  const child = !el
    ? children
    : group
      ? cloneElement(el, { role: "group", "aria-labelledby": labelId, "aria-describedby": describedBy })
      : cloneElement(el, { id: controlId, "aria-describedby": describedBy, "aria-invalid": error ? true : undefined });
  return (
    <div>
      <label id={labelId} htmlFor={group ? undefined : controlId} className="inline-block text-[13px] font-medium text-ink-soft">
        {label}
        {optional ? <span className="font-normal text-ink-faint"> (optional)</span> : null}
      </label>
      <div className="mt-1.5">{child}</div>
      {error ? <span id={errId} role="alert" className="mt-1 block text-xs text-alert">{error}</span> : null}
      {hint ? <span id={hintId} className="mt-1 block text-xs text-ink-faint">{hint}</span> : null}
    </div>
  );
}

export const inputCls =
  "well min-h-11 w-full sm:min-h-9 rounded-[10px] border border-field bg-well px-3 py-1.5 text-base text-ink transition-colors sm:text-sm duration-[120ms] hover:border-ink-faint focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-intaglio aria-invalid:border-alert disabled:opacity-60";
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={`${inputCls} ${p.className ?? ""}`} />;
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={`${inputCls} ${p.className ?? ""}`} />;

/** An amount of tUSDC to type: the unit sits inside at the right, and phones show the number keys. Goes straight inside a Field. */
export const AmountInput = ({ className = "", ...p }: InputHTMLAttributes<HTMLInputElement>) => (
  <div className="relative">
    <Input inputMode="decimal" placeholder="0.00" autoComplete="off" {...p} className={`pr-16 text-right tabular-nums ${className}`} />
    <span aria-hidden className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-ink-faint">tUSDC</span>
  </div>
);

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

export const prefersReducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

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
 * A confidential amount. Sealed (lock and •••• tUSDC in seal violet) until
 * decrypted in this browser; then it scrambles open. `units` undefined = not
 * decrypted. `label` replaces "•••• tUSDC" with a state such as "decrypting…".
 * `title` says who can read it: the usual one is about a payment, and fewer people can read a wallet's balance.
 */
export function Sealed({
  units,
  label,
  title = "Private. Only the person paid, the owner and managers, the auditor and the Ledgerline server can see this amount.",
  className = "",
}: {
  units?: bigint | null;
  label?: string;
  title?: string;
  className?: string;
}) {
  const sealed = units === undefined || units === null;
  // Scramble only on the sealed -> revealed transition, not for values that were already readable when mounted.
  const wasSealed = useRef(sealed);
  const reveal = useRef(false);
  if (!sealed && wasSealed.current) reveal.current = true;
  wasSealed.current = sealed;
  if (sealed) {
    return (
      <span
        className={`seal-capsule inline-flex items-center gap-1.5 rounded-full bg-seal-soft px-2.5 py-0.5 align-middle text-xs font-medium tracking-normal whitespace-nowrap text-seal ${className}`}
        title={title}
      >
        <LockIcon className="size-3 shrink-0" />
        {label ?? (
          <>
            <span aria-hidden className="tracking-[0.12em]">••••</span>
            <span className="sr-only">Sealed amount,</span> tUSDC
          </>
        )}
      </span>
    );
  }
  const text = formatAmount(units);
  return (
    <span className="inline-flex items-baseline gap-1.5 tabular-nums" title="Private. Other people on the network can't see this amount.">
      {reveal.current ? <Scramble text={text} /> : text}
      <LockIcon className="size-[max(0.5em,12px)] shrink-0 self-center text-seal" />
    </span>
  );
}

/**
 * A whole number of units that rolls from its last value to a new one, in `ms`. The first value never rolls, so
 * call it only where the number is known. Reduced motion: the new value at once.
 */
export function useRoll(units: bigint, ms = 400): bigint {
  const [v, setV] = useState(units);
  const shown = useRef(units);
  useEffect(() => {
    const from = shown.current;
    if (from === units) return;
    if (prefersReducedMotion()) {
      shown.current = units;
      setV(units);
      return;
    }
    let f = 0;
    const t0 = performance.now();
    const step = (t: number) => {
      const p = Math.min(1, Math.max(0, (t - t0) / ms));
      const e = 1 - (1 - p) ** 3;
      shown.current = p === 1 ? units : from + ((units - from) * BigInt(Math.round(e * 1000))) / 1000n;
      setV(shown.current);
      if (p < 1) f = requestAnimationFrame(step);
    };
    f = requestAnimationFrame(step);
    return () => cancelAnimationFrame(f);
  }, [units, ms]);
  return v;
}

/**
 * Counts how often a known balance went up while the page was open: `<Card raised shine={useRise(total)}>` plays the
 * light once for each. The first value, a value that comes back after "unknown" unchanged, and a fall don't count.
 */
export function useRise(units: bigint | null | undefined): number {
  const last = useRef<bigint | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (units === null || units === undefined) return;
    const before = last.current;
    last.current = units;
    if (before !== null && units > before) setN((x) => x + 1);
  }, [units]);
  return n;
}

const NONE: ReadonlySet<string> = new Set();
/** The keys whose signature is new or different. */
export function changedKeys(before: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): Set<string> {
  return new Set([...now].filter(([k, s]) => before.get(k) !== s).map(([k]) => k));
}
/**
 * The ids that are new or changed since the last load, for 0.9 s: give those rows `row-changed`. The first load
 * never counts. Pass the whole list, not the filtered one, or a change of filter lights every row.
 */
export function useChanged<T>(rows: readonly T[] | null | undefined, key: (r: T) => string, sig: (r: T) => string): ReadonlySet<string> {
  const seen = useRef<Map<string, string> | null>(null);
  const [changed, setChanged] = useState(NONE);
  useEffect(() => {
    if (!rows) return;
    const now = new Map(rows.map((r) => [key(r), sig(r)]));
    const old = seen.current;
    seen.current = now;
    if (!old) return;
    const ids = changedKeys(old, now);
    if (!ids.size) return;
    setChanged(ids);
    window.setTimeout(() => setChanged((c) => (c === ids ? NONE : c)), 900);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);
  return changed;
}

const FIGURE = "block text-[32px] leading-[40px] sm:text-[40px] sm:leading-[44px]";
/**
 * A private balance as the headline of its card: large whole part, quiet cents, small tUSDC. Sealed dots until it is
 * known, with `state` saying why to a screen reader. `reveal` scrambles it open the first time (pages do that once per
 * session). After that a new balance rolls to its value; a screen reader only ever gets the final one.
 */
export function BalanceFigure({ units, reveal = false, state = "Sealed amount", className = "" }: { units: bigint | null | undefined; reveal?: boolean; state?: string; className?: string }) {
  if (units === null || units === undefined)
    return (
      <span className={`${FIGURE} font-medium text-seal ${className}`}>
        <span aria-hidden className="inline-flex items-center gap-2.5">
          <LockIcon className="size-6 sm:size-7" />
          <span className="tracking-[0.08em]">••••</span>
          <span className="text-[0.4em]">tUSDC</span>
        </span>
        <span className="sr-only">{state}</span>
      </span>
    );
  return <KnownBalance units={units} reveal={reveal} className={className} />;
}
function KnownBalance({ units, reveal, className }: { units: bigint; reveal: boolean; className: string }) {
  const v = useRoll(units);
  const first = useRef(units);
  const moved = useRef(false);
  if (units !== first.current) moved.current = true;
  const cls = `${FIGURE} ${className}`;
  if (reveal && !moved.current) return <Scramble text={formatAmount(units)} className={cls} render={(t) => <FigureText text={t} suffix="tUSDC" />} />;
  return (
    <span className={`${cls} tabular-nums`}>
      <span aria-hidden><FigureText text={formatAmount(v)} suffix="tUSDC" /></span>
      <span className="sr-only">{formatAmount(units)} tUSDC</span>
    </span>
  );
}

export function TxLink({ hash, label, name }: { hash?: string | null; label?: string; /** For screen readers, where many links share a label. */ name?: string }) {
  if (!hash) return null;
  return (
    <a
      className={`${label ? "" : "font-mono text-[0.92em]"} relative inline-block before:absolute before:-inset-x-1 before:-inset-y-2.5 max-sm:before:-inset-y-3 tabular-nums text-ink underline decoration-ink/25 underline-offset-[3px] hover:decoration-ink`}
      href={TESTNET.explorerTx(hash)}
      target="_blank"
      rel="noreferrer"
      aria-label={name}
    >
      {label ?? `${hash.slice(0, 8)}…`}
    </a>
  );
}

/** The same link as a small arrow, for lists where the words would only add noise. */
export function TxIcon({ hash, what }: { hash: string; what: string }) {
  return (
    <a
      className="relative ml-1 inline-flex align-[-2px] text-ink-faint before:absolute before:-inset-2.5 hover:text-ink"
      href={TESTNET.explorerTx(hash)}
      target="_blank"
      rel="noreferrer"
      title="See this payment on Stellar"
      aria-label={`See ${what} on Stellar`}
    >
      <ArrowUpRight className="size-3.5" aria-hidden />
    </a>
  );
}

/** `tx` adds a link to the transaction the notice is about (for a failed action: `useAction`'s `tx`). */
export function Notice({ tone = "info", tx, children }: { tone?: "info" | "error" | "ok" | "warn"; tx?: string | null; children: ReactNode }) {
  const styles = {
    info: "border-rule bg-card text-ink-soft",
    error: "border-alert/30 bg-alert-soft text-alert",
    ok: "border-ok/30 bg-ok-soft text-ok",
    warn: "border-warn/30 bg-warn-soft text-ink",
  }[tone];
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`rounded-xl border px-3.5 py-2.5 text-sm ${styles}`}>
      {children}
      {tx ? <div className="mt-1"><TxLink hash={tx} label="See the transaction on Stellar" /></div> : null}
    </div>
  );
}

const OK = "bg-ok-soft text-ok before:bg-ok";
const WARN = "bg-warn-soft text-warn before:bg-warn";
const BAD = "bg-alert-soft text-alert before:bg-alert";
const NEUTRAL_STRONG = "bg-veil-2 text-ink before:bg-ink";

export const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

const STATUS_LABEL: Record<string, string> = { needs_approval: "wallet to approve", to_confirm: "to confirm", not_paid: "not paid yet", flagged: "needs review", completed: "paid" };
export const statusText = (status: string) => sentence(STATUS_LABEL[status] ?? status.replace(/_/g, " "));

const SETTLED = new Set(["paid", "active", "completed", "cancelled", "offboarded", "withdrawn"]);
/** A status in a list: plain words when nothing is left to do, a coloured pill only where someone has to look. */
export const Status = ({ status }: { status: string }) => (SETTLED.has(status) ? <span className="text-[13px] whitespace-nowrap text-ink-soft">{statusText(status)}</span> : <StatusPill status={status} />);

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
    needs_approval: WARN,
    to_confirm: WARN,
    not_paid: WARN,
    setting_up: WARN,
    failed: BAD,
    rejected: BAD,
    partial: BAD,
  };
  return (
    <span
      className={`pill-dot inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap shadow-[inset_0_1px_0_var(--pill-hi)] before:size-1.5 before:rounded-full before:content-[''] ${tone[status] ?? "bg-veil text-ink-soft before:bg-ink-faint"}`}
    >
      {statusText(status)}
    </span>
  );
}

/** A claim's status for its pill: approved but not paid is unfinished business, so it doesn't read as a plain "Approved". */
export const claimStatus = (c: { status: string; payment_error?: string | null; withdrawn_at?: string | null }) => (c.withdrawn_at ? "withdrawn" : c.status === "approved" && c.payment_error ? "not_paid" : c.status);

/** The server's reason for a decision, without the prefix the status pill already says, starting with a capital. */
export const plainReason = (reason: string) => sentence(reason.replace(/^(Needs approval|Rejected): /i, ""));

/** An initials avatar on lift-2 (a grey chip in light, see .initials), its letter tinted by a hue derived from the name; the lightness flips per theme. */
export function Initials({ name, size = 28, square = false }: { name: string; size?: number; square?: boolean }) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = ((words[0]?.[0] ?? "?") + (words.length > 1 ? (words[words.length - 1]?.[0] ?? "") : "")).toUpperCase();
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <span
      aria-hidden
      className={`initials grid shrink-0 place-items-center bg-lift-2 font-medium ${square ? "rounded-lg" : "rounded-full"}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4), color: `oklch(var(--initials-l) var(--initials-c) ${h})` }}
    >
      {letters}
    </span>
  );
}

export function Section({ title, help, aside, children }: { title: string; help?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-10 first:mt-0">
      <div className="mb-3 flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex items-center gap-1">
          <h2 className="text-[15px] font-medium text-ink">{title}</h2>
          {help ? <Info label={`About ${title}`}>{help}</Info> : null}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** The browser tab's title while a page is open. */
export function usePageTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · Ledgerline`;
    return () => {
      document.title = "Ledgerline";
    };
  }, [title]);
}

/**
 * Page title, an optional "i" explanation, and the page's actions: at most two buttons, the yellow `primary` last.
 * On a phone they share one full-width row under the title.
 */
export function PageHeader({ title, lede, help, actions, primary }: { title: string; lede?: ReactNode; help?: ReactNode; actions?: ReactNode; primary?: ReactNode }) {
  usePageTitle(title);
  return (
    <header className="mb-6 flex flex-wrap items-start justify-between gap-4 lg:mb-8">
      <div className="min-w-0 max-w-2xl">
        <div className="flex min-h-9 items-center gap-2">
          <h1>
            <span className="text-lit">{title}</span>
          </h1>
          {help ? <Info label={`About ${title}`}>{help}</Info> : null}
        </div>
        {lede ? <div className="mt-0.5 text-sm text-ink-soft">{lede}</div> : null}
      </div>
      {actions || primary ? (
        <div className="flex flex-wrap items-center gap-2 max-sm:w-full max-sm:[&>*]:min-h-11! max-sm:[&>*]:flex-1">
          {actions}
          {primary}
        </div>
      ) : null}
    </header>
  );
}

/** A card's title row: 15/500 title, an optional icon and "i", and one thing on the right (a CardLink, a small button, a status). */
export function PanelTitle({ id, title, icon, help, aside }: { id?: string; title: ReactNode; icon?: ReactNode; help?: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-4">
      <div className="flex min-w-0 items-center gap-1">
        <h2 id={id} className="flex min-w-0 items-center gap-1.5 text-[15px] font-medium text-ink">
          {title}
          {icon}
        </h2>
        {help ? <Info label={`About ${typeof title === "string" ? title : "this"}`}>{help}</Info> : null}
      </div>
      {aside}
    </div>
  );
}

/** The quiet link at the right of a card's title: "Open treasury". Give it as PanelTitle's `aside`. */
export function CardLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="relative -mr-2 inline-flex min-h-8 shrink-0 before:absolute before:inset-x-0 before:-inset-y-1.5 sm:before:hidden items-center gap-0.5 rounded-full px-2 text-[13px] whitespace-nowrap text-ink-soft transition-colors duration-[120ms] hover:bg-veil hover:text-ink">
      {children}
      <ChevronRight className="size-3.5" aria-hidden />
    </Link>
  );
}

/** One line in a side card: what it is, an optional small line under it, and the value or button at the right. */
export function CardRow({ label, meta, children }: { label: ReactNode; meta?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule py-2 last:border-b-0">
      <div className="min-w-0 text-sm">
        <div className="text-ink">{label}</div>
        {meta ? <div className="text-xs text-ink-faint">{meta}</div> : null}
      </div>
      {children ? <div className="shrink-0 text-right text-sm">{children}</div> : null}
    </div>
  );
}

/**
 * A person in a table row: initials (from `sm`), name, and a second line (role, email or address). A long name gets two
 * lines on a phone. `children` go under that: what the hidden columns would have shown.
 */
export function Person({ name, meta, size = 28, children }: { name: string; meta?: ReactNode; size?: number; children?: ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <span className="shrink-0 max-sm:hidden"><Initials name={name} size={size} /></span>
      <span className="min-w-0">
        <span className="font-medium text-ink max-sm:line-clamp-2 sm:block sm:truncate">{name}</span>
        {meta ? <span className="block text-xs text-ink-faint">{meta}</span> : null}
        {children}
      </span>
    </span>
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

/**
 * Close something that floats: on a press outside `ref` and on Escape, which goes no further, so a sheet around it stays
 * open; the focus returns to `trigger`. `moves`: also when the page scrolls or resizes, for anything placed once.
 */
export function useDismiss(open: boolean, close: () => void, ref: RefObject<HTMLElement | null>, trigger?: RefObject<HTMLElement | null>, moves = false) {
  const act = useRef(close);
  act.current = close;
  useEffect(() => {
    if (!open) return;
    const onMove = () => act.current();
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && act.current();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      act.current();
      trigger?.current?.focus();
    };
    if (moves) {
      window.addEventListener("resize", onMove);
      window.addEventListener("scroll", onMove, true);
    }
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, moves]);
}

/** The items of a menu that can be reached now: not disabled, and not hidden at this width. */
const menuItems = (menu: HTMLElement) => Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')).filter((el) => el.offsetParent !== null);
/** Arrow keys, Home and End inside a `role="menu"`. */
export function menuKeys(e: ReactKeyboardEvent<HTMLElement>) {
  const items = menuItems(e.currentTarget);
  if (!items.length) return;
  const i = items.indexOf(document.activeElement as HTMLElement);
  let next = -1;
  if (e.key === "ArrowDown") next = (i + 1) % items.length;
  else if (e.key === "ArrowUp") next = i <= 0 ? items.length - 1 : i - 1;
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = items.length - 1;
  if (next < 0) return;
  e.preventDefault();
  items[next]?.focus();
}

/** Put a popover beside its button, inside the window: above when it fits there, else below, where it covers what comes next. */
function placeBeside(el: HTMLElement, button: HTMLElement, align: "start" | "end") {
  el.showPopover?.();
  const r = button.getBoundingClientRect();
  // Lined up with the button's end, unless that would lay it over the side menu.
  const fits = r.right - el.offsetWidth >= (button.closest("main")?.getBoundingClientRect().left ?? 0);
  const left = align === "end" && fits ? r.right - el.offsetWidth : r.left - 8;
  const above = r.top - 6 - el.offsetHeight;
  el.style.left = `${Math.max(12, Math.min(left, window.innerWidth - el.offsetWidth - 12))}px`;
  el.style.top = `${above >= 12 ? above : Math.max(12, Math.min(r.bottom + 6, window.innerHeight - el.offsetHeight - 12))}px`;
}

export interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Only below `sm`, where the row's own button is hidden. */
  phoneOnly?: boolean;
}
/** The "…" at the end of a row: everything but the row's one main action. `name` is whose row it is. */
export function MoreMenu({ name, items }: { name: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  useDismiss(open, () => setOpen(false), ref, btn, true);
  // In the browser's top layer, like Info, so no table or sheet can clip it.
  useLayoutEffect(() => {
    if (!open || !menu.current || !btn.current) return;
    placeBeside(menu.current, btn.current, "end");
    menuItems(menu.current)[0]?.focus({ preventScroll: true });
  }, [open]);
  if (!items.length) return null;
  return (
    <span
      ref={ref}
      onBlur={(e) => e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && setOpen(false)}
      className={`relative inline-flex ${items.every((it) => it.phoneOnly) ? "sm:hidden" : ""}`}
    >
      <button
        ref={btn}
        type="button"
        aria-label={`More for ${name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        className={slotCls}
      >
        <Ellipsis className="size-4" aria-hidden />
      </button>
      {open ? (
        <div
          ref={menu}
          id={id}
          role="menu"
          aria-label={`More for ${name}`}
          popover="manual"
          onKeyDown={(e) => {
            // From the button, so the browser's own Tab goes on from there.
            if (e.key === "Tab") {
              btn.current?.focus();
              setOpen(false);
            } else menuKeys(e);
          }}
          onClick={(e) => e.stopPropagation()}
          className="pop fixed inset-auto z-[60] m-0 block min-w-44 rounded-xl border border-edge bg-lift-2 p-1.5 text-left"
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              disabled={it.disabled}
              onClick={() => {
                // Focus first: a sheet that this opens gives it back to the button when it closes.
                btn.current?.focus();
                setOpen(false);
                it.onSelect();
              }}
              className={`flex min-h-10 w-full items-center rounded-lg px-2.5 text-left text-sm whitespace-nowrap outline-none hover:bg-veil focus-visible:bg-veil focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-intaglio disabled:opacity-50 ${it.danger ? "text-alert" : "text-ink"} ${it.phoneOnly ? "sm:hidden" : ""}`}
            >
              {it.label}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}

/** The 32px slot at the end of a row. The part you can press is 44px. */
const slotCls =
  "relative grid size-8 shrink-0 place-items-center rounded-full text-ink-soft transition-colors duration-[120ms] before:absolute before:-inset-1.5 before:content-[''] hover:bg-veil hover:text-ink aria-expanded:bg-veil aria-expanded:text-ink";
/**
 * The end of a table row: at most one quiet small button, then one 32px slot, either a "…" menu or a chevron that opens
 * the row. The button is hidden on a phone, so repeat it as a `phoneOnly` item, or inside the opened row. The slot keeps
 * its place when it is empty, so the buttons of a table line up.
 */
export function RowEnd({ name, action, menu, open = false, onToggle, controls }: { name: string; action?: ReactNode; menu?: MenuItem[]; open?: boolean; onToggle?: () => void; controls?: string }) {
  return (
    <div className="flex items-center justify-end gap-2">
      {action ? <span className="max-sm:hidden">{action}</span> : null}
      {menu?.length ? (
        <MoreMenu name={name} items={menu} />
      ) : onToggle ? (
        <button
          type="button"
          aria-label={`Details for ${name}`}
          aria-expanded={open}
          aria-controls={open ? controls : undefined}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
          className={slotCls}
        >
          <ChevronDown className={`size-4 transition-transform duration-150 ${open ? "rotate-180" : ""}`} aria-hidden />
        </button>
      ) : (
        <span aria-hidden className="size-8 shrink-0" />
      )}
    </div>
  );
}

/** A whole wallet address in groups of four, with a copy button: for dialogs where someone has to check it. */
export function Address({ value }: { value: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const t = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false); // no clipboard on a page without https
    }
  };
  return (
    <div className="rounded-xl border border-rule bg-well px-3 py-2.5">
      <div className="grid grid-cols-4 gap-x-3 gap-y-1 font-mono text-sm text-ink sm:grid-cols-7" aria-hidden>
        {(value.match(/.{1,4}/g) ?? []).map((g, i) => (
          <span key={i}>{g}</span>
        ))}
      </div>
      <span className="sr-only">{value}</span>
      <Button variant="ghost" size="sm" className="mt-1.5 -ml-2" onClick={() => void copy()}>
        {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        <span role="status">{copied === null ? "Copy address" : copied ? "Copied" : "Couldn't copy"}</span>
      </Button>
    </div>
  );
}

/**
 * The small "i" beside a title: one or two plain sentences, shown on press. It closes on Escape (before any
 * sheet around it), on a press outside, on scroll, on a second press, and when focus moves on. The drawn circle is 16px; the target is 40px.
 */
export function Info({ label, children, align = "start" }: { label: string; children: ReactNode; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const id = useId();
  // In the browser's top layer, so no card, table or sheet can clip it; kept inside the window, above the button when there is room.
  useLayoutEffect(() => {
    if (open && tip.current && btn.current) placeBeside(tip.current, btn.current, align);
  }, [open, align]);
  useDismiss(open, () => setOpen(false), ref, undefined, true);
  return (
    <span
      ref={ref}
      onBlur={(e) => e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && setOpen(false)}
      className="relative inline-flex align-middle text-base font-normal tracking-normal"
    >
      <button
        ref={btn}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        className="relative grid size-6 place-items-center rounded-full text-ink-faint transition-colors duration-[120ms] before:absolute before:-inset-2.5 before:rounded-full before:content-[''] hover:bg-veil hover:text-ink aria-expanded:bg-veil aria-expanded:text-ink"
      >
        <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
          <circle cx="8" cy="8" r="6.25" />
          <path d="M8 7.4v3.7" strokeLinecap="round" />
          <circle cx="8" cy="5" r=".8" fill="currentColor" stroke="none" />
        </svg>
      </button>
      {/* The live region is always there, so a screen reader reads the text out when it appears. */}
      <span role="status" className="contents">
        {open ? (
          <span
            ref={tip}
            id={id}
            popover="manual"
            onClick={(e) => e.stopPropagation()}
            className="pop fixed inset-auto z-[60] m-0 block w-[min(18rem,calc(100vw-1.5rem))] rounded-xl border border-edge bg-lift-2 px-3.5 py-3 text-left text-[13px] leading-relaxed font-normal whitespace-normal text-ink-soft"
          >
            {children}
          </span>
        ) : null}
      </span>
    </span>
  );
}

/** What `useConfirm` asks. */
export interface Question {
  title: string;
  body: ReactNode;
  /** The button that goes ahead, e.g. "Stop plan". */
  yes: string;
  /** The safe button, where "Cancel" could be read as the action itself: "Keep invite", "Keep subscription". */
  no?: string;
  onYes: () => void;
}

/** Ask before something that can't be undone, in the app's own dialog: `const [ask, dialog] = useConfirm()`. */
export function useConfirm(): [(q: Question) => void, ReactNode] {
  const [q, setQ] = useState<Question | null>(null);
  const close = () => setQ(null);
  const dialog = (
    <Sheet
      open={!!q}
      onClose={close}
      title={q?.title ?? ""}
      footer={
        <>
          <Button variant="quiet" data-autofocus onClick={close}>{q?.no ?? "Cancel"}</Button>
          <Button
            variant="danger"
            onClick={() => {
              const go = q?.onYes;
              close();
              go?.();
            }}
          >
            {q?.yes ?? ""}
          </Button>
        </>
      }
    >
      <p className="text-sm text-ink-soft">{q?.body}</p>
    </Sheet>
  );
  return [setQ, dialog];
}

/** The modal dialogs open now, the top one last. Escape is for the top one, and toasts are drawn inside it. */
let dialogs: HTMLDialogElement[] = [];
const dialogWatchers = new Set<() => void>();
const setDialogs = (next: HTMLDialogElement[]) => {
  dialogs = next;
  for (const fn of dialogWatchers) fn();
};
/** Say that a modal <dialog> has opened. Call what it returns when the dialog closes. */
export function dialogOpened(d: HTMLDialogElement): () => void {
  setDialogs([...dialogs, d]);
  return () => setDialogs(dialogs.filter((x) => x !== d));
}
const topDialog = () => dialogs.at(-1) ?? null;
const watchDialogs = (fn: () => void) => {
  dialogWatchers.add(fn);
  return () => void dialogWatchers.delete(fn);
};

function showSheet(d: HTMLDialogElement) {
  d.showModal();
  // showModal focuses the Close button. Start at what the page marked, else in the first field, else on the first
  // button of the footer (Cancel), so Enter never repeats something by accident.
  requestAnimationFrame(() => {
    for (const s of ["[data-autofocus]", ":is(input:not([type=file]):not([type=checkbox]):not([type=radio]), select, textarea):not(:disabled)", "[data-sheet-footer] :is(button:not(:disabled), a[href])"]) {
      const el = d.querySelector<HTMLElement>(s);
      if (el) return el.focus();
    }
  });
}

/**
 * A modal sheet built on <dialog>: focus is trapped and the page behind is inert. `side` slides it in from
 * the right as a drawer. Close, Escape and a press outside ask the page through `onClose`; the sheet closes
 * only when `open` turns false, so a page can keep it open while it works. A press outside does nothing once
 * something was typed. Put the actions in `footer` (Cancel, then the action; a red alternative at the far left with
 * `mr-auto`) and what went wrong in `error`: it shows right above them, whatever the scroll position.
 */
export function Sheet({
  open,
  onClose,
  title,
  help,
  description,
  side = false,
  children,
  error,
  tx,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Shown behind a small "i" beside the title. */
  help?: ReactNode;
  description?: ReactNode;
  side?: boolean;
  children: ReactNode;
  /** What went wrong, and the transaction it is about (`useAction`'s `error` and `tx`). */
  error?: string | null;
  tx?: string | null;
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const typed = useRef(false);
  const ask = useRef(onClose);
  ask.current = onClose;
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (!open) {
      if (d.open) d.close();
      return;
    }
    typed.current = false;
    if (!d.open) showSheet(d);
    const closed = dialogOpened(d);
    // Handled before the browser does: Chrome closes a dialog on a second Escape whatever the page says. On the
    // document, because focus can leave the sheet: a button that was pressed may be gone a moment later.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || topDialog() !== d) return;
      e.preventDefault();
      ask.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      closed();
    };
  }, [open]);
  return (
    <dialog
      ref={ref}
      // The browser closed it by itself (a phone's Back button can): put it back, then let the page decide.
      // An event that arrives after the page closed or reopened the sheet needs nothing.
      onClose={(e) => {
        if (e.target !== e.currentTarget || e.currentTarget.open || !open) return;
        showSheet(e.currentTarget);
        onClose();
      }}
      // Also sent by a file field inside whose picker was dismissed, and by a sheet inside this one.
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
      onInput={() => {
        typed.current = true;
      }}
      onMouseDown={(e) => e.target === ref.current && !typed.current && onClose()}
      aria-labelledby={titleId}
      className={`sheet m-0 max-h-none bg-transparent p-0 text-ink ${
        side ? "sheet-side ml-auto h-dvh w-full max-w-[30rem]" : "sheet-center mx-auto mt-[12vh] max-sm:mt-[5dvh] w-[calc(100%-2rem)] max-w-lg"
      }`}
    >
      {open ? (
        <div className={`flex flex-col border border-edge bg-sheet ${side ? "h-full border-y-0 border-r-0 border-l-rule" : "max-h-[76vh] rounded-2xl max-sm:max-h-[90dvh]"}`}>
          <div className={`flex min-h-14 items-start justify-between gap-4 px-6 pt-4 ${side ? "border-b border-rule pb-3.5" : "pb-3"}`}>
            <div className="pt-1">
              <div className="flex items-center gap-1">
                <h2 id={titleId} className="text-base font-semibold tracking-[-0.01em] text-ink">{title}</h2>
                {help ? <Info label={`About ${title}`}>{help}</Info> : null}
              </div>
              {description ? <div className="mt-1 text-sm text-ink-soft">{description}</div> : null}
            </div>
            <button type="button" onClick={onClose} aria-label="Close" className="-mr-2 grid size-11 shrink-0 max-sm:-mt-1 sm:size-9 place-items-center rounded-full text-ink-soft transition-colors duration-[120ms] hover:bg-veil hover:text-ink">
              <svg viewBox="0 0 16 16" className="size-4" stroke="currentColor" strokeWidth="1.6" aria-hidden><path d="M4 4l8 8M12 4l-8 8" /></svg>
            </button>
          </div>
          <div className={`min-h-0 flex-1 overflow-y-auto px-6 pb-6 ${side ? "pt-5" : ""}`}>{children}</div>
          {error ? (
            <div className="px-6 pb-4">
              <Notice tone="error" tx={tx}>{error}</Notice>
            </div>
          ) : null}
          {footer ? (
            <div data-sheet-footer="" className="flex flex-wrap justify-end gap-2 border-t border-rule px-6 py-4 max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
              {footer}
            </div>
          ) : null}
        </div>
      ) : null}
    </dialog>
  );
}

/** Which tab a key moves to: the arrows go round, Home and End go to the ends. Null for any other key. */
export function tabForKey(key: string, at: number, count: number): number | null {
  if (key === "ArrowRight") return (at + 1) % count;
  if (key === "ArrowLeft") return (at - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/** Under a payslip's name: why it is extra pay, and what was taken off it. */
export function PayNotes({ slip }: { slip: { reason?: string | null; deductions?: { id: string; amount: string; reason: string }[] } }) {
  return (
    <>
      {slip.reason ? <div className="mt-0.5 text-xs break-words text-ink-faint">{slip.reason}</div> : null}
      {slip.deductions?.map((d) => (
        <div key={d.id} className="mt-0.5 text-xs break-words text-ink-faint">
          {formatAmount(BigInt(d.amount))} taken off: {d.reason}
        </div>
      ))}
    </>
  );
}

/** What the element showing the selected tab's content needs: `<div {...tabPanel("claims", tab)}>` beside `<Tabs panel="claims" …>`. */
export const tabPanel = (panel: string, value: string) => ({ role: "tabpanel", id: panel, "aria-labelledby": `${panel}-${value}` });

/**
 * Segmented tabs: one stop for the Tab key, then the arrow keys, Home and End. The caller renders the selected
 * panel; `panel` is that element's id (see tabPanel), so a screen reader can go from the tab to it.
 */
export function Tabs<T extends string>({ value, onChange, items, label, panel }: { value: T; onChange: (v: T) => void; items: { id: T; label: string; count?: number }[]; label: string; panel?: string }) {
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return; // Alt and an arrow is the browser's Back
    const to = tabForKey(e.key, items.findIndex((it) => it.id === value), items.length);
    if (to === null) return;
    e.preventDefault();
    onChange(items[to]!.id);
    // The page may refuse to switch while it works, so focus goes to whichever tab is selected afterwards.
    const list = e.currentTarget;
    requestAnimationFrame(() => list.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
  };
  return (
    <div role="tablist" aria-label={label} onKeyDown={onKeyDown} className="seg-track inline-flex rounded-[10px] bg-lift p-0.5">
      {items.map((it) => {
        const on = it.id === value;
        return (
          <button
            key={it.id}
            type="button"
            role="tab"
            id={panel ? `${panel}-${it.id}` : undefined}
            aria-selected={on}
            aria-controls={on ? panel : undefined}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(it.id)}
            className={`inline-flex min-h-8 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors duration-[120ms] ${on ? "seg-key bg-lift-2 text-ink" : "text-ink-soft hover:text-ink"}`}
          >
            {it.label}
            {it.count ? <span className={`rounded-full px-1.5 text-xs tabular-nums ${on ? "bg-veil-2 text-ink" : "bg-veil text-ink-soft"}`}>{it.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/*
 * Page layout. One gap everywhere (16px, 24px from `sm`). Wide pages: `pageGrid` with `colMain` and `colSide`; the last
 * side card grows, so both columns end on one line. Never `self-start` on a side card.
 */
export const pageGrid = "grid grid-cols-1 gap-4 sm:gap-6 xl:grid-cols-12";
export const colMain = "flex min-w-0 flex-col gap-4 sm:gap-6 xl:col-span-8";
export const colSide = "flex min-w-0 flex-col gap-4 sm:gap-6 xl:col-span-4 [&>*:last-child]:grow";
const cardBox = "min-w-0 rounded-[14px]";
const cardPad = "p-5 min-[1600px]:p-6";
/** A flat card, for elements that can't be a Card (a form, a link). */
export const cardCls = `pane ${cardBox} ${cardPad}`;

/**
 * A card: flat by default (.pane). `raised` is the one milled plate of a screen (.surface), for its most important
 * figure. `shine` is a counter: each time it goes up, a brass band crosses a raised plate once. `flush` drops the padding.
 */
export function Card({ raised = false, shine = 0, flush = false, as: As = "div", className = "", children, ...rest }: HTMLAttributes<HTMLElement> & { raised?: boolean; shine?: number; flush?: boolean; as?: "div" | "section" }) {
  return (
    <As {...rest} data-shine={shine ? (shine % 2 ? "a" : "b") : undefined} className={`${raised ? "surface" : "pane"} ${cardBox} ${flush ? "" : cardPad} ${className}`}>
      {children}
    </As>
  );
}

/**
 * Calm tables with no outer card: they sit on the panel, 36px header, 56px rows, lines between rows that stop level with
 * the text (table.ledger in index.css draws them, so cells carry no border of their own). Wrap them in `tableWrap` so the
 * first column lines up with the page edge while row hovers reach past it. `cols` holds the shared columns, in this order:
 * give the same class to a `th` and its `td`s.
 */
export const tableWrap = "-mx-3";
export const tableCls = "ledger w-full text-sm";
export const th = "h-9 px-3 align-middle text-xs font-medium whitespace-nowrap text-ink-soft";
export const td = "h-14 px-3 py-2.5 align-middle";
export const cols = {
  name: "max-w-0", // takes the rest and truncates
  extra: "hidden w-32 xl:table-cell",
  amount: "w-32 text-right max-sm:px-0 sm:w-36",
  status: "hidden w-[152px] lg:table-cell",
  end: "w-11 pr-3 pl-0 text-right sm:w-[184px] sm:pl-3",
  slot: "w-11 pr-3 pl-0 text-right", // instead of `end` where no row has a button
};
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

/** Run an async action with busy + error state. A second `run` while the first is going does nothing: a double press or an Enter sends one request. `tx` is the transaction the error is about, if it names one: show it as a link beside the error. */
export function useAction<A extends unknown[], R>(fn: (...a: A) => Promise<R>) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ text: string; tx: string | null } | null>(null);
  const setError = useCallback((text: string | null) => setFailed(text === null ? null : { text, tx: null }), []);
  const going = useRef(false);
  const run = async (...a: A): Promise<R | undefined> => {
    if (going.current) return undefined;
    going.current = true;
    setBusy(true);
    setError(null);
    try {
      return await fn(...a);
    } catch (e) {
      console.error(e);
      setFailed({ text: humanError(e), tx: txHashIn(e) });
      return undefined;
    } finally {
      going.current = false;
      setBusy(false);
    }
  };
  return { run, busy, error: failed?.text ?? null, setError, tx: failed?.tx ?? null };
}

/** SealedPay contract errors (contracts/sealed-pay/src/lib.rs). */
const SEALED_ERRORS: Record<string, string> = {
  4001: "This was already signed on chain. Reload the page to see where it stands.",
  4003: "Your wallet isn't an approver on the sealed-claims contract yet. The owner can add it on the Treasury page (Update approvers), once your wallet is approved on the Team page.",
  4004: "You can't approve your own claim. The contract refused it.",
  4005: "The sealed amount changed since you opened this claim. Nothing was approved.",
  4006: "This claim was already decided on chain. Reload the page to see where it stands.",
  4007: "The payment didn't match the approved amount, so the contract refused it. Nothing was paid.",
};

/** What an error says. Wallet extensions and the network libraries often throw plain objects, not Errors. */
function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  const o = (e ?? {}) as { message?: unknown; error?: unknown };
  if (typeof o.message === "string") return o.message;
  if (typeof o.error === "string") return o.error;
  if (o.error && typeof o.error === "object") return errorText(o.error);
  return "";
}

const NO_REASON = "Something went wrong and no reason was given. Try again.";

/** Turn chain and API errors into a sentence that says what to do. Employees see these too. */
export function humanError(e: unknown): string {
  const m = errorText(e);
  if (/StateDiverged|StateUnverified/.test(e instanceof Error ? e.name : "")) return "Your balance here doesn't match the network yet. Wait a minute and refresh; your money is safe on chain.";
  if (/Error\(Contract, #3504\)|DelegationNotFound/.test(m)) return "No money is set aside for automatic payments. The owner can set some aside on Treasury.";
  if (/Error\(Contract, #3505\)|DelegationExpired/.test(m)) return "The money set aside for automatic payments has run past its end date. The owner can set it aside again on Treasury.";
  if (/operator has no allowance/i.test(m)) return "No money is set aside for automatic payments. The owner can set some aside on Treasury.";
  if (/operator's allowance has expired/i.test(m)) return "The money set aside for automatic payments has run past its end date. The owner can set it aside again on Treasury.";
  if (/operator's allowance (is too small|doesn't cover|has .* left)/i.test(m)) return "Not enough money is set aside for automatic payments. The owner can set more aside on Treasury.";
  if (/operators? (are )?(still being set up|not ready)/i.test(m)) return "Automatic payments are still being set up. Try again in a minute.";
  // As a payslip keeps it, without the balance.
  if (/private balance doesn't cover/i.test(m)) return "The company's private balance doesn't cover this payment. The owner can add funds on Treasury.";
  if (e instanceof InsufficientBalanceError)
    return `Not enough in the private balance: this needs ${formatAmount(e.needed)} tUSDC and ${formatAmount(e.available)} is available. Use a smaller amount, or try again once there is enough.`;
  const sealed = /Error\(Contract, #(400\d)\)/.exec(m)?.[1];
  if (sealed && SEALED_ERRORS[sealed]) return SEALED_ERRORS[sealed];
  if (/op_underfunded|underfunded/i.test(m)) return "Not enough public tUSDC in this account. Request test funds first.";
  if (/op_no_trust|NoTrust|trustline/i.test(m)) return "This account isn't set up to hold tUSDC yet. Set up the wallet first.";
  if (/queue full|retry later|status code (429|503)/i.test(m)) return "The Stellar test network is busy. Try again in a moment.";
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return "Could not reach Ledgerline or the Stellar network. Check your connection and try again.";
  if (/^5\d\d (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)/i.test(m)) return "The Ledgerline server didn't answer. Wait a moment and try again.";
  if (/requires role/i.test(m)) {
    const need = /requires role: ([a-z ,]+?)(?: \(|$)/i.exec(m)?.[1]?.replace(/,? or /g, " or ");
    return need ? `Only the ${need} can do this.` : "Your role can't do this.";
  }
  if (/no active employees registered/i.test(m)) return "Nobody can be paid yet. Set pay on Team for someone who has set up their wallet.";
  if (/txBadSeq/i.test(m)) return "Something else from this wallet went out at the same moment, so the network refused this one. Try again.";
  if (/txTooLate|tx_too_late/i.test(m)) return "The approval took too long, so the transaction expired. Nothing was sent. Try again.";
  if (/ expired: the network was too busy/.test(m)) return "The network was too busy to include this in time. Nothing was sent. Try again.";
  if (/confirmation timed out/.test(m) || (/NOT_FOUND/.test(m) && /\btx\b|transaction/i.test(m)))
    return "The network hasn't confirmed this transaction yet, and it may still go through. Wait a minute, then reload the page to see if it did before trying again.";
  if (/faucet amount must be/i.test(m)) return "Request between 1 and 10,000 tUSDC at a time.";
  if (/user (declined|rejected)|rejected by (the )?user|request (was )?declined/i.test(m)) return "You declined the request in your wallet. Nothing was sent.";
  const first = m.trim().split("\n")[0]!;
  // Raw JSON or an unprintable object tells a person nothing.
  if (!first || /^[[{]/.test(first)) return NO_REASON;
  return first.slice(0, 240);
}

/** The tx hash an error message carries, if any, so a failure can still link to the explorer. */
export const txHashIn = (e: unknown): string | null =>
  /\b[0-9a-f]{64}\b/.exec(errorText(e))?.[0] ?? (e instanceof Error && e.cause ? txHashIn(e.cause) : null);

/**
 * Load data for a page. `data` stays undefined until the first load finishes, so pages can show a
 * skeleton instead of a false empty state; `error` is a readable sentence; `reload` refetches without
 * blanking what is already on screen (safe for polling). It also refetches by itself when something in
 * the company changes (lib/live.ts); such a refresh never shows a loading or error state over data that
 * is already there. Pass `live: false` for loads that are slow or must hold still.
 */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[], { live = true }: { live?: boolean } = {}) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const loading = useRef(0);
  // A change that arrived during a load may be newer than what that load read, so it is fetched right after.
  const missed = useRef(false);
  const quiet = useRef<(() => void) | null>(null);
  const finished = () => {
    if (--loading.current > 0 || !missed.current) return;
    missed.current = false;
    quiet.current?.();
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reload = useCallback(async () => {
    const n = ++seq.current;
    loading.current++;
    try {
      const d = await fn();
      if (n === seq.current) {
        setData(d);
        setError(null);
      }
      return d;
    } catch (e) {
      console.error(e);
      if (n === seq.current) setError(humanError(e));
      return undefined;
    } finally {
      finished();
    }
  }, deps);
  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    if (!live) return;
    quiet.current = () => {
      if (loading.current > 0) {
        missed.current = true;
        return;
      }
      const n = ++seq.current;
      loading.current++;
      fn()
        .then((d) => {
          if (n !== seq.current) return;
          setData((old) => (sameData(old, d) ? old : d));
          setError(null);
        })
        .catch(() => {})
        .finally(finished);
    };
    const stop = onLive(() => quiet.current?.());
    return () => {
      stop();
      quiet.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload, live]);
  return { data, error, loading: data === undefined && !error, reload, setData };
}

/** A failed load: what failed, why, and a retry. */
export function LoadError({ what, error, onRetry }: { what: string; error: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-alert/30 bg-alert-soft px-3.5 py-2.5 text-sm text-alert">
      <span>
        Couldn't load {what}. {error}
      </span>
      <Button variant="quiet" size="sm" onClick={onRetry}>Try again</Button>
    </div>
  );
}

/** Placeholder rows while a table or list loads; same row height as real rows, so nothing jumps. */
export function SkeletonRows({ rows = 3, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="divide-y divide-rule">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-14 items-center gap-4 px-3">
          <span className="skeleton size-7 shrink-0 rounded-full max-sm:hidden" />
          <span className="skeleton h-3 w-40" />
          <span className="skeleton ml-auto h-3 w-20" />
        </div>
      ))}
    </div>
  );
}

/** A grey block the size of what is loading. */
export const Skeleton = ({ className = "" }: { className?: string }) => <span aria-hidden className={`skeleton block ${className}`} />;

/* Toasts: short confirmations after an action, naming what happened and linking the transaction. */
type ToastItem = { id: number; about?: string; text: ReactNode; tx?: string | null; tone: "ok" | "error" | "info" };
/** `about` names what the message is about, such as one claim: a newer message about it takes the older one's place. */
type NewToast = { about?: string; text: ReactNode; tx?: string | null; tone?: ToastItem["tone"] };
const ToastCtx = createContext<(t: NewToast) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

/** One message. It leaves after 7 seconds, but not while the pointer or the focus is on it; an error stays until it is closed. */
function Toast({ t, onDismiss }: { t: ToastItem; onDismiss: (id: number) => void }) {
  const [held, setHeld] = useState(false);
  const left = useRef(7000);
  useEffect(() => {
    if (held || t.tone === "error") return;
    const from = performance.now();
    const timer = window.setTimeout(() => onDismiss(t.id), left.current);
    return () => {
      window.clearTimeout(timer);
      left.current = Math.max(1500, left.current - (performance.now() - from));
    };
  }, [held, t.id, t.tone, onDismiss]);
  return (
    <div
      role={t.tone === "error" ? "alert" : "status"}
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      className="toast-in pointer-events-auto flex w-full items-start gap-3 rounded-xl border border-edge bg-lift-2 px-4 py-3 text-sm text-ink shadow-[var(--lift-pop)]"
    >
      <span aria-hidden className={`mt-1.5 size-2 shrink-0 rounded-full ${t.tone === "error" ? "bg-alert" : t.tone === "ok" ? "bg-ok" : "bg-ink-soft"}`} />
      <div className="min-w-0 flex-1">
        <div>{t.text}</div>
        {t.tx ? (
          <div className="mt-1 text-[13px] text-ink-soft">
            <TxLink hash={t.tx} label="View transaction" />
          </div>
        ) : null}
      </div>
      <button type="button" onClick={() => onDismiss(t.id)} aria-label="Dismiss" className="relative -mr-1 grid size-6 place-items-center rounded-full text-ink-soft before:absolute before:-inset-2 before:content-[''] hover:bg-veil hover:text-ink">
        <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden><path d="M4 4l8 8M12 4l-8 8" /></svg>
      </button>
    </div>
  );
}

/**
 * Where the messages are drawn: a <section>, because index.css styles and animates every <div> directly inside a sheet as
 * the sheet itself. It is a manual popover, shown again for each message, so it lies over any menu or tip opened since.
 * The `flex` class keeps it rendered when it isn't in the top layer: an empty live region must be there first, or a
 * screen reader would not read the message out.
 */
function ToastRegion({ items, place, onDismiss }: { items: ToastItem[]; place: string; onDismiss: (id: number) => void }) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el?.showPopover) return;
    if (el.matches(":popover-open")) el.hidePopover();
    if (!items.length) return;
    // Level with the page's text: the panel's left edge moves with the sidebar.
    const panel = document.getElementById("panel")?.getBoundingClientRect().left ?? 0;
    el.style.setProperty("--toast-left", `${Math.max(0, panel) + 20}px`);
    el.showPopover();
  }, [items]);
  return (
    <section
      ref={ref}
      popover="manual"
      aria-live="polite"
      className={`pointer-events-none fixed top-auto right-auto z-[70] m-0 flex flex-col items-start gap-2 overflow-visible border-0 bg-transparent p-0 max-sm:w-auto sm:w-96 ${place}`}
    >
      {items.map((t) => (
        <Toast key={t.id} t={t} onDismiss={onDismiss} />
      ))}
    </section>
  );
}

/** At most three messages at once; the oldest goes first, but an error only when there is nothing else to drop. */
export function withToast<T extends { tone: string; about?: string }>(all: T[], t: T): T[] {
  const xs = t.about ? all.filter((x) => x.about !== t.about) : all;
  if (xs.length < 3) return [...xs, t];
  const drop = Math.max(0, xs.findIndex((x) => x.tone !== "error"));
  return [...xs.filter((_, i) => i !== drop), t];
}

/** `person` is who is signed in: messages for one person are not left standing for the next. */
export function ToastProvider({ person, children }: { person?: string; children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const [shownTo, setShownTo] = useState(person);
  if (shownTo !== person) {
    setShownTo(person);
    if (shownTo) setItems([]);
  }
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const push = useCallback((t: NewToast) => {
    const id = next.current++;
    setItems((xs) => withToast(xs, { id, about: t.about, text: t.text, tx: t.tx, tone: t.tone ?? "ok" }));
  }, []);
  // The browser draws an open dialog over the whole page and makes the rest unclickable and silent, so toasts go
  // inside it. Both regions are there before a toast is.
  const dialog = useSyncExternalStore(watchDialogs, topDialog, () => null);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      {/* Bottom left, away from a page's buttons and row ends; on a phone above the bar at the bottom. */}
      <ToastRegion items={dialog ? NO_TOASTS : items} onDismiss={dismiss} place="max-sm:inset-x-3 bottom-16 sm:bottom-5 sm:left-[var(--toast-left,20px)]" />
      {/* A sheet's own buttons are at its bottom right and Close at its top right, so not there: bottom left, and on
          a phone near the top, under the header of a full-height sheet or above a centred one. */}
      {dialog
        ? createPortal(<ToastRegion items={items} onDismiss={dismiss} place="max-sm:inset-x-3 max-sm:top-16 max-sm:bottom-auto max-sm:in-[.sheet-center]:top-3 sm:bottom-5 sm:left-5" />, dialog)
        : null}
    </ToastCtx.Provider>
  );
}
const NO_TOASTS: ToastItem[] = [];

/* Dates: one format everywhere ("18 Dec 2026", "18 Dec 2026, 21:07", "18 Dec"). */
const toDate = (d: string | number | Date) => (d instanceof Date ? d : new Date(typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00` : d));
const DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
const DATETIME = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const DAYMONTH = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
/** Intl throws on a date that doesn't exist, which would take the whole page down over one bad record. */
const safely = (f: Intl.DateTimeFormat) => (d: string | number | Date) => {
  const t = toDate(d);
  return Number.isNaN(t.getTime()) ? "Invalid date" : f.format(t);
};
export const fmtDate = safely(DATE);
export const fmtDateTime = safely(DATETIME);
export const fmtDayMonth = safely(DAYMONTH);

/** The payday as a date in the time zone it was picked in: here it may already be the day before or after. */
export function fmtPayday(iso: string, zone?: string | null, year = false): string {
  const here = year ? fmtDate : fmtDayMonth;
  if (!zone) return here(iso);
  try {
    return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(year ? { year: "numeric" as const } : {}), timeZone: zone });
  } catch {
    return here(iso); // a zone this browser doesn't know
  }
}

export { parseAmountInput } from "../lib/amount";

export const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
