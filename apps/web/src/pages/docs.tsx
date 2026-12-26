import { useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { DOCS, Ext, REPO } from "../components/landing/evidence";
import { HeroLedger } from "../components/landing/hero-ledger";
import { Site } from "../components/landing/site";
import { Button, PageHeader, Tabs, tabPanel, usePageTitle } from "../components/ui";
import { openTour } from "../components/welcome-tour";
import { useSession } from "../lib/session";

/**
 * /docs: how the app works, in two versions. "Simply" is one short page for the people using it;
 * "Technically" names the contracts, keys and code. Facts come from README.md,
 * docs/ARCHITECTURE.md, docs/SECURITY.md and the route permissions in apps/api.
 * Signed out it sits in the public frame; signed in, inside the app shell, with that shell's header and type sizes.
 */

type Level = "plain" | "tech";
const KEY = "ledgerline.docs.level";

const LEVELS: { id: Level; label: string }[] = [
  { id: "plain", label: "Simply" },
  { id: "tech", label: "Technically" },
];
const LEDE = "Pay salaries and expenses on Stellar testnet. The chain shows who was paid and when. The amounts on it are encrypted.";

const TECH_SECTIONS = [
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
  { id: "limits", title: "Limits" },
  { id: "glossary", title: "Glossary" },
];
const SIMPLE_SECTIONS = [
  { id: "start", title: "Getting started" },
  { id: "privacy", title: "What's private" },
  { id: "expenses", title: "Expense claims" },
  { id: "payroll", title: "Automatic payments" },
  { id: "roles", title: "Who does what" },
  { id: "limits", title: "Good to know" },
];

export function Docs({ inApp = false }: { inApp?: boolean }) {
  const { workspace } = useSession();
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

  const sections = level === "plain" ? SIMPLE_SECTIONS : TECH_SECTIONS;
  const body = (
      <div className={inApp ? "max-w-[1100px] pb-16" : "mx-auto max-w-[1200px] px-5 pt-12 pb-20 sm:px-6 lg:pt-16"}>
        {inApp ? (
          <PageHeader
            title="How Ledgerline works"
            lede={LEDE}
            actions={workspace ? <Button variant="quiet" onClick={openTour}>Take the quick tour</Button> : undefined}
          />
        ) : (
          <header className="max-w-[46rem]">
            <h1 className="text-[clamp(2rem,4vw,2.75rem)] leading-[1.08] font-medium tracking-[-0.03em]">How Ledgerline works</h1>
            <p className="mt-3 text-ink-soft">{LEDE}</p>
          </header>
        )}
        <div className={`flex flex-wrap items-center gap-3 max-sm:[&_[role=tab]]:min-h-11 ${inApp ? "" : "mt-6"}`}>
          <span className="text-sm text-ink-soft" aria-hidden>Explain it</span>
          <Tabs value={level} onChange={setLevel} label="Explain it" panel="docs-level" items={LEVELS} />
        </div>

        <div className={inApp ? "mt-4" : "mt-10 xl:grid xl:grid-cols-[12rem_minmax(0,1fr)] xl:gap-12"}>
          {inApp ? (
            <nav aria-label="On this page" className="mb-6 border-b border-rule">
              {/* One line that scrolls sideways where the links don't fit. */}
              <ol className="-mx-1 my-0 flex list-none gap-x-5 overflow-x-auto px-1 text-sm whitespace-nowrap [scrollbar-width:none] max-lg:pr-10 max-lg:[mask-image:linear-gradient(to_right,black_calc(100%-3rem),transparent)]">
                {sections.map((s) => (
                  <li key={s.id}>
                    <a href={`#${s.id}`} className="inline-flex min-h-11 items-center text-ink-soft -outline-offset-2 hover:text-ink">{s.title}</a>
                  </li>
                ))}
              </ol>
            </nav>
          ) : (
            <nav aria-label="On this page" className="hidden xl:block">
              <ol className="sticky top-24 m-0 flex list-none flex-col gap-0.5 border-l border-rule p-0 text-sm">
                {sections.map((s) => (
                  <li key={s.id}>
                    <a href={`#${s.id}`} className="-ml-px block border-l border-transparent py-1.5 pl-4 text-ink-soft hover:border-ink-faint hover:text-ink">
                      {s.title}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
          )}

          <div
            {...tabPanel("docs-level", level)}
            className={`@container flex min-w-0 flex-col ${inApp ? "gap-10 text-sm [&_table]:text-sm [&>section>h2]:text-[15px] [&>section>h2]:tracking-normal" : level === "plain" ? "gap-12" : "gap-16"}`}
          >
            {level === "plain" ? <Simple inApp={inApp} /> : <Technical />}
          </div>
        </div>
      </div>
  );
  return inApp ? body : <Site>{body}</Site>;
}

/** The simple version: what a person needs to use the app, and what to be careful about. */
function Simple({ inApp }: { inApp: boolean }) {
  const rows: [string, string, Tone][] = [
    ["Who was paid, and when", "Everyone", "plain"],
    ["How much: pay and claims", "The person paid, the owner and managers, the auditor and the Ledgerline server", "seal"],
    ["A private balance", "The person who holds it, the company's owner and your auditor", "seal"],
    ["Money you add, withdraw or invest", "Everyone", "plain"],
  ];
  return (
    <>
      <Section id="start" title="Getting started">
        <ol className={`${listCls} list-decimal`}>
          <li>Create your company. Setup takes about a minute.</li>
          <li>On <b>Treasury</b>, add funds.</li>
          <li>On <b>Team</b>, send an invite link. When the person joins, approve their wallet and set their pay.</li>
          <li>On <b>Payroll</b>, prepare a pay run and pay it.</li>
        </ol>
        <P>Joining a company? Open your invite link. Your company pays the network fees.</P>
        {inApp ? null : (
          <P>
            <Link to="/demo" className={docLink}>Try the demo</Link> with test dollars and no wallet.
          </P>
        )}
      </Section>

      <Section id="privacy" title="What's private">
        <div className="table-wrap overflow-hidden rounded-[14px] border border-rule">
          <table className="w-full border-collapse text-[0.9375rem]">
            <caption className="sr-only">Who can see each kind of information</caption>
            <thead>
              <tr className="bg-card">
                {["What", "Who can see it"].map((h) => (
                  <th key={h} scope="col" className="px-4 py-2.5 text-left text-xs font-medium text-ink-soft">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(([what, who, tone]) => (
                <tr key={what} className="border-t border-rule align-top">
                  <th scope="row" className="px-4 py-3 text-left font-normal text-ink">{what}</th>
                  <td className={`px-4 py-3 ${tone === "seal" ? "text-seal" : "text-ink-soft"}`}>{who}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <P>
          <b>One limit:</b> the proof system used here doesn't yet guarantee that amounts stay hidden from a determined expert. Treat them as hidden from casual
          view, and use test money only.
        </P>
      </Section>

      <Section id="expenses" title="Expense claims">
        <P>Claims are for money you spent on the company's work. Upload a receipt, check the details, say what it was for, and submit. Then one of three things happens:</P>
        <ul className={`${listCls} list-disc`}>
          <li><b>Paid automatically:</b> it's a work expense within the limits, the company's expense policy allows it, and nothing looks wrong.</li>
          <li><b>Checked by a manager:</b> it goes over a limit or cap, however small it is, no rule in the policy covers it, it's miscellaneous, or something looks wrong, such as a split order or a large first claim from a new shop.</li>
          <li><b>Rejected:</b> it's personal spending, such as a night at a pub, the policy forbids it, or the same receipt was already claimed. You see why.</li>
        </ul>
        <P>
          The owner writes the policy in <b>Settings</b>, or uploads it as a text file. AI checks each claim against it. If it got yours wrong, choose <b>Ask a manager</b> on the claim and they decide. You can withdraw a claim until somebody decides on it. Automatic claims are paid from money the owner has set aside; until there is enough, it waits and is then paid by itself. A
          payment that doesn't go through is marked failed, the owner is told, and it is tried again by itself.
        </P>
        <P>
          <b>Your caps:</b> each employee and manager has a weekly and a monthly cap across all categories. You see what is left on your Overview and
          Expenses pages. You can still send a claim that goes over: a manager has to approve it. Claims waiting for a decision don't use up your cap.
        </P>
        <P>Every rule is listed under <b>Expenses</b>, <b>Rules</b>. AI can send a claim to a manager, but it never pays or approves one.</P>
        <P>Nobody can approve their own claim. An owner's claim waits for someone else. Above an amount the owner sets in <b>Spending limits</b>, only the owner can approve.</P>
      </Section>

      <Section id="payroll" title="Automatic payments">
        <P>
          Normally the owner approves each payment. To skip that, set money aside on <b>Treasury</b>. Ledgerline can then pay salaries or approved claims from it,
          up to that amount and until the end date. Turn it off any time and the rest comes back.
        </P>
      </Section>

      <Section id="roles" title="Who does what">
        <ul className={`${listCls} list-disc`}>
          <li><b>Owner:</b> holds the money, approves wallets, sets limits, pays people.</li>
          <li><b>Manager:</b> asks the owner to set pay, prepares pay runs, reviews claims.</li>
          <li><b>Employee:</b> gets paid, claims expenses, withdraws, invests.</li>
          <li><b>Auditor:</b> reads every amount. Can't move money.</li>
        </ul>
        <P>
          Changes that could redirect money or show pay, such as a new manager, a wallet or someone's pay, need the owner's wallet to confirm them each time. A new
          manager or auditor sees nothing until the owner confirms them.
        </P>
      </Section>

      <Section id="limits" title="Good to know">
        <ul className={`${listCls} list-disc`}>
          <li>This runs on Stellar's test network with test dollars (tUSDC). Nothing here is real money.</li>
          <li>Ledgerline's code hasn't had a security audit.</li>
          <li>Withdrawing a whole salary at once shows how much it was.</li>
          <li>Invest uses made-up assets with simulated prices.</li>
        </ul>
        <P>
          See <Link to="/proof" className={docLink}>a full test run on Stellar</Link>, or switch to <b>Technically</b> above for how it's built.
        </P>
      </Section>
    </>
  );
}

const listCls = "mt-0 max-w-[68ch] space-y-2 pl-5 leading-[1.6] text-ink-soft marker:text-ink-faint [&_b]:font-medium [&_b]:text-ink";
const docLink = "font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink";

function Technical() {
  return (
    <>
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
    </>
  );
}

// ----- layout pieces ------------------------------------------------------------------

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="scroll-mt-24">
      <h2 id={`${id}-h`} className="text-[1.5rem] leading-tight font-medium tracking-[-0.02em]">
        {title}
      </h2>
      <div className="mt-4 flex flex-col gap-4">{children}</div>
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

type Step = { title: ReactNode; tech: ReactNode; tone?: Tone };

/** A sequence of steps: across on wide screens, down on narrow ones. The steps are an ordered list. */
function Flow({ steps, numbered = true }: { steps: Step[]; numbered?: boolean }) {
  return (
    <ol className="m-0 flex list-none flex-col items-stretch p-0 @4xl:flex-row">
      {steps.map((s, i) => (
        <li key={i} className="flex flex-col @4xl:flex-1 @4xl:flex-row">
          <div className="@4xl:min-w-0 @4xl:flex-1">
            <Box title={s.title} tone={s.tone} step={numbered ? i + 1 : undefined}>
              {s.tech}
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
      <>
            <P>
              A React 19 web app, one Hono API, and Soroban contracts on Stellar testnet. Each company gets its own confidential token from the OpenZeppelin
              confidential token suite (v0.8.0), backed by <b>tUSDC</b>, a classic Stellar asset with its Stellar Asset Contract. Balances and transfer amounts
              are encrypted on chain, and each transfer carries an UltraHonk proof made in the browser with bb.js. The v0.8.0 verifier uses the non-zero-knowledge
              flavour, so OpenZeppelin does not yet guarantee amount privacy; see Who sees what.
            </P>
            <P>
              AI reads the receipt and checks the claim against the company's policy. Its answer can only make a decision stricter. A deterministic policy engine
              (<code>packages/core/src/policy.ts</code>) decides, and automatic
              payments come from operator allowances that the token contract caps.
            </P>
          </>
      <Figure
        caption={
          "Three parts. The browser holds the person's Stellar key (or a wallet), derives the confidential keys and proves. The API keeps encrypted books and holds per-company agent and operator keys that cannot touch the treasury. Stellar runs the shared contracts and one token and allowlist per company. Owner payments go from the browser straight to Stellar."
        }
      >
        <SystemMap />
      </Figure>
    </Section>
  );
}

function SystemMap() {
  const col = (title: string, items: { tech: ReactNode; tone?: Tone }[], tone: Tone = "plain") => (
    <div className={`rounded-[14px] border p-3 ${TONE[tone]}`}>
      <div className="px-1 pb-2 text-[14px] font-medium text-ink">{title}</div>
      <ul className="m-0 list-none space-y-1.5 p-0">
        {items.map((it, i) => (
          <li key={i} className={`rounded-[9px] border px-2.5 py-1.5 text-[13px] leading-snug text-ink-soft ${TONE[it.tone ?? "plain"]}`}>
            {it.tech}
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <div role="img" aria-label="Diagram: the browser talks to the Ledgerline server and to Stellar; the server also talks to Stellar.">
      <div className="grid items-stretch gap-2 @3xl:grid-cols-[1fr_auto_1fr_auto_1fr]">
        {col("Your browser", [
          { tech: "Stellar key or wallet; confidential keys from a SEP-53 signature" },
          { tech: "UltraHonk proofs in the tab (bb.js 0.87, cross-origin isolated)", tone: "seal" },
          { tech: "Auditor decrypts amounts locally with the workspace auditor key" },
        ])}
        <div className="@3xl:hidden"><Arrow vertical label="sign-in, books" /></div>
        <div className="hidden @3xl:flex"><Arrow label="sign-in, books" /></div>
        {col("Ledgerline server", [
          { tech: "Hono API; SQLite or Turso; amounts AES-256-GCM at rest" },
          { tech: "Extraction (rules, PDF text layer, Claude) → policy engine" },
          { tech: "Agent + payroll and expense operators, capped by on-chain allowances" },
        ])}
        <div className="@3xl:hidden"><Arrow vertical label="operator payments, anchors" /></div>
        <div className="hidden @3xl:flex"><Arrow label="operator payments, anchors" /></div>
        {col(
          "Stellar testnet",
          [
            { tech: "Per company: compliant confidential token + allowlist (factory)", tone: "seal" },
            { tech: "Verifier, auditor registry (OZ suite v0.8.0)" },
            { tech: "Our own contracts (Rust): audit anchors, sealed claims, recurring buys, lending pool" },
          ],
          "chain",
        )}
      </div>
      <div aria-hidden className="mt-2 hidden @3xl:block">
        <div className="mx-[16%] h-4 rounded-b-[10px] border-x border-b border-dashed border-ink-faint/60" />
        <p className="mt-1.5 text-center text-[12px] text-ink-faint">
          Owner-signed transfers, registration and wraps go browser → Stellar RPC directly.
        </p>
      </div>
      <p className="mt-2 text-[12px] text-ink-faint @3xl:hidden">
        Owner-signed transfers, registration and wraps go browser → Stellar RPC directly.
      </p>
    </div>
  );
}

function Roles() {
  const rows: { role: string; does: ReactNode; cannot: ReactNode }[] = [
    {
      role: "Owner",
      does: "Creates the company and holds its treasury. Pays from it, pays one person extra or takes something off their next payslip, sets the monthly schedule, expense limits and each person's weekly and monthly caps, grants the automatic payers their allowances, approves each member's wallet, offboards people. Each of these, and each change of pay, needs a fresh signature from the owner's wallet.",
      cannot: "Approve their own expense claim.",
    },
    {
      role: "Manager",
      does: "Asks the owner to set or change pay, prepares this month's pay and runs it through the payroll operator, reviews expense claims, invites employees.",
      cannot: "Do any of this before the owner confirms them, change pay by themselves, prepare extra pay or another month, pay from the treasury, change limits, caps or the schedule, invite managers, offboard anyone, approve their own claim.",
    },
    {
      role: "Employee",
      does: "Gets paid privately, submits receipts, asks a manager about a claim AI rejected, withdraws one nobody has decided on, sees their own pay, withdraws to public tUSDC when they choose.",
      cannot: "See anyone else's pay or a list of the team's wallet addresses, or approve claims.",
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
        Roles are per workspace and enforced on every API route (requireMember) and in the UI; the chain enforces the money side (allowlist, allowances, auditor key).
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
        <>
              Wallet accounts sign in through the Stellar Wallets Kit and need a wallet that signs SEP-53 messages. Demo accounts keep a fresh testnet key in{" "}
              <code>localStorage</code> so one browser can play every role. Creating a company with a wallet takes up to six approvals. The one-click test company runs the same calls with three fresh demo keys.
            </>
      </P>
      <Figure
        caption={
          "Steps 2 to 4 are on-chain transactions signed in the browser. Registration needs a proof (about 10 s); the auditor key never reaches the server."
        }
      >
        <Flow
          steps={[
            {
              title: "Sign in",
              tech: "Challenge signed with the Stellar key (SEP-53) → 7-day bearer session.",
            },
            {
              title: "Create your company",
              tech: "Factory deploys a compliant confidential token and allowlist; the browser creates the auditor key.",
            },
            {
              title: "Set up your private account",
              tech: "tUSDC trustline, allowlist add, register: keys from a SEP-53 signature (asked twice), registration proof.",
              tone: "seal",
            },
            {
              title: "Add test dollars",
              tech: "Faucet mints tUSDC; wrap deposits into the confidential token (the wrap amount is public).",
            },
            {
              title: "Invite your team",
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
      <P>
            A confidential transfer needs a proof made with the sender's keys, so it is built in the sender's tab (the SDK's circuits, proved with bb.js 0.87;
            about 15 s). The verifier contract checks it, and the token updates encrypted balance commitments. Amounts are encrypted to the sender, the
            recipient and the auditor key registered for the company.
          </P>
      <Figure
        caption={
          "Salaries are stored encrypted at rest; a pay run makes one payslip per person. The owner's browser proves and submits each transfer; the API then fetches the transaction and checks it succeeded, was sent by the owner and called the company token."
        }
      >
        <Flow
          steps={[
            { title: "Pay run", tech: "payroll_runs / payroll_items from encrypted salaries." },
            { title: "Proof in your browser", tech: "Transfer proof built in the tab with the owner's confidential keys.", tone: "seal" },
            { title: "Stellar checks it", tech: "Verifier accepts; token updates commitments. A replay is refused (3506).", tone: "chain" },
            { title: "Sealed balance", tech: "Recipient commitment updated; tx hash stored on the payslip.", tone: "seal" },
            { title: "They can read it", tech: "Recipient and auditor decrypt locally; auditor view matches tx ↔ payslip." },
          ]}
        />
      </Figure>
      <h3 className="pt-2 text-[1.05rem] font-medium">Two ways to pay</h3>
      <div className="grid gap-3 @xl:grid-cols-2">
        <Box title="You pay from the treasury">
          Owner-signed: one proof per payslip in the owner's browser; the items are claimed and confirmed through the API.
        </Box>
        <Box title="The automatic payer pays for you" tone="seal">
          set_spender grants the payroll operator a confidential allowance with expiry. With sealed claims and pay on, the owner instead signs approve_payroll once per run and the SealedPay contract (not audited) pays exactly those people those amounts. The monthly schedule runs by cron. The contract refuses over-allowance (3506 on replay), revoked (3504) and expired (3505) spends.
        </Box>
      </div>
    </Section>
  );
}

function Expenses() {
  return (
    <Section id="expenses" title="Expense claims">
      <P>
            Reading: with an AI key, as on the live site, every receipt goes to Claude (<code>claude-opus-5-5</code>, structured outputs): photos, PDFs and
            pasted text. It returns the fields and a verbatim transcript. Code then scans the receipt's own text (typed, or a digital PDF's text layer via
            pdf.js), or the transcript for photos and scans: instruction-like lines, refunds, totals that don't add up, currency, "Bill to". It also compares
            the total. Without a key, past the daily limit or if the call fails, code alone reads typed text and digital PDFs. <code>evaluateExpense</code>{" "}
            applies hard rules (reject) and soft rules (a person reviews).
          </P>
      <Figure
        caption={
          "Receipt flags are stored with the upload on the server and read back at submit, never taken from the client. Approval works out which limits it goes over in one transaction and writes them to the audit log."
        }
      >
        <Flow
          steps={[
            { title: "Upload", tech: "Bytes sniffed for type; SHA-256 per workspace for duplicates." },
            { title: "Read", tech: "Claude reads it; code checks the typed text, PDF text layer or transcript. No AI: code reads text only." },
            { title: "Confirm", tech: "Edited fields are recorded on the claim as a note; they don't hold it." },
            { title: "Check", tech: "evaluateExpense: hard and soft checks with the company's policy." },
          ]}
        />
        <div aria-hidden className="flex justify-center"><Arrow vertical /></div>
        <ul className="m-0 grid list-none gap-2 p-0 @2xl:grid-cols-3">
          <li>
            <Box title="Paid automatically" tone="ok">
              Claims within budget, when nothing looks wrong. auto_approve → expense operator pays from its capped allowance; a shortfall leaves it approved and unpaid, with the reason, until there is enough; a payment that didn't go through is tried again by itself with growing pauses.
            </Box>
          </li>
          <li>
            <Box title="A person checks it" tone="warn">
              needs_approval → review queue; the approver sees which limits it goes over, and the audit log keeps them. With sealed claims on, the SealedPay contract (not audited) pays it only after the approver signs on chain; once filed and signed, the server can't change its amount or payee, and the approver's browser shows the full payee address and checks it is the owner-approved wallet.
            </Box>
          </li>
          <li>
            <Box title="Turned down" tone="alert">
              reject: a hard check failed; nothing is queued or paid. If AI rejected it, its sender can ask a manager, who then decides.
            </Box>
          </li>
        </ul>
      </Figure>
      <div className="grid gap-3 @2xl:grid-cols-2">
        <CheckList
          title="Turned down when"
          items={["it is personal spending, with no work reason given", "a rule in the company's expense policy forbids it, with no work reason given", "the exact same receipt was already claimed", "it is a refund, a credit note or zero"]}
        />
        <CheckList
          title="Sent to a person when"
          items={[
            "there is no photo, scan or PDF above the receipt threshold (typed text doesn't count)",
            "it claims more than the receipt's total",
            "it is over a limit for its category, or takes the person over their weekly or monthly cap",
            "no rule in the company's expense policy clearly allows it, or AI couldn't check it",
            "it looks like leisure, but the claim names a work reason such as a team event or a client",
            "a claim like it was rejected or withdrawn before",
            "it is above the amount only the owner can approve",
            "it is miscellaneous, a category for what fits nowhere else",
            "it is over an automatic limit the owner set, for the category or for one person's month",
            "it looks like an earlier claim, its invoice number was claimed before, or its totals don't add up",
            "it may be one bill claimed in parts to stay under a limit",
            "one order, by the order number on its receipts, is claimed in parts that together pass the limit, over several days or by several people",
            "AI sees something on it that can't be real, or a document marked as a sample (looks_real)",
            "nobody has approved a claim from this shop yet, and this person's claims from it pass the amount the owner sets (100 to begin with)",
            "three other claims of the same person this month had a warning sign and weren't approved by anyone",
            "the receipt contains instructions aimed at a reviewer or the AI",
            "it is in another currency (the approver enters the amount in dollars), or billed to someone else",
            "the vendor typed isn't the one on the receipt, or the receipt reads as another category or month whose budget is used up",
            "small claims without a receipt, that nobody has checked, add up over the month",
            "an owner is claiming for themselves",
            "the vendor name looks made up, or the date is in the future or too old, on the claim or on the receipt",
          ]}
        />
      </div>
      <P>Nobody can approve their own claim. Owners and managers see every check, passed or failed, beside each claim. Letting one over a limit takes their wallet's signature.</P>
      <h3 className="mt-6 mb-0 text-[16px] font-medium text-ink">Weekly and monthly caps</h3>
      <P>
        Every employee and manager has two caps, set by the owner in Settings. They come from the person's spending role: Employee (1,000 a week, 3,000 a month)
        and Manager (2,500 and 7,500) to begin with, plus any role the owner adds. The owner can also give one person their own caps. Owners have none, because
        someone else checks each of their claims.
      </P>
      <P>
        A claim counts in the week and month it was sent, once it is approved. Up to and including the cap, the usual checks decide. Over either one, it goes to
        a manager or the owner, who sees the cap, what is used and what it would become, and approves or rejects it. Category limits work the same way.
        Weeks start on Monday and months on the 1st, in the payday time zone, until the owner changes that.
      </P>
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
    ["Payroll and reimbursement amounts", "Encrypted", "seal", "The person paid, the owner and managers, the auditor and the Ledgerline server"],
    ["Private balances", "Encrypted", "seal", "The holder, the auditor and the company's owner, who made the auditor key"],
    ["Amounts moved into or out of a private balance", "Public", "plain", "Anyone. Withdrawing a whole salary at once reveals it."],
    ["Salaries, expense limits and caps", "Not on chain", "plain", "Salaries: the person paid, the owner and managers, and the auditor. Limits: everyone in the company. Caps: the person, the owner and managers; the auditor sees each role's. The Ledgerline server keeps both encrypted with its own key, so it can read them too."],
  ];
  return (
    <Section id="privacy" title="Who sees what">
      <P>
        Below: three transfers from the 17 Dec 2026 evidence run, as the public chain shows them and as the auditor decrypts them. Hidden: balances and transfer amounts. Public: addresses, timing, wrap and unwrap amounts.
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
        <>
              Caveat from OpenZeppelin: the v0.8.0 verifier accepts only the non-zero-knowledge UltraHonk flavour, so OpenZeppelin does not guarantee that
              proofs keep balances and amounts private (see the "Zero-knowledge setting" notes in the{" "}
              <a className="underline" href="https://github.com/OpenZeppelin/stellar-contracts/blob/v0.8.0/packages/confidential/README.md" target="_blank" rel="noreferrer">
                package README
              </a>
              ). Nethermind's verifier now supports zero-knowledge proofs, but OpenZeppelin's token does not use it yet.
            </>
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
      <P>
            Each event stores <code>hash = sha256(prev_hash ‖ canonical_json(event))</code>. A cron job anchors the head through the AuditAnchor contract every 5
            minutes, so anyone can check the log was not rewritten. The auditor view decrypts on-chain amounts in the browser and matches each tx hash to its
            payroll or expense row. The public RPC keeps events for about 7 days, so the server copies them about every half hour and the view reaches further back.
          </P>
      <Figure
        caption={
          "Hash chain over canonical JSON; the head hash is written on chain by the workspace agent (the AuditAnchor writer for that stream). The fingerprints shown are illustrative."
        }
      >
        <ol className="m-0 flex list-none flex-col p-0 @4xl:flex-row" aria-label="Audit log entries linked by hashes, ending in an on-chain stamp">
          {chain.map((c, i) => (
            <li key={c.t} className="flex flex-col @4xl:flex-1 @4xl:flex-row">
              <div className="@4xl:flex-1">
                <Box title={c.t}>
                  <code>hash {c.h} = sha256(prev ‖ event)</code>
                </Box>
              </div>
              <div className="@4xl:hidden"><Arrow vertical /></div>
              <div className="hidden @4xl:flex"><Arrow label={"prev_hash"} /></div>
            </li>
          ))}
          <li className="@4xl:flex-1">
            <Box title={"AuditAnchor.anchor(head)"} tone="chain">
              cron every 5 min; tx hash kept on the event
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
        <>
              A trade is one swap on Soroswap testnet, refused below a minimum worked out from the pool and two SEP-40 feeds. The lending pool (<code>contracts/lend</code>, no
              admin, no upgrade, not audited) holds one loan per person per asset and lends against the lower of the two feeds. <code>pnpm judge:invest</code> runs each
              action and each refusal on testnet.
            </>
      </P>
      <P>
        <>
              The SIP contract (no admin, no upgrade) pulls exactly the plan amount with <code>transfer_from</code> under the employee's capped tUSDC allowance, swaps on
              Soroswap testnet and checks the employee received at least <code>min_out</code>, worked out from two SEP-40 feeds that must agree within 1% and be at most
              10 minutes old. A keeper holding only XLM calls <code>execute</code> every 2 minutes; it can run a due buy or not run it, nothing else.{" "}
              <code>pnpm judge:sip</code> shows an honest buy and each refusal on testnet.
            </>
      </P>
    </Section>
  );
}

function Testing() {
  return (
    <Section id="testing" title="Testing tools">
      <P>
        The live test runs on /proof for anyone and on /admin for owners; the invoice checks are owner-only (requireMember('owner')). Neither changes a company's payroll, claims or balances. The test-dollar faucet is limited per network (30 calls an hour, stored as a keyed hash of the IP).
      </P>
      <div className="grid gap-3 @3xl:grid-cols-3">
        <Box title="Invoice checks">
          scripts/test-invoices through the real extractor (AI off: PDFs by text layer) and the real policy engine; 28 of 28 as expected.
        </Box>
        <Box title="Live test on testnet">
          Every proof made in the browser; about 2 minutes measured. Uses throwaway keys; open on /proof without an account.
        </Box>
        <Box title="Guides">
          Tour per role, opened on request; guided demo with 12 steps checked against live data, copyable specimen receipts and identity switching between demo accounts.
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
    ["API", "Hono on Node (22 on the live site, 24 locally): sign-in, roles, payroll, expenses, scheduler, operator payments, audit anchoring."],
    ["Database", "node:sqlite locally; Turso (libSQL) on Vercel. Amounts and server keys encrypted with AES-256-GCM."],
    ["Contracts", "OpenZeppelin confidential token suite v0.8.0 (verifier, auditor registry, factory, compliant token, allowlist), and four of our own in Rust: AuditAnchor, SealedPay, recurring buys and the lending pool."],
    ["Proofs", <>stellar-confidential-token-sdk (MIT) with bb.js 0.87, in the browser and in Node.</>],
    ["Receipts", "Rule-based parser, pdf.js for PDF text layers, optional Claude (claude-opus-5-5, structured outputs)."],
    ["Hosting", "Vercel: static app, one Node function, five timed jobs: payroll (every minute), recurring buys and unsafe loans (every 2 minutes), audit anchoring (every 5 minutes) and contract upkeep (every hour)."],
  ];
  return (
    <Section id="stack" title="Under the hood">
      <P>
        <>
              Monorepo: <code>apps/web</code>, <code>apps/api</code>, <code>packages/core</code> (policy engine, wallet, audit chain), <code>contracts/</code>.
              Prebuilt wasm with SHA-256 sums ships in the repo, so nobody needs Rust to run it.
            </>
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
        Read more: <Ext href={REPO}>the source on GitHub</Ext>, <Ext href={DOCS.architecture}>the architecture</Ext>, and <Ext href={DOCS.security}>security and keys</Ext>.
      </p>
    </Section>
  );
}

function Limits() {
  return (
    <Section id="limits" title="Limits">
      <ul className="m-0 max-w-[68ch] list-disc space-y-2 pl-5 leading-[1.6] text-ink-soft marker:text-ink-faint">
        <li>Testnet only, and nothing is audited. The confidential token contracts and SDK are developer previews.</li>
        <li>
          The Ledgerline server stores salaries, claim amounts, receipt files and limits encrypted with a server key, so it can read them. It cannot move treasury money, and
          its automatic payers can only spend the allowances you grant.
        </li>
        <li>Amounts moved into or out of a private balance are public. Withdrawing a whole salary at once reveals it.</li>
        <li>On the live site a Freighter wallet has joined a company and been paid a salary. Creating a company, sending payments and withdrawing were tested with demo accounts and a development wallet, not yet with a wallet extension.</li>
        <li>The public Stellar network keeps events for about 7 days. Ledgerline copies them about every half hour so history lasts, but events dropped before it began copying a company's can't be recovered.</li>
        <li>
          On the live site every receipt (photo, PDF or pasted text) is sent to Claude, Anthropic's AI, to be read, up to a daily limit for each company.
          Past it, typed receipts and digital PDFs are read by fixed rules on our server, for photos the employee types the details, and a manager checks
          the claim wherever a receipt is required.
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
    ["Private balance", "A balance stored on chain in encrypted form. Only you, the auditor and the company's owner, who made the auditor key, can read it."],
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
