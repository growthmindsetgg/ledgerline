import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { CONTRACTS, DOCS, Ext, RUN_TOKEN, explorerContract, linkCls } from "../components/landing/evidence";
import { AuditLogShot, AuditorShot, ExpenseShot, OffboardShot, PayrollShot } from "../components/landing/feature-shots";
import { HeroLedger } from "../components/landing/hero-ledger";
import { Site, btnSecondary } from "../components/landing/site";
import { LiveTest } from "../components/live-test";

/**
 * /proof: the on-chain evidence behind the product. Every figure and hash is
 * from README.md or deployments/judge-run.json (see components/landing/evidence.tsx).
 */
export function Proof() {
  return (
    <Site>
      <div className="mx-auto max-w-[1200px] px-5 pt-12 pb-20 sm:px-6 lg:pt-16">
        <h1 className="text-[clamp(2rem,4vw,2.75rem)] leading-[1.08] font-medium tracking-[-0.03em]">Test runs on Stellar</h1>
        <p className="mt-3 max-w-[60ch] text-ink-soft">
          One end-to-end run of <code>pnpm judge</code> on Stellar testnet, 17 Dec 2026. <Ext href={DOCS.judgeRun}>Every hash from the run</Ext>
        </p>

        {/* Every figure from README.md or deployments/judge-run.json */}
        <ul className="m-0 mt-10 grid list-none grid-cols-1 gap-px overflow-hidden rounded-[14px] border border-rule bg-rule p-0 sm:grid-cols-2 lg:grid-cols-4">
          <Fact figure="27" text="testnet transactions in one end-to-end run, finished in 234 s" />
          <Fact figure="~15 s" text="to prove and send a confidential payment, in your browser tab" />
          <Fact figure="~10 s" text="to register a private account, with the proof made on your device" />
          <Fact figure="3506, 3504, 3602" small text="contract refusals in the run: a replayed payment, a revoked allowance, a removed member">
            <Ext href={DOCS.security}>Read the key model</Ext>
          </Fact>
        </ul>

        <Block title="Watch it run" id="watch-it-run">
          <p className="mb-4 max-w-[62ch] text-ink-soft">
            Don't take the run above on trust: run the same scenario yourself, now, on Stellar testnet. Every transaction appears with a link to the public explorer as
            it lands.
          </p>
          <LiveTest cta="Run a live test on Stellar testnet (about 2 minutes, throwaway test accounts)" />
        </Block>

        <Block title="The same payments, two views">
          <div className="max-w-[40rem]"><HeroLedger /></div>
        </Block>

        <Block title="Transactions by feature">
          <div className="grid gap-5 lg:grid-cols-2">
            <Shot title="Payroll and operator allowances"><PayrollShot /></Shot>
            <Shot title="Auditor decryption"><AuditorShot /></Shot>
            <Shot title="Expense policy checks"><ExpenseShot /></Shot>
            <Shot title="Offboarding"><OffboardShot /></Shot>
            <Shot title="Audit log anchoring"><AuditLogShot /></Shot>
          </div>
        </Block>

        <Block title="What the chain shows">
          <div className="table-wrap surface overflow-hidden rounded-[14px]">
            <table className="w-full min-w-[34rem] border-collapse text-[0.9375rem]">
              <caption className="sr-only">Who can read each kind of information, from docs/SECURITY.md</caption>
              <thead>
                <tr>
                  {["Information", "On Stellar", "Who can read it"].map((h) => (
                    <th key={h} scope="col" className="px-4 py-2.5 text-left text-xs font-medium text-ink-soft">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <PrivRow info="Who paid whom, and when" chain="Public" tone="public" who="Anyone" />
                <PrivRow info="Payroll and reimbursement amounts" chain="Encrypted" tone="sealed" who="The person paid, the owner and managers, the auditor and the Ledgerline server" />
                <PrivRow info="Confidential balances" chain="Encrypted" tone="sealed" who="The holder, the auditor and the company's owner, who made the auditor key" />
                <PrivRow info="Amounts moved into or out of a private balance" chain="Public" tone="public" who="Anyone. Withdrawing a whole salary at once reveals it." />
                <PrivRow info="Salaries and policy limits" chain="Not on chain" tone="off" who="Salaries: the person paid, the owner and managers, and the auditor. Limits: everyone in the company. The Ledgerline server keeps both encrypted with its own key, so it can read them too." />
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-sm text-ink-soft">
            Server operators can't spend past the allowance you set on chain. <Ext href={DOCS.security}>Full trust model</Ext>
          </p>
        </Block>

        <Block title="Contracts on testnet">
          <ul className="m-0 grid list-none gap-x-8 p-0 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {CONTRACTS.map((c) => (
              <li key={c.id}>
                <ContractLink id={c.id} name={c.name} label={`${c.name} contract`} />
              </li>
            ))}
            <li>
              <ContractLink id={RUN_TOKEN} name="Evidence-run company token" label="Company token from the evidence run," />
            </li>
          </ul>
          <p className="mt-2 text-sm text-ink-soft">
            The live site runs its own copy of the same contracts. <Ext href={DOCS.contracts}>Both deployments are listed in the README</Ext>.
          </p>
        </Block>

        <Block title="Questions">
          <dl className="m-0 max-w-[70ch] divide-y divide-rule border-y border-rule text-[0.95rem]">
            <Qa q="Is any of this real money?">No. Stellar testnet and tUSDC, a test dollar we issue.</Qa>
            <Qa q="Has it been audited?">No, and the confidential token contracts are developer previews.</Qa>
            <Qa q="How do I check it myself?">Press <a href="#watch-it-run" className={linkCls}>Run a live test</a> above, or clone the repository and run <code>pnpm judge</code>. It exits non-zero if any step fails or any expected refusal gets through.</Qa>
          </dl>
        </Block>

        <Block title="Try it yourself">
          <p className="max-w-[60ch] text-ink-soft">
            The demo runs the real flow on testnet: you create a company, pay people and audit the books, playing each person in this browser. No wallet needed.
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-3">
            <Link to="/demo" className={btnSecondary}>Try the demo</Link>
            <Link to="/verify-payment" className={`inline-flex min-h-11 items-center ${linkCls}`}>Check a payment proof</Link>
            <Link to="/docs" className={`inline-flex min-h-11 items-center ${linkCls}`}>How it works</Link>
          </div>
          <p className="mt-3 max-w-[60ch] text-sm text-ink-soft">
            On the demo page, "Set up a test company for me" builds a funded test company with one private payment already made, then signs you in as its owner.
          </p>
        </Block>
      </div>
    </Site>
  );
}

function Block({ title, id, children }: { title: string; id?: string; children: ReactNode }) {
  return (
    <section id={id} className="mt-16 scroll-mt-20">
      <h2 className="mb-5 text-[1.35rem] font-semibold tracking-[-0.02em]">{title}</h2>
      {children}
    </section>
  );
}

function Shot({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="mb-2 text-sm font-medium text-ink-soft">{title}</h3>
      {children}
    </div>
  );
}

function Fact({ figure, text, small, children }: { figure: string; text: string; small?: boolean; children?: ReactNode }) {
  return (
    <li className="bg-card px-5 py-6">
      <p className={`font-medium tracking-[-0.02em] text-ink tabular-nums ${small ? "text-[1.35rem] leading-[2.4rem]" : "text-[1.75rem] leading-[2.4rem]"}`}>{figure}</p>
      <p className="mt-1 text-sm text-ink-soft">{text}</p>
      {children ? <p className="mt-1 text-[13px]">{children}</p> : null}
    </li>
  );
}

function PrivRow({ info, chain, tone, who }: { info: string; chain: string; tone: "public" | "sealed" | "off"; who: string }) {
  const c = { public: "text-ink", sealed: "font-medium text-seal", off: "text-ink-soft" }[tone];
  return (
    <tr>
      <th scope="row" className="border-t border-rule px-4 py-3 text-left align-top font-normal text-ink">{info}</th>
      <td className={`border-t border-rule px-4 py-3 align-top ${c}`}>{chain}</td>
      <td className="border-t border-rule px-4 py-3 align-top text-ink-soft">{who}</td>
    </tr>
  );
}

function ContractLink({ id, name, label }: { id: string; name: string; label: string }) {
  return (
    <a
      href={explorerContract(id)}
      target="_blank"
      rel="noreferrer"
      className={`inline-flex min-h-11 items-center gap-1.5 ${linkCls}`}
      aria-label={`${label} ${id.slice(0, 8)} on stellar.expert (opens in a new tab)`}
    >
      {name} <span className="font-mono text-[13px]">{id.slice(0, 8)}…</span>
    </a>
  );
}

function Qa({ q, children }: { q: string; children: ReactNode }) {
  return (
    <div className="py-3.5 sm:grid sm:grid-cols-[16rem_1fr] sm:gap-6">
      <dt className="font-medium">{q}</dt>
      <dd className="mt-1 text-ink-soft sm:mt-0">{children}</dd>
    </div>
  );
}
