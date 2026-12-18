import { useState } from "react";
import { Link } from "react-router-dom";
import { Icon } from "../components/icons";
import { Site, btnPrimary, btnSecondary } from "../components/landing/site";
import { LockIcon, Sealed } from "../components/ui";

/** Public landing page, shown at "/" when nobody is signed in on this device. */
export function Landing() {
  return (
    <Site>
      <section aria-labelledby="hero-title" className="mx-auto max-w-[1120px] px-5 pt-12 pb-14 sm:px-6 lg:pt-20 lg:pb-20">
        <div className="grid items-center gap-12 lg:grid-cols-[1fr_29rem] lg:gap-16">
          <div>
            <h1 id="hero-title" className="max-w-[14ch] text-[clamp(2.4rem,5.6vw,4rem)] leading-[1.02] font-[660] tracking-[-0.04em]">
              Payroll in stablecoins. Amounts stay private.
            </h1>
            <p className="mt-5 max-w-[46ch] text-[1.125rem] leading-relaxed text-ink-soft">
              Pay salaries and expenses in USDC on Stellar. The chain shows who was paid, never how much.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link to="/start" className={btnPrimary}>Launch app</Link>
              <Link to="/demo" className={btnSecondary}>Try the demo</Link>
            </div>
          </div>
          <TwoViews />
        </div>
      </section>

      <section aria-label="Features" className="border-t border-rule bg-paper">
        <ul className="mx-auto grid max-w-[1120px] list-none gap-8 px-5 py-12 sm:px-6 md:grid-cols-3 md:gap-10 md:py-16">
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
      <span className="grid size-9 place-items-center rounded-lg border border-rule bg-sheet text-ink">
        <Icon name={icon} className="size-[18px]" />
      </span>
      <h2 className="mt-4 text-[1.05rem]">{title}</h2>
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

function TwoViews() {
  const [auditor, setAuditor] = useState(false);
  return (
    <figure className="m-0 overflow-hidden rounded-2xl border border-rule bg-sheet shadow-[0_1px_2px_rgb(20_22_26/0.04),0_24px_48px_-24px_rgb(20_22_26/0.18)]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule bg-rail px-4 py-3 sm:px-5">
        <span className="text-sm font-medium">December payments <span className="ml-1 rounded-md bg-lift px-1.5 py-0.5 text-xs font-normal text-ink-faint">Example</span></span>
        <div className="inline-flex rounded-lg bg-[#e7e9ed] p-0.5" role="group" aria-label="View the payments as">
          {[
            { on: false, label: "Anyone on chain" },
            { on: true, label: "Your auditor" },
          ].map((o) => (
            <button
              key={o.label}
              type="button"
              aria-pressed={auditor === o.on}
              onClick={() => setAuditor(o.on)}
              className={`min-h-9 rounded-md px-3 text-[13px] transition-colors ${
                auditor === o.on ? "bg-sheet font-medium text-ink shadow-[0_1px_2px_rgb(20_22_26/0.12)]" : "text-ink-soft hover:text-ink"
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
              <span key="open" className="unseal inline-flex min-w-32 items-center justify-end gap-1.5 py-0.5 text-[0.95rem] font-medium tabular-nums">
                {r.amount}
                <LockIcon className="size-3 text-seal" />
              </span>
            ) : (
              <Sealed label="sealed" className="min-w-32! py-1!" />
            )}
          </li>
        ))}
      </ul>
      <figcaption className="sr-only">Illustration: the same three payments, sealed for anyone on chain and readable by the company auditor.</figcaption>
    </figure>
  );
}
