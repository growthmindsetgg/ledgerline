import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Wordmark } from "../brand";
import { ThemeToggle } from "../theme-toggle";
import { DOCS, Ext, REPO } from "./evidence";

/* Same machined keys as the app's buttonCls (.btn recipes in index.css), at the landing's larger size. */
const btnShape = "btn inline-flex min-h-11 items-center justify-center gap-2 rounded-full px-5 text-[0.95rem] font-medium whitespace-nowrap no-underline";
export const btnPrimary = `${btnShape} btn-primary`;
export const btnSecondary = `${btnShape} btn-quiet`;

/** The public pages' frame: header, page, slim footer. */
export function Site({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-paper text-[16px] leading-[1.55]">
      <a href="#main" className="sr-only z-50 rounded-lg bg-ink px-4 py-3 font-medium text-paper focus:not-sr-only focus:fixed focus:top-3 focus:left-3">
        Skip to content
      </a>
      <header className="sticky top-0 z-40 border-b border-rule bg-paper/80 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-[1200px] items-center gap-3 px-5 sm:px-6">
          <Link to="/" className="inline-flex min-h-11 items-center rounded-lg" aria-label="Ledgerline home">
            <Wordmark />
          </Link>
          <nav aria-label="Site" className="ml-auto flex items-center gap-1 sm:gap-2">
            <Link to="/docs" className="inline-flex min-h-11 items-center rounded-lg px-2 text-sm whitespace-nowrap text-ink-soft hover:text-ink sm:px-3">
              <span className="sm:hidden">Docs</span>
              <span className="hidden sm:inline">How it works</span>
            </Link>
            <Link to="/proof" className="inline-flex min-h-11 items-center rounded-lg px-2 text-sm whitespace-nowrap text-ink-soft hover:text-ink sm:px-3">
              <span className="sm:hidden">Proof</span>
              <span className="hidden sm:inline">On-chain proof</span>
            </Link>
            <ThemeToggle />
            <Link to="/start" className={`${btnSecondary} min-h-10! px-4! text-sm!`}>Sign in</Link>
          </nav>
        </div>
      </header>
      <main id="main" tabIndex={-1} className="flex-1 focus:outline-none">
        {children}
      </main>
      <footer className="border-t border-rule text-sm text-ink-soft">
        <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-6 sm:px-6">
          <p>Built for Stellar Hacks: Full Orbit. Testnet only, not audited.</p>
          <nav aria-label="Project" className="flex gap-5">
            <Ext href={REPO} className="inline-flex min-h-11 items-center hover:text-ink">GitHub</Ext>
            <Link to="/docs" className="inline-flex min-h-11 items-center hover:text-ink">Docs</Link>
            <Ext href={DOCS.readme} className="inline-flex min-h-11 items-center hover:text-ink">README</Ext>
          </nav>
        </div>
      </footer>
    </div>
  );
}
