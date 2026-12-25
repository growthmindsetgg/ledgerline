import { cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type SelectHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight } from "lucide-react";
import { InsufficientBalanceError, TESTNET, formatAmount } from "@ledgerline/core";
import { onLive, sameData } from "../lib/live";

/**
 * Pill button classes, shared with links styled as buttons. The 3D finish (bevel, depth,
 * press-down, disabled and forced-colours states) lives in `.btn` / `.btn-*` in index.css,
 * in the components layer, so sizing utilities a caller adds still win.
 */
export type ButtonVariant = "primary" | "quiet" | "danger" | "ghost";
const BTN_BASE = "btn inline-flex items-center justify-center gap-2 rounded-full font-medium whitespace-nowrap disabled:cursor-not-allowed";
const BTN_SIZE = { md: "min-h-9 px-3.5 py-1.5 text-sm", sm: "min-h-8 px-3 py-1 text-[13px]" } as const;
export type ButtonSize = keyof typeof BTN_SIZE;
const BTN_VARIANT: Record<ButtonVariant, string> = {
  primary: "btn-primary",
  quiet: "btn-quiet",
  danger: "btn-danger",
  ghost: "btn-ghost",
};
export const buttonCls = (variant: ButtonVariant = "primary", size: ButtonSize = "md") => `${BTN_BASE} ${BTN_SIZE[size]} ${BTN_VARIANT[variant]}`;

export function Button({
  variant = "primary",
  size = "md",
  busy,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize; busy?: boolean }) {
  return (
    <button {...rest} disabled={rest.disabled || busy} aria-busy={busy || undefined} className={`${buttonCls(variant, size)} ${className}`}>
      {busy ? <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden /> : null}
      {children}
    </button>
  );
}

/**
 * A labelled form field. `error` is announced and tied to the control with aria-describedby and
 * aria-invalid (the single child element gets those props), so screen readers hear what to fix.
 */
export function Field({ label, hint, error, optional, children }: { label: string; hint?: ReactNode; error?: string | null; optional?: boolean; children: ReactNode }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const describedBy = [errId, hintId].filter(Boolean).join(" ") || undefined;
  const child = isValidElement<{ "aria-describedby"?: string; "aria-invalid"?: boolean }>(children)
    ? cloneElement(children, { "aria-describedby": describedBy, "aria-invalid": error ? true : undefined })
    : children;
  return (
    <label className="block">
      <span className="text-[13px] font-medium text-ink-soft">
        {label}
        {optional ? <span className="font-normal text-ink-faint"> (optional)</span> : null}
      </span>
      <div className="mt-1.5">{child}</div>
      {error ? <span id={errId} role="alert" className="mt-1 block text-xs text-alert">{error}</span> : null}
      {hint ? <span id={hintId} className="mt-1 block text-xs text-ink-faint">{hint}</span> : null}
    </label>
  );
}

export const inputCls =
  "well min-h-9 w-full rounded-[10px] border border-field bg-well px-3 py-1.5 text-sm text-ink transition-colors duration-[120ms] hover:border-ink-faint focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-intaglio aria-invalid:border-alert disabled:opacity-60";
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

export function TxLink({ hash, label }: { hash?: string | null; label?: string }) {
  if (!hash) return null;
  return (
    <a
      className={`${label ? "" : "font-mono text-[0.92em]"} relative inline-block before:absolute before:-inset-x-1 before:-inset-y-2.5 tabular-nums text-ink underline decoration-ink/25 underline-offset-[3px] hover:decoration-ink`}
      href={TESTNET.explorerTx(hash)}
      target="_blank"
      rel="noreferrer"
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
export function Notice({ tone = "info", tx, children }: { tone?: "info" | "error" | "ok"; tx?: string | null; children: ReactNode }) {
  const styles = {
    info: "border-rule bg-card text-ink-soft",
    error: "border-alert/30 bg-alert-soft text-alert",
    ok: "border-ok/30 bg-ok-soft text-ok",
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
    not_paid: WARN,
    setting_up: WARN,
    failed: BAD,
    rejected: BAD,
    partial: BAD,
  };
  const label: Record<string, string> = { needs_approval: "wallet to approve", not_paid: "not paid yet", flagged: "needs review", in_progress: "in progress", allowlisted: "allowlisted" };
  return (
    <span
      className={`inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap shadow-[inset_0_1px_0_var(--pill-hi)] before:size-1.5 before:rounded-full before:content-[''] ${tone[status] ?? "bg-veil text-ink-soft before:bg-ink-faint"}`}
    >
      {sentence(label[status] ?? status.replace(/_/g, " "))}
    </span>
  );
}

/** A claim's status for its pill: approved but not paid is unfinished business, so it doesn't read as a plain "Approved". */
export const claimStatus = (c: { status: string; payment_error?: string | null }) => (c.status === "approved" && c.payment_error ? "not_paid" : c.status);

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
 * Page title, an optional "i" explanation, and the page's actions. `primary` is the one yellow action:
 * on a phone it sits full width under the title, with the secondary `actions` as a row of smaller pills.
 */
export function PageHeader({ title, lede, help, actions, primary }: { title: string; lede?: ReactNode; help?: ReactNode; actions?: ReactNode; primary?: ReactNode }) {
  usePageTitle(title);
  return (
    <header className="mb-6 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 lg:mb-8">
      <div className="min-w-0 max-w-2xl">
        <div className="flex items-center gap-1">
          <h1>
            <span className="text-lit">{title}</span>
          </h1>
          {help ? <Info label={`About ${title}`}>{help}</Info> : null}
        </div>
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

/** A card's title row: 14/500 title, optional "i" and something on the right. */
export function PanelTitle({ id, title, help, aside }: { id?: string; title: ReactNode; help?: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="flex items-center gap-1">
        <h2 id={id} className="flex items-center gap-1.5 text-sm font-medium text-ink">{title}</h2>
        {help ? <Info label={`About ${typeof title === "string" ? title : "this"}`}>{help}</Info> : null}
      </div>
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
  // In the browser's top layer, so no card, table or sheet can clip it; kept inside the viewport, above the button when there is no room below.
  useLayoutEffect(() => {
    const el = tip.current;
    if (!open || !el || !btn.current) return;
    el.showPopover?.();
    const r = btn.current.getBoundingClientRect();
    const left = align === "end" ? r.right - el.offsetWidth : r.left - 8;
    const below = r.bottom + 6;
    el.style.left = `${Math.max(12, Math.min(left, window.innerWidth - el.offsetWidth - 12))}px`;
    el.style.top = `${below + el.offsetHeight + 12 > window.innerHeight ? Math.max(12, r.top - 6 - el.offsetHeight) : below}px`;
  }, [open, align]);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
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
        className="relative grid size-6 place-items-center rounded-full text-ink-faint transition-colors duration-[120ms] before:absolute before:-inset-2 before:rounded-full before:content-[''] hover:bg-veil hover:text-ink aria-expanded:bg-veil aria-expanded:text-ink"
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
          <Button variant="quiet" onClick={close}>Go back</Button>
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
  // showModal focuses the Close button; start in the first field instead, as the forms' autoFocus intends.
  requestAnimationFrame(() => d.querySelector<HTMLElement>("input:not([type=file]):not([type=checkbox]), select, textarea")?.focus());
}

/**
 * A modal sheet built on <dialog>: focus is trapped and the page behind is inert. `side` slides it in from
 * the right as a drawer. Close, Escape and a press outside ask the page through `onClose`; the sheet closes
 * only when `open` turns false, so a page can keep it open while it works. A press outside does nothing once
 * something was typed.
 */
export function Sheet({
  open,
  onClose,
  title,
  help,
  description,
  side = false,
  children,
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
    // document, because focus leaves the sheet when the button that was pressed turns busy.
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
        side ? "sheet-side ml-auto h-dvh w-full max-w-[30rem]" : "sheet-center mx-auto mt-[12vh] w-[calc(100%-2rem)] max-w-lg"
      }`}
    >
      {open ? (
        <div className={`flex flex-col border border-edge bg-sheet ${side ? "h-full border-y-0 border-r-0 border-l-rule" : "max-h-[76vh] rounded-2xl"}`}>
          <div className={`flex min-h-14 items-start justify-between gap-4 px-6 pt-4 ${side ? "border-b border-rule pb-3.5" : "pb-3"}`}>
            <div className="pt-1">
              <div className="flex items-center gap-1">
                <h2 id={titleId} className="text-base font-semibold tracking-[-0.01em] text-ink">{title}</h2>
                {help ? <Info label={`About ${title}`}>{help}</Info> : null}
              </div>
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

/** Which tab a key moves to: the arrows go round, Home and End go to the ends. Null for any other key. */
export function tabForKey(key: string, at: number, count: number): number | null {
  if (key === "ArrowRight") return (at + 1) % count;
  if (key === "ArrowLeft") return (at - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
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

/** A card one step above the panel: a bevelled plate (see .surface), radius 14. `flush` drops the padding for tables. */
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

/** Run an async action with busy + error state. `tx` is the transaction the error is about, if it names one: show it as a link beside the error. */
export function useAction<A extends unknown[], R>(fn: (...a: A) => Promise<R>) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ text: string; tx: string | null } | null>(null);
  const setError = useCallback((text: string | null) => setFailed(text === null ? null : { text, tx: null }), []);
  const run = async (...a: A): Promise<R | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn(...a);
    } catch (e) {
      console.error(e);
      setFailed({ text: humanError(e), tx: txHashIn(e) });
      return undefined;
    } finally {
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
  if (/operator has no allowance/i.test(m)) return "No money is set aside for automatic payments. Set some aside on Treasury.";
  if (/operator's allowance has expired/i.test(m)) return "The money set aside for automatic payments has run past its end date. Set it aside again on Treasury.";
  const left = /operator's allowance has ([\d,.]+) left/i.exec(m)?.[1];
  if (left) return `Only ${left} tUSDC is set aside for automatic payments. Set more aside on Treasury.`;
  if (/operators? (are )?(still being set up|not ready)/i.test(m)) return "Automatic payments are still being set up. Try again in a minute.";
  if (e instanceof InsufficientBalanceError)
    return `Not enough in the private balance: this needs ${formatAmount(e.needed)} tUSDC and ${formatAmount(e.available)} is available. Use a smaller amount, or try again once there is enough.`;
  const sealed = /Error\(Contract, #(400\d)\)/.exec(m)?.[1];
  if (sealed && SEALED_ERRORS[sealed]) return SEALED_ERRORS[sealed];
  if (/op_underfunded|underfunded/i.test(m)) return "Not enough public tUSDC in this account. Request test funds first.";
  if (/op_no_trust|NoTrust|trustline/i.test(m)) return "This account isn't set up to hold tUSDC yet. Set up the wallet first.";
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return "Could not reach Ledgerline or the Stellar network. Check your connection and try again.";
  if (/^5\d\d (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)/i.test(m)) return "The Ledgerline server didn't answer. Wait a moment and try again.";
  if (/requires role/i.test(m)) {
    const need = /requires role: ([a-z ,]+?)(?: \(|$)/i.exec(m)?.[1]?.replace(/,? or /g, " or ").replace(/, /g, ", ");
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
export const txHashIn = (e: unknown) => /\b[0-9a-f]{64}\b/.exec(errorText(e))?.[0] ?? null;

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
        <div key={i} className="flex h-[52px] items-center gap-4 px-3">
          <span className="size-7 shrink-0 rounded-full bg-veil motion-safe:animate-pulse" />
          <span className="h-3 w-40 rounded bg-veil motion-safe:animate-pulse" />
          <span className="ml-auto h-3 w-20 rounded bg-veil motion-safe:animate-pulse" />
        </div>
      ))}
    </div>
  );
}

/** A grey block the size of what is loading. */
export const Skeleton = ({ className = "" }: { className?: string }) => <span aria-hidden className={`block rounded bg-veil motion-safe:animate-pulse ${className}`} />;

/* Toasts: short confirmations after an action, naming what happened and linking the transaction. */
type ToastItem = { id: number; text: ReactNode; tx?: string | null; tone: "ok" | "error" | "info" };
const ToastCtx = createContext<(t: { text: ReactNode; tx?: string | null; tone?: ToastItem["tone"] }) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (t: { text: ReactNode; tx?: string | null; tone?: ToastItem["tone"] }) => {
      const id = next.current++;
      setItems((xs) => [...xs.slice(-2), { id, text: t.text, tx: t.tx, tone: t.tone ?? "ok" }]);
      window.setTimeout(() => dismiss(id), t.tone === "error" ? 12000 : 7000);
    },
    [dismiss],
  );
  // The browser draws an open dialog over the whole page and makes the rest unclickable and silent, so toasts go
  // inside it. Both regions are there before a toast is, or a screen reader would not read it out.
  const dialog = useSyncExternalStore(watchDialogs, topDialog);
  // A <section>, because index.css styles and animates every <div> directly inside a sheet as the sheet itself.
  const region = (shown: ToastItem[], place: string) => (
    <section aria-live="polite" className={`pointer-events-none fixed z-[70] flex flex-col items-end gap-2 ${place}`}>
      {shown.map((t) => (
        <div
          key={t.id}
          role={t.tone === "error" ? "alert" : "status"}
          className="toast-in pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-xl border border-edge bg-lift-2 px-4 py-3 text-sm text-ink shadow-[var(--lift-pop)]"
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
          <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss" className="-mr-1 grid size-6 place-items-center rounded-full text-ink-soft hover:bg-veil hover:text-ink">
            <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden><path d="M4 4l8 8M12 4l-8 8" /></svg>
          </button>
        </div>
      ))}
    </section>
  );
  return (
    <ToastCtx.Provider value={push}>
      {children}
      {region(dialog ? [] : items, "inset-x-3 bottom-3 sm:inset-x-auto sm:right-5 sm:bottom-5")}
      {/* A sheet's own buttons are at its bottom right and Close at its top right, so not there: bottom left, and on
          a phone near the top, under the header of a full-height sheet or above a centred one. */}
      {dialog ? createPortal(region(items, "max-sm:inset-x-3 max-sm:top-16 max-sm:in-[.sheet-center]:top-3 sm:bottom-5 sm:left-5"), dialog) : null}
    </ToastCtx.Provider>
  );
}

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

export { parseAmountInput } from "../lib/amount";

export const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
