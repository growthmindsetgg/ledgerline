import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Icon } from "../components/icons";
import { Site, btnPrimary, btnSecondary } from "../components/landing/site";
import { LockIcon, Scramble, Sealed } from "../components/ui";

/** Public landing page, shown at "/" when nobody is signed in on this device. */
export function Landing() {
  return (
    <Site>
      <section aria-labelledby="hero-title" className="relative isolate overflow-hidden">
        <div className="atmosphere pointer-events-none absolute inset-0 -z-10" aria-hidden />
        <div className="mx-auto grid max-w-[1200px] items-center gap-12 px-5 pt-14 pb-16 sm:px-6 lg:grid-cols-[1fr_30rem] lg:gap-16 lg:pt-24 lg:pb-28">
          <div>
            <h1 id="hero-title" className="text-lit max-w-[13ch] text-[clamp(2.75rem,6vw,5rem)] leading-[1.02] font-medium tracking-[-0.035em]">
              Payroll in stablecoins. Amounts stay private.
            </h1>
            <p className="mt-5 max-w-[46ch] text-[1.125rem] leading-relaxed text-ink-soft">
              Pay salaries and expenses in USDC on Stellar. The chain shows who was paid, never how much.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link to="/demo" className={btnPrimary}>Try the demo</Link>
              <Link to="/start" className={btnSecondary}>Sign in with a wallet</Link>
            </div>
            <p className="mt-3 text-sm text-ink-faint">The demo needs no wallet. It runs on Stellar testnet, with test dollars and proofs made in your browser.</p>
          </div>
          <TwoViews sheen />
        </div>
      </section>

      <section aria-label="Features" className="border-t border-rule">
        <ul className="mx-auto grid max-w-[1200px] list-none gap-8 px-5 py-12 sm:px-6 md:grid-cols-3 md:gap-10 md:py-16">
          <Feature icon="/payroll" title="Payroll">
            Pay the team from the treasury, or let an operator pay within a cap you set on chain.
          </Feature>
          <Feature icon="/expenses" title="Expenses with policy">
            Receipts are read for you. Your spending policy, not the model, decides what gets paid.
          </Feature>
          <Feature icon="/audit" title="Auditor view">
            Your auditor decrypts every payment and matches it to the books.
          </Feature>
        </ul>
      </section>
    </Site>
  );
}

function Feature({ icon, title, children }: { icon: string; title: string; children: string }) {
  return (
    <li>
      <span className="key-tile grid size-9 place-items-center rounded-[10px] border bg-card text-ink">
        <Icon name={icon} className="size-[18px]" />
      </span>
      <h2 className="mt-4 text-[1.05rem] font-medium">{title}</h2>
      <p className="mt-1.5 max-w-[34ch] text-[0.95rem] text-ink-soft">{children}</p>
    </li>
  );
}

/** The product in one picture: the same payments, as anyone sees them and as your auditor does. Illustrative figures. */
const ROWS = [
  { who: "Ana Ruiz", what: "Salary", amount: "1,200.00" },
  { who: "Blue Bottle Coffee", what: "Expense, meals", amount: "18.40" },
  { who: "Hotel, Austin", what: "Expense, lodging", amount: "400.96" },
];

/**
 * The hero's one moving light: a specular highlight that follows the pointer along the slab's rim.
 * One pointermove listener on the element, one rAF write of --sx/--sy, no React state. Off for touch,
 * coarse pointers and reduced motion, where the light rests at the top-left key-light position.
 */
function useSheen<T extends HTMLElement>(on: boolean) {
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
      el.style.setProperty("--sx", `${Math.round(x - r.left)}px`);
      el.style.setProperty("--sy", `${Math.round(y - r.top)}px`);
    };
    const rest = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      el.removeAttribute("data-lit");
      el.style.removeProperty("--sx");
      el.style.removeProperty("--sy");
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
  }, [on]);
  return ref;
}

/** The same three example payments, sealed for anyone on chain and readable by the auditor. Also used beside sign-in. */
export function TwoViews({ sheen = false }: { sheen?: boolean }) {
  const [auditor, setAuditor] = useState(false);
  const slab = useSheen<HTMLElement>(sheen);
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
              className={`min-h-9 rounded-lg px-3 text-[13px] font-medium transition-colors duration-[120ms] ${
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
              <span className="block truncate text-[0.95rem] font-medium">{r.who}</span>
              <span className="block text-[13px] text-ink-faint">{r.what}</span>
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
      <figcaption className="sr-only">Illustration: the same three payments, sealed for anyone on chain and readable by the company auditor.</figcaption>
    </figure>
  );
}
