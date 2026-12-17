import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Wordmark } from "../components/brand";
import { CONTRACTS, DOCS, Ext, REPO, RUN_TOKEN, explorerContract, linkCls } from "../components/landing/evidence";
import { AuditLogShot, AuditorShot, ExpenseShot, OffboardShot, PayrollShot } from "../components/landing/feature-shots";
import { HeroLedger } from "../components/landing/hero-ledger";

const btnShape =
  "min-h-[44px] items-center justify-center gap-2 rounded-xl px-[18px] text-[0.95rem] font-semibold whitespace-nowrap no-underline transition-colors";
const btnBase = `inline-flex ${btnShape}`;
const btnPrimary = `${btnBase} bg-intaglio text-paper hover:bg-intaglio-deep`;
const secondaryLook = "border border-edge text-ink hover:border-ink-soft hover:bg-lift";
const btnSecondary = `${btnBase} ${secondaryLook}`;

const WALLETS_LINE = "Connect a Stellar wallet that can sign messages (Freighter/Varial, xBull, Hana and others), or use a demo account with no install.";
const OPERATORS_LINE = "Server operators can't spend past the allowance you set on chain.";
const ASSISTANT_LINE = "An assistant reads the receipt (built-in parser, or Claude when enabled); a fixed policy, not the model, decides what gets paid.";

/** Public landing page, shown at "/" when nobody is signed in on this device. */
export function Landing() {
  return (
    <div className="min-h-screen text-[16px] leading-[1.55]">
      <a
        href="#main"
        className="sr-only z-50 rounded-lg bg-intaglio px-4 py-3 font-semibold text-paper focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to content
      </a>

      <div className="border-b border-rule bg-rail text-[13px] text-ink-soft">
        <div className="mx-auto flex max-w-[1120px] flex-wrap justify-between gap-x-4 gap-y-1 px-5 py-2 sm:px-6">
          <span>
            <span className="mr-2 inline-block size-1.5 rounded-full bg-ok align-middle" aria-hidden />
            Running on Stellar testnet. Test dollars (tUSDC) only; nothing here is real money.
          </span>
          <span>Built for Stellar Hacks: Full Orbit, December 2026</span>
        </div>
      </div>

      <header className="sticky top-0 z-40 border-b border-rule bg-paper/90 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-[1120px] items-center gap-4 px-5 sm:px-6 lg:gap-8">
          <Link to="/" className="inline-flex min-h-[44px] items-center rounded-lg" aria-label="Ledgerline home">
            <Wordmark />
          </Link>
          <nav aria-label="Page sections" className="hidden gap-1 text-[0.9375rem] text-ink-soft lg:flex">
            {[
              ["#how", "How it works"],
              ["#privacy", "Privacy"],
              ["#features", "Features"],
              ["#stellar", "Built on Stellar"],
              ["#start", "Get started"],
            ].map(([href, label]) => (
              <a key={href} href={href} className="inline-flex min-h-[44px] items-center rounded-lg px-2.5 hover:text-ink">
                {label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <Ext href={REPO} className={`hidden sm:inline-flex ${btnShape} ${secondaryLook}`}>GitHub</Ext>
            <Link to="/start" className={btnPrimary}>Launch app</Link>
          </div>
        </div>
      </header>

      <main id="main" tabIndex={-1} className="focus:outline-none">
        {/* 1. Hero */}
        <section aria-labelledby="hero-title" className="mx-auto max-w-[1120px] px-5 pt-16 pb-20 sm:px-6 lg:pt-24 lg:pb-24">
          <div className="grid items-center gap-12 lg:grid-cols-[1.05fr_0.95fr] lg:gap-16">
            <div>
              <h1 id="hero-title" className="max-w-[16ch] text-[clamp(2.4rem,5.2vw,3.75rem)] leading-[1.04] font-[680] tracking-[-0.035em]">
                Stablecoin payroll where the amounts stay private.
              </h1>
              <p className="mt-6 max-w-[60ch] text-[1.125rem] leading-relaxed text-ink-soft">
                Ledgerline pays salaries and expense claims as confidential transfers on Stellar. The chain records who was paid and when, never how
                much: amounts are encrypted with zero-knowledge proofs, readable only by the sender, the person paid and your company's auditor.
                It runs on Stellar testnet with tUSDC, a test dollar we issue.
              </p>
              <div className="mt-9 flex flex-wrap gap-3">
                <Link to="/start?guided=1" className={btnPrimary}>Try the guided demo</Link>
                <Link to="/start" className={btnSecondary}>Launch app</Link>
              </div>
              <p className="mt-4 max-w-[52ch] text-sm text-ink-soft">
                No wallet or install needed for the demo: about 10 minutes, playing owner, employee and auditor in one browser.
              </p>
            </div>
            <HeroLedger />
          </div>
        </section>

        {/* 2. Evidence strip: every figure from README.md or deployments/judge-run.json */}
        <section aria-label="Measured on testnet" className="mx-auto max-w-[1120px] px-5 sm:px-6">
          <ul className="m-0 grid list-none grid-cols-1 border-t border-rule p-0 sm:grid-cols-2 lg:grid-cols-4">
            <Fact figure="27" text="testnet transactions in one end-to-end run, finished in 234 s">
              <Ext href={DOCS.judgeRun}>See every hash</Ext>
            </Fact>
            <Fact figure="~15 s" text="to prove and send a confidential payment, in your browser tab" />
            <Fact figure="~10 s" text="to register a private account, with the proof made on your device" />
            <Fact figure="3506 · 3504 · 3602" small text="contract refusals in the run: a replayed payment, a revoked allowance, a removed member">
              <Ext href={DOCS.security}>Read the key model</Ext>
            </Fact>
          </ul>
        </section>

        {/* 3. How it works */}
        <Band id="how" title="From an empty wallet to a private payroll, in four steps.">
          <p className="mt-4 max-w-[60ch] text-[1.0625rem] leading-relaxed text-ink-soft">
            Each wrap, registration and payment is a Stellar testnet transaction you can open on stellar.expert.
          </p>
          <ol className="m-0 mt-12 grid list-none gap-8 p-0 lg:grid-cols-4">
            {[
              {
                t: "Create the company",
                who: "Owner",
                d: "Your browser deploys the company's own confidential token and allowlist through the factory, and creates the auditor's key.",
              },
              {
                t: "Fund the treasury",
                who: "Owner",
                d: "Take test dollars from the faucet and wrap them into the confidential balance. The wrapped amount is public; the balance after it is not.",
              },
              {
                t: "Invite your team",
                who: "Employees, managers, auditor",
                d: "People join by invite link. Each registers a private account with a proof made in their own browser, in about 10 seconds.",
              },
              {
                t: "Pay, then check",
                who: "Owner, operators, auditor",
                d: "Pay from the treasury, or let an operator pay from an allowance you grant on chain. The auditor decrypts every amount and matches it to the books.",
              },
            ].map((s, i) => (
              <li key={s.t} className="relative grid grid-cols-[2rem_1fr] gap-x-4 lg:block">
                <span
                  aria-hidden
                  className="relative z-10 grid size-8 place-items-center rounded-full border border-edge bg-paper text-sm font-semibold text-ink"
                >
                  {i + 1}
                </span>
                {i < 3 && <span aria-hidden className="absolute top-4 left-10 hidden h-px w-[calc(100%-1rem)] bg-rule lg:block" />}
                <div>
                  <h3 className="text-[1.125rem] lg:mt-5">{s.t}</h3>
                  <p className="mt-1 text-[13px] text-ink-soft">{s.who}</p>
                  <p className="mt-2.5 text-[0.9375rem] text-ink-soft">{s.d}</p>
                </div>
              </li>
            ))}
          </ol>
        </Band>

        {/* 4. Privacy */}
        <Band id="privacy" title="What the chain shows, and what it doesn't.">
          <div className="table-wrap mt-10">
            <table className="w-full min-w-[34rem] border-collapse text-[0.9375rem]">
              <caption className="pb-3 text-left text-sm text-ink-soft">Who can read each kind of information, from docs/SECURITY.md</caption>
              <thead>
                <tr>
                  {["Information", "On Stellar", "Who can read it"].map((h) => (
                    <th key={h} scope="col" className="border-b border-edge py-3 pr-4 text-left text-sm font-semibold text-ink-soft">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <PrivRow info="Who paid whom, and when" chain="Public" tone="public" who="Anyone" />
                <PrivRow info="Payroll and reimbursement amounts" chain="Encrypted" tone="sealed" who="The sender, the recipient and the company auditor" />
                <PrivRow info="Confidential balances" chain="Encrypted" tone="sealed" who="The holder and the company auditor" />
                <PrivRow info="Amounts wrapped in or unwrapped out" chain="Public" tone="public" who="Anyone. Unwrapping a whole salary at once reveals it." />
                <PrivRow info="Salaries and policy limits" chain="Not on chain" tone="off" who="The Ledgerline server, which stores them encrypted with a server key" />
              </tbody>
            </table>
          </div>
          <div className="mt-6 max-w-[75ch] rounded-r-xl border-l-[3px] border-ink-soft bg-sheet px-4 py-3.5 text-[0.9375rem] text-ink-soft">
            <p>
              The Ledgerline server stores salaries and claim amounts encrypted with a server key, and it can read them to build reports. It never
              receives your confidential keys. Two server-held operator keys can pay, but only from allowances you grant on chain, until they
              expire, and only to accounts on the company allowlist. <strong className="font-semibold text-ink">{OPERATORS_LINE}</strong>{" "}
              <Ext href={DOCS.security}>Full trust model</Ext>
            </p>
          </div>
        </Band>

        {/* 5. Features */}
        <Band id="features" title="What a small finance team runs each month.">
          <div className="mt-4">
            <Feature
              kicker="Payroll"
              title="Pay everyone from the treasury, or hand it to a capped operator."
              shot={<PayrollShot />}
            >
              <p>
                Prepare a pay run from saved salaries. Pay it yourself, with one proof per payslip made in your browser, or let the payroll operator
                pay it from an allowance you granted. {OPERATORS_LINE} The token contract refuses anything past the cap, after expiry, or after you
                revoke.
              </p>
            </Feature>
            <Feature kicker="Expenses" title="The assistant reads the receipt. Your policy decides." shot={<ExpenseShot />} flip>
              <p>{ASSISTANT_LINE} Approved claims are paid from an on-chain allowance with a fixed ceiling.</p>
              <ul className="m-0 mt-4 list-none p-0 text-[0.9375rem]">
                {[
                  "Rejected outright: over the per-claim or monthly limit, or a duplicate receipt.",
                  "Sent to a person: no receipt file, date out of range, confidence under 0.8, any edited field, or at or above the auto-approve amount.",
                  "Nobody can approve their own claim.",
                  "If the allowance is short, nothing is sent and the claim says why.",
                ].map((t) => (
                  <li key={t} className="relative py-1.5 pl-5 before:absolute before:top-[1.05rem] before:left-1 before:h-px before:w-2 before:bg-ink-soft">
                    {t}
                  </li>
                ))}
              </ul>
            </Feature>
            <Feature kicker="Auditor view" title="Your auditor checks the chain, not an export you sent them." shot={<AuditorShot />}>
              <p>
                The auditor joins with a key that is created in the owner's browser and travels only in the invite link's fragment, which browsers
                never send to a server. In their own browser they decrypt every payment on the company token and see each one matched to a payslip
                or an expense claim.
              </p>
            </Feature>
            <Feature kicker="Audit log" title="A log that can't be quietly rewritten." shot={<AuditLogShot />} flip>
              <p>
                Actions such as adding someone to payroll, creating pay runs, approving claims, changing policy and offboarding go into a hash-chained log. Its latest hash is anchored on Stellar
                through our AuditAnchor contract, so anyone holding the log can confirm it has not been edited since.
              </p>
            </Feature>
            <Feature kicker="Offboarding" title="Offboard in two steps, and the token enforces the second." shot={<OffboardShot />}>
              <p>
                First the person leaves payroll and keeps only the ability to cash out. Then closing the account removes them from the company
                allowlist on chain, after which the token refuses any payment to or withdrawal from it.
              </p>
            </Feature>
          </div>
        </Band>

        {/* 6. Built on Stellar */}
        <Band id="stellar" title="Built on Stellar, from open building blocks.">
          <p className="mt-4 max-w-[60ch] text-[1.0625rem] leading-relaxed text-ink-soft">
            We wrote the product and one small contract. The confidential token contracts come from OpenZeppelin, pinned to a release, and proofs are made with the open-source stellar-confidential-token-sdk.
          </p>
          <ul className="m-0 mt-10 grid list-none border-t border-rule p-0 md:grid-cols-2 lg:grid-cols-3">
            <Tech t="Soroban smart contracts">
              Each company gets its own confidential token and allowlist from a factory. Our AuditAnchor contract (Rust, 8 tests) records the audit
              log's hash.
            </Tech>
            <Tech t="OpenZeppelin confidential token v0.8.0">
              Verifier, auditor registry, token factory, compliant token and allowlist, deployed by us from the pinned tag.
            </Tech>
            <Tech t="Zero-knowledge proofs in the browser">
              Proofs are made in your tab with stellar-confidential-token-sdk and bb.js 0.87.0. Your confidential keys are derived from your Stellar
              key and never leave the device.
            </Tech>
            <Tech t="Stellar wallets">
              {WALLETS_LINE} Wallet support is new: the full flow was tested with a development wallet that answers like a SEP-53 extension, not yet
              with each third-party wallet.
            </Tech>
            <Tech t="tUSDC on testnet">
              A test dollar we issue as a classic Stellar asset with its contract, so the faucet works for everyone. Circle's testnet USDC is not used.
            </Tech>
            <Tech t="Receipt reading">{ASSISTANT_LINE} The live site uses the built-in parser.</Tech>
          </ul>
          <div className="mt-8 text-sm text-ink-soft">
            <p>Canonical testnet contracts, used by the evidence run:</p>
            <ul className="m-0 mt-2 flex list-none flex-wrap gap-x-5 gap-y-1 p-0">
              {CONTRACTS.map((c) => (
                <li key={c.id}>
                  <a
                    href={explorerContract(c.id)}
                    target="_blank"
                    rel="noreferrer"
                    className={`inline-flex min-h-[44px] items-center gap-1.5 ${linkCls}`}
                    aria-label={`${c.name} contract ${c.id.slice(0, 8)} on stellar.expert (opens in a new tab)`}
                  >
                    {c.name} <span className="font-mono text-[13px]">{c.id.slice(0, 8)}…</span>
                  </a>
                </li>
              ))}
              <li>
                <a
                  href={explorerContract(RUN_TOKEN)}
                  target="_blank"
                  rel="noreferrer"
                  className={`inline-flex min-h-[44px] items-center gap-1.5 ${linkCls}`}
                  aria-label={`Company token from the evidence run, ${RUN_TOKEN.slice(0, 8)}, on stellar.expert (opens in a new tab)`}
                >
                  Evidence-run company token <span className="font-mono text-[13px]">{RUN_TOKEN.slice(0, 8)}…</span>
                </a>
              </li>
            </ul>
            <p className="mt-2">
              The live site runs its own copy of the same contracts. <Ext href={DOCS.contracts}>Both deployments are listed in the README</Ext>.
            </p>
          </div>
        </Band>

        {/* 7. Get started: register with a wallet, or a demo account */}
        <Band id="start" title="Two ways to get started.">
          <div className="mt-10 grid gap-6 md:grid-cols-2">
            <Path
              primary
              title="Guided demo, no wallet"
              sub="Best for a first look. About 10 minutes."
              steps={[
                "Choose a name. We create a demo account: a Stellar testnet key made and kept in this browser.",
                "A guide docked in the corner walks you through the eight steps of the demo script: create the company, fund it, invite people, claim expenses, run payroll, audit, and offboard.",
                "Play owner, employee and auditor in one browser, switching with Acting as at the bottom of the sidebar.",
              ]}
              cta={<Link to="/start?guided=1" className={btnPrimary}>Start the guided demo</Link>}
              after={<Ext href={DOCS.demo}>Read the demo script</Ext>}
            />
            <Path
              title="Your own Stellar wallet"
              sub="Set your wallet to Testnet before you connect."
              steps={[
                "Connect a Stellar wallet that can sign messages: Freighter/Varial, xBull, Hana and others.",
                "Sign one message to sign in. It costs nothing and moves no funds.",
                "Create a company to become its owner, or open the invite link you were sent to join as employee, manager or auditor.",
              ]}
              cta={<Link to="/start" className={btnSecondary}>Connect a wallet</Link>}
              after={<span>Your role comes from the company you create or the invite you open.</span>}
            />
          </div>
        </Band>

        {/* 8. FAQ */}
        <Band id="faq" title="Common questions.">
          <div className="mt-8 max-w-[75ch]">
            <Faq q="Is any of this real money?">
              No. Everything runs on Stellar testnet with tUSDC, a test dollar we issue. Anyone with the link can create companies on the live site,
              so treat anything you enter there as public test data.
            </Faq>
            <Faq q="Do I need a wallet?">
              No. {WALLETS_LINE} A demo account is a testnet key kept in this browser's storage, so one person can play every role.
            </Faq>
            <Faq q="Why must the wallet sign messages?">
              Your confidential keys are derived in the browser from a signed message (SEP-53). A wallet that can't sign messages can't hold a
              private balance.
            </Faq>
            <Faq q="What can the Ledgerline server see?">
              Salaries, claim amounts and policy limits, stored encrypted with a server key; it can read them. It never receives your confidential
              keys. It holds two operator keys that can pay, but {OPERATORS_LINE.charAt(0).toLowerCase() + OPERATORS_LINE.slice(1)} Revoking ends an
              allowance at once.
            </Faq>
            <Faq q="What if the assistant misreads a receipt?">
              It only fills in fields. A fixed policy, not the model, decides what gets paid: hard limits reject, low-confidence or edited claims go to
              a person, and automatic payments come from an allowance the contract caps.
            </Faq>
            <Faq q="How do I check it myself?">
              Clone the repository and run <code>pnpm judge</code>. It runs the whole money flow on testnet in 4 to 6 minutes, prints every
              transaction, and exits non-zero if any step fails or any expected refusal gets through.
            </Faq>
            <Faq q="Has it been audited?">
              No. It is a hackathon build on testnet, and the confidential token contracts and SDK it uses are developer previews.
            </Faq>
          </div>
        </Band>
      </main>

      <footer className="border-t border-rule bg-rail py-14 text-sm text-ink-soft">
        <div className="mx-auto grid max-w-[1120px] grid-cols-2 gap-8 px-5 sm:px-6 md:grid-cols-[2fr_1fr_1fr_1fr]">
          <div className="col-span-2 md:col-span-1">
            <Wordmark />
            <p className="mt-3 max-w-[36ch]">
              Confidential payroll and expense reimbursements on Stellar. Built for Stellar Hacks: Full Orbit, December 2026. Testnet only; not
              audited.
            </p>
          </div>
          <FooterCol title="Product">
            <Link to="/start?guided=1" className={footLink}>Guided demo</Link>
            <Link to="/start" className={footLink}>Launch app</Link>
            <Link to="/lab" className={footLink}>Browser self-test</Link>
          </FooterCol>
          <FooterCol title="Docs">
            <Ext href={DOCS.readme} className={footLink}>README</Ext>
            <Ext href={DOCS.demo} className={footLink}>Demo script</Ext>
            <Ext href={DOCS.architecture} className={footLink}>Architecture</Ext>
            <Ext href={DOCS.security} className={footLink}>Security</Ext>
          </FooterCol>
          <FooterCol title="Code">
            <Ext href={REPO} className={footLink}>GitHub</Ext>
            <Ext href={DOCS.judgeRun} className={footLink}>Evidence run</Ext>
            <Ext href={DOCS.contracts} className={footLink}>Deployed contracts</Ext>
          </FooterCol>
        </div>
      </footer>
    </div>
  );
}

const footLink = "flex min-h-[44px] items-center hover:text-ink";

function FooterCol({ title, children }: { title: string; children: ReactNode }) {
  return (
    <nav aria-label={title}>
      <h2 className="m-0 mb-1 text-sm font-semibold text-ink">{title}</h2>
      {children}
    </nav>
  );
}

function Band({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-20 border-t border-rule py-[72px] md:py-28">
      <div className="mx-auto max-w-[1120px] px-5 sm:px-6">
        <h2 id={`${id}-title`} className="max-w-[22ch] text-[clamp(1.75rem,3vw,2.5rem)] leading-[1.1] font-[660] tracking-[-0.025em]">
          {title}
        </h2>
        {children}
      </div>
    </section>
  );
}

function Fact({ figure, text, small, children }: { figure: string; text: string; small?: boolean; children?: ReactNode }) {
  return (
    <li className="border-rule py-7 pr-6 [&:not(:first-child)]:border-t sm:[&:not(:first-child)]:border-t-0 sm:[&:nth-child(n+3)]:border-t sm:[&:nth-child(even)]:border-l sm:[&:nth-child(even)]:pl-6 lg:[&:nth-child(n+3)]:border-t-0 lg:[&:not(:first-child)]:border-l lg:[&:not(:first-child)]:pl-6">
      <p className={`font-[650] tracking-[-0.02em] text-ink ${small ? "text-[1.35rem] leading-[2.6rem]" : "text-[1.75rem]"}`}>{figure}</p>
      <p className="mt-1 text-sm text-ink-soft">{text}</p>
      {children ? <p className="mt-0.5 text-[13px] [&_a]:inline-flex [&_a]:min-h-[44px] [&_a]:items-center">{children}</p> : null}
    </li>
  );
}

function PrivRow({ info, chain, tone, who }: { info: string; chain: string; tone: "public" | "sealed" | "off"; who: string }) {
  const c = { public: "text-ok", sealed: "text-seal", off: "text-ink-soft" }[tone];
  return (
    <tr>
      <th scope="row" className="border-b border-rule py-3.5 pr-4 text-left align-top font-normal text-ink">{info}</th>
      <td className={`border-b border-rule py-3.5 pr-4 align-top ${c}`}>{chain}</td>
      <td className="border-b border-rule py-3.5 pr-4 align-top text-ink-soft">{who}</td>
    </tr>
  );
}

function Feature({ kicker, title, shot, flip, children }: { kicker: string; title: string; shot: ReactNode; flip?: boolean; children: ReactNode }) {
  return (
    <article className="grid items-center gap-7 border-t border-rule py-14 first:border-t-0 lg:grid-cols-2 lg:gap-16">
      <div className={flip ? "lg:order-2" : undefined}>
        <p className="text-sm font-semibold text-ink-soft">{kicker}</p>
        <h3 className="mt-2 max-w-[22ch] text-[1.6rem] leading-tight font-[640] tracking-[-0.02em]">{title}</h3>
        <div className="mt-3.5 max-w-[52ch] text-ink-soft">{children}</div>
      </div>
      <div className="min-w-0">{shot}</div>
    </article>
  );
}

function Tech({ t, children }: { t: string; children: ReactNode }) {
  return (
    <li className="border-b border-rule py-6 md:pr-6">
      <h3 className="text-base font-semibold text-ink">{t}</h3>
      <p className="mt-1.5 text-[0.9375rem] text-ink-soft">{children}</p>
    </li>
  );
}

function Path({ title, sub, steps, cta, after, primary }: { title: string; sub: string; steps: string[]; cta: ReactNode; after: ReactNode; primary?: boolean }) {
  return (
    <div className={`flex flex-col rounded-2xl border bg-sheet p-7 ${primary ? "border-intaglio/45" : "border-rule"}`}>
      <h3 className="text-[1.25rem] font-[640]">{title}</h3>
      <p className="mt-1.5 text-sm text-ink-soft">{sub}</p>
      <ol className="m-0 mt-5 mb-7 list-none space-y-3.5 p-0 text-[0.9375rem] text-ink-soft">
        {steps.map((s, i) => (
          <li key={s} className="grid grid-cols-[1.75rem_1fr] gap-3">
            <span aria-hidden className="grid size-7 place-items-center rounded-full border border-edge text-[13px] font-semibold text-ink">
              {i + 1}
            </span>
            <span>{s}</span>
          </li>
        ))}
      </ol>
      <div className="mt-auto flex flex-wrap items-center gap-x-5 gap-y-3">
        {cta}
        <span className="text-sm text-ink-soft">{after}</span>
      </div>
    </div>
  );
}

function Faq({ q, children }: { q: string; children: ReactNode }) {
  return (
    <details className="group border-b border-rule">
      <summary className="flex min-h-[52px] cursor-pointer list-none items-center justify-between gap-4 py-3 font-semibold text-ink [&::-webkit-details-marker]:hidden">
        {q}
        <span aria-hidden className="text-ink-soft transition-transform group-open:rotate-45">+</span>
      </summary>
      <p className="pb-5 text-ink-soft">{children}</p>
    </details>
  );
}
