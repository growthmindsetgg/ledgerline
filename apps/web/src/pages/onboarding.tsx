import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Building2, Check, KeyRound, Lock, ShieldCheck, UserRound } from "lucide-react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { TESTNET, createWorkspaceToken, friendbotFund, generateAuditorKey, type Deployments } from "@ledgerline/core";
import { Wordmark } from "../components/brand";
import { ThemeToggle } from "../components/theme-toggle";
import { QuickDemo } from "../components/quick-demo";
import { DemoAccountForm, WalletPicker } from "../components/connect";
import { Button, Field, Info, Initials, Input, Notice, PageHeader, TxLink, sentence, shortAddr, useAction } from "../components/ui";
import { ApiError, api } from "../lib/api";
import { TwoViews } from "./landing";
import { addWalletIdentity, createIdentity, identitySigner, listIdentities, removeIdentity, saveAuditorSecret, saveIntent, type EntryIntent } from "../lib/identity";
import { useSession, type Membership } from "../lib/session";
import { PROOF_WHY } from "../lib/proof-text";

/**
 * Sign in. `/start` is the default and is wallet-first; `/demo` is the separate
 * demo entrance with testnet keys kept in this browser. Returning people of
 * the same kind are listed first.
 */
export function Welcome({ mode = "wallet" }: { mode?: "wallet" | "demo" }) {
  const { switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const [search] = useSearchParams();
  const demo = mode === "demo";
  const [ids, setIds] = useState(listIdentities());
  // Company is the default, so the landing page's two buttons (and DEMO.md step 1) work unchanged.
  const [intent, setIntent] = useState<EntryIntent>(search.get("as") === "employee" ? "employee" : "company");
  const [guided, setGuided] = useState(demo && search.get("guided") !== "0");
  const [pending, setPending] = useState<{ address: string; walletId: string; walletName: string } | null>(null);
  const mine = ids.filter((i) => (demo ? i.kind === "demo" : i.kind === "wallet"));

  /** After sign-in, open the side of Ledgerline that was chosen: a company this person runs, or one they work for. */
  const land = async (ms: Membership[]) => {
    const match = intent === "employee" ? ms.find((m) => m.role === "employee") : ms.find((m) => m.role === "owner" || m.role === "manager");
    if (match) {
      await openWorkspace(match.workspace_id);
      nav("/");
    } else if (intent === "employee") nav("/join");
    else nav(ms.length ? "/new" : "/");
  };
  const signIn = async (pk: string) => {
    saveIntent(intent);
    await land(await switchIdentity(pk));
  };
  const pick = useAction(signIn);

  const enter = async (pk: string) => {
    if (demo && guided && intent === "company") localStorage.setItem("ledgerline.guided", "1");
    if (!demo) localStorage.removeItem("ledgerline.guided");
    await signIn(pk);
  };

  return (
    <AuthFrame>
        <h1 className="flex items-center gap-1.5 text-[2rem] leading-10 font-semibold tracking-[-0.025em]">
          {demo ? "Try the demo" : "Sign in"}
          <Info label={demo ? "About demo accounts" : "About signing in with a wallet"}>
            {demo ? (
              <>A demo account is a fresh Stellar testnet key created and kept in this browser. Create several to play owner, employee and auditor side by side, switching with Acting as in the sidebar.</>
            ) : (
              <>
                Your keys stay in your wallet; Ledgerline sees only your address and the signatures you approve. The wallet must be set to Testnet and able to sign messages
                (SEP-53). Before you can pay anyone, your wallet asks you to approve: one sign-in message; creating the company's private dollar token, if you
                create one; the same unlock message twice, to check your wallet signs it the same way each time; and up to two setup transactions (one lets your
                account hold test dollars, the tUSDC trustline; the other creates your private balance). That is up to six approvals to create a company and up to five to
                join one. Network fees, the auditor key and adding you to the approved list are handled by Ledgerline's server, with no approval from you. After that,
                each time you open the app you approve one unlock message per company, and every money movement asks again.
              </>
            )}
          </Info>
        </h1>
        <p className="mt-1 text-ink-soft">
          {demo ? "No wallet needed." : "Connect a Stellar wallet set to Testnet. Creating a company takes up to six approvals in your wallet; joining one, up to five."}
        </p>

        {demo && <QuickDemo />}

        <EntryChoice value={intent} onChange={setIntent} />

        {mine.length > 0 && !pending && (
          <section className="mt-8" aria-labelledby="continue-h">
            <h2 id="continue-h" className="text-sm font-medium text-ink-soft">Continue as</h2>
            <ul className="surface mt-2 divide-y divide-rule overflow-hidden rounded-[14px]">
              {mine.map((i) => (
                <li key={i.publicKey} className="flex items-center justify-between gap-3 px-3 transition-colors duration-[120ms] hover:bg-lift">
                  <button className="flex min-h-14 flex-1 items-center gap-3 text-left" onClick={() => void pick.run(i.publicKey)} disabled={pick.busy}>
                    <Initials name={i.name} size={32} />
                    <span className="font-medium">{i.name}</span>
                    <span className="text-sm text-ink-faint tabular-nums">{shortAddr(i.publicKey)}</span>
                  </button>
                  <button
                    className="min-h-11 px-2 text-xs text-ink-faint hover:text-alert"
                    onClick={() => {
                      const warn = i.kind === "demo" ? `Forget ${i.name}'s demo key on this device? Any testnet funds it holds become unreachable.` : `Forget ${i.name}'s wallet connection on this device? The wallet keeps its key.`;
                      if (confirm(warn)) {
                        removeIdentity(i.publicKey);
                        setIds(listIdentities());
                      }
                    }}
                  >
                    Forget
                  </button>
                </li>
              ))}
            </ul>
            {pick.error && <div className="mt-3"><Notice tone="error">{pick.error}</Notice></div>}
          </section>
        )}

        <section className="mt-8" aria-label={demo ? "New demo account" : "Connect a wallet"}>
          {mine.length > 0 && !pending && <h2 className="mb-2 text-sm font-medium text-ink-soft">{demo ? "Or create another person" : "Or connect another wallet"}</h2>}
          {demo ? (
            <div className="surface rounded-[14px] p-5">
              <DemoAccountForm
                hintText=""
                onCreate={async (name) => {
                  // The first person of a new demo starts the guide from step 1.
                  if (guided && mine.length === 0) localStorage.removeItem("ledgerline.demoStep");
                  const id = createIdentity(name);
                  setIds(listIdentities());
                  await enter(id.publicKey);
                }}
              />
              {intent === "company" ? (
                <label className="mt-4 flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                  <input type="checkbox" className="size-4" checked={guided} onChange={(e) => setGuided(e.target.checked)} />
                  Show the guided demo
                </label>
              ) : (
                <p className="mt-4 text-sm text-ink-soft">
                  Trying Ledgerline on your own? Choose <span className="font-medium text-ink">Login as Company</span>: the guided demo has you add a team member and then
                  act as them, so you see both sides.
                </p>
              )}
            </div>
          ) : pending ? (
            <div className="surface rounded-[14px] p-5">
              <p className="text-sm text-ink-soft">
                Connected {pending.walletName} <span className="tabular-nums text-ink">{shortAddr(pending.address)}</span>.
              </p>
              <div className="mt-4">
                <DemoAccountForm
                  cta="Continue"
                  hintText="Next, your wallet asks you to sign in."
                  onCreate={async (name) => {
                    addWalletIdentity(name, pending.address, pending.walletId);
                    setIds(listIdentities());
                    await enter(pending.address);
                  }}
                />
              </div>
              <button className="mt-3 min-h-11 text-sm text-ink-soft hover:text-ink" onClick={() => setPending(null)}>Use a different wallet</button>
            </div>
          ) : (
            <WalletPicker
              noWallet={
                <>
                  No Stellar wallet found in this browser. Install one below and set it to Testnet, or{" "}
                  <Link className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink" to="/demo">try the demo</Link>, which needs no wallet.
                </>
              }
              onConnected={async (address, walletId, walletName) => {
                const existing = listIdentities().find((i) => i.publicKey === address);
                if (!existing) return setPending({ address, walletId, walletName });
                addWalletIdentity(existing.name, address, walletId);
                setIds(listIdentities());
                await enter(address);
              }}
            />
          )}
        </section>

        <NextSteps intent={intent} demo={demo} />

        <p className="mt-8 text-sm text-ink-soft">
          {demo ? (
            <>Have a Stellar wallet? <Link className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink" to="/start">Sign in</Link></>
          ) : (
            <>No wallet? <Link className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink" to="/demo">Try the demo</Link></>
          )}
        </p>
    </AuthFrame>
  );
}

/** Sign-up guidance: what happens after this screen, for the side just chosen. */
const STEPS: Record<EntryIntent, { title: string; body: string }[]> = {
  company: [
    { title: "Name your company", body: "One run sets up its private dollar token and your private balance on Stellar testnet. About a minute." },
    { title: "Add funds", body: "Move test dollars into the treasury. On testnet they're free." },
    { title: "Add your team", body: "Send invite links, then approve each person's wallet so only they can be paid." },
    { title: "Pay and reimburse", body: "Run payroll and let claims check themselves. Amounts stay private on chain." },
  ],
  employee: [
    { title: "Open your invite", body: "Your employer sends a link, or a code to enter on the next screen." },
    { title: "Wait for approval", body: "The owner approves your wallet address, so nobody else can be paid in your name." },
    { title: "Set up your wallet", body: "A one-time step, about 30 seconds. Then you land on your Overview." },
    { title: "Get paid", body: "See your pay, upload invoices and move your money." },
  ],
};

function NextSteps({ intent, demo }: { intent: EntryIntent; demo: boolean }) {
  const steps = STEPS[intent];
  return (
    <section className="next-steps mt-6 rounded-[14px] border border-rule px-4 py-3.5" aria-labelledby="next-steps-h">
      <h2 id="next-steps-h" className="text-[13px] font-medium text-ink-soft">
        What happens next{demo ? " (with a demo account, no wallet approvals)" : ""}
      </h2>
      <ol className="mt-2.5 grid gap-x-5 gap-y-2.5 sm:grid-cols-2">
        {steps.map((s, n) => (
          <li key={s.title} className="flex gap-2.5 text-[13px] leading-snug">
            <span className="step-num grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold tabular-nums" aria-hidden>{n + 1}</span>
            <span>
              <span className="block font-medium text-ink">{s.title}</span>
              <span className="text-ink-soft">{s.body}</span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

const ENTRY: { id: EntryIntent; title: string; body: string; icon: typeof Building2 }[] = [
  { id: "company", title: "Login as Company", body: "Run payroll, pay expense claims and add your team.", icon: Building2 },
  { id: "employee", title: "Login as Employee", body: "See your pay, upload invoices and move your money. Join with an invite.", icon: UserRound },
];

/** The first choice on sign-in: two cards backed by real radio buttons (arrow keys move between them). */
function EntryChoice({ value, onChange }: { value: EntryIntent; onChange: (v: EntryIntent) => void }) {
  const name = useId();
  return (
    <fieldset className="mt-8">
      <legend className="text-sm font-medium text-ink-soft">How are you using Ledgerline?</legend>
      <div className="mt-2 grid gap-2.5 sm:grid-cols-2">
        {ENTRY.map((o) => (
          <label key={o.id} className="entry-card surface flex cursor-pointer gap-3 rounded-[14px] p-4">
            <input type="radio" name={name} value={o.id} checked={value === o.id} onChange={() => onChange(o.id)} className="sr-only" />
            <span className="key-tile grid size-9 shrink-0 place-items-center rounded-[10px] border bg-card text-ink-soft" aria-hidden>
              <o.icon className="size-4" strokeWidth={1.6} />
            </span>
            <span className="min-w-0">
              <span className="flex items-center gap-2 text-[15px] font-medium text-ink">
                {o.title}
                <Check className="entry-check size-4 shrink-0" strokeWidth={2.25} aria-hidden />
              </span>
              <span className="mt-0.5 block text-[13px] leading-snug text-ink-soft">{o.body}</span>
            </span>
          </label>
        ))}
      </div>
      <p className="mt-2.5 text-[13px] text-ink-soft" aria-live="polite">
        {value === "company" ? "Next you create your company, or open one you run." : "Next you paste your invite link, or open the company you work for."}
      </p>
    </fieldset>
  );
}

const POINTS = [
  { icon: KeyRound, title: "Keys stay on your device", body: "Wallet keys stay in your wallet; demo keys stay in this browser." },
  { icon: Lock, title: "Amounts are encrypted", body: "The chain shows who was paid and when, never how much." },
  { icon: ShieldCheck, title: "Your auditor sees it all", body: "The company auditor decrypts every amount and matches it to the books." },
];

/** Sign-in pages: the form on the left, what Ledgerline keeps private on the right (wide screens), or condensed above the form (small screens). */
function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <div className="relative isolate min-h-screen overflow-hidden">
      <div className="atmosphere pointer-events-none absolute inset-y-0 right-0 -z-10 h-[48rem] w-full lg:w-3/5" aria-hidden />
      <header className="mx-auto flex max-w-[1200px] items-center justify-between px-5 py-4 sm:px-6">
        <Link to="/" aria-label="Ledgerline home" className="inline-flex min-h-11 items-center"><Wordmark /></Link>
        <div className="flex items-center gap-2">
          <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-rule px-2.5 text-xs text-ink-soft">
            <span className="size-1.5 rounded-full bg-ok" aria-hidden />
            Testnet
          </span>
          <ThemeToggle />
        </div>
      </header>
      <main className="mx-auto grid max-w-[1200px] items-start gap-12 px-5 pt-6 pb-20 sm:px-6 sm:pt-12 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:gap-16 lg:pt-20 xl:gap-24">
        <div className="min-w-0">
          {/* Small screens: the privacy points from the side panel, condensed, above the form. */}
          <section className="mb-8 rounded-[14px] border border-rule px-4 py-3.5 lg:hidden" aria-label="What Ledgerline keeps private">
            <p className="text-[15px] leading-snug font-medium">Payroll in stablecoins. Amounts stay private.</p>
            <ul className="m-0 mt-2.5 grid list-none gap-2 p-0">
              {POINTS.map((p) => (
                <li key={p.title} className="flex items-start gap-2.5 text-[13px] leading-snug">
                  <p.icon className="mt-0.5 size-3.5 shrink-0 text-ink-soft" strokeWidth={1.6} aria-hidden />
                  <span>
                    <span className="font-medium text-ink">{p.title}.</span> <span className="hidden text-ink-soft sm:inline">{p.body}</span>
                  </span>
                </li>
              ))}
            </ul>
          </section>
          {children}
        </div>
        <aside className="hidden min-w-0 lg:block" aria-label="What Ledgerline keeps private">
          <p className="max-w-[24ch] text-[1.75rem] leading-9 font-medium tracking-[-0.02em]">Payroll in stablecoins. Amounts stay private.</p>
          <div className="mt-8"><TwoViews /></div>
          <ul className="m-0 mt-8 grid list-none gap-6 p-0 xl:grid-cols-3">
            {POINTS.map((p) => (
              <li key={p.title}>
                <span className="grid size-8 place-items-center rounded-lg border border-rule bg-lift text-ink-soft" aria-hidden><p.icon className="size-4" strokeWidth={1.5} /></span>
                <div className="mt-3 text-sm font-medium">{p.title}</div>
                <p className="mt-1 text-[13px] leading-relaxed text-ink-soft">{p.body}</p>
              </li>
            ))}
          </ul>
          <p className="mt-8 text-xs text-ink-faint">Stellar testnet only. Not audited.</p>
        </aside>
      </main>
    </div>
  );
}

/** One setup step: a plain name first, the technical term second. */
type StepDef = {
  label: string;
  /** The technical name, shown small under the label. */
  tech?: string;
  /** Shown only while the step runs, e.g. what the proof being made shows. */
  hint?: string;
  /** A connected wallet asks for an approval during this step. */
  asks?: boolean;
};
type Step = StepDef & { state: "todo" | "doing" | "done" | "error"; tx?: string | null; detail?: string };

/**
 * Every on-chain setup step, shared by Create a company, Set up your wallet and the invite flow,
 * so one person sees the same names everywhere.
 */
const STEP = {
  fund: { label: "Get free test XLM to pay network fees", tech: "Testnet Friendbot" },
  helper: { label: "Prepare the company's helper key", tech: "Workspace agent key, kept on Ledgerline's server to add approved people" },
  auditor: { label: "Set up the key your auditor reads amounts with", tech: "Auditor public key, registered on chain" },
  token: { label: "Create your company's private dollar token", tech: "Confidential tUSDC token and allowlist contracts", asks: true },
  save: { label: "Save the company" },
  hold: { label: "Let your account hold test dollars", tech: "tUSDC trustline", asks: true },
  approve: { label: "Add you to the company's approved list", tech: "Token allowlist" },
  register: {
    label: "Create your private balance: your browser makes a proof, about 10 s",
    tech: "Confidential account registration with an UltraHonk proof",
    hint: PROOF_WHY.register,
    asks: true,
  },
  confirm: { label: "Check it on chain and finish", tech: "The server confirms your registration" },
} satisfies Record<string, StepDef>;

/** Company steps, then the owner's own wallet steps: one run, one list. */
const CREATE_STEPS: StepDef[] = [STEP.fund, STEP.helper, STEP.auditor, STEP.token, STEP.save, STEP.hold, STEP.approve, STEP.register, STEP.confirm];
const COMPANY_STEPS = 5;
/** A member's wallet steps on their own (invited people, or picking up where a run stopped). */
const MEMBER_STEPS: StepDef[] = [STEP.fund, STEP.hold, STEP.approve, STEP.register, STEP.confirm];

function Steps({ steps, walletAsks }: { steps: Step[]; walletAsks: boolean }) {
  return (
    <ol className="surface relative mt-6 space-y-3.5 rounded-[14px] p-5 before:absolute before:top-8 before:bottom-8 before:left-[31px] before:w-px before:bg-rule">
      {steps.map((s, i) => (
        <li key={i} className="relative flex items-start gap-3.5 text-sm">
          <span
            className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums ${
              s.state === "done"
                ? "bg-ok text-paper"
                : s.state === "doing"
                  ? "bg-veil-2 text-ink ring-4 ring-veil"
                  : s.state === "error"
                    ? "bg-alert text-paper"
                    : "border border-edge bg-card text-ink-soft"
            }`}
          >
            {s.state === "done" ? (
              <Check className="size-3.5" strokeWidth={2.5} aria-hidden />
            ) : s.state === "doing" ? (
              <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
            ) : (
              i + 1
            )}
          </span>
          <span className="min-w-0 pt-0.5">
            <span className={s.state === "todo" ? "text-ink-soft" : ""}>
              {s.label}
              <span className="sr-only">{s.state === "done" ? " (done)" : s.state === "doing" ? " (in progress)" : s.state === "error" ? " (failed)" : ""}</span>
              {s.state === "doing" && <span className="ml-2 text-ink-soft" aria-hidden>working…</span>}
              {s.tx && <span className="ml-2"><TxLink hash={s.tx} /></span>}
              {s.detail && <span className="ml-2 text-ink-soft">{s.detail}</span>}
            </span>
            {s.tech && <span className="mt-0.5 block text-xs text-ink-faint">{s.tech}</span>}
            {s.state === "doing" && (s.hint || (walletAsks && s.asks)) && (
              <span className="mt-1 block text-xs leading-relaxed text-ink-soft" role="status">
                {walletAsks && s.asks ? "Approve in your wallet when it asks. " : ""}
                {s.hint}
              </span>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

function useSteps(defs: StepDef[], first?: Step[]) {
  const [steps, setSteps] = useState<Step[]>(() => [...(first ?? []), ...defs.map((d) => ({ ...d, state: "todo" as const }))]);
  // The latest list, for handing finished steps on to the next page.
  const latest = useRef(steps);
  const update = (fn: (s: Step[]) => Step[]) =>
    setSteps((s) => {
      latest.current = fn(s);
      return latest.current;
    });
  /** Run step `i` (counted across the whole list) and show its state. */
  const step = async <T,>(i: number, fn: () => Promise<T>, txOf?: (r: T) => string | null | undefined, detail?: (r: T) => string): Promise<T> => {
    update((s) => s.map((x, j) => (j === i ? { ...x, state: "doing" } : x)));
    try {
      const r = await fn();
      update((s) => s.map((x, j) => (j === i ? { ...x, state: "done", tx: txOf?.(r) ?? null, detail: detail?.(r) } : x)));
      return r;
    } catch (e) {
      update((s) => s.map((x, j) => (j === i ? { ...x, state: "error" } : x)));
      throw e;
    }
  };
  return { steps, step, latest };
}

/** Handed from Create a company to /setup in the route state, so the owner's run carries on there without a click. */
type CarriedSetup = { wsId: string; company: string; before: Step[] };

/**
 * Owner creates a company, then their own wallet is set up in the same run: auditor key, confidential
 * token + allowlist via the factory (signed here), the server records it, and /setup carries on with
 * the owner's trustline, allowlist and registration without a second click.
 */
export function CreateWorkspace() {
  const { identity, openWorkspace, refresh } = useSession();
  const nav = useNavigate();
  const [name, setName] = useState("");
  const { steps, step, latest } = useSteps(CREATE_STEPS);
  // What each finished step produced, so a retry after a late failure picks up where it stopped:
  // no second token deploy, and the auditor key stays the one registered on chain. Memory only.
  const done = useRef<{
    owner?: string;
    funded?: boolean;
    draft?: { draftId: string; agent: string };
    auditor?: ReturnType<typeof generateAuditorKey>;
    reg?: { auditorId: number; tx: string };
    created?: Awaited<ReturnType<typeof createWorkspaceToken>>;
    ws?: { id: string };
  }>({});
  const go = useAction(async () => {
    if (!identity) return;
    if (done.current.owner !== identity.publicKey) done.current = { owner: identity.publicKey };
    const d = done.current;
    const { deployments } = await api<{ deployments: Deployments }>("/api/chain/config");
    if (!d.funded) {
      await step(0, () => friendbotFund(identity.publicKey, TESTNET));
      d.funded = true;
    }
    // The draft's agent is baked into the deploy, so the draft is kept together with the token.
    const draft = (d.draft ??= await step(1, () => api<{ draftId: string; agent: string }>("/api/workspaces/draft", { method: "POST" })));
    const auditor = (d.auditor ??= generateAuditorKey());
    const reg = (d.reg ??= await step(
      2,
      () => api<{ auditorId: number; tx: string }>("/api/chain/auditor-keys", { body: { publicKeyHex: toHex(auditor.publicKey) } }),
      (r) => r.tx,
      (r) => `auditor #${r.auditorId}`,
    ));
    const created = (d.created ??= await step(
      3,
      () => createWorkspaceToken(deployments, identitySigner(identity), reg.auditorId, TESTNET, draft.agent),
      undefined,
      (r) => `token ${shortAddr(r.token)}`,
    ));
    const ws = (d.ws ??= await step(4, () =>
      api<{ id: string }>("/api/workspaces", {
        body: { draftId: draft.draftId, name, token: created.token, policy: created.policy, auditorId: reg.auditorId, fromLedger: created.fromLedger },
      }),
    ));
    saveAuditorSecret(identity.publicKey, ws.id, auditor.secret.toString(16));
    await refresh();
    await openWorkspace(ws.id);
    // The owner's wallet steps need the new company open (and, for a connected wallet, its keys
    // unlocked), which remounts this page; /setup picks the same list up and runs the rest.
    // The last state update may not have rendered yet, so the company steps are marked done here.
    const before = latest.current.slice(0, COMPANY_STEPS).map((s) => ({ ...s, state: "done" as const }));
    nav("/setup", { state: { setup: { wsId: ws.id, company: name, before } satisfies CarriedSetup } });
  });
  const resumeAt = steps.findIndex((s) => s.state === "error");
  const wallet = identity?.kind === "wallet";
  return (
    <div className="max-w-xl">
      <PageHeader
        title="Create a company"
        lede={`You become its owner. One run sets up the company and your private balance on Stellar testnet, about a minute; keep this tab open until it finishes.${wallet ? " Your wallet asks you to approve up to five times. Once the company is saved, it asks you to sign the same message twice to unlock your private balance; the rest runs by itself." : ""}`}
        help="Creating a company gives it its own private dollar token on Stellar testnet (a confidential tUSDC token with an allowlist of approved people), then sets up your own private balance on it. Balances and payment amounts on it are encrypted; only the holder and the company's auditor can read them."
      />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim().length >= 2) void go.run();
        }}
        className="flex flex-wrap items-end gap-3"
      >
        <div className="min-w-48 flex-1">
          <Field label="Company name">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Northwind Studio" maxLength={60} disabled={go.busy} />
          </Field>
        </div>
        <Button busy={go.busy} disabled={name.trim().length < 2}>{go.error && !go.busy ? (resumeAt > 0 ? `Try again from step ${resumeAt + 1}` : "Try again") : "Create company"}</Button>
      </form>
      {steps.some((s) => s.state !== "todo") && <Steps steps={steps} walletAsks={wallet} />}
      {go.error && (
        <div className="mt-4">
          <Notice tone="error">
            {go.error}
            {resumeAt > 0 ? ` Finished steps are kept; trying again picks up at step ${resumeAt + 1}.` : ""}
          </Notice>
        </div>
      )}
      {!go.busy && !steps.some((s) => s.state !== "todo") && (
        <p className="mt-8 text-sm text-ink-soft">
          Joining a company you work for?{" "}
          <Link to="/join" onClick={() => saveIntent("employee")} className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
            Use your invite link
          </Link>
        </p>
      )}
    </div>
  );
}

/** An invite link or bare code as typed or pasted; the auditor key fragment (#k=) is kept so it still reaches Join. */
export function parseInvite(text: string): { code: string; hash: string } | null {
  const t = text.trim();
  if (!t) return null;
  let path = t;
  let hash = "";
  try {
    const u = new URL(t);
    path = u.pathname;
    hash = u.hash;
  } catch {
    const i = t.indexOf("#");
    if (i >= 0) {
      hash = t.slice(i);
      path = t.slice(0, i);
    }
  }
  const m = /(?:^|\/)join\/([A-Za-z0-9_-]{6,64})\/?$/.exec(path) ?? /^([A-Za-z0-9_-]{6,64})$/.exec(path);
  if (!m) return null;
  return { code: m[1]!, hash: /^#k=[0-9a-fA-F]+$/.test(hash) ? hash : "" };
}

/**
 * Employee entry: paste the invite link (or its code) the company sent, or open a company this
 * person is already in. Accepting goes through the usual invite page, so nothing about joining changes.
 */
export function JoinWithCode() {
  const { identity, memberships, workspace, openWorkspace } = useSession();
  const nav = useNavigate();
  const [text, setText] = useState("");
  const [tried, setTried] = useState(false);
  const parsed = parseInvite(text);
  const fieldError = tried && !parsed ? (text.trim() ? "That isn't an invite link or code. Paste the whole link you were sent." : "Paste your invite link or code.") : null;
  const go = useAction(async () => {
    if (!parsed) return;
    try {
      await api(`/api/invites/${parsed.code}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) throw new Error("No invite matches that link or code. Check it, or ask your company for a new one.");
      throw e;
    }
    nav(`/join/${parsed.code}${parsed.hash}`);
  });
  const open = useAction(async (id: string) => {
    await openWorkspace(id);
    nav("/");
  });
  if (!identity) return null;
  return (
    <div className="max-w-xl">
      <PageHeader
        title="Join your company"
        lede={`Signed in as ${identity.name}. Paste the invite link your company sent you.`}
        help="Your company adds you from its Team page and sends you a link. Opening it, or pasting it here, adds you to the company; your pay and reimbursements then arrive in your private balance."
      />
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setTried(true);
          if (parsed) void go.run();
        }}
        className="surface rounded-[14px] p-5"
      >
        <Field label="Invite link or code" error={fieldError} hint="It looks like https://…/join/3f9c… An auditor's link also carries a key after #k=; paste it whole.">
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste your invite link" autoComplete="off" spellCheck={false} disabled={go.busy} />
        </Field>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button busy={go.busy}>Continue</Button>
        </div>
        {go.error && <div className="mt-4"><Notice tone="error">{go.error}</Notice></div>}
      </form>

      {memberships.length > 0 && (
        <section className="mt-8" aria-labelledby="your-companies-h">
          <h2 id="your-companies-h" className="text-sm font-medium text-ink-soft">Or open a company you're in</h2>
          <ul className="surface mt-2 divide-y divide-rule overflow-hidden rounded-[14px]">
            {memberships.map((m) => (
              <li key={m.workspace_id}>
                <button
                  type="button"
                  disabled={open.busy}
                  onClick={() => void open.run(m.workspace_id)}
                  className="flex min-h-14 w-full items-center gap-3 px-3 text-left transition-colors duration-[120ms] hover:bg-lift"
                >
                  <Initials name={m.name} size={32} square />
                  <span className="min-w-0 flex-1 truncate font-medium">{m.name}</span>
                  <span className="text-sm text-ink-soft">{m.workspace_id === workspace?.id ? `${sentence(m.role)}, open now` : sentence(m.role)}</span>
                </button>
              </li>
            ))}
          </ul>
          {open.error && <div className="mt-3"><Notice tone="error">{open.error}</Notice></div>}
        </section>
      )}

      <p className="mt-8 text-sm text-ink-soft">
        Running a company instead?{" "}
        <Link to="/new" onClick={() => saveIntent("company")} className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
          Create a company
        </Link>
      </p>
    </div>
  );
}

/**
 * Any member's on-chain setup: XLM, tUSDC trustline, allowlist (server agent), registration (ZK proof
 * in this browser). Right after Create a company it carries on the owner's run on its own, with the
 * company steps shown as done; otherwise (invited people, or a run that stopped) it starts on a click.
 */
export function WalletSetup() {
  const { identity, workspace, wallet, refresh } = useSession();
  const nav = useNavigate();
  const { state } = useLocation();
  // Only for the company it was handed over for; fixed at first render.
  const [carried] = useState<CarriedSetup | null>(() => {
    const c = (state as { setup?: CarriedSetup } | null)?.setup;
    return c && c.wsId === workspace?.id ? c : null;
  });
  const defs = carried ? MEMBER_STEPS.slice(1) : MEMBER_STEPS; // the owner was funded a moment ago
  const offset = carried ? carried.before.length : 0;
  const { steps, step } = useSteps(defs, carried?.before);
  const at = (d: StepDef) => offset + defs.indexOf(d);
  // Finished steps, so Try again resumes at the failed one. Every step is also idempotent on chain.
  const done = useRef<{ key?: string; funded?: boolean; held?: boolean; approved?: boolean; reg?: string | null }>({});
  const go = useAction(async () => {
    if (!identity || !workspace || !wallet) return;
    const key = `${identity.publicKey}:${workspace.id}`;
    if (done.current.key !== key) done.current = { key };
    const d = done.current;
    if (!carried && !d.funded) {
      await step(at(STEP.fund), () => friendbotFund(identity.publicKey, TESTNET));
      d.funded = true;
    }
    if (!d.held) {
      await step(at(STEP.hold), () => wallet.ensureTrustline(), (h) => h, (h) => (h ? "" : "already there"));
      d.held = true;
    }
    // The server's agent adds this address, and waits for the ledger, before the registration below needs it.
    if (!d.approved) {
      await step(at(STEP.approve), () => api<{ tx: string | null }>(`/api/workspaces/${workspace.id}/members/me/allowlist`, { method: "POST" }), (r) => r.tx, (r) => (r.tx ? "" : "already on it"));
      d.approved = true;
    }
    if (d.reg === undefined) d.reg = await step(at(STEP.register), () => wallet.register(), (h) => h, (h) => (h ? "" : "already registered"));
    await step(at(STEP.confirm), () => api(`/api/workspaces/${workspace.id}/members/me/registered`, { body: { tx: d.reg } }));
    await refresh();
    nav("/", { replace: true });
  });
  // Carry the owner's run on as soon as the wallet is ready (a connected wallet unlocks first).
  const started = useRef(false);
  const waiting = workspace?.me.wallet_approved === false;
  useEffect(() => {
    if (!carried || started.current || !wallet || waiting) return;
    started.current = true;
    void go.run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [carried, wallet, waiting]);
  const recheck = useAction(async () => {
    await refresh();
  });
  if (!workspace) return null;
  // A manager's or employee's wallet must be approved by the owner before it can go on the token allowlist.
  if (waiting)
    return (
      <div className="max-w-xl">
        <PageHeader
          title="Waiting for approval"
          lede={`The owner of ${workspace.name} approves your wallet before you can be paid. That way nobody can slip another address in.`}
        />
        <div className="surface rounded-[14px] p-5">
          <p className="text-sm text-ink-soft">Ask them to open <b className="font-medium text-ink">Team</b> and choose <b className="font-medium text-ink">Approve wallet</b> on your row. Your wallet address:</p>
          <div className="well mt-3 rounded-[10px] px-3 py-2.5 font-mono text-xs leading-relaxed break-all text-ink">{identity?.publicKey}</div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button variant="quiet" busy={recheck.busy} onClick={() => recheck.run()}>Check again</Button>
          </div>
        </div>
      </div>
    );
  const failed = steps.findIndex((s) => s.state === "error");
  const retry = go.error && !go.busy ? (failed > 0 ? `Try again from step ${failed + 1}` : "Try again") : null;
  const walletAsks = identity?.kind === "wallet";
  const help = `This gets your account free test XLM for network fees, lets it hold test dollars (a tUSDC trustline), adds you to ${workspace.name}'s approved list (the token allowlist), and creates your private balance with a proof made in this browser. Your keys never leave this device.`;
  return (
    <div className="max-w-xl">
      {carried ? (
        <>
          <PageHeader
            title="Create a company"
            lede={`${carried.company} is saved. Now your private balance on it; keep this tab open until it finishes, the proof is made here.`}
            help={help}
          />
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-48 flex-1">
              <Field label="Company name">
                <Input value={carried.company} readOnly disabled />
              </Field>
            </div>
            <Button onClick={() => go.run()} busy={go.busy} disabled={!go.error}>{retry ?? "Create company"}</Button>
          </div>
        </>
      ) : (
        <>
          <PageHeader title="Set up your wallet" lede="Takes under a minute. Keep this tab open: the proof is made here." help={help} />
          <Button onClick={() => go.run()} busy={go.busy}>{retry ?? "Set up wallet"}</Button>
        </>
      )}
      {steps.some((s) => s.state !== "todo") && <Steps steps={steps} walletAsks={walletAsks} />}
      {go.error && (
        <div className="mt-4">
          <Notice tone="error">
            {go.error}
            {failed > 0 ? ` Finished steps are kept; trying again picks up at step ${failed + 1}.` : ""}
          </Notice>
        </div>
      )}
    </div>
  );
}

/** Accept an invite link. An auditor link carries the decryption key in the URL fragment, which never reaches the server. */
export function Join() {
  const { code } = useParams();
  const { identity, memberships, switchIdentity, openWorkspace, refresh } = useSession();
  const nav = useNavigate();
  const [invite, setInvite] = useState<{ role: string; label: string | null; workspace_name: string; accepted_by: string | null } | null>(null);
  const [asNew, setAsNew] = useState(false);
  const [asSelf, setAsSelf] = useState(false);
  // Once a new person starts joining, keep showing their form: switching people empties memberships mid-submit.
  const [joining, setJoining] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Someone already using demo accounts in this browser (the one-browser demo) joins with one first; everyone else with a wallet.
  const demoFirst = identity?.kind === "demo" || listIdentities().some((i) => i.kind === "demo");
  const [other, setOther] = useState(false);
  useEffect(() => {
    api<typeof invite>(`/api/invites/${code}`).then(setInvite, (e) => setErr(e.message));
  }, [code]);
  const acceptAs = async (pk: string) => {
    const r = await api<{ workspaceId: string; role: string }>(`/api/invites/${code}/accept`, { method: "POST" });
    const k = new URLSearchParams(location.hash.slice(1)).get("k");
    if (k && r.role === "auditor") saveAuditorSecret(pk, r.workspaceId, k);
    history.replaceState(null, "", location.pathname); // drop the key from the address bar
    await openWorkspace(r.workspaceId);
    await refresh();
    nav(r.role === "auditor" ? "/audit" : "/setup");
  };
  const accept = useAction(async () => {
    if (identity) await acceptAs(identity.publicKey);
  });
  const joinNew = async (pk: string) => {
    setJoining(true);
    await switchIdentity(pk);
    await acceptAs(pk);
  };
  if (err) return <AuthFrame><Notice tone="error">{err}</Notice></AuthFrame>;
  if (!invite) return null;
  // The invite names its company but not its id, so membership is matched by company name. Accepting as
  // someone already in the company changes nothing, so lead with the form for the invited person.
  const member = !!identity && memberships.some((m) => m.name === invite.workspace_name);
  const newPerson = asNew || joining || (member && !asSelf);
  return (
    <AuthFrame>
      <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.025em]">Join {invite.workspace_name}</h1>
      <p className="mt-1 text-ink-soft">{invite.label ? `${invite.label}, invited as ${invite.role}.` : `Invited as ${invite.role}.`}</p>
      {invite.role !== "auditor" && !invite.accepted_by && (
        <p className="mt-3 text-sm text-ink-soft">
          After you accept, the owner approves your wallet. Then one setup run, about a minute, lets your account hold test dollars, adds you to the company's
          approved list and creates your private balance.
        </p>
      )}
      {invite.accepted_by ? (
        <div className="mt-6"><Notice>This invite has already been used.</Notice></div>
      ) : identity && !newPerson ? (
        <div className="mt-6 space-y-4">
          <p>
            Joining as <span className="font-medium">{identity.name}</span>.{" "}
            <button className="text-ink-soft underline decoration-ink/30 underline-offset-[3px] hover:text-ink hover:decoration-ink" onClick={() => setAsNew(true)}>Join as a new person instead</button>
          </p>
          {member && (
            <p className="text-sm text-ink-soft">
              {identity.name} is already in a company named {invite.workspace_name}. Accepting as {identity.name} changes nothing unless this is a different company.
            </p>
          )}
          <Button onClick={() => accept.run()} busy={accept.busy}>Accept invite</Button>
          {accept.error && <Notice tone="error">{accept.error}</Notice>}
        </div>
      ) : (
        <div className="mt-8">
          {identity && member && !joining && (
            <p className="mb-4">
              <span className="font-medium">{identity.name}</span> is already in {invite.workspace_name}. Join as the invited person:
            </p>
          )}
          {demoFirst !== other ? (
            <section aria-labelledby="join-demo-h" className="surface rounded-[14px] p-5">
              <h2 id="join-demo-h" className="mb-4">Join with a demo account</h2>
              <DemoAccountForm cta="Accept invite" hintText="" defaultName={invite.label ?? ""} onCreate={async (n) => joinNew(createIdentity(n).publicKey)} />
            </section>
          ) : (
            <section aria-labelledby="join-wallet-h">
              <h2 id="join-wallet-h">Join with your Stellar wallet</h2>
              <p className="mt-1 mb-4 text-sm text-ink-soft">Set it to Testnet first.</p>
              <WalletPicker
                onConnected={async (address, walletId, walletName) => {
                  const existing = listIdentities().find((i) => i.publicKey === address);
                  addWalletIdentity(existing?.name ?? invite.label ?? `${walletName} ${address.slice(-4)}`, address, walletId);
                  await joinNew(address);
                }}
              />
            </section>
          )}
          <div className="mt-6 flex flex-wrap gap-x-6">
            <button type="button" className="min-h-10 text-sm text-ink-soft hover:text-ink" onClick={() => setOther((o) => !o)}>
              {demoFirst !== other ? "Join with a Stellar wallet instead" : "Use a demo account instead"}
            </button>
            {identity && !joining && (
              <button
                type="button"
                className="min-h-10 text-sm text-ink-soft hover:text-ink"
                onClick={() => {
                  setAsNew(false);
                  setAsSelf(true);
                }}
              >
                Accept as {identity.name} instead
              </button>
            )}
          </div>
        </div>
      )}
    </AuthFrame>
  );
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
