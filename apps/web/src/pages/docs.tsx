import { createContext, useContext, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { DOCS, Ext, REPO } from "../components/landing/evidence";
import { HeroLedger } from "../components/landing/hero-ledger";
import { Site } from "../components/landing/site";
import { usePageTitle } from "../components/ui";

/**
 * /docs: how the whole app works, in two reading levels. "Simply" is for anyone;
 * "Technically" names the contracts, keys and code. Facts come from README.md,
 * docs/ARCHITECTURE.md, docs/SECURITY.md and the route permissions in apps/api.
 * Signed out it sits in the public frame; signed in, inside the app shell.
 */

type Level = "plain" | "tech";
const LevelCtx = createContext<Level>("plain");
const KEY = "ledgerline.docs.level";

/** The same idea at the reader's chosen level. */
function Say({ plain, tech }: { plain: ReactNode; tech: ReactNode }) {
  return <>{useContext(LevelCtx) === "plain" ? plain : tech}</>;
}

const SECTIONS = [
  { id: "overview", title: "What Ledgerline is" },
  { id: "roles", title: "Who does what" },
  { id: "start", title: "Getting started" },
  { id: "payroll", title: "Paying people privately" },
  { id: "expenses", title: "Expense claims" },
  { id: "privacy", title: "Who sees what" },
  { id: "audit", title: "Audit trail and reports" },
  { id: "invest", title: "Invest" },
  { id: "testing", title: "Testing tools" },
  { id: "stack", title: "Under the hood" },
  { id: "limits", title: "Limits, plainly" },
  { id: "glossary", title: "Glossary" },
] as const;

export function Docs({ inApp = false }: { inApp?: boolean }) {
  const [params, setParams] = useSearchParams();
  const [level, setLevelState] = useState<Level>(() => {
    const q = params.get("view");
    if (q === "technical") return "tech";
    if (q === "simple") return "plain";
    return localStorage.getItem(KEY) === "tech" ? "tech" : "plain";
  });
  const setLevel = (l: Level) => {
    setLevelState(l);
    localStorage.setItem(KEY, l);
    const next = new URLSearchParams(params);
    next.set("view", l === "tech" ? "technical" : "simple");
    setParams(next, { replace: true, preventScrollReset: true });
  };
  usePageTitle("How Ledgerline works");

  const body = (
    <LevelCtx.Provider value={level}>
      <div className={inApp ? "mx-auto max-w-[1100px] pb-16" : "mx-auto max-w-[1200px] px-5 pt-12 pb-20 sm:px-6 lg:pt-16"}>
        <header className="max-w-[46rem]">
          <h1 className="text-[clamp(2rem,4vw,2.75rem)] leading-[1.08] font-medium tracking-[-0.03em]">How Ledgerline works</h1>
          <p className="mt-3 text-ink-soft">
            Everything the app does, from creating a company to an auditor checking a payment. Read it in plain words, or switch to the technical version for
            the contracts, keys and code behind each part.
          </p>
          <LevelSwitch level={level} onChange={setLevel} />
        </header>

        <div className={inApp ? "mt-10" : "mt-10 xl:grid xl:grid-cols-[12rem_minmax(0,1fr)] xl:gap-12"}>
          <nav aria-label="On this page" className={inApp ? "hidden" : "hidden xl:block"}>
            <ol className="sticky top-24 m-0 list-none space-y-0.5 border-l border-rule p-0 text-sm">
              {SECTIONS.map((s) => (
                <li key={s.id}>
                  <a href={`#${s.id}`} className="-ml-px block border-l border-transparent py-1.5 pl-4 text-ink-soft hover:border-ink-faint hover:text-ink">
                    {s.title}
                  </a>
                </li>
              ))}
            </ol>
          </nav>

          <div className="@container min-w-0 space-y-16">
            <Overview />
            <Roles />
            <Start />
            <Payroll />
            <Expenses />
            <Privacy />
            <Audit />
            <Invest />
            <Testing />
            <Stack />
            <Limits />
            <Glossary />
          </div>
        </div>
      </div>
    </LevelCtx.Provider>
  );
  return inApp ? body : <Site>{body}</Site>;
}

function LevelSwitch({ level, onChange }: { level: Level; onChange: (l: Level) => void }) {
  const opt = (l: Level, label: string) => (
    <button
      type="button"
      aria-pressed={level === l}
      onClick={() => onChange(l)}
      className={`inline-flex min-h-10 items-center rounded-full px-4 text-sm font-medium transition-colors duration-[120ms] ${
        level === l ? "bg-ink text-paper" : "text-ink-soft hover:text-ink"
      }`}
    >
      {label}
    </button>
  );
  return (
    <div className="mt-6 flex flex-wrap items-center gap-3">
      <span id="level-label" className="text-sm text-ink-soft">
        Explain it
      </span>
      <div role="group" aria-labelledby="level-label" className="inline-flex rounded-full border border-edge bg-card p-1">
        {opt("plain", "Simply")}
        {opt("tech", "Technically")}
      </div>
    </div>
  );
}

// ----- layout pieces ------------------------------------------------------------------

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="scroll-mt-24">
      <h2 id={`${id}-h`} className="text-[1.5rem] leading-tight font-medium tracking-[-0.02em]">
        {title}
      </h2>
      <div className="mt-4 space-y-4">{children}</div>
    </section>
  );
}

function P({ children }: { children: ReactNode }) {
  return <p className="max-w-[68ch] leading-[1.65] text-ink-soft [&_b]:font-medium [&_b]:text-ink [&_code]:text-[0.9em] [&_code]:text-ink">{children}</p>;
}

/** A diagram: the drawing, then a caption that says the same thing in words. */
function Figure({ caption, children }: { caption: ReactNode; children: ReactNode }) {
  return (
    <figure className="m-0 rounded-[16px] border border-rule bg-sheet p-4 sm:p-5">
      {children}
      <figcaption className="mt-4 text-[13px] leading-relaxed text-ink-faint">{caption}</figcaption>
    </figure>
  );
}

type Tone = "plain" | "seal" | "ok" | "warn" | "alert" | "chain";
const TONE: Record<Tone, string> = {
  plain: "border-edge bg-card",
  seal: "border-seal/45 bg-seal-soft",
  ok: "border-ok/40 bg-ok-soft",
  warn: "border-warn/40 bg-warn-soft",
  alert: "border-alert/40 bg-alert-soft",
  chain: "border-edge bg-well",
};

function Box({ title, children, tone = "plain", step }: { title: ReactNode; children?: ReactNode; tone?: Tone; step?: number }) {
  return (
    <div className={`h-full rounded-[12px] border px-3.5 py-3 ${TONE[tone]}`}>
      <div className="flex items-baseline gap-2">
        {step !== undefined && <span className="font-mono text-[12px] text-ink-faint tabular-nums">{step}</span>}
        <span className="text-[14px] leading-snug font-medium text-ink">{title}</span>
      </div>
      {children && <div className="mt-1 text-[13px] leading-snug text-ink-soft [&_code]:text-ink">{children}</div>}
    </div>
  );
}

function Arrow({ label, vertical = false }: { label?: ReactNode; vertical?: boolean }) {
  return (
    <div aria-hidden className={`flex items-center justify-center text-ink-faint ${vertical ? "flex-col py-1" : "flex-col px-1"}`}>
      <svg viewBox="0 0 24 24" className={`size-5 ${vertical ? "rotate-90" : ""}`} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 12h15M14 6l6 6-6 6" />
      </svg>
      {label && <span className="mt-0.5 max-w-[7rem] text-center text-[11px] leading-tight">{label}</span>}
    </div>
  );
}

type Step = { title: ReactNode; plain: ReactNode; tech: ReactNode; tone?: Tone };

/** A sequence of steps: across on wide screens, down on narrow ones. The steps are an ordered list. */
function Flow({ steps, numbered = true }: { steps: Step[]; numbered?: boolean }) {
  return (
    <ol className="m-0 flex list-none flex-col items-stretch p-0 @4xl:flex-row">
      {steps.map((s, i) => (
        <li key={i} className="flex flex-col @4xl:flex-1 @4xl:flex-row">
          <div className="@4xl:min-w-0 @4xl:flex-1">
            <Box title={s.title} tone={s.tone} step={numbered ? i + 1 : undefined}>
              <Say plain={s.plain} tech={s.tech} />
            </Box>
          </div>
          {i < steps.length - 1 && (
            <>
              <div className="@4xl:hidden">
                <Arrow vertical />
              </div>
              <div className="hidden @4xl:flex">
                <Arrow />
              </div>
            </>
          )}
        </li>
      ))}
    </ol>
  );
}

// ----- sections -----------------------------------------------------------------------

function Overview() {
  return (
    <Section id="overview" title="What Ledgerline is">
      <Say
        plain={
          <>
            <P>
              Ledgerline lets a company pay salaries and reimburse expenses in digital dollars on <b>Stellar</b>, a public payment network, without the amounts
              being public. Anyone can see that a payment happened. Only the people involved and the company's auditor can see how much.
            </P>
            <P>
              Receipts are read automatically, and fixed rules decide which claims are paid at once and which a person checks first. It runs on Stellar's test
              network with test dollars (tUSDC): nothing on it is real money.
            </P>
          </>
        }
        tech={
          <>
            <P>
              A React 19 web app, one Hono API, and Soroban contracts on Stellar testnet. Each company gets its own confidential token from the OpenZeppelin
              confidential token suite (v0.8.0), backed by <b>tUSDC</b>, a classic Stellar asset with its Stellar Asset Contract. Balances and transfer amounts
              are encrypted on chain, and each transfer carries an UltraHonk proof made in the browser with bb.js. The v0.8.0 verifier uses the non-zero-knowledge
              flavour, so OpenZeppelin does not yet guarantee amount privacy; see Who sees what.
            </P>
            <P>
              Receipt reading only proposes fields. A deterministic policy engine (<code>packages/core/src/policy.ts</code>) makes every decision, and automatic
              payments come from operator allowances that the token contract caps.
            </P>
          </>
        }
      />
      <Figure
        caption={
          <Say
            plain="Your browser does the private work: it holds your keys and makes the proofs. The Ledgerline server keeps the books and runs the automatic payments within limits you set. Stellar records every payment with the amount sealed."
            tech="Three parts. The browser holds the person's Stellar key (or a wallet), derives the confidential keys and proves. The API keeps encrypted books and holds per-company agent and operator keys that cannot touch the treasury. Stellar runs the shared contracts and one token and allowlist per company. Owner payments go from the browser straight to Stellar."
          />
        }
      >
        <SystemMap />
      </Figure>
    </Section>
  );
}

function SystemMap() {
  const col = (title: string, items: { plain: ReactNode; tech: ReactNode; tone?: Tone }[], tone: Tone = "plain") => (
    <div className={`rounded-[14px] border p-3 ${TONE[tone]}`}>
      <div className="px-1 pb-2 text-[14px] font-medium text-ink">{title}</div>
      <ul className="m-0 list-none space-y-1.5 p-0">
        {items.map((it, i) => (
          <li key={i} className={`rounded-[9px] border px-2.5 py-1.5 text-[13px] leading-snug text-ink-soft ${TONE[it.tone ?? "plain"]}`}>
            <Say plain={it.plain} tech={it.tech} />
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <div role="img" aria-label="Diagram: the browser talks to the Ledgerline server and to Stellar; the server also talks to Stellar.">
      <div className="grid items-stretch gap-2 @3xl:grid-cols-[1fr_auto_1fr_auto_1fr]">
        {col("Your browser", [
          { plain: "Your keys, never sent anywhere", tech: "Stellar key or wallet; confidential keys from a SEP-53 signature" },
          { plain: "Makes the proof for each payment", tech: "UltraHonk proofs in the tab (bb.js 0.87, cross-origin isolated)", tone: "seal" },
          { plain: "The auditor opens amounts here", tech: "Auditor decrypts amounts locally with the workspace auditor key" },
        ])}
        <div className="@3xl:hidden"><Arrow vertical label="sign-in, books" /></div>
        <div className="hidden @3xl:flex"><Arrow label="sign-in, books" /></div>
        {col("Ledgerline server", [
          { plain: "Keeps the books, encrypted", tech: "Hono API; SQLite or Turso; amounts AES-256-GCM at rest" },
          { plain: "Reads receipts and applies the rules", tech: "Extraction (rules, PDF text layer, Claude) → policy engine" },
          { plain: "Pays automatically, only within your limits", tech: "Agent + payroll and expense operators, capped by on-chain allowances" },
        ])}
        <div className="@3xl:hidden"><Arrow vertical label="operator payments, anchors" /></div>
        <div className="hidden @3xl:flex"><Arrow label="operator payments, anchors" /></div>
        {col(
          "Stellar testnet",
          [
            { plain: "Your company's own private dollar token", tech: "Per company: compliant confidential token + allowlist (factory)", tone: "seal" },
            { plain: "Checks every proof", tech: "Verifier, auditor registry (OZ suite v0.8.0)" },
            { plain: "A stamp of the audit log", tech: "AuditAnchor contract (ours, Rust)" },
          ],
          "chain",
        )}
      </div>
      <div aria-hidden className="mt-2 hidden @3xl:block">
        <div className="mx-[16%] h-4 rounded-b-[10px] border-x border-b border-dashed border-ink-faint/60" />
        <p className="mt-1.5 text-center text-[12px] text-ink-faint">
          <Say plain="Payments you make yourself go straight from your browser to Stellar." tech="Owner-signed transfers, registration and wraps go browser → Stellar RPC directly." />
        </p>
      </div>
      <p className="mt-2 text-[12px] text-ink-faint @3xl:hidden">
        <Say plain="Payments you make yourself go straight from your browser to Stellar." tech="Owner-signed transfers, registration and wraps go browser → Stellar RPC directly." />
      </p>
    </div>
  );
}

function Roles() {
  const rows: { role: string; does: ReactNode; cannot: ReactNode }[] = [
    {
      role: "Owner",
      does: "Creates the company and holds its treasury. Pays from it, sets the monthly schedule and expense limits, grants the automatic payers their allowances, approves each member's wallet, offboards people.",
      cannot: "Approve their own expense claim.",
    },
    {
      role: "Manager",
      does: "Adds people to payroll, prepares pay runs and runs them through the payroll operator, reviews expense claims, invites employees.",
      cannot: "Pay from the treasury, change limits or the schedule, invite managers, offboard anyone, approve their own claim.",
    },
    {
      role: "Employee",
      does: "Gets paid privately, submits receipts, sees their own pay, withdraws to public tUSDC when they choose.",
      cannot: "See anyone else's pay, or approve claims.",
    },
    {
      role: "Auditor",
      does: "Reads every amount on the company token in their own browser, the audit log and the reports, and can stamp the log on chain.",
      cannot: "Move money or change anything. The auditor key reads; it cannot spend.",
    },
  ];
  return (
    <Section id="roles" title="Who does what">
      <P>
        <Say
          plain="Everyone in a company has one of four roles. Each sees only what their job needs."
          tech="Roles are per workspace and enforced on every API route (requireMember) and in the UI; the chain enforces the money side (allowlist, allowances, auditor key)."
        />
      </P>
      <div className="table-wrap overflow-hidden rounded-[14px] border border-rule">
        <table className="w-full min-w-[36rem] border-collapse text-[0.9375rem]">
          <caption className="sr-only">What each role can and cannot do</caption>
          <thead>
            <tr className="bg-card">
              {["Role", "What they do", "What they can't do"].map((h) => (
                <th key={h} scope="col" className="px-4 py-2.5 text-left text-xs font-medium text-ink-soft">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.role} className="border-t border-rule align-top">
                <th scope="row" className="px-4 py-3 text-left font-medium text-ink">
                  {r.role}
                </th>
                <td className="px-4 py-3 text-ink-soft">{r.does}</td>
                <td className="px-4 py-3 text-ink-soft">{r.cannot}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

function Start() {
  return (
    <Section id="start" title="Getting started">
      <P>
        <Say
          plain={
            <>
              You need either a Stellar wallet set to Testnet, or nothing at all: a <b>demo account</b> creates a test key in your browser, and the guided demo
              walks you through every role in one browser. In a hurry? <b>Set up a test company for me</b> on the demo page builds a funded test company with
              an owner, an employee and an auditor, pays the employee once and sets an expense allowance, in about two minutes.
            </>
          }
          tech={
            <>
              Wallet accounts sign in through the Stellar Wallets Kit and need a wallet that signs SEP-53 messages. Demo accounts keep a fresh testnet key in{" "}
              <code>localStorage</code> so one browser can play every role. Creating a company with a wallet takes up to six approvals. The one-click test company runs the same calls with three fresh demo keys.
            </>
          }
        />
      </P>
      <Figure
        caption={
          <Say
            plain="Five steps from nothing to a company that can pay people. Steps 2 and 3 run as one, in about a minute, on Stellar; your browser does the heavy lifting."
            tech="Steps 2 to 4 are on-chain transactions signed in the browser. Registration needs a proof (about 10 s); the auditor key never reaches the server."
          />
        }
      >
        <Flow
          steps={[
            {
              title: "Sign in",
              plain: "With a Testnet wallet, or a demo account that needs no install.",
              tech: "Challenge signed with the Stellar key (SEP-53) → 7-day bearer session.",
            },
            {
              title: "Create your company",
              plain: "Ledgerline makes your company its own private dollar token and member list.",
              tech: "Factory deploys a compliant confidential token and allowlist; the browser creates the auditor key.",
            },
            {
              title: "Set up your private account",
              plain: "Your account may hold test dollars, joins the member list and gets a private balance.",
              tech: "tUSDC trustline, allowlist add, register: keys from a SEP-53 signature (asked twice), registration proof.",
              tone: "seal",
            },
            {
              title: "Add test dollars",
              plain: "Get free test dollars and move them into the company's private balance.",
              tech: "Faucet mints tUSDC; wrap deposits into the confidential token (the wrap amount is public).",
            },
            {
              title: "Invite your team",
              plain: "Send invite links. Each person sets up their own private account.",
              tech: "Role-scoped invite codes; the auditor link carries its key in the fragment (#k=…), which browsers never send.",
            },
          ]}
        />
      </Figure>
      <p className="text-sm text-ink-soft">
        <Link to="/demo" className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
          Try the demo
        </Link>{" "}
        (no wallet, test dollars only) or{" "}
        <Link to="/start" className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
          sign in with a wallet
        </Link>
        .
      </p>
    </Section>
  );
}

function Payroll() {
  return (
    <Section id="payroll" title="Paying people privately">
      <Say
        plain={
          <P>
            When you pay someone, your browser puts the amount in a <b>sealed envelope</b> that only you, they and your auditor can open. It attaches a
            mathematical proof that the payment is valid: you have the money and none is created. Stellar checks the proof, not the amount. Making the proof
            takes about 15 seconds in your browser.
          </P>
        }
        tech={
          <P>
            A confidential transfer needs a proof made with the sender's keys, so it is built in the sender's tab (the SDK's circuits, proved with bb.js 0.87;
            about 15 s). The verifier contract checks it, and the token updates encrypted balance commitments. Amounts are encrypted to the sender, the
            recipient and the auditor key registered for the company.
          </P>
        }
      />
      <Figure
        caption={
          <Say
            plain="One payment, start to finish. The purple steps are where the amount is sealed: from there on, only the three people who should can read it."
            tech="Salaries are stored encrypted at rest; a pay run makes one payslip per person. The owner's browser proves and submits each transfer; the API then fetches the transaction and checks it succeeded, was sent by the owner and called the company token."
          />
        }
      >
        <Flow
          steps={[
            { title: "Pay run", plain: "You start a pay run from the saved salaries.", tech: "payroll_runs / payroll_items from encrypted salaries." },
            { title: "Proof in your browser", plain: "Your browser seals the amount and makes the proof.", tech: "Transfer proof built in the tab with the owner's confidential keys.", tone: "seal" },
            { title: "Stellar checks it", plain: "The network checks the proof and moves the money.", tech: "Verifier accepts; token updates commitments. A replay is refused (3506).", tone: "chain" },
            { title: "Sealed balance", plain: "The employee's private balance goes up. Nobody else sees by how much.", tech: "Recipient commitment updated; tx hash stored on the payslip.", tone: "seal" },
            { title: "They can read it", plain: "The employee and your auditor can open the amount.", tech: "Recipient and auditor decrypt locally; auditor view matches tx ↔ payslip." },
          ]}
        />
      </Figure>
      <h3 className="pt-2 text-[1.05rem] font-medium">Two ways to pay</h3>
      <div className="grid gap-3 @xl:grid-cols-2">
        <Box title="You pay from the treasury">
          <Say
            plain="You approve each payslip yourself, in your browser. Nothing is paid without you."
            tech="Owner-signed: one proof per payslip in the owner's browser; the items are claimed and confirmed through the API."
          />
        </Box>
        <Box title="The automatic payer pays for you" tone="seal">
          <Say
            plain="You give Ledgerline's payroll payer an allowance with a limit and an end date. It can pay salaries on schedule, and Stellar itself refuses anything past the limit, after the end date, or once you take it back."
            tech="set_spender grants the payroll operator a confidential allowance with expiry. The monthly schedule runs by cron. The contract refuses over-allowance (3506 on replay), revoked (3504) and expired (3505) spends."
          />
        </Box>
      </div>
    </Section>
  );
}

function Expenses() {
  return (
    <Section id="expenses" title="Expense claims">
      <Say
        plain={
          <P>
            An employee uploads a photo or PDF of a receipt, or pastes its text. Ledgerline reads the details, the employee confirms them, and fixed rules decide:
            paid at once, checked by a person, or turned down, always with the reason. The AI only fills in the form. It can never approve anything.
          </P>
        }
        tech={
          <P>
            Reading: typed text and the text layer of digital PDFs are parsed in code (PDFs via pdf.js); photos and scanned PDFs go to Claude (
            <code>claude-opus-5-5</code>, structured outputs) when configured, which returns the fields and a verbatim transcript. The same deterministic scan
            then runs on whichever text exists: instruction-like lines, refunds, totals that don't add up, currency, "Bill to". <code>evaluateExpense</code>{" "}
            applies hard rules (reject) and soft rules (a person reviews).
          </P>
        }
      />
      <Figure
        caption={
          <Say
            plain="Every claim goes through the same four steps and ends in one of three outcomes. Approved claims are paid privately, like salaries."
            tech="Receipt flags are stored with the upload on the server and read back at submit, never taken from the client. Approval re-checks the per-claim and monthly limits in one transaction."
          />
        }
      >
        <Flow
          steps={[
            { title: "Upload", plain: "A photo, a PDF, or pasted text.", tech: "Bytes sniffed for type; SHA-256 per workspace for duplicates." },
            { title: "Read", plain: "The details are read off the receipt.", tech: "Typed text / PDF text layer in code; photos via Claude + transcript." },
            { title: "Confirm", plain: "The employee checks the details. Changes are noted.", tech: "Edited fields are recorded on the claim as a note; they don't hold it." },
            { title: "Check", plain: "Fixed rules check limits, duplicates and the receipt itself.", tech: "evaluateExpense: hard and soft checks with the company's policy." },
          ]}
        />
        <div aria-hidden className="flex justify-center"><Arrow vertical /></div>
        <ul className="m-0 grid list-none gap-2 p-0 @2xl:grid-cols-3">
          <li>
            <Box title="Paid automatically" tone="ok">
              <Say
                plain="It's within budget and nothing looks wrong. Paid privately right away."
                tech="auto_approve → expense operator pays from its capped allowance; a shortfall leaves it approved and unpaid, with the reason."
              />
            </Box>
          </li>
          <li>
            <Box title="A person checks it" tone="warn">
              <Say plain="Something needs a human eye. A manager or the owner approves or rejects it, with a reason." tech="needs_approval → review queue; approve re-checks limits (409 if over). With sealed claims on, the SealedPay contract (not audited) pays it only after the approver signs on chain; once filed and signed, the server can't change its amount or payee, and the approver's browser shows the full payee address and checks it is the owner-approved wallet." />
            </Box>
          </li>
          <li>
            <Box title="Turned down" tone="alert">
              <Say plain="It breaks a hard rule, such as being over the limit. The reason is shown." tech="reject: a hard check failed; nothing is queued or paid." />
            </Box>
          </li>
        </ul>
      </Figure>
      <div className="grid gap-3 @2xl:grid-cols-2">
        <CheckList
          title="Turned down when"
          items={["it is over the per-claim limit", "it would take the month over the monthly limit", "the exact same receipt was already claimed", "it is a refund, a credit note or zero"]}
        />
        <CheckList
          title="Sent to a person when"
          items={[
            "there is no photo, scan or PDF above the receipt threshold (typed text doesn't count)",
            "it claims more than the receipt's total",
            "the owner set a lower automatic limit for that category",
            "it looks like an earlier claim, or its totals don't add up",
            "the receipt contains instructions aimed at a reviewer or the AI",
            "it is in another currency (the approver enters the amount in dollars), or billed to someone else",
            "the vendor typed isn't the one on the receipt",
            "small claims without a receipt add up over the month",
            "an owner is claiming for themselves",
            "the vendor name looks made up, or the date is in the future or too old",
          ]}
        />
      </div>
      <P>Nobody can approve their own claim. Owners and managers see every check, passed or failed, beside each claim.</P>
    </Section>
  );
}

function CheckList({ title, items }: { title: string; items: string[] }) {
  return (
    <div className="rounded-[12px] border border-rule bg-card px-4 py-3">
      <h3 className="text-[14px] font-medium text-ink">{title}</h3>
      <ul className="mt-2 mb-0 list-disc space-y-1 pl-5 text-[14px] leading-snug text-ink-soft marker:text-ink-faint">
        {items.map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ul>
    </div>
  );
}

function Privacy() {
  const rows: [string, string, Tone, string][] = [
    ["Who paid whom, and when", "Public", "plain", "Anyone"],
    ["Payroll and reimbursement amounts", "Encrypted", "seal", "The sender, the recipient and the company auditor"],
    ["Private balances", "Encrypted", "seal", "The holder and the company auditor"],
    ["Amounts moved into or out of a private balance", "Public", "plain", "Anyone. Withdrawing a whole salary at once reveals it."],
    ["Salaries and expense limits", "Not on chain", "plain", "The Ledgerline server, which stores them encrypted with a server key"],
  ];
  return (
    <Section id="privacy" title="Who sees what">
      <P>
        <Say
          plain="Here are three real test payments as two different people see them. A stranger looking at Stellar sees who paid whom, but every amount is sealed. Your auditor sees the same payments with the amounts."
          tech="Below: three transfers from the 17 Dec 2026 evidence run, as the public chain shows them and as the auditor decrypts them. Hidden: balances and transfer amounts. Public: addresses, timing, wrap and unwrap amounts."
        />
      </P>
      <div className="max-w-[40rem]">
        <HeroLedger />
      </div>
      <div className="table-wrap overflow-hidden rounded-[14px] border border-rule">
        <table className="w-full min-w-[34rem] border-collapse text-[0.9375rem]">
          <caption className="sr-only">Who can read each kind of information</caption>
          <thead>
            <tr className="bg-card">
              {["Information", "On Stellar", "Who can read it"].map((h) => (
                <th key={h} scope="col" className="px-4 py-2.5 text-left text-xs font-medium text-ink-soft">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([info, chain, tone, who]) => (
              <tr key={info} className="border-t border-rule align-top">
                <th scope="row" className="px-4 py-3 text-left font-normal text-ink">
                  {info}
                </th>
                <td className={`px-4 py-3 ${tone === "seal" ? "text-seal" : "text-ink-soft"}`}>{chain}</td>
                <td className="px-4 py-3 text-ink-soft">{who}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <P>
        <Say
          plain="One honest limit: the proof system this app uses (OpenZeppelin's confidential token, version 0.8.0) does not yet promise that amounts stay hidden from a determined expert. A fully private version is being built. Until then, treat amounts here as hidden from casual view, and use test money only."
          tech={
            <>
              Caveat from OpenZeppelin: the v0.8.0 verifier accepts only the non-zero-knowledge UltraHonk flavour, so OpenZeppelin does not guarantee that
              proofs keep balances and amounts private (see the "Zero-knowledge setting" notes in the{" "}
              <a className="underline" href="https://github.com/OpenZeppelin/stellar-contracts/blob/v0.8.0/packages/confidential/README.md" target="_blank" rel="noreferrer">
                package README
              </a>
              ). Nethermind's verifier now supports zero-knowledge proofs, but OpenZeppelin's token does not use it yet.
            </>
          }
        />
      </P>
    </Section>
  );
}

function Audit() {
  const chain = [
    { t: "Pay run created", h: "a41f…" },
    { t: "Claim approved", h: "9c07…" },
    { t: "Member offboarded", h: "e2d8…" },
  ];
  return (
    <Section id="audit" title="Audit trail and reports">
      <Say
        plain={
          <P>
            Every important action is written to a log where each entry is locked to the one before it, and the log's latest fingerprint is stamped on Stellar
            every few minutes. So nobody, including Ledgerline, can quietly rewrite history. The auditor can open every amount and see it matched to a payslip or
            a claim. Reports show monthly spend and a six-month trend, and export to CSV.
          </P>
        }
        tech={
          <P>
            Each event stores <code>hash = sha256(prev_hash ‖ canonical_json(event))</code>. A cron job anchors the head through the AuditAnchor contract every 5
            minutes, so anyone can check the log was not rewritten. The auditor view decrypts on-chain amounts in the browser and matches each tx hash to its
            payroll or expense row. The public RPC keeps events for about 7 days, so the server copies them every 5 minutes and the view reaches further back.
          </P>
        }
      />
      <Figure
        caption={
          <Say
            plain="Each entry carries a fingerprint of the one before it, so changing any old entry breaks every fingerprint after it, and the stamp on Stellar would no longer match."
            tech="Hash chain over canonical JSON; the head hash is written on chain by the workspace agent (the AuditAnchor writer for that stream). The fingerprints shown are illustrative."
          />
        }
      >
        <ol className="m-0 flex list-none flex-col p-0 @4xl:flex-row" aria-label="Audit log entries linked by hashes, ending in an on-chain stamp">
          {chain.map((c, i) => (
            <li key={c.t} className="flex flex-col @4xl:flex-1 @4xl:flex-row">
              <div className="@4xl:flex-1">
                <Box title={c.t}>
                  <Say plain={<>fingerprint {c.h}</>} tech={<code>hash {c.h} = sha256(prev ‖ event)</code>} />
                </Box>
              </div>
              <div className="@4xl:hidden"><Arrow vertical /></div>
              <div className="hidden @4xl:flex"><Arrow label={<Say plain="locks to" tech="prev_hash" />} /></div>
            </li>
          ))}
          <li className="@4xl:flex-1">
            <Box title={<Say plain="Stamped on Stellar" tech="AuditAnchor.anchor(head)" />} tone="chain">
              <Say plain="every 5 minutes" tech="cron every 5 min; tx hash kept on the event" />
            </Box>
          </li>
        </ol>
      </Figure>
    </Section>
  );
}

function Invest() {
  return (
    <Section id="invest" title="Invest">
      <P>
        <Say
          plain="Employees and managers can buy or sell a test asset, lend tUSDC to earn interest, or borrow tUSDC by locking a test asset. Only you can act on what is yours; your company can't. If the price of what you locked falls too far, it can be sold to cover the loan. The assets are made up, their prices are simulated, and unlike pay, these amounts are public. Lend and Borrow appear only where the lending pool is set up."
          tech={
            <>
              A trade is one swap on Soroswap testnet, refused below a minimum worked out from the pool and two SEP-40 feeds. The lending pool (<code>contracts/lend</code>, no
              admin, no upgrade, not audited) holds one loan per person per asset and lends against the lower of the two feeds. <code>pnpm judge:invest</code> runs each
              action and each refusal on testnet.
            </>
          }
        />
      </P>
      <P>
        <Say
          plain="Employees and managers can set up a recurring buy: a test asset, an amount of tUSDC, and every 1, 2 or 4 weeks. They can change, skip, pause or stop it at any time, and nobody else can, including the employer. The assets are made up for testing and their prices are simulated. Unlike pay, these buys are public on Stellar: the amount, the asset and the account."
          tech={
            <>
              The SIP contract (no admin, no upgrade) pulls exactly the plan amount with <code>transfer_from</code> under the employee's capped tUSDC allowance, swaps on
              Soroswap testnet and checks the employee received at least <code>min_out</code>, worked out from two SEP-40 feeds that must agree within 1% and be at most
              10 minutes old. A keeper holding only XLM calls <code>execute</code> every 2 minutes; it can run a due buy or not run it, nothing else.{" "}
              <code>pnpm judge:sip</code> shows an honest buy and each refusal on testnet.
            </>
          }
        />
      </P>
    </Section>
  );
}

function Testing() {
  return (
    <Section id="testing" title="Testing tools">
      <P>
        <Say
          plain="Anyone can watch the whole money flow run on the test runs page, without signing in. Company owners also get an Admin page with the invoice checks."
          tech="The live test runs on /proof for anyone and on /admin for owners; the invoice checks are owner-only (requireMember('owner')). Neither changes a company's payroll, claims or balances. The test-dollar faucet is limited per network (30 calls an hour, stored as a keyed hash of the IP)."
        />
      </P>
      <div className="grid gap-3 @3xl:grid-cols-3">
        <Box title="Invoice checks">
          <Say
            plain="28 test invoices, each marked SPECIMEN, go through the same reading and rules as a real claim. You see what Ledgerline decided for each and why. Takes about a second."
            tech="scripts/test-invoices through the real extractor (AI off: PDFs by text layer) and the real policy engine; 28 of 28 as expected."
          />
        </Box>
        <Box title="Live test on testnet">
          <Say
            plain="Creates a throwaway company on Stellar testnet and runs sign-up, a deposit, a private payment and a withdrawal, then reads it back as the auditor. About two minutes, with a link to every transaction as it lands."
            tech="Every proof made in the browser; about 2 minutes measured. Uses throwaway keys; open on /proof without an account."
          />
        </Box>
        <Box title="Guides">
          <Say
            plain="The quick tour (three cards, from the top bar) explains your view and what stays private. The guided demo walks through a full payroll and expense run, playing owner and employee, and ticks each step off when it sees it done."
            tech="Tour per role, opened on request; guided demo with 11 steps checked against live data, copyable specimen receipts and identity switching between demo accounts."
          />
        </Box>
      </div>
      <p className="text-sm text-ink-soft">
        The on-chain record of one full run is on the{" "}
        <Link to="/proof" className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
          test runs page
        </Link>
        .
      </p>
    </Section>
  );
}

function Stack() {
  const rows: [string, ReactNode][] = [
    ["Web app", "React 19, Vite 7, Tailwind v4. Proofs need cross-origin isolation (COOP/COEP)."],
    ["API", "Hono on Node 24: sign-in, roles, payroll, expenses, scheduler, operator payments, audit anchoring."],
    ["Database", "node:sqlite locally; Turso (libSQL) on Vercel. Amounts and server keys encrypted with AES-256-GCM."],
    ["Contracts", "OpenZeppelin confidential token suite v0.8.0 (verifier, auditor registry, factory, compliant token, allowlist) and AuditAnchor (Rust, ours)."],
    ["Proofs", <>stellar-confidential-token-sdk (MIT) with bb.js 0.87, in the browser and in Node.</>],
    ["Receipts", "Rule-based parser, pdf.js for PDF text layers, optional Claude (claude-opus-5-5, structured outputs)."],
    ["Hosting", "Vercel: static app, one Node function, crons for payroll (every minute) and anchoring (every 5 minutes)."],
  ];
  return (
    <Section id="stack" title="Under the hood">
      <P>
        <Say
          plain="What Ledgerline is built with, for the curious. The code is open on GitHub."
          tech={
            <>
              Monorepo: <code>apps/web</code>, <code>apps/api</code>, <code>packages/core</code> (policy engine, wallet, audit chain), <code>contracts/</code>.
              Prebuilt wasm with SHA-256 sums ships in the repo, so nobody needs Rust to run it.
            </>
          }
        />
      </P>
      <dl className="m-0 divide-y divide-rule overflow-hidden rounded-[14px] border border-rule">
        {rows.map(([k, v]) => (
          <div key={k} className="grid gap-1 px-4 py-3 sm:grid-cols-[9rem_1fr] sm:gap-4">
            <dt className="text-[14px] font-medium text-ink">{k}</dt>
            <dd className="m-0 text-[14px] text-ink-soft">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="text-sm text-ink-soft">
        <Ext href={REPO}>Source on GitHub</Ext> · <Ext href={DOCS.architecture}>Architecture</Ext> · <Ext href={DOCS.security}>Security and keys</Ext>
      </p>
    </Section>
  );
}

function Limits() {
  return (
    <Section id="limits" title="Limits, plainly">
      <ul className="m-0 max-w-[68ch] list-disc space-y-2 pl-5 leading-[1.6] text-ink-soft marker:text-ink-faint">
        <li>Testnet only, and nothing is audited. The confidential token contracts and SDK are developer previews.</li>
        <li>
          The Ledgerline server stores salaries, claim amounts, receipt files and limits encrypted with a server key, so it can read them. It cannot move treasury money, and
          its automatic payers can only spend the allowances you grant.
        </li>
        <li>Amounts moved into or out of a private balance are public. Withdrawing a whole salary at once reveals it.</li>
        <li>The full flow was tested with a development wallet. No third-party wallet extension has been run end to end yet.</li>
        <li>The public Stellar network keeps events for about 7 days. Ledgerline copies them every 5 minutes so history lasts, but events dropped before it began copying a company's can't be recovered.</li>
        <li>
          On the live site no AI key is configured: typed receipts and digital PDFs are read automatically, and for photos the employee types the
          details, and a manager checks the claim wherever a receipt is required.
        </li>
        <li>Anyone can create a company on the live site. Treat everything on it as public test data.</li>
      </ul>
    </Section>
  );
}

function Glossary() {
  const terms: [string, string][] = [
    ["Testnet", "Stellar's practice network. Same software, test money with no value."],
    ["tUSDC", "The test dollar Ledgerline issues on testnet, so anyone can get some from the faucet."],
    ["Wallet", "An app or browser extension that holds your Stellar key and signs for you."],
    ["Trustline", "Permission for your account to hold a particular token, here tUSDC."],
    ["Allowlist", "The company's member list on chain. Only accounts on it can receive or withdraw the company token."],
    ["Private balance", "A balance stored on chain in encrypted form. Only you and the company auditor can read it."],
    ["Proof", "Maths that shows a payment is valid without showing the amount. Your browser makes it; Stellar checks it. The version used here is not yet fully zero-knowledge; see Who sees what."],
    ["Wrap and unwrap", "Moving public tUSDC into a private balance, and back out. Both amounts are public."],
    ["Auditor key", "A read-only key that opens every amount on one company's token. It cannot spend."],
    ["Allowance", "A spending limit with an end date that the owner gives an automatic payer. Stellar enforces it."],
    ["Policy engine", "The fixed rules that decide every expense claim. The AI can't change them."],
  ];
  return (
    <Section id="glossary" title="Glossary">
      <dl className="m-0 grid gap-x-8 gap-y-4 sm:grid-cols-2">
        {terms.map(([t, d]) => (
          <div key={t}>
            <dt className="text-[14px] font-medium text-ink">{t}</dt>
            <dd className="m-0 mt-0.5 text-[14px] leading-snug text-ink-soft">{d}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}
