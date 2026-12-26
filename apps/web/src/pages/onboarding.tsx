import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Building2, Check, UserRound } from "lucide-react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { TESTNET, createWorkspaceToken, friendbotFund, generateAuditorKey, needsOne, readSigning, type Deployments } from "@ledgerline/core";
import { Wordmark } from "../components/brand";
import { ThemeToggle } from "../components/theme-toggle";
import { QuickDemo } from "../components/quick-demo";
import { AuditorKeyCopies, KEY_WARNING } from "../components/auditor-key";
import { DemoAccountForm, WalletPicker, isUnnamed, walletSignIn } from "../components/connect";
import { GetTestDollars } from "../components/get-test-dollars";
import { SetupSteps, phaseOf, stepRunner, stepsOf, todo, useSteps, type Phase, type Step, type StepDef } from "../components/setup-steps";
import { Address, Button, Card, Field, Initials, Input, LoadError, Notice, PageHeader, Skeleton, buttonCls, cardCls, humanError, sentence, shortAddr, useAction, useConfirm } from "../components/ui";
import { ApiError, api, getSessionToken } from "../lib/api";
import { EngravedGround } from "../components/landing/engraving";
import { MotionToggle } from "../components/landing/engraving-motion";
import { TwoViews } from "./landing";
import { findAuditorKey, saveCompany } from "../lib/auditor-key";
import { activeKey, identitySigner, listIdentities, loadToken, removeIdentity, saveAuditorSecret, saveIntent, saveToken, type EntryIntent, type Identity } from "../lib/identity";
import { kept } from "../lib/kept";
import { useSession, type Membership, type WorkspaceInfo } from "../lib/session";
import { feesCovered } from "../lib/sponsor";
import { demoPerson } from "../lib/starting";

const linkCls = "font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink";
const textBtnCls = "min-h-10 text-sm text-ink-soft hover:text-ink max-sm:min-h-11";

/** Saved people shown before the rest fold away, so the choice below stays on a phone's first screen. */
const SAVED_SHOWN = 3;
/** Folded only past this many, so a company's owner isn't hidden to save a row or two. */
const SAVED_FOLD = 5;

/**
 * Sign in, on one screen. `/start` is the default and is wallet-first; `/demo` is the separate demo
 * entrance with testnet keys kept in this browser. A company needs a name for its owner; an employee
 * starts from their invite, which carries their name. Returning people are listed first.
 */
/** The session of the click, or a new one of the same person: a demo account is signed in again when its session runs out. */
function stillSignedIn(publicKey: string, session: string | null): boolean {
  const now = getSessionToken();
  return now === session || (now !== null && now === loadToken(publicKey));
}

export function Welcome({ mode = "wallet" }: { mode?: "wallet" | "demo" }) {
  const { switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const [search] = useSearchParams();
  const demo = mode === "demo";
  const [ids, setIds] = useState(listIdentities());
  // Company is the default, so the landing page's two buttons (and DEMO.md step 1) work unchanged.
  const [intent, setIntent] = useState<EntryIntent>(search.get("as") === "employee" ? "employee" : "company");
  // Whether that side was picked, rather than just being the default.
  const [picked, setPicked] = useState(search.has("as"));
  const guided = demo && search.get("guided") !== "0";
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const nameRef = useRef<HTMLDivElement>(null);
  // The demo person made here, so pressing again after a failed sign-in doesn't make a second one.
  const made = useRef<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const mine = ids.filter((i) => (demo ? i.kind === "demo" : i.kind === "wallet"));
  const folded = mine.length > SAVED_FOLD;

  /** After sign-in, open the side of Ledgerline that was picked; with nothing picked, whatever they last had open. */
  const land = async (ms: Membership[]) => {
    if (ms.length && !picked) return nav("/");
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
  const [ask, dialog] = useConfirm();

  const connect = async (address: string, walletId: string) => {
    await walletSignIn(address, walletId, intent === "company" ? name : "");
    localStorage.removeItem("ledgerline.guided");
    await signIn(address);
  };

  return (
    <AuthFrame>
      <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.025em]">{demo ? "Try the demo" : "Sign in"}</h1>
      <p className="mt-1 text-ink-soft">
        {demo ? "No wallet needed. Test keys stay in this browser." : "Use a Stellar wallet set to Testnet. Your keys stay in it."}
      </p>

      {demo && <QuickDemo />}
      {dialog}

      {mine.length > 0 && (
        <section className="mt-6" aria-labelledby="continue-h">
          <h2 id="continue-h" className="text-sm font-medium text-ink-soft">Continue as</h2>
          <Card flush className="mt-2 overflow-hidden">
            <ul className="divide-y divide-rule">
              {(folded && !showAll ? mine.slice(-SAVED_SHOWN) : mine).map((i) => (
                <li key={i.publicKey} className="flex items-center justify-between gap-3 px-3 transition-colors duration-[120ms] hover:bg-lift">
                  <button className="flex min-h-14 min-w-0 flex-1 items-center gap-3 text-left" onClick={() => void pick.run(i.publicKey)} disabled={pick.busy}>
                    <Initials name={i.name} size={32} />
                    <span className="truncate font-medium">{i.name}</span>
                    {/* Only to tell two people with the same name apart. */}
                    {mine.some((o) => o.name === i.name && o.publicKey !== i.publicKey) && <span className="text-sm text-ink-faint tabular-nums">{shortAddr(i.publicKey)}</span>}
                  </button>
                  <button
                    className="min-h-11 px-2 text-xs text-ink-faint hover:text-alert"
                    aria-label={`Forget ${i.name}`}
                    onClick={() => {
                      const warn = i.kind === "demo" ? `This deletes the demo key from this device. Any testnet funds it holds become unreachable.` : `This removes the wallet connection from this device. The wallet keeps its key.`;
                      ask({
                        title: `Forget ${i.name}?`,
                        body: warn,
                        yes: "Forget",
                        onYes: () => {
                          removeIdentity(i.publicKey);
                          setIds(listIdentities());
                        },
                      });
                    }}
                  >
                    Forget
                  </button>
                </li>
              ))}
            </ul>
          </Card>
          {folded && (
            <button type="button" className={`mt-1.5 ${textBtnCls}`} aria-expanded={showAll} onClick={() => setShowAll((s) => !s)}>
              {showAll ? "Show fewer" : `Show all ${mine.length}`}
            </button>
          )}
          {pick.error && <div className="mt-3"><Notice tone="error">{pick.error}</Notice></div>}
        </section>
      )}

      <EntryChoice
        legend={demo ? "Or go step by step" : mine.length > 0 ? "Or add another account" : "How are you using Ledgerline?"}
        value={intent}
        onChange={(v) => {
          setIntent(v);
          setPicked(true);
        }}
      />

      <div className="mt-4">
        {intent === "employee" ? (
          <>
            <InviteForm quiet state={demo ? { demo: true } : undefined} />
            {demo ? (
              <p className="mt-4 text-sm text-ink-soft">No invite? Choose Log in as Company to try both sides on your own.</p>
            ) : (
              <section className="mt-6" aria-labelledby="joined-h">
                <h2 id="joined-h" className="mb-2 text-sm font-medium text-ink-soft">Already joined?</h2>
                <WalletPicker onConnected={connect} />
              </section>
            )}
          </>
        ) : demo ? (
          <Card>
            <DemoAccountForm
              quiet
              onCreate={async (n) => {
                if (guided) {
                  // A new demo starts the guide from step 1, also when an earlier one was left half way.
                  localStorage.removeItem("ledgerline.demoStep");
                  localStorage.setItem("ledgerline.guided", "1");
                }
                const pk = (made.current = demoPerson(made.current, n));
                setIds(listIdentities());
                await signIn(pk);
              }}
            />
          </Card>
        ) : (
          <>
            <div ref={nameRef} className="mb-4">
              <Field label="Your name" error={nameError}>
                <Input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setNameError(null);
                  }}
                  placeholder="Olivia Chen"
                  autoComplete="name"
                  maxLength={40}
                  className="min-h-11!"
                />
              </Field>
            </div>
            <WalletPicker
              guard={() => {
                if (name.trim()) return true;
                setNameError("Enter your name first. Your team sees it.");
                nameRef.current?.querySelector("input")?.focus();
                return false;
              }}
              onConnected={connect}
            />
          </>
        )}
      </div>

      <p className="mt-6 text-sm text-ink-soft">
        {demo ? (
          <>Have a Stellar wallet? <Link className={linkCls} to="/start">Sign in</Link></>
        ) : (
          <>No wallet? <Link className={linkCls} to="/demo">Try the demo</Link></>
        )}
      </p>
    </AuthFrame>
  );
}

const ENTRY: { id: EntryIntent; title: string; body: string; icon: typeof Building2 }[] = [
  { id: "company", title: "Log in as Company", body: "Pay your team and approve claims.", icon: Building2 },
  { id: "employee", title: "Log in as Employee", body: "Get paid and claim expenses.", icon: UserRound },
];

/** The first choice on sign-in: two cards backed by real radio buttons (arrow keys move between them). */
function EntryChoice({ legend, value, onChange }: { legend: string; value: EntryIntent; onChange: (v: EntryIntent) => void }) {
  const name = useId();
  return (
    <fieldset className="mt-6">
      <legend className="text-sm font-medium text-ink-soft">{legend}</legend>
      <div className="mt-2 grid grid-cols-2 gap-2.5">
        {ENTRY.map((o) => (
          <label key={o.id} className="entry-card surface flex cursor-pointer flex-col gap-2.5 rounded-[14px] p-3.5 sm:p-4">
            <input type="radio" name={name} value={o.id} checked={value === o.id} onChange={() => onChange(o.id)} className="sr-only" />
            <span className="flex items-start justify-between">
              <span className="key-tile grid size-9 shrink-0 place-items-center rounded-[10px] border bg-card text-ink-soft" aria-hidden>
                <o.icon className="size-4" strokeWidth={1.6} />
              </span>
              <Check className="entry-check size-4 shrink-0" strokeWidth={2.25} aria-hidden />
            </span>
            <span>
              <span className="block text-sm font-medium text-ink sm:text-[15px]">{o.title}</span>
              <span className="mt-0.5 hidden text-[13px] leading-snug text-ink-soft sm:block">{o.body}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Sign-in pages: the form on the left; on wide screens, what everyone else sees on the right. */
function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <div className="relative isolate min-h-screen overflow-hidden">
      <EngravedGround className="absolute inset-0 -z-10 hidden lg:block" />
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
      <main className="mx-auto grid max-w-[1200px] items-start gap-12 px-5 pt-4 pb-20 sm:px-6 sm:pt-12 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:gap-16 lg:pt-20 xl:gap-24">
        <div className="min-w-0">{children}</div>
        <aside className="hidden min-w-0 lg:block" aria-label="What Ledgerline keeps private">
          <p className="max-w-[24ch] text-[clamp(2rem,3.4vw,2.75rem)] leading-[1.04] font-medium tracking-[-0.035em]">Payroll in stablecoins. Amounts stay private.</p>
          <div className="mt-8"><TwoViews /></div>
        </aside>
      </main>
      <div className="absolute right-3 bottom-3 hidden lg:block"><MotionToggle /></div>
    </div>
  );
}

/** Every on-chain setup step, shared by Create a company, wallet setup and the invite flow. */
const STEP = {
  fund: { label: "Get test XLM for network fees", tech: "Testnet Friendbot" },
  helper: { label: "Prepare the company's helper key", tech: "Kept on Ledgerline's server; it adds the people you approve" },
  auditor: { label: "Register your auditor's key", tech: "Auditor public key, on chain" },
  token: { label: "Create the company's private dollar token", tech: "Confidential tUSDC token and allowlist contracts", asks: true },
  save: { label: "Save the company" },
  hold: { label: "Let your account hold test dollars", tech: "tUSDC trustline", asks: true },
  open: { label: "Open your account", tech: "Your company pays the network fees, so you need no XLM", asks: true },
  approve: { label: "Add you to the approved list", tech: "Token allowlist" },
  register: { label: "Register your private balance", tech: "Proof made in this browser", now: "Securing your balance, about 10 seconds…", asks: true },
  confirm: { label: "Check it on chain" },
} satisfies Record<string, StepDef>;

/** Company steps, then the owner's own wallet steps: one run, one list. */
const OWNER_WALLET: StepDef[] = [STEP.hold, STEP.approve, STEP.register, STEP.confirm];
const CREATE_PHASES: Phase[] = [
  { label: "Prepare your account", steps: [STEP.fund, STEP.helper, STEP.auditor] },
  { label: "Create the company", steps: [STEP.token, STEP.save] },
  { label: "Set up your private balance", steps: OWNER_WALLET },
];
const COMPANY_STEPS = 5;
/** The owner's wallet steps on their own, picking up where a run stopped. */
const OWNER_PHASES: Phase[] = [
  { label: "Prepare your account", steps: [STEP.fund, ...OWNER_WALLET.slice(0, 2)] },
  { label: "Set up your private balance", steps: [STEP.register, STEP.confirm] },
];
/** An invited person's: the company opens their account and pays every fee (lib/sponsor.ts). */
const MEMBER_PHASES: Phase[] = [
  { label: "Prepare your account", steps: [STEP.open, STEP.approve] },
  { label: "Set up your private balance", steps: [STEP.register, STEP.confirm] },
];

/** "Try again from step 2", counted in the phases shown; plain "Try again" when nothing is finished yet. */
function retryLabel(phases: Phase[], steps: Step[]): string {
  const at = phaseOf(phases, steps.findIndex((s) => s.state === "error"));
  return at > 0 ? `Try again from step ${at + 1}` : "Try again";
}

/** What went wrong, and that a retry carries on rather than starting over. */
function SetupError({ error, steps }: { error: string; steps: Step[] }) {
  return (
    <div className="mt-4">
      <Notice tone="error">
        {error}
        {steps.some((s) => s.state === "done") ? " Finished steps are kept." : ""}
      </Notice>
    </div>
  );
}

/** Handed from Create a company to /setup in the route state, so the owner's run carries on there without a click. */
type CarriedSetup = { wsId: string; before: Step[] };

/**
 * A company being created. `done` is what each finished step produced, so a retry after a late failure picks up
 * where it stopped: no second token deploy, and the auditor key stays the one registered on chain. Memory only.
 */
type Creation = {
  name: string;
  steps: Step[];
  busy: boolean;
  error: string | null;
  done: {
    funded?: boolean;
    draft?: { draftId: string; agent: string };
    auditor?: ReturnType<typeof generateAuditorKey>;
    reg?: { auditorId: number; tx: string };
    created?: Awaited<ReturnType<typeof createWorkspaceToken>>;
    ws?: { id: string };
  };
};

/** Companies being created, by owner. Leaving the page doesn't stop one, so coming back shows it instead of an empty form. */
const creations = kept<Record<string, Creation | undefined>>({});

/** Set while Create a company is on screen: only then does a finished creation go on to /setup by itself. */
let createPage: { nav: ReturnType<typeof useNavigate> } | null = null;

/**
 * Owner creates a company, then their own wallet is set up in the same run: auditor key, confidential
 * token + allowlist via the factory (signed here), the server records it, and /setup carries on with
 * the owner's trustline, allowlist and registration without a second click.
 */
async function createCompany(identity: Identity, name: string, { refresh, openWorkspace }: ReturnType<typeof useSession>) {
  const pk = identity.publicKey;
  const last = creations.get()[pk];
  if (last?.busy) return;
  const before = last?.error ? last : undefined; // a finished one is no part of the next
  const patch = (f: (c: Creation) => Creation) => creations.set((all) => ({ ...all, [pk]: all[pk] && f(all[pk]) }));
  const d = before?.done ?? {};
  creations.set((all) => ({ ...all, [pk]: { name, steps: before?.steps ?? todo(stepsOf(CREATE_PHASES)), busy: true, error: null, done: d } }));
  const step = stepRunner((f) => patch((c) => ({ ...c, steps: f(c.steps) })));
  // The server steps below act for whoever is signed in, so stop if that changed since the click.
  const session = getSessionToken();
  const mine = <T,>(path: string, body?: unknown) => {
    if (!stillSignedIn(pk, session)) throw new Error(`Setup stopped because you switched person. Switch back to ${identity.name} and try again.`);
    return api<T>(path, { method: "POST", body });
  };
  try {
    const { deployments } = await api<{ deployments: Deployments }>("/api/chain/config");
    if (!d.funded) {
      const rules = await readSigning(pk).catch(() => null);
      if (rules && !needsOne(rules)) throw new Error("This account needs two signatures, and a new company can only be made with one. Turn off two-person signing in your other company first, or use another account.");
      await step(0, () => friendbotFund(pk, TESTNET));
      d.funded = true;
    }
    // The draft's agent is baked into the deploy, so the draft is kept together with the token.
    const draft = (d.draft ??= await step(1, () => mine<{ draftId: string; agent: string }>("/api/workspaces/draft")));
    const auditor = (d.auditor ??= generateAuditorKey());
    const reg = (d.reg ??= await step(
      2,
      () => mine<{ auditorId: number; tx: string }>("/api/chain/auditor-keys", { publicKeyHex: toHex(auditor.publicKey) }),
      (r) => r.tx,
      (r) => `auditor #${r.auditorId}`,
    ));
    const created = (d.created ??= await step(
      3,
      () => createWorkspaceToken(deployments, identitySigner(identity), reg.auditorId, TESTNET, draft.agent),
      undefined,
      (r) => shortAddr(r.token),
    ));
    // When the answer is lost, the next try sends the same draft and token, and the server answers with the company it made.
    const ws = (d.ws ??= await step(4, () =>
      saveCompany(pk, created.token, auditor.secret.toString(16), () =>
        mine<{ id: string }>("/api/workspaces", { draftId: draft.draftId, name, token: created.token, policy: created.policy, auditorId: reg.auditorId, fromLedger: created.fromLedger }),
      ),
    ));
    // Someone who went to another page, or switched person, stays where they are: the form tells them when they come back.
    // With no other company to be in, the new one has to open all the same. Ask now: they may have joined one meanwhile.
    const page = createPage;
    const path = location.pathname;
    const same = stillSignedIn(pk, session);
    if (same) await refresh();
    const ms = same && !page ? (await api<{ memberships: Membership[] }>("/api/me")).memberships : [];
    if (same && (page || (ms.length === 1 && ms[0]!.workspace_id === ws.id))) {
      await openWorkspace(ws.id);
      // The owner's wallet steps need the new company open (and, for a connected wallet, its keys
      // unlocked), which remounts this page; /setup picks the same list up and runs the rest.
      const steps = creations.get()[pk]!.steps.slice(0, COMPANY_STEPS);
      if (page && location.pathname === path) page.nav("/setup", { state: { setup: { wsId: ws.id, before: steps } satisfies CarriedSetup } });
      creations.set((all) => ({ ...all, [pk]: undefined }));
    } else patch((c) => ({ ...c, busy: false }));
  } catch (e) {
    console.error(e);
    patch((c) => ({ ...c, busy: false, error: humanError(e) }));
  }
}

/** One form per person: switching shows the other person's own. */
export function CreateWorkspace() {
  const { identity } = useSession();
  return identity && <CreateCompany key={identity.publicKey} identity={identity} />;
}

function CreateCompany({ identity }: { identity: Identity }) {
  const session = useSession();
  const nav = useNavigate();
  const creation = useSyncExternalStore(creations.watch, creations.get)[identity.publicKey];
  const { steps = [], busy = false, error = null } = creation ?? {};
  const finished = creation && !busy && !error;
  const [name, setName] = useState(finished ? "" : (creation?.name ?? ""));
  useEffect(() => {
    const here = { nav };
    createPage = here;
    return () => {
      if (createPage === here) createPage = null;
    };
  }, [nav]);
  const wallet = identity.kind === "wallet";
  const started = !finished && steps.some((s) => s.state !== "todo");
  return (
    <div className="max-w-xl">
      <PageHeader
        title="Create a company"
        lede={`Takes about a minute. Keep this tab open.${wallet ? " Your wallet asks for up to 5 approvals." : ""}`}
      />
      {finished && (
        <div className="mb-4">
          <Notice tone="ok">{creation.name} was created. Open it from the company menu, or create another company here.</Notice>
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim().length >= 2) void createCompany(identity, name, session);
        }}
        className={cardCls}
      >
        <Field label="Company name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Northwind Studio" autoComplete="organization" maxLength={60} disabled={busy} autoFocus />
        </Field>
        <div className="mt-4 flex justify-end gap-2 max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
          {/* Only with a company to go back to. A company being made isn't stopped by leaving, so no Cancel then. */}
          {session.workspace && !busy && <Link to="/" className={buttonCls("quiet")}>Cancel</Link>}
          <Button busy={busy} disabled={name.trim().length < 2}>{error ? retryLabel(CREATE_PHASES, steps) : "Create company"}</Button>
        </div>
      </form>
      {started && <SetupSteps phases={CREATE_PHASES} steps={steps} walletAsks={wallet} gone="If you closed it, choose Try again once this step stops. If it never stops, reload this page and start again. The company isn't saved yet, so there won't be two." />}
      {error && <SetupError error={error} steps={steps} />}
      {!busy && !started && (
        <p className="mt-6 text-sm text-ink-soft">
          Joining a company?{" "}
          <Link to="/join" onClick={() => saveIntent("employee")} className={linkCls}>Use your invite link</Link>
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
 * How someone reached the invite page. `accept`: they are signed in and pasted the link themselves, so
 * the page accepts without a second click. `demo`: they came from /demo, so it offers a demo account.
 */
type InviteState = { accept?: boolean; demo?: boolean };

/** Paste an invite link (or its code), check it exists, and go to the invite page. `quiet` where the page has a yellow button already. */
function InviteForm({ state, quiet = false }: { state?: InviteState; quiet?: boolean }) {
  const nav = useNavigate();
  const [text, setText] = useState("");
  const [tried, setTried] = useState(false);
  const parsed = parseInvite(text);
  const fieldError = tried && !parsed ? (text.trim() ? "That isn't an invite link. Paste the whole link you were sent." : "Paste your invite link.") : null;
  const go = useAction(async () => {
    if (!parsed) return;
    try {
      await api(`/api/invites/${parsed.code}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) throw new Error("No invite matches that link. Check it, or ask your company for a new one.");
      throw e;
    }
    nav(`/join/${parsed.code}${parsed.hash}`, { state });
  });
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        if (parsed) void go.run();
      }}
      className={cardCls}
    >
      <Field label="Invite link or code" error={fieldError}>
        <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste the link your company sent" autoComplete="off" spellCheck={false} disabled={go.busy} />
      </Field>
      <Button variant={quiet ? "quiet" : "primary"} className="mt-4 min-h-11 w-full" busy={go.busy}>Continue</Button>
      {go.error && <div className="mt-3"><Notice tone="error">{go.error}</Notice></div>}
    </form>
  );
}

/** Signed in, joining as an employee: paste the invite link, or open a company this person is already in. */
export function JoinWithCode() {
  const { identity, memberships, workspace, openWorkspace } = useSession();
  const nav = useNavigate();
  const open = useAction(async (id: string) => {
    await openWorkspace(id);
    nav("/");
  });
  if (!identity) return null;
  return (
    <div className="max-w-xl">
      <PageHeader title="Join your company" lede={`Signed in as ${isUnnamed(identity.name, identity.publicKey) ? shortAddr(identity.publicKey) : identity.name}.`} />
      <InviteForm state={{ accept: true }} />

      {memberships.length > 0 && (
        <section className="mt-8" aria-labelledby="your-companies-h">
          <h2 id="your-companies-h" className="text-sm font-medium text-ink-soft">Or open a company you're in</h2>
          <Card flush className="mt-2 overflow-hidden">
            <ul className="divide-y divide-rule">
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
          </Card>
          {open.error && <div className="mt-3"><Notice tone="error">{open.error}</Notice></div>}
        </section>
      )}

      <p className="mt-6 text-sm text-ink-soft">
        Running a company?{" "}
        <Link to="/new" onClick={() => saveIntent("company")} className={linkCls}>Create a company</Link>
      </p>
    </div>
  );
}

/** Setup is per person and company: switching either starts the page afresh. */
export function WalletSetup() {
  const { identity, workspace } = useSession();
  if (!identity || !workspace) return null;
  // Auditors hold no wallet, and someone leaving can only cash out.
  if (workspace.me.role === "auditor" || workspace.me.status !== "active") return <Navigate to="/" replace />;
  return <MemberSetup key={`${identity.publicKey}:${workspace.id}`} identity={identity} workspace={workspace} />;
}

/** Setup runs under way, by person and company. Leaving the page doesn't stop one, so coming back must not race it. */
const underWay = new Map<string, Promise<void>>();

/**
 * Any member's on-chain setup: account and tUSDC trustline (the company pays, except for the owner), allowlist (server agent), registration (proof made
 * in this browser). Right after Create a company it carries on the owner's run, with the company steps
 * shown as done. A demo account needs no approvals, so it starts by itself; a connected wallet starts
 * on a click, because the wallet opens next. It ends with an offer of test dollars.
 */
function MemberSetup({ identity, workspace }: { identity: Identity; workspace: WorkspaceInfo }) {
  const { wallet, refresh } = useSession();
  const nav = useNavigate();
  const { state } = useLocation();
  // Only for the company it was handed over for; fixed at first render.
  const [carried] = useState<CarriedSetup | null>(() => {
    const c = (state as { setup?: Partial<CarriedSetup> } | null)?.setup;
    return c?.before && c.wsId === workspace.id ? (c as CarriedSetup) : null;
  });
  const covered = feesCovered(workspace.me.role);
  const hold = covered ? STEP.open : STEP.hold;
  const phases = carried ? CREATE_PHASES : covered ? MEMBER_PHASES : OWNER_PHASES;
  const defs = carried ? OWNER_WALLET : stepsOf(phases); // the owner was funded a moment ago
  const offset = carried ? carried.before.length : 0;
  const { steps, step } = useSteps(defs, carried?.before);
  const at = (d: StepDef) => offset + defs.indexOf(d);
  // Finished steps, so Try again resumes at the failed one. Every step is also idempotent on chain.
  const done = useRef<{ funded?: boolean; held?: boolean; approved?: boolean; reg?: string | null }>({});
  const base = `/api/workspaces/${workspace.id}`;

  const setUp = async () => {
    if (!wallet) return;
    const d = done.current;
    // The server steps below act for whoever is signed in, so stop if that changed since the click.
    const session = getSessionToken();
    const mine = <T,>(path: string, body?: unknown) => {
      if (!stillSignedIn(identity.publicKey, session)) throw new Error(`Setup stopped because you switched person. Switch back to ${identity.name} and try again.`);
      return api<T>(`${base}${path}`, { method: "POST", body });
    };
    if (!covered && !carried && !d.funded) {
      await step(at(STEP.fund), () => friendbotFund(identity.publicKey, TESTNET));
      d.funded = true;
    }
    if (!d.held) {
      await step(at(hold), () => wallet.ensureTrustline(), (h) => h, (h) => (h ? "" : "already there"));
      d.held = true;
    }
    // The server's agent adds this address, and waits for the ledger, before the registration below needs it.
    if (!d.approved) {
      await step(at(STEP.approve), () => mine<{ tx: string | null }>("/members/me/allowlist"), (r) => r.tx, (r) => (r.tx ? "" : "already on it"));
      d.approved = true;
    }
    if (d.reg === undefined) d.reg = await step(at(STEP.register), () => wallet.register(), (h) => h, (h) => (h ? "" : "already registered"));
    await step(at(STEP.confirm), () => mine("/members/me/registered", { tx: d.reg }));
    await refresh();
  };
  const go = useAction(async () => {
    const key = `${identity.publicKey}:${workspace.id}`;
    const earlier = underWay.get(key);
    if (earlier) {
      await earlier.catch(() => {});
      const now = await api<WorkspaceInfo>(base);
      if (now.me.onchain_status === "registered") return refresh();
    }
    const run = setUp();
    underWay.set(key, run);
    try {
      await run;
    } finally {
      if (underWay.get(key) === run) underWay.delete(key);
    }
  });

  // A manager's or employee's wallet must be approved by the owner before it can go on the token
  // allowlist. The session refreshes by itself (lib/live.ts), so this page moves on once it is.
  const waiting = workspace.me.wallet_approved === false;
  const registered = workspace.me.onchain_status === "registered";
  const auto = !!carried || identity.kind === "demo";
  const started = useRef(false);
  useEffect(() => {
    if (!auto || started.current || !wallet || waiting || registered) return;
    started.current = true;
    void go.run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, wallet, waiting, registered]);
  // The route state has done its job (unlocking the wallet, handing the run over): drop it, so a later reload starts nothing.
  const spent = !!state && (!carried || registered);
  useEffect(() => {
    if (spent) nav("/setup", { replace: true, state: null });
  }, [spent, nav]);

  if (waiting) return <WaitingForApproval identity={identity} workspace={workspace} />;
  if (registered && !go.busy && !go.error) return <SetupDone identity={identity} workspace={workspace} fresh={steps.every((s) => s.state === "done")} />;
  const walletAsks = identity.kind === "wallet";
  const running = steps.some((s) => s.state !== "todo");
  const button = go.error || (!auto && !running);
  return (
    <div className="max-w-xl">
      <PageHeader
        title={carried ? `Setting up ${workspace.name}` : "Set up your wallet"}
        lede={`${carried ? "Last step: your private balance." : "Takes under a minute."} Keep this tab open.${walletAsks && !carried ? " Your wallet asks for up to 2 approvals." : ""}`}
      />
      {(button || (go.busy && !running)) && (
        <Button className="min-h-11 max-sm:w-full" onClick={() => void go.run()} busy={go.busy}>{go.error && !go.busy ? retryLabel(phases, steps) : "Set up wallet"}</Button>
      )}
      {running && <SetupSteps phases={phases} steps={steps} walletAsks={walletAsks} gone={carried ? "If it's gone, reload this page and the setup carries on." : "If it's gone, reload this page and choose Set up wallet again."} />}
      {go.error && <SetupError error={go.error} steps={steps} />}
    </div>
  );
}

/** An invited person whose wallet the owner hasn't approved yet. The address is what the owner checks. */
function WaitingForApproval({ identity, workspace }: { identity: Identity; workspace: WorkspaceInfo }) {
  const { switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  // Playing both sides in one browser: the owner is saved here too, so offer the way to their Team page.
  const owner = listIdentities().find((i) => i.publicKey === workspace.ownerAddress);
  const goOwner = useAction(async (pk: string) => {
    await switchIdentity(pk);
    if (activeKey() !== pk) return; // somebody else was chosen meanwhile
    await openWorkspace(workspace.id);
    nav("/people");
  });
  // Opens this person's approval on the owner's Team page. It only opens it: the owner still checks and approves there.
  const link = `${location.origin}/people?company=${encodeURIComponent(workspace.id)}&approve=${encodeURIComponent(workspace.me.user_id)}`;
  const [copied, setCopied] = useState(false);
  const copy = useAction(async () => {
    await navigator.clipboard.writeText(link).catch(() => {
      throw new Error("Your browser didn't allow copying. Ask the owner to open their Team page instead.");
    });
    setCopied(true);
  });
  useEffect(() => {
    if (!copied) return;
    const h = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(h);
  }, [copied]);
  return (
    <div className="max-w-xl">
      <PageHeader
        title="Your wallet is connected"
        lede={`The owner of ${workspace.name} has been notified and needs to approve it.`}
      />
      <Card>
        <p className="mb-1.5 text-[13px] font-medium text-ink-soft">Your wallet address</p>
        <Address value={identity.publicKey} />
        <p role="status" className="mt-4 flex items-center gap-2.5 text-sm text-ink-soft">
          <span className="size-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
          Waiting for the owner. This page moves on by itself.
        </p>
        <div className="mt-4 flex flex-wrap gap-2 max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
          {owner && <Button busy={goOwner.busy} onClick={() => void goOwner.run(owner.publicKey)}>Switch to {owner.name}</Button>}
          <Button variant="quiet" onClick={() => void copy.run()}>{copied ? "Copied" : "Copy approval link"}</Button>
        </div>
        <p className="mt-2 text-[13px] text-ink-soft">The link opens your approval on the owner's Team page.</p>
        {(goOwner.error || copy.error) && <div className="mt-3"><Notice tone="error">{goOwner.error ?? copy.error}</Notice></div>}
      </Card>
    </div>
  );
}

/** Test dollars offered once setup is done: enough for an owner's first payroll, and pocket money for a member. */
const OWNER_TEST_DOLLARS = 5000;
const MEMBER_TEST_DOLLARS = 500;

/** Setup is finished: offer test dollars in one click, with the app one click away either way. */
function SetupDone({ identity, workspace, fresh }: { identity: Identity; workspace: WorkspaceInfo; fresh: boolean }) {
  const [sent, setSent] = useState(false);
  const owner = workspace.me.role === "owner";
  const auditorKey = owner ? findAuditorKey(identity.publicKey, workspace) : null;
  const top = useRef<HTMLDivElement>(null);
  // The steps this replaces held the reader's place, so move focus to what replaced them.
  useEffect(() => {
    if (fresh) top.current?.focus();
  }, [fresh]);
  return (
    <div ref={top} tabIndex={-1} className="max-w-xl outline-none!">
      <PageHeader
        title={owner ? `${workspace.name} is ready` : "Your wallet is ready"}
        lede={owner ? undefined : `Pay from ${workspace.name} arrives in your private balance.`}
      />
      <GetTestDollars
        address={identity.publicKey}
        amount={owner ? OWNER_TEST_DOLLARS : MEMBER_TEST_DOLLARS}
        onSent={() => setSent(true)}
        after={owner ? <>Next, open Treasury and choose <span className="font-medium text-ink">Add funds</span> to move them into the private balance.</> : null}
      />
      {/* Above the way out, so nobody leaves without passing it. */}
      {auditorKey && (
        <Card as="section" className="mt-4 sm:mt-6" aria-labelledby="auditor-key-h">
          <h2 id="auditor-key-h" className="text-[15px] font-medium text-ink">Save your auditor key</h2>
          <p className="mt-1 mb-4 text-sm text-ink-soft">{KEY_WARNING}</p>
          <AuditorKeyCopies company={workspace.name} secret={auditorKey} />
        </Card>
      )}
      <div className="mt-5 flex flex-wrap items-center gap-3">
        {sent && owner && <Link to="/treasury" className={`${buttonCls("primary")} min-h-11 px-5`}>Open Treasury</Link>}
        <Link to="/" className={`${buttonCls(sent && !owner ? "primary" : "quiet")} min-h-11 px-5`}>{sent ? "Go to Overview" : "Skip to Overview"}</Link>
      </div>
    </div>
  );
}

interface InviteInfo { role: string; label: string | null; workspace_name: string; accepted_by: string | null }

/** Accept an invite link. An auditor link carries the decryption key in the URL fragment, which never reaches the server. */
export function Join() {
  const { code } = useParams();
  const { identity, user, memberships, loadError, switchIdentity, openWorkspace, refresh } = useSession();
  const nav = useNavigate();
  const { state } = useLocation();
  const [from] = useState<InviteState>(() => (state as InviteState | null) ?? {});
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [asNew, setAsNew] = useState(false);
  const [asSelf, setAsSelf] = useState(false);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  // Once a new person starts joining, keep showing their form: switching people empties memberships mid-submit.
  const [joining, setJoining] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  // The demo person made here. The invite may be theirs already when an answer got lost, so pressing again has to be them.
  const made = useRef<string | null>(null);
  // Someone already using demo accounts in this browser (the one-browser demo) joins with one first; everyone else with a wallet.
  // Fixed on arrival: creating the demo account must not flip the form while it submits.
  const [demoFirst] = useState(() => from.demo || identity?.kind === "demo" || listIdentities().some((i) => i.kind === "demo"));
  const [other, setOther] = useState(false);
  const load = useCallback(() => {
    setErr(null);
    api<InviteInfo>(`/api/invites/${code}`).then(setInvite, setErr);
  }, [code]);
  useEffect(load, [load]);
  /** `theirs`: the companies of the person accepting, which `memberships` isn't yet right after switching to them. */
  const acceptAs = async (pk: string, theirs: Membership[]) => {
    const r = await api<{ workspaceId: string; role: string }>(`/api/invites/${code}/accept`, { method: "POST" });
    const k = new URLSearchParams(location.hash.slice(1)).get("k");
    if (k && r.role === "auditor") saveAuditorSecret(pk, r.workspaceId, k);
    history.replaceState(null, "", location.pathname); // drop the key from the address bar
    await openWorkspace(r.workspaceId);
    await refresh();
    if (r.role === "auditor") nav("/audit");
    // Someone reopening an invite they used long ago: nothing left to set up.
    else if (theirs.some((m) => m.workspace_id === r.workspaceId && m.onchain_status === "registered")) nav("/");
    // The company id tells the app to ask a connected wallet for its unlock message straight away.
    else nav("/setup", { state: { setup: { wsId: r.workspaceId } } });
  };
  const joinNew = async (pk: string) => {
    setJoining(true);
    await acceptAs(pk, await switchIdentity(pk));
  };
  const accept = useAction(async () => {
    if (!identity) return;
    // Signed in before anyone gave them a name: take the invite's, which the server sets at sign-in (one more signature).
    if (identity.kind === "wallet" && invite?.label && isUnnamed(identity.name, identity.publicKey)) {
      saveToken(identity.publicKey, null);
      await walletSignIn(identity.publicKey, identity.walletId, invite.label);
      return joinNew(identity.publicKey);
    }
    // After a failed load the list is empty because nobody answered, so ask again before relying on it.
    await acceptAs(identity.publicKey, loadError ? await switchIdentity(identity.publicKey) : memberships);
  });
  // The invite names its company but not its id, so membership is matched by company name. Accepting as
  // someone already in the company changes nothing, so lead with the form for the invited person.
  const member = !!identity && !!invite && memberships.some((m) => m.name === invite.workspace_name);
  // They pasted this link themselves while signed in: that was the click.
  const pasted = !!from.accept && !!identity && !!invite && !invite.accepted_by && !member;
  const accepted = useRef(false);
  useEffect(() => {
    if (!pasted || accepted.current) return;
    accepted.current = true;
    void accept.run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pasted]);

  if (err) {
    // The server's word that this link is wrong or over; anything else is worth another try.
    const status = err instanceof ApiError ? err.status : 0;
    return (
      <AuthFrame>
        {status === 404 || status === 410 ? (
          <div role="alert">
            <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.025em]">This invite link doesn't work</h1>
            <p className="mt-1 text-ink-soft">{status === 404 ? "Check that you have the whole link, or ask your company for a new one." : humanError(err)}</p>
            <Link to={identity ? "/" : "/start?as=employee"} className={`${buttonCls("quiet")} mt-6 min-h-11`}>{identity ? "Go to Overview" : "Sign in"}</Link>
          </div>
        ) : (
          <LoadError what="this invite" error={humanError(err)} onRetry={load} />
        )}
      </AuthFrame>
    );
  }
  if (!invite)
    return (
      <AuthFrame>
        <div role="status" aria-label="Loading the invite">
          <Skeleton className="h-10 w-64" />
          <Skeleton className="mt-8 h-44 w-full rounded-[14px]" />
        </div>
      </AuthFrame>
    );
  const newPerson = asNew || joining || (member && !asSelf);
  const yours = !!invite.accepted_by && invite.accepted_by === user?.id;
  return (
    <AuthFrame>
      <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.025em]">Join {invite.workspace_name}</h1>
      <p className="mt-1 text-ink-soft">{invite.label ? `${invite.label}, invited as ${invite.role}.` : `Invited as ${invite.role}.`}</p>
      {invite.accepted_by && !joining ? (
        <div className="mt-6 space-y-4">
          <Notice>{yours ? "You've already joined with this invite." : "This invite has already been used."}</Notice>
          {yours ? (
            <Button className="min-h-11" busy={accept.busy} onClick={() => void accept.run()}>Open {invite.workspace_name}</Button>
          ) : (
            <Link to={identity ? "/" : "/start?as=employee"} className={`${buttonCls("quiet")} min-h-11`}>{identity ? "Go to Overview" : "Sign in"}</Link>
          )}
          {accept.error && <Notice tone="error">{accept.error}</Notice>}
        </div>
      ) : identity && !newPerson ? (
        <div className="mt-6 space-y-3">
          <p>
            Joining as <span className="font-medium">{isUnnamed(identity.name, identity.publicKey) ? shortAddr(identity.publicKey) : identity.name}</span>.
            {member ? ` Already in a company named ${invite.workspace_name}, so this only matters if it's a different one.` : ""}
          </p>
          <Button className="min-h-11 w-full" onClick={() => void accept.run()} busy={accept.busy}>Accept invite</Button>
          {accept.error && <Notice tone="error">{accept.error}</Notice>}
          <button type="button" className={textBtnCls} disabled={accept.busy} onClick={() => setAsNew(true)}>Join as someone else</button>
        </div>
      ) : (
        <div className="mt-6">
          {identity && member && !joining && <p className="mb-4 text-sm text-ink-soft">{identity.name} is already in. Join as the person you invited:</p>}
          {demoFirst !== other ? (
            <Card>
              <DemoAccountForm cta="Accept invite" defaultName={invite.label ?? ""} onCreate={async (n) => joinNew((made.current = demoPerson(made.current, n)))} />
            </Card>
          ) : (
            <>
              {!invite.label && (
                <div className="mb-4">
                  <Field label="Your name" error={nameError}>
                    <Input
                      value={name}
                      onChange={(e) => {
                        setName(e.target.value);
                        setNameError(null);
                      }}
                      placeholder="Ana Ruiz"
                      autoComplete="name"
                      maxLength={40}
                    />
                  </Field>
                </div>
              )}
              <p className="mb-3 text-sm text-ink-soft">Connect a Stellar wallet set to Testnet to accept.</p>
              <WalletPicker
                guard={() => {
                  if (invite.label || name.trim()) return true;
                  setNameError("Enter your name first. Your team sees it.");
                  return false;
                }}
                onConnected={async (address, walletId) => {
                  const known = listIdentities().find((i) => i.publicKey === address);
                  await walletSignIn(address, walletId, known?.name || invite.label || name);
                  await joinNew(address);
                }}
              />
            </>
          )}
          <div className="mt-3 flex flex-wrap gap-x-6">
            <button type="button" className={textBtnCls} onClick={() => setOther((o) => !o)}>
              {demoFirst !== other ? "Use a Stellar wallet instead" : "Use a demo account instead"}
            </button>
            {identity && !joining && (
              <button
                type="button"
                className={textBtnCls}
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
      {invite.role !== "auditor" && !invite.accepted_by && (
        <p className="mt-4 text-[13px] text-ink-soft">Next, the owner approves your wallet.</p>
      )}
    </AuthFrame>
  );
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
