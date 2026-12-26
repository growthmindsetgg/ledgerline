import { Fragment, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { EngravedGround, PayrollFan, ReceiptsAtLimit, SealedBand } from "../components/landing/engraving";
import { MotionToggle, motionOff } from "../components/landing/engraving-motion";
import { Site, btnPrimary, btnSecondary } from "../components/landing/site";
import { LockIcon, Scramble, Sealed, prefersReducedMotion } from "../components/ui";

/** Public landing page, shown at "/" when nobody is signed in on this device. */
export function Landing() {
  return (
    <Site>
      <section aria-labelledby="hero-title" className="engraved-hero relative isolate overflow-hidden">
        <EngravedGround lit className="absolute inset-0 -z-10" />
        <div className="mx-auto flex max-w-[1200px] flex-col justify-between gap-12 px-5 pt-12 pb-16 sm:px-6 sm:pt-16 lg:min-h-[min(calc(100svh-4rem),54rem)] lg:pb-20">
          <h1 id="hero-title" className="text-[clamp(2.6rem,8.6vw,7.6rem)] leading-[0.96] font-medium tracking-[-0.045em] text-balance">
            <span className="sr-only">Payroll in stablecoins. Amounts stay private.</span>
            <span aria-hidden>
              <span className="block">Payroll in stablecoins.</span>
              <span className="block"><Deciphered text="Amounts stay private." /></span>
            </span>
          </h1>
          <div className="grid items-end gap-12 lg:grid-cols-[1fr_30rem] lg:gap-16">
            <div>
              <p className="max-w-[40ch] text-[1.125rem] leading-relaxed text-ink-soft sm:text-[1.25rem] lg:max-w-[23rem]">
                Pay salaries and expenses in tUSDC, a test dollar, on Stellar testnet. The chain shows who was paid and when. The amounts on it are encrypted.
              </p>
              <div className="mt-8 flex flex-wrap gap-3">
                <Link to="/demo" className={btnPrimary}>Try the demo</Link>
                <Link to="/start" className={btnSecondary}>Sign in with a wallet</Link>
              </div>
            </div>
            <TwoViews sheen />
          </div>
        </div>
        <MotionToggle className="absolute right-3 bottom-3" />
      </section>

      <section aria-label="Who can read an amount" className="border-t border-rule">
        <p className="mx-auto max-w-[1200px] px-5 py-20 text-[clamp(1.75rem,4.4vw,3.5rem)] leading-[1.08] font-medium tracking-[-0.035em] text-balance sm:px-6 sm:py-28 lg:py-36">
          The amount is encrypted on Stellar. Your company, its auditor and the person paid can read it.{" "}
          <span className="text-ink-faint">Everyone else finds it sealed.</span>
        </p>
      </section>

      <section aria-label="Features" className="mx-auto grid max-w-[1200px] gap-4 px-5 pb-20 sm:px-6 sm:pb-28 lg:grid-cols-12 lg:gap-5">
        <article className="engraved-panel relative overflow-hidden lg:col-span-12 lg:h-[27.5rem]">
          <PanelText title="Payroll">Pay everyone in one run, or let it happen by itself within a limit you set.</PanelText>
          <PayrollFan className="h-72 w-full lg:absolute lg:inset-0 lg:h-full" />
        </article>
        <article className="engraved-panel flex flex-col justify-between overflow-hidden lg:col-span-5">
          <PanelText title="Expenses with policy">Receipts are read for you. Your limits decide what gets paid.</PanelText>
          <ReceiptsAtLimit className="mx-auto w-full max-w-[27.5rem] px-6 sm:px-8 lg:max-w-none" />
        </article>
        <article className="engraved-panel relative flex flex-col justify-between overflow-hidden lg:col-span-7">
          <span className="absolute top-6 right-6 rounded-full bg-veil px-2 py-0.5 text-xs font-medium text-ink-soft sm:top-8 sm:right-8" aria-hidden>Example</span>
          <PanelText title="Auditor view">Your auditor can check every amount against your records.</PanelText>
          <AuditorLens />
        </article>
      </section>
    </Site>
  );
}

function PanelText({ title, children }: { title: string; children: string }) {
  return (
    <div className="relative z-10 p-6 sm:p-8">
      <h2 className="text-[1.75rem] leading-tight font-medium tracking-[-0.025em] sm:text-[2rem]">{title}</h2>
      <p className="mt-3 max-w-[34ch] text-[1.0625rem] leading-relaxed text-ink-soft">{children}</p>
    </div>
  );
}

/** Glyphs that fit the letter they stand in for, so the ciphertext stays legible as separate characters. */
const cipherChar = (ch: string) => {
  if (!/[a-z]/i.test(ch)) return ch;
  const set = /[iltrfj]/.test(ch) ? "1f" : "023456789abcde";
  return set[Math.floor(Math.random() * set.length)]!;
};
/** The headline deciphers once per page load, not on every visit to "/". */
let deciphered = false;

/**
 * Text that starts as ciphertext, in the violet used for sealed amounts, and settles left to right.
 * The real letters always hold the space, so nothing moves. Decorative: the caller gives screen readers the text.
 */
function Deciphered({ text, duration = 1100 }: { text: string; duration?: number }) {
  const [settled, setSettled] = useState(() => (deciphered || prefersReducedMotion() ? text.length : 0));
  const [, reshuffle] = useState(0);
  useEffect(() => {
    if (deciphered || prefersReducedMotion()) return;
    const start = performance.now();
    const timer = window.setInterval(() => {
      const n = Math.floor(((performance.now() - start) / duration) * text.length);
      setSettled(Math.min(n, text.length));
      reshuffle((v) => v + 1);
      if (n >= text.length) {
        deciphered = true;
        window.clearInterval(timer);
      }
    }, 45);
    return () => window.clearInterval(timer);
  }, [text, duration]);
  if (settled >= text.length) return text;
  let at = 0;
  return text.split(" ").map((word, w) => {
    const from = at;
    at += word.length + 1;
    return (
      <Fragment key={w}>
        {w ? " " : null}
        <span className="whitespace-nowrap">
          {word.split("").map((ch, i) =>
            from + i < settled ? ch : <span key={i} className="cipher" data-cipher={cipherChar(ch)}>{ch}</span>,
          )}
        </span>
      </Fragment>
    );
  });
}

/**
 * Wallet addresses are public; the amounts are engraved bands until the auditor's lens passes over them. The lens goes
 * down the rows by itself and hands over to the pointer, which can also uncover the names. Example figures.
 */
function AuditorLens() {
  const lens = usePointerLight<HTMLDivElement>(true, "--lx", "--ly");
  useEffect(() => {
    let row = 1;
    const next = setInterval(() => {
      const el = lens.current;
      if (!el || motionOff() || el.hasAttribute("data-lit")) return;
      row = (row + 1) % ROWS.length;
      el.style.setProperty("--ly", `${((row + 0.5) / ROWS.length) * 100}%`);
      // The longest figure needs the lens a little further left to fit inside it.
      if (row === 0) el.style.setProperty("--lx", "calc(100% - 6.1rem)");
      else el.style.removeProperty("--lx");
    }, 2600);
    return () => clearInterval(next);
  }, [lens]);
  const rows = (open: boolean) =>
    ROWS.map((r) => (
      <div key={r.who} className="flex h-20 items-center justify-between gap-4 border-t border-rule px-6 sm:h-[5.5rem] sm:px-8">
        <span className="min-w-0 truncate text-[1.0625rem]">{open ? r.who : r.address}</span>
        {open ? (
          <span className="figure text-[1.75rem] sm:text-[2.125rem]">{r.amount}</span>
        ) : (
          <SealedBand className="h-8 w-36 shrink-0" />
        )}
      </div>
    ));
  return (
    <div ref={lens} className="auditor-lens relative" aria-hidden>
      <div>{rows(false)}</div>
      <div className="auditor-lens-open absolute inset-0">{rows(true)}</div>
      <div className="auditor-lens-ring" />
    </div>
  );
}

/**
 * The product in one picture: the same payments, as anyone sees them and as your auditor does. Illustrative figures.
 * The public chain holds wallet addresses, never names or what a payment was for.
 */
const ROWS = [
  { who: "Ana Ruiz", what: "Salary", amount: "1,200.00", address: "GDQ4…X7TM" },
  { who: "Blue Bottle Coffee", what: "Expense, meals", amount: "18.40", address: "GBK2…LQ5A" },
  { who: "Hotel, Austin", what: "Expense, lodging", amount: "400.96", address: "GCV7…3RHE" },
];

/**
 * A light that follows the pointer over one element: the slab's rim (--sx/--sy) and
 * the auditor's lens (--lx/--ly). One pointermove listener, one rAF write, no React state. Off for touch,
 * coarse pointers and reduced motion, where the light rests where the CSS puts it.
 */
function usePointerLight<T extends HTMLElement>(on: boolean, xVar: string, yVar: string) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!on || !el || typeof window.matchMedia !== "function") return;
    const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let raf = 0;
    let x = 0;
    let y = 0;
    const paint = () => {
      raf = 0;
      const r = el.getBoundingClientRect();
      el.style.setProperty(xVar, `${Math.round(x - r.left)}px`);
      el.style.setProperty(yVar, `${Math.round(y - r.top)}px`);
    };
    const rest = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      el.removeAttribute("data-lit");
      el.style.removeProperty(xVar);
      el.style.removeProperty(yVar);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || !fine.matches || reduce.matches) return;
      x = e.clientX;
      y = e.clientY;
      el.setAttribute("data-lit", "");
      if (!raf) raf = requestAnimationFrame(paint);
    };
    el.addEventListener("pointermove", onMove, { passive: true });
    el.addEventListener("pointerleave", rest);
    reduce.addEventListener?.("change", rest);
    return () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", rest);
      reduce.removeEventListener?.("change", rest);
      rest();
    };
  }, [on, xVar, yVar]);
  return ref;
}

/** The same three example payments, sealed for anyone on chain and readable by the auditor. Also used beside sign-in. */
export function TwoViews({ sheen = false }: { sheen?: boolean }) {
  const [auditor, setAuditor] = useState(false);
  const slab = usePointerLight<HTMLElement>(sheen, "--sx", "--sy");
  return (
    <figure ref={slab} className="slab m-0 overflow-hidden rounded-2xl">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule px-4 py-3 sm:px-5">
        <span className="text-sm font-medium">December payments <span className="ml-1 rounded-full bg-veil px-2 py-0.5 text-xs font-medium text-ink-soft">Example</span></span>
        <div className="seg-track inline-flex rounded-[10px] bg-veil p-0.5" role="group" aria-label="View the payments as">
          {[
            { on: false, label: "Anyone on chain" },
            { on: true, label: "Your auditor" },
          ].map((o) => (
            <button
              key={o.label}
              type="button"
              aria-pressed={auditor === o.on}
              onClick={() => setAuditor(o.on)}
              className={`min-h-11 rounded-lg px-3 text-[13px] font-medium sm:min-h-9 transition-colors duration-[120ms] ${
                auditor === o.on ? "seg-key bg-lift-2 text-ink" : "text-ink-soft hover:text-ink"
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>
      <ul className="m-0 list-none p-0">
        {ROWS.map((r) => (
          <li key={r.who} className="flex items-center justify-between gap-4 border-t border-rule px-4 py-3.5 first:border-t-0 sm:px-5">
            <span className="min-w-0">
              <span className="block truncate text-[0.95rem] font-medium">{auditor ? r.who : r.address}</span>
              <span className="block text-[13px] text-ink-faint">{auditor ? r.what : "Payment"}</span>
            </span>
            {auditor ? (
              <span key="open" className="inline-flex min-w-32 items-center justify-end gap-1.5 py-0.5 text-[0.95rem] font-medium">
                <Scramble text={r.amount} />
                <LockIcon className="size-3 text-seal" />
              </span>
            ) : (
              <span className="inline-flex min-w-32 justify-end"><Sealed /></span>
            )}
          </li>
        ))}
      </ul>
      <figcaption className="sr-only">Illustration: the same three payments. Anyone on chain sees wallet addresses and sealed amounts; the company auditor sees names and amounts.</figcaption>
    </figure>
  );
}
