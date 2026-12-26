import { Suspense, lazy, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { Bell, Check, ChevronsUpDown, Menu, Plus, X } from "lucide-react";
import { Mark, Wordmark } from "./components/brand";
import { DemoGuide } from "./components/demo-guide";
import { ErrorBoundary } from "./components/error-boundary";
import { GuidedContext } from "./components/guide-mode";
import { Icon } from "./components/icons";
import { ThemeToggle } from "./components/theme-toggle";
import { WelcomeTour, openTour } from "./components/welcome-tour";
import { Button, Notice, PageHeader, Skeleton, buttonCls, dialogOpened, fmtDateTime, humanError, LoadError, menuKeys, sentence, useAction, useDismiss, useToast } from "./components/ui";
import { api } from "./lib/api";
import { onLive, sameData } from "./lib/live";
import { activeKey, endSession, listIdentities, loadIntent, saveIntent, type Identity } from "./lib/identity";
import { deviceMemberships, useSession, type Membership, type Role } from "./lib/session";
import { oneStop, WANTED, wantedPath, type LoadErrorKind } from "./lib/session-rules";
import "./shell.css";
// Each page loads its own code on first visit, so the landing page and sign-in do not download the whole app.
const Admin = lazy(() => import("./pages/admin").then((m) => ({ default: m.Admin })));
const Docs = lazy(() => import("./pages/docs").then((m) => ({ default: m.Docs })));
const Audit = lazy(() => import("./pages/audit").then((m) => ({ default: m.Audit })));
const Expenses = lazy(() => import("./pages/expenses").then((m) => ({ default: m.Expenses })));
const Home = lazy(() => import("./pages/home").then((m) => ({ default: m.Home })));
const EmployeeHome = lazy(() => import("./pages/employee").then((m) => ({ default: m.EmployeeHome })));
const Landing = lazy(() => import("./pages/landing").then((m) => ({ default: m.Landing })));
const Treasury = lazy(() => import("./pages/money").then((m) => ({ default: m.Treasury })));
const Wallet = lazy(() => import("./pages/money").then((m) => ({ default: m.Wallet })));
const Invest = lazy(() => import("./pages/invest").then((m) => ({ default: m.Invest })));
const CreateWorkspace = lazy(() => import("./pages/onboarding").then((m) => ({ default: m.CreateWorkspace })));
const Join = lazy(() => import("./pages/onboarding").then((m) => ({ default: m.Join })));
const JoinWithCode = lazy(() => import("./pages/onboarding").then((m) => ({ default: m.JoinWithCode })));
const WalletSetup = lazy(() => import("./pages/onboarding").then((m) => ({ default: m.WalletSetup })));
const Welcome = lazy(() => import("./pages/onboarding").then((m) => ({ default: m.Welcome })));
const Company = lazy(() => import("./pages/company").then((m) => ({ default: m.Company })));
const ClaimRules = lazy(() => import("./pages/claim-rules").then((m) => ({ default: m.ClaimRules })));
const Payroll = lazy(() => import("./pages/payroll").then((m) => ({ default: m.Payroll })));
const Proof = lazy(() => import("./pages/proof").then((m) => ({ default: m.Proof })));
const VerifyPayment = lazy(() => import("./pages/verify-payment").then((m) => ({ default: m.VerifyPayment })));
const People = lazy(() => import("./pages/people").then((m) => ({ default: m.People })));
const Reports = lazy(() => import("./pages/reports").then((m) => ({ default: m.Reports })));

/** What shows while a page's code loads: the page's outline, not a spinner. */
function PageFallback() {
  return (
    <div role="status" aria-label="Loading page" className="space-y-6">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-40 w-full rounded-2xl" />
      <Skeleton className="h-64 w-full rounded-2xl" />
    </div>
  );
}

const NAV: { to: string; label: string; roles: Role[] }[] = [
  { to: "/", label: "Overview", roles: ["owner", "manager", "employee", "auditor"] },
  { to: "/treasury", label: "Treasury", roles: ["owner"] },
  { to: "/wallet", label: "My wallet", roles: ["manager", "employee"] },
  { to: "/payroll", label: "Payroll", roles: ["owner", "manager"] },
  { to: "/expenses", label: "Expenses", roles: ["owner", "manager", "employee", "auditor"] },
  { to: "/invest", label: "Invest", roles: ["manager", "employee"] },
  { to: "/people", label: "Team", roles: ["owner", "manager", "employee", "auditor"] },
  { to: "/reports", label: "Reports", roles: ["owner", "manager", "auditor"] },
  { to: "/audit", label: "Audit", roles: ["owner", "manager", "auditor"] },
  { to: "/company", label: "Settings", roles: ["owner", "manager"] },
  { to: "/admin", label: "Testing tools", roles: ["owner"] },
  { to: "/docs", label: "How it works", roles: ["owner", "manager", "employee", "auditor"] },
];

export function App() {
  const { ready, identity, workspace, switching, confirming, loadError, closedCompany } = useSession();
  const { pathname } = useLocation();
  const toast = useToast();
  // How often the server answered and loading the person still failed; each time the next try waits longer.
  const retries = useRef(0);
  useEffect(() => {
    if (ready && !switching && !loadError) retries.current = 0;
  }, [ready, switching, loadError]);
  // Signed in at any time since the page loaded: an app page left behind by signing out is not a link to come back to.
  const wasIn = useRef(false);
  if (identity) wasIn.current = true;
  // Their account in the open company was closed and another company took its place: say so, once.
  const told = useRef<string | null>(null);
  useEffect(() => {
    if (closedCompany !== null && workspace && told.current !== closedCompany) toast({ tone: "info", text: `${closedLine(closedCompany)} You're in ${workspace.name} now.` });
    told.current = workspace ? closedCompany : null;
  }, [closedCompany, workspace, toast]);
  // About and the two proof pages need nobody signed in, so they don't wait for a wallet to answer.
  if (!ready && pathname !== "/about" && pathname !== "/proof" && pathname !== "/verify-payment")
    return (
      <div className="flex min-h-screen items-center justify-center gap-3 text-ink-soft">
        <span className="size-3 animate-spin rounded-full border-2 border-ink-soft border-t-transparent" aria-hidden />
        {confirming ? CONFIRM_IN_WALLET : "Loading…"}
      </div>
    );
  return (
    <Suspense fallback={<div className="mx-auto max-w-5xl px-6 py-10"><PageFallback /></div>}>
    <Routes>
      <Route path="/join/:code" element={<Join />} />
      <Route path="/about" element={<Landing />} />
      <Route path="/proof" element={<Proof />} />
      <Route path="/verify-payment" element={<VerifyPayment />} />
      {!identity ? (
        <>
          <Route path="/" element={<Landing />} />
          <Route path="/start" element={<Welcome />} />
          <Route path="/demo" element={<Welcome mode="demo" />} />
          <Route path="/docs" element={<Docs />} />
          <Route path="/admin" element={<Navigate to="/demo" replace />} />
          <Route path="/join" element={<Navigate to="/start?as=employee" replace />} />
          {/* A link into the app opens sign-in; an address that was never a page says so. */}
          {APP_PATHS.map((p) => <Route key={p} path={p} element={wasIn.current ? <Navigate to="/" replace /> : <SignInFirst />} />)}
          <Route path="*" element={<div className="mx-auto max-w-5xl px-6 py-10"><NotFound /></div>} />
        </>
      ) : loadError ? (
        <>
          <Route path="/docs" element={<Docs />} />
          <Route path="*" element={<SignInFailed retries={retries} />} />
        </>
      ) : (
        <>
          <Route path="/start" element={<Navigate to="/" replace />} />
          <Route path="/demo" element={<Navigate to="/" replace />} />
          <Route path="*" element={<Shell>{workspace ? <WorkspaceRoutes /> : switching ? <Opening /> : <NoWorkspace />}</Shell>} />
        </>
      )}
    </Routes>
    </Suspense>
  );
}

const SIGN_IN_FAILED: Record<LoadErrorKind, string> = {
  unreachable: "Can't reach the Ledgerline server",
  wallet: "Your wallet didn't sign you in",
  refused: "Couldn't sign in",
};

const CONFIRM_IN_WALLET = "Confirm the sign-in in your wallet.";

/** Someone is being opened. Not known yet whether they have a company, so nothing asks them to create one. */
function Opening() {
  const { confirming } = useSession();
  return (
    <>
      {confirming && <p role="status" className="mb-6 text-ink-soft">{CONFIRM_IN_WALLET}</p>}
      <PageFallback />
    </>
  );
}

/** The person chosen here couldn't be loaded. Shown in place of the app's pages; the public ones stay open. */
function SignInFailed({ retries }: { retries: React.RefObject<number> }) {
  const { identity, loadError, switchIdentity } = useSession();
  const pk = identity?.publicKey;
  const recovers = !!loadError?.recovers;
  // The server was away: ask it, which needs no sign-in, until it answers, then load the person again.
  useEffect(() => {
    if (!pk || !recovers) return;
    let stopped = false;
    let timer: number | undefined;
    const later = () => {
      timer = window.setTimeout(ask, Math.min(3000 * 2 ** retries.current, 30_000));
    };
    const ask = async () => {
      const back = !document.hidden && (await api<{ ok?: boolean } | null>("/api/health").then((h) => h?.ok === true, () => false));
      if (stopped) return;
      if (!back) return later();
      retries.current++;
      void switchIdentity(pk, true).catch(() => {});
    };
    later();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [pk, recovers, switchIdentity, retries]);
  const nav = useNavigate();
  const { pathname, search } = useLocation();
  if (!identity || !loadError) return null;
  const another = async () => {
    // Whoever signs in next still gets the page this link was for.
    if (wantedPath(pathname, APP_PATHS)) sessionStorage.setItem(WANTED, pathname + search);
    await switchIdentity(null);
    nav("/start");
  };
  return (
    <div className="mx-auto max-w-xl px-6 py-16">
      <div className="mb-10"><Wordmark /></div>
      <h1>{SIGN_IN_FAILED[loadError.kind]}</h1>
      <p className="mt-2 text-ink-soft">
        {oneStop(sentence(humanError(loadError.message)))}
        {loadError.kind === "wallet" ? " To sign in, try again and approve the message in your wallet. It doesn't move any money." : ""}
      </p>
      {recovers && <p className="mt-2 text-ink-soft">This page opens by itself as soon as the server answers.</p>}
      <div className="mt-6 flex flex-wrap gap-2">
        {/* If it fails again, this page is shown again with the new reason. */}
        <Button onClick={() => void switchIdentity(identity.publicKey).catch(() => {})}>Try again</Button>
        <Button variant="quiet" onClick={() => void another()}>Use another account</Button>
      </div>
    </div>
  );
}

/** A link into the app opened while signed out: keep it for after the sign-in (Shell opens it). */
function SignInFirst() {
  const { pathname, search } = useLocation();
  useEffect(() => sessionStorage.setItem(WANTED, pathname + search), [pathname, search]);
  return <Navigate to="/start" replace />;
}

const closedLine = (company: string) => (company ? `Your account at ${company} was closed.` : "You're no longer in the company you had open here.");

/** An auditor the owner hasn't confirmed yet. The page goes on by itself once they have (lib/live.ts). */
function WaitingAuditor() {
  const { workspace } = useSession();
  return (
    <div className="max-w-xl">
      <PageHeader title="You've joined" lede={`The owner of ${workspace?.name} has been told and needs to confirm you before you can see anything.`} />
      <p role="status" className="flex items-center gap-2.5 text-sm text-ink-soft">
        <span className="size-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
        Waiting for the owner. This page moves on by itself.
      </p>
    </div>
  );
}

function WorkspaceRoutes() {
  const { workspace } = useSession();
  const { pathname } = useLocation();
  if (workspace?.me.role === "auditor" && workspace.me.awaiting_owner && !["/docs", "/new", "/join"].includes(pathname)) return <WaitingAuditor />;
  return (
    <Routes>
      {/* Employees get their own Overview: pay, pending claims, transfers. Everyone else keeps the company Overview. */}
      <Route path="/" element={workspace?.me.role === "employee" ? <EmployeeHome /> : <Home />} />
      <Route path="/join" element={<JoinWithCode />} />
      <Route path="/setup" element={<WalletSetup />} />
      <Route path="/treasury" element={<RoleRoute path="/treasury"><Treasury /></RoleRoute>} />
      <Route path="/payroll" element={<RoleRoute path="/payroll"><Payroll /></RoleRoute>} />
      <Route path="/expenses" element={<RoleRoute path="/expenses"><Expenses /></RoleRoute>} />
      <Route path="/company" element={<RoleRoute path="/company"><Company /></RoleRoute>} />
      <Route path="/claim-rules" element={<ClaimRules />} />
      <Route path="/people" element={<RoleRoute path="/people"><People /></RoleRoute>} />
      <Route path="/wallet" element={<RoleRoute path="/wallet"><Wallet /></RoleRoute>} />
      <Route path="/invest" element={<RoleRoute path="/invest"><Invest /></RoleRoute>} />
      <Route path="/reports" element={<RoleRoute path="/reports"><Reports /></RoleRoute>} />
      <Route path="/audit" element={<RoleRoute path="/audit"><Audit /></RoleRoute>} />
      <Route path="/admin" element={<RoleRoute path="/admin"><Admin /></RoleRoute>} />
      <Route path="/docs" element={<Docs inApp />} />
      <Route path="/new" element={<CreateWorkspace />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

const APP_PATHS = ["/setup", "/treasury", "/payroll", "/expenses", "/claim-rules", "/company", "/people", "/wallet", "/invest", "/reports", "/audit", "/new"];

function NotFound() {
  const { workspace } = useSession();
  return (
    <div>
      <PageHeader title="Page not found" lede="There's nothing at this address. The link may be old or mistyped." />
      <Link to="/" className={buttonCls("primary")}>{workspace ? "Go to Overview" : "Go to the start page"}</Link>
    </div>
  );
}

const ROLE_WORDS: Record<Role, string> = { owner: "the owner", manager: "managers", employee: "employees", auditor: "auditors" };
const ROLE_ONE: Record<Role, string> = { owner: "the owner", manager: "a manager", employee: "an employee", auditor: "an auditor" };

/**
 * Pages open only for the roles the sidebar shows them to. Typing the address is no way around
 * that: an employee on /treasury would otherwise see the owner's controls and could sign
 * allowances from their own wallet.
 */
function RoleRoute({ path, children }: { path: string; children: React.ReactNode }) {
  const { workspace } = useSession();
  const item = NAV.find((n) => n.to === path);
  if (!item || !workspace || visibleNav(workspace).some((n) => n.to === path)) return <>{children}</>;
  // The owner's own money is the treasury: links to My wallet (e.g. from a reimbursement notice) go there.
  if (path === "/wallet" && workspace.me.role === "owner") return <Navigate to="/treasury" replace />;
  if (workspace.me.status === "offboarding") {
    const has = workspace.me.onchain_status === "registered";
    return (
      <div>
        <PageHeader
          title={`Your account at ${workspace.name} is being closed`}
          lede={`${item.label} is no longer open to you.${has ? " Your balance is still yours: withdraw it from My wallet." : ""}`}
        />
        {has ? <Link to="/wallet" className={buttonCls("primary")}>Go to My wallet</Link> : <Link to="/" className={buttonCls("primary")}>Go to Overview</Link>}
      </div>
    );
  }
  const who = item.roles.map((r) => ROLE_WORDS[r]);
  const list = who.length > 1 ? `${who.slice(0, -1).join(", ")} and ${who[who.length - 1]}` : who[0];
  return (
    <div>
      <PageHeader title={`${item.label} isn't part of your view`} lede={`${item.label} is for ${list}. You're in ${workspace.name} as ${ROLE_ONE[workspace.me.role]}.`} />
      <Link to="/" className={buttonCls("primary")}>Go to Overview</Link>
    </div>
  );
}

/** Signed in but in no company yet: someone who came in as an employee joins with an invite; anyone else creates a company. */
function NoWorkspace() {
  const { closedCompany } = useSession();
  return (
    <>
      {closedCompany !== null && (
        <div className="mb-6">
          <Notice>{closedLine(closedCompany)} To carry on, join a company with an invite link or create your own.</Notice>
        </div>
      )}
      <Routes>
        <Route path="/join" element={<JoinWithCode />} />
        <Route path="/new" element={<CreateWorkspace />} />
        <Route path="/docs" element={<Docs inApp />} />
        <Route path="*" element={loadIntent() === "employee" ? <JoinWithCode /> : <CreateWorkspace />} />
      </Routes>
    </>
  );
}

type NavItem = (typeof NAV)[number];
/** The menu: everyday pages, then a rule, then the rest. Testing tools are linked from Settings, not listed here. */
const GROUPS: string[][] = [
  ["/", "/treasury", "/wallet", "/payroll", "/expenses", "/invest", "/people", "/reports", "/audit"],
  ["/company", "/docs"],
];
const EXTRA_TITLES: Record<string, string> = { "/claim-rules": "How claims are checked", "/setup": "Wallet setup", "/new": "New company", "/join": "Join a company" };

/** True while the media query matches; read synchronously so the first render is right. */
function useMedia(query: string) {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatch(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return match;
}

/**
 * After a page change the panel starts at the top and focus moves to the new page's title, so the
 * keyboard and a screen reader start where the page does. The page's code may still be loading, so
 * this waits for the title. A page or sheet that took the focus itself keeps it, and so does the guide.
 */
function useTitleFocus() {
  const { pathname, hash } = useLocation();
  const how = useNavigationType();
  const last = useRef(pathname);
  const moved = useRef(false);
  // Before the page's own effects, so one that scrolls to a row still ends up there.
  useLayoutEffect(() => {
    moved.current = last.current !== pathname;
    last.current = pathname;
    if (!moved.current || hash) return;
    document.getElementById("panel")?.scrollTo(0, 0);
    if (how !== "POP") window.scrollTo(0, 0); // going back, the browser restores the window itself
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);
  useEffect(() => {
    const main = document.getElementById("main");
    if (!moved.current || hash || !main) return;
    moved.current = false;
    const go = () => {
      const h1 = main.querySelector("h1");
      if (!h1) return false;
      const at = document.activeElement;
      if (at && at !== document.body && (main.contains(at) || at.closest('dialog, [role="dialog"], input, textarea, select'))) return true;
      h1.setAttribute("tabindex", "-1");
      h1.focus({ preventScroll: true });
      return true;
    };
    if (go()) return;
    const wait = new MutationObserver(() => go() && wait.disconnect());
    wait.observe(main, { childList: true, subtree: true });
    return () => wait.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);
}

/** The session ran out while the app was open and can't be renewed without the person (a wallet has to sign), so this waits for them. */
function SessionEnded() {
  const { signInAgain } = useSession();
  const again = useAction(signInAgain);
  return (
    <div className="sticky top-16 z-10 mb-6">
      <Notice>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>
            <span className="font-medium text-ink">Your session ended.</span> What you see here is from before and may be out of date.
          </span>
          <Button size="sm" busy={again.busy} onClick={() => void again.run()}>Sign in</Button>
        </div>
        {again.error ? <p role="alert" className="mt-2 text-alert">{oneStop(sentence(again.error))}</p> : null}
      </Notice>
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const { identity, workspace, switching, opening, ended, switchIdentity } = useSession();
  const nav = useNavigate();
  const { pathname } = useLocation();
  const [guided, setGuided] = useState(() => localStorage.getItem("ledgerline.guided") === "1");
  const wide = useMedia("(min-width: 1024px)");
  const tablet = useMedia("(min-width: 768px)");
  const [navOpen, setNavOpen] = useState(false);
  useTitleFocus();
  // Every sign-in ends on one of these three addresses. If a link was waiting for it, open that instead, once.
  // It waits until the company is open, and it is dropped when they went somewhere else or have no company.
  useEffect(() => {
    if (switching || opening) return;
    const wanted = wantedPath(sessionStorage.getItem(WANTED), APP_PATHS);
    sessionStorage.removeItem(WANTED);
    if (wanted && workspace && ["/", "/join", "/new"].includes(pathname)) nav(wanted, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [switching, opening, workspace?.id, pathname]);
  const accountProps = {
    onSwitch: async (pk: string) => {
      await switchIdentity(pk).catch(() => {}); // SignInFailed says why
      nav("/");
    },
    onAdd: async () => {
      const demo = identity?.kind === "demo";
      await switchIdentity(null);
      nav(demo ? "/demo" : "/start");
    },
  };
  const closeNav = () => {
    setNavOpen(false);
    // Focus goes back to the button that opened the menu, unless the page it opened already has it.
    requestAnimationFrame(() => {
      if (!document.activeElement || document.activeElement === document.body) document.querySelector<HTMLButtonElement>("[data-menu-button]")?.focus();
    });
  };
  return (
    <GuidedContext.Provider value={guided}>
    <div className="shell min-h-screen bg-paper">
      <a href="#main" className="sr-only rounded-full bg-intaglio px-4 py-2 text-sm font-medium text-on-intaglio focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[80]">
        Skip to content
      </a>
      {tablet && (
        <aside className="fixed inset-y-0 left-0 z-30 flex w-16 flex-col bg-rail lg:w-[248px]">
          <div className="px-3 pt-3 pb-2 lg:px-3">
            <WorkspaceSwitcher compact={!wide} />
          </div>
          <div className="min-h-0 flex-1 lg:overflow-y-auto">
            <SideNav compact={!wide} />
          </div>
          {wide ? (
            // The rule is the edge the menu scrolls under when the window is short.
            <div className="mx-3 border-t border-rule pt-2.5 pb-3">
              <div aria-hidden className="mb-1.5 px-2.5 text-xs font-medium text-ink-faint">Acting as</div>
              <AccountMenu {...accountProps} placement="up" />
            </div>
          ) : (
            <div className="mx-3 flex justify-center border-t border-rule pt-3 pb-3">
              <AccountMenu {...accountProps} placement="side" compact />
            </div>
          )}
        </aside>
      )}
      {!tablet && navOpen && (
        <NavSheet onClose={closeNav}>
          <div className="px-3">
            <WorkspaceSwitcher compact={false} onPick={closeNav} />
          </div>
          <div className="mt-3">
            <SideNav compact={false} onNavigate={closeNav} />
          </div>
        </NavSheet>
      )}
      {/* flow-root and the panel's relative keep its margin and its hidden labels inside, so the window never scrolls beside the panel. */}
      <div className="md:pl-16 lg:flow-root lg:h-screen lg:pl-[248px]">
        <div className="flex min-h-screen flex-col bg-sheet md:border-l md:border-rule lg:relative lg:m-2 lg:ml-0 lg:h-[calc(100vh-1rem)] lg:min-h-0 lg:overflow-y-auto lg:rounded-2xl lg:border lg:border-rule" id="panel">
          <TopBar
            onMenu={() => setNavOpen(true)}
            menuOpen={navOpen}
            account={tablet ? null : <AccountMenu {...accountProps} placement="down" compact />}
          />
          <main id="main" tabIndex={-1} className={`page-in outline-none [&_h1]:outline-none! mx-auto w-full max-w-[1440px] flex-1 px-4 pt-5 md:px-6 md:pt-6 lg:px-8 lg:pt-7 min-[1600px]:px-10 ${guided ? "pb-28" : "pb-10"}`}>
            {ended && <SessionEnded />}
            {workspace?.me.status === "offboarding" && (
              <div className="mb-6">
                <Notice>
                  You were offboarded from {workspace.name}.{" "}
                  {workspace.me.onchain_status === "registered" ? "Withdraw your balance from My wallet before the owner closes your account." : "Your access has ended."}
                </Notice>
              </div>
            )}
            {workspace?.ownershipAlert && (
              <div className="mb-6">
                <Notice tone="error">{workspace.ownershipAlert} If this wasn't you, stop payroll and move the money now.</Notice>
              </div>
            )}
            {/* Mounted for every page and during the guided demo: the account menu and How it works open it anywhere. */}
            <WelcomeTour />
            {/* Keyed by company, so an error from the last one doesn't stay. */}
            <WalletGate key={workspace?.id}>
              {/* Inside the shell, so the menu still works; keyed by page, so leaving the broken one clears it. */}
              <ErrorBoundary key={`${workspace?.id}${pathname}`}>
                <Suspense fallback={<PageFallback />}>{children}</Suspense>
              </ErrorBoundary>
            </WalletGate>
          </main>
        </div>
      </div>
      {guided && (
        <DemoGuide
          onClose={() => {
            localStorage.removeItem("ledgerline.guided");
            setGuided(false);
          }}
        />
      )}
    </div>
    </GuidedContext.Provider>
  );
}

function visibleNav(workspace: ReturnType<typeof useSession>["workspace"]): NavItem[] {
  const role = workspace?.me.role;
  if (!role) return [];
  return NAV.filter((n) => (workspace?.me.status === "offboarding" ? ["/", "/wallet", "/invest"].includes(n.to) : n.roles.includes(role)));
}

/** The grouped page navigation: full labels in the sidebar and sheet, icons with tooltips in the rail. */
function SideNav({ compact, onNavigate }: { compact: boolean; onNavigate?: () => void }) {
  const { workspace } = useSession();
  const items = visibleNav(workspace);
  if (items.length === 0) return null;
  return (
    <nav aria-label="Pages" className={compact ? "px-3 pt-2" : "px-3 pt-1 pb-3"}>
      {GROUPS.map((paths, i) => {
        const group = items.filter((n) => paths.includes(n.to));
        if (group.length === 0) return null;
        return (
          <div key={i} className={i > 0 ? "mt-3 border-t border-rule pt-3" : ""}>
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {group.map((n) => (
                <li key={n.to} className="group/nav relative">
                  <NavLink
                    to={n.to}
                    end={n.to === "/"}
                    onClick={onNavigate}
                    className={({ isActive }) =>
                      `nav-link shell-press relative flex items-center rounded-[10px] text-sm ${
                        compact ? "size-10 justify-center" : "min-h-[38px] gap-2.5 px-2.5"
                      } ${isActive ? "font-medium text-ink" : "text-ink-soft hover:text-ink"}`
                    }
                  >
                    <Icon name={n.to} className="nav-icon size-4 shrink-0" />
                    <span className={compact ? "sr-only" : ""}>{n.label}</span>
                  </NavLink>
                  {compact ? (
                    <span
                      aria-hidden
                      className="shell-tip pointer-events-none absolute top-1/2 left-full z-40 ml-3 -translate-y-1/2 rounded-lg border border-edge bg-lift-2 px-2 py-1 text-xs font-medium whitespace-nowrap text-ink opacity-0 transition-opacity duration-[120ms] group-hover/nav:opacity-100 group-has-[:focus-visible]/nav:opacity-100"
                    >
                      {n.label}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

/** Phones: the navigation as a left sheet, opened from the top bar. Mounted only while open. */
function NavSheet({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { pathname } = useLocation();
  const first = useRef(pathname);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (!d.open) d.showModal();
    return dialogOpened(d); // so toasts show above it
  }, []);
  useEffect(() => {
    if (pathname !== first.current) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);
  return (
    <dialog
      ref={ref}
      aria-label="Menu"
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => e.target === ref.current && onClose()}
      className="sheet sheet-left m-0 h-dvh max-h-none w-[min(19rem,calc(100%-3rem))] bg-transparent p-0 text-ink"
    >
      <div className="flex h-full flex-col overflow-y-auto border-r border-rule bg-rail">
        <div className="flex h-14 items-center justify-between px-4">
          <Wordmark />
          <button type="button" onClick={onClose} aria-label="Close menu" className="shell-press shell-icon-key grid place-items-center text-ink-soft hover:text-ink">
            <X className="size-4" aria-hidden />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

/** The company switcher: a button with the company's initials and name, opening a menu of companies plus "New company". */
function WorkspaceSwitcher({ compact, onPick }: { compact: boolean; onPick?: () => void }) {
  const { workspace, memberships, switching, opening, openWorkspace } = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useDismiss(open, () => setOpen(false), root, btn);
  useEffect(() => {
    if (!open) return;
    // Start on the open company, as a select would.
    requestAnimationFrame(() => {
      const items = menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]');
      const current = menu.current?.querySelector<HTMLElement>('[aria-checked="true"]');
      (current ?? items?.[0])?.focus();
    });
  }, [open]);
  if (memberships.length === 0 || (switching && !workspace)) return compact ? <div className="grid h-10 place-items-center"><Mark size={28} /></div> : <div className="flex h-10 items-center px-1"><Wordmark /></div>;
  const name = workspace?.name ?? "Choose a company";
  const role = workspace?.me.role;
  const pick = async (id: string, company: string) => {
    setOpen(false);
    btn.current?.focus();
    // Choosing the company on screen again keeps it, and them on this page, when another one is still loading.
    const stay = id === workspace?.id;
    if (stay && !opening) return;
    onPick?.();
    try {
      if ((await openWorkspace(id)) && !stay) nav("/");
    } catch (e) {
      toast({ tone: "error", text: `Couldn't open ${company}. ${humanError(e)}` });
    }
  };
  return (
    <div ref={root} className="relative">
      <button
        ref={btn}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={`shell-row group/ws flex items-center rounded-xl text-left ${compact ? "size-10 justify-center" : "min-h-12 w-full gap-2.5 px-2 py-1.5"}`}
      >
        <KeyInitials name={workspace?.name ?? "?"} size={compact ? 28 : 30} shape="tile" />
        <span className="sr-only">{name}, switch company</span>
        {!compact && (
          <>
            <span className="min-w-0 flex-1" aria-hidden>
              <span className="block truncate text-sm leading-tight font-medium text-ink">{name}</span>
              {role ? <span className="mt-0.5 block truncate text-xs leading-tight text-ink-faint group-hover/ws:text-ink-soft group-aria-expanded/ws:text-ink-soft">{sentence(role)}</span> : null}
            </span>
            <ChevronsUpDown className="size-4 shrink-0 text-ink-faint" aria-hidden />
          </>
        )}
      </button>
      {open && (
        <div
          ref={menu}
          id={menuId}
          role="menu"
          aria-label="Companies"
          onKeyDown={(e) => {
            menuKeys(e);
            if (e.key === "Tab") setOpen(false);
          }}
          className="pop shell-menu absolute top-full left-0 z-50 mt-2 w-[17rem] rounded-xl border border-edge bg-lift-2 p-1.5 max-h-[min(34rem,calc(100dvh-6rem))] overflow-y-auto"
        >
          <div className="px-2.5 pt-1 pb-1.5 text-xs font-medium text-ink-soft">Companies</div>
          {memberships.map((m) => {
            const on = m.workspace_id === workspace?.id;
            return (
              <button
                key={m.workspace_id}
                type="button"
                role="menuitemradio"
                aria-checked={on}
                tabIndex={-1}
                onClick={() => void pick(m.workspace_id, m.name)}
                className={menuItemCls}
              >
                <KeyInitials name={m.name} size={24} shape="tile" />
                <span className="line-clamp-2 min-w-0 flex-1 leading-tight break-words">{m.name}</span>
                <span className="shrink-0 rounded-full bg-veil px-2 py-px text-[11px] font-medium text-ink-soft">{sentence(m.role)}</span>
                <Check className={`size-3.5 shrink-0 ${on ? "text-ink" : "invisible"}`} aria-hidden />
              </button>
            );
          })}
          <div className="mx-1 my-1.5 border-t border-rule" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            onClick={() => {
              setOpen(false);
              onPick?.();
              nav("/new"); // the open company stays open until the new one is there
            }}
            className={`${menuItemCls} text-ink-soft hover:text-ink focus-visible:text-ink`}
          >
            <span className="grid size-6 place-items-center rounded-lg border border-dashed border-edge" aria-hidden>
              <Plus className="size-3.5" />
            </span>
            New company…
          </button>
        </div>
      )}
    </div>
  );
}

interface Notification { id: string; kind: string; message: string; link: string | null; read_at: string | null; created_at: string }

/** The top bar: where you are, the network, updates, the theme switch, and (on phones, where the sidebar is a sheet) the person menu. */
function TopBar({ onMenu, menuOpen, account }: { onMenu: () => void; menuOpen: boolean; account: React.ReactNode }) {
  const { workspace, switching } = useSession();
  const { pathname } = useLocation();
  const page = !workspace
    ? switching
      ? ""
      : pathname === "/docs"
      ? "How it works"
      : pathname === "/join" || (pathname !== "/new" && loadIntent() === "employee")
      ? "Join a company"
      : "New company"
    : (NAV.find((n) => (n.to === "/" ? pathname === "/" : pathname.startsWith(n.to)))?.label ?? EXTRA_TITLES[pathname] ?? "");
  return (
    <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 border-b border-rule bg-sheet/90 px-3 shell-topbar backdrop-blur-md md:px-6 lg:rounded-t-2xl lg:px-8 min-[1600px]:px-10">
      <button
        type="button"
        onClick={onMenu}
        aria-label="Open menu"
        data-menu-button
        aria-expanded={menuOpen}
        className="shell-press shell-icon-key grid place-items-center text-ink-soft hover:text-ink max-md:size-11! md:hidden"
      >
        <Menu className="size-5" aria-hidden />
      </button>
      <div className="md:hidden"><Mark size={24} /></div>
      {/* Beside the icon rail only: the full sidebar already names the company and marks the page. */}
      <nav aria-label="Breadcrumb" className="hidden min-w-0 items-center gap-2 text-sm font-medium md:flex lg:hidden">
        {workspace ? <span className="truncate text-ink-faint">{workspace.name}</span> : null}
        {workspace && page ? <span className="text-ink-faint/60" aria-hidden>/</span> : null}
        {page ? <span className="truncate text-ink" aria-current="page">{page}</span> : null}
      </nav>
      <div className="ml-auto flex items-center gap-1 sm:gap-2">
        <NetworkBadge />
        {workspace ? <Updates key={workspace.id} workspaceId={workspace.id} /> : null}
        <ThemeToggle className="shell-press shell-icon-key max-md:size-11!" />
        {account}
      </div>
    </header>
  );
}

/** The Testnet pill: a button that says what testnet means, and for demo accounts where their keys live. */
function NetworkBadge() {
  const { identity } = useSession();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  useDismiss(open, () => setOpen(false), root, btn);
  return (
    <div ref={root} className="relative">
      <button
        ref={btn}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label="Testnet: what this means"
        // The pill stays small; its touch area is a full 44px.
        className={`shell-pill relative inline-flex h-7 before:absolute before:inset-x-0 before:-inset-y-2 before:content-[''] md:before:hidden items-center gap-1.5 rounded-full px-2.5 text-xs font-medium hover:text-ink ${open ? "text-ink" : "text-ink-soft"}`}
      >
        <span className="shell-pill-dot size-1.5 rounded-full" aria-hidden />
        Testnet
      </button>
      {open && (
        <section
          id={panelId}
          aria-label="About testnet"
          className="pop shell-menu fixed top-14 right-2 left-2 z-50 rounded-xl border border-edge bg-lift-2 p-4 text-sm sm:absolute sm:top-full sm:right-0 sm:left-auto sm:mt-2 sm:w-[20rem]"
        >
          <p className="text-ink">
            <span className="font-medium">Practice network.</span> <span className="text-ink-soft">tUSDC are test dollars with no value. Nothing here costs money.</span>
          </p>
          {identity?.kind === "demo" ? (
            <p className="mt-2 text-ink-soft">Your demo accounts are saved in this browser only. Clearing its data removes them.</p>
          ) : null}
        </section>
      )}
    </div>
  );
}

/** The notifications bell. Updates are marked read when the list is opened. */
function Updates({ workspaceId }: { workspaceId: string }) {
  const [notes, setNotes] = useState<Notification[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(false);
  const [fetchTick, setFetchTick] = useState(0);
  // What was new when the list was opened stays marked until it closes, though it is read from then on.
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const shown = useRef(new Set<string>());
  const root = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  useDismiss(open, () => setOpen(false), root, btn);
  useEffect(() => {
    let live = true;
    api<Notification[]>(`/api/workspaces/${workspaceId}/notifications`).then(
      (n) => {
        if (!live) return;
        setNotes(n);
        setFailed(null);
      },
      (e: unknown) => live && setFailed(humanError(e)),
    );
    return () => {
      live = false;
    };
  }, [workspaceId, fetchTick]);
  // New updates light the bell by themselves; `seen` only hides the ones already read here.
  useEffect(
    () =>
      onLive(() =>
        void api<Notification[]>(`/api/workspaces/${workspaceId}/notifications`).then(
          (n) => {
            setFailed(null);
            setNotes((old) => {
              if (sameData(old, n)) return old;
              if (n[0] && n[0].id !== old?.[0]?.id) setSeen(false);
              return n;
            });
          },
          () => {},
        ),
      ),
    [workspaceId],
  );
  const unread = !seen && !!notes?.some((n) => !n.read_at);
  const toggle = () => {
    if (!open) {
      setFetchTick((t) => t + 1);
      const now = (notes ?? []).filter((n) => !n.read_at && !shown.current.has(n.id)).map((n) => n.id);
      setFresh(new Set(now));
      now.forEach((id) => shown.current.add(id));
    }
    setOpen((o) => !o);
    if (!open && notes?.some((n) => !n.read_at)) {
      setSeen(true);
      void api(`/api/workspaces/${workspaceId}/notifications/read`, { method: "POST" }).catch(() => {});
    }
  };
  const isNew = (n: Notification) => fresh.has(n.id) || (!n.read_at && !shown.current.has(n.id));
  // Room for the mark only while some row has one, so the text lines up with the title.
  const marks = !!notes?.slice(0, 20).some(isNew);
  const row = "flex gap-2.5 rounded-lg px-3 py-2.5 text-sm";
  const body = (n: Notification) => (
    <>
      {marks && <span className={`mt-[0.45rem] size-1.5 shrink-0 rounded-full ${isNew(n) ? "bg-ink" : "bg-transparent"}`} aria-hidden />}
      <span className="min-w-0">
        <span className={`block ${isNew(n) ? "text-ink" : "text-ink-soft"}`}>
          {n.message}
          {isNew(n) ? <span className="sr-only"> (new)</span> : null}
        </span>
        <span className="mt-0.5 block text-xs text-ink-soft tabular-nums">{fmtDateTime(n.created_at)}</span>
      </span>
    </>
  );
  return (
    <div ref={root} className="relative">
      <button
        ref={btn}
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={unread ? "Updates, new" : "Updates"}
        className={`shell-press shell-icon-key relative grid place-items-center hover:text-ink max-md:size-11! ${open ? "text-ink" : "text-ink-soft"}`}
      >
        <Bell className="size-[18px]" aria-hidden />
        {unread ? <span className="absolute top-[7px] right-[7px] size-2 max-md:top-[11px] max-md:right-[11px] rounded-full bg-intaglio ring-2 ring-sheet" aria-hidden /> : null}
      </button>
      {open && (
        <section
          id={panelId}
          aria-label="Updates"
          className="pop shell-menu fixed top-14 right-2 left-2 z-50 rounded-xl border border-edge bg-lift-2 sm:absolute sm:top-full sm:right-0 sm:left-auto sm:mt-2 sm:w-[23rem]"
        >
          <h2 className="border-b border-rule px-4 py-3 text-sm font-medium text-ink">Updates</h2>
          {failed ? (
            <div className="p-3">
              <LoadError
                what="your updates"
                error={failed}
                onRetry={() => {
                  setFailed(null);
                  setFetchTick((t) => t + 1);
                }}
              />
            </div>
          ) : notes === null ? (
            <p role="status" className="px-4 py-6 text-sm text-ink-soft">Loading updates…</p>
          ) : notes.length === 0 ? (
            <p className="px-4 py-6 text-sm text-ink-soft">No updates yet.</p>
          ) : (
            <ul className="m-0 max-h-[min(26rem,70vh)] list-none overflow-y-auto p-1">
              {notes.slice(0, 20).map((n) => (
                <li key={n.id}>
                  {n.link ? (
                    <Link to={n.link} onClick={() => setOpen(false)} className={`${row} outline-none hover:bg-veil focus-visible:bg-veil focus-visible:outline-2 focus-visible:-outline-offset-2`}>
                      {body(n)}
                    </Link>
                  ) : (
                    <div className={row}>{body(n)}</div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

/**
 * A connected-wallet person needs one wallet signature per company before any
 * page that uses their confidential balance. Auditors only use the auditor key.
 *
 * The keys are derived from a signature over a message bound to the company's token, so it can
 * only be asked once the token exists. They are kept for this tab across a reload (lib/key-vault.ts),
 * so this shows once per company and tab, not on every refresh.
 * Right after Create a company (the run carried on to /setup, also after reloading that page) the
 * owner has already started setup, so the wallet is asked straight away. Everywhere else, and when
 * that request is declined, the button asks.
 */
function WalletGate({ children }: { children: React.ReactNode }) {
  const { identity, workspace, walletLocked, unlockWallet } = useSession();
  const { pathname, state } = useLocation();
  const unlock = useAction(() => unlockWallet());
  // Reading the docs, creating a company and joining one use no balance here, so they never ask for a signature.
  // Someone who left before opening a private account has nothing to unlock.
  const leftWithNone = workspace?.me.status === "offboarding" && workspace.me.onchain_status !== "registered";
  const gated = walletLocked && !!identity && !!workspace && workspace.me.role !== "auditor" && !leftWithNone && !["/docs", "/new", "/join"].includes(pathname);
  const carriedFor = (state as { setup?: { wsId?: string } } | null)?.setup?.wsId;
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!gated || !workspace || carriedFor !== workspace.id || asked.current === workspace.id) return;
    asked.current = workspace.id;
    void unlock.run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gated, carriedFor, workspace?.id]);
  if (!gated || !workspace) return <>{children}</>;
  const registered = workspace.me.onchain_status === "registered";
  return (
    <div className="max-w-xl">
      <PageHeader
        title="Unlock your private balance"
        help="Amounts here are private. Your signature unlocks them in this tab and is never sent anywhere."
        lede={registered ? "Approve one message in your wallet. It doesn't move any money." : "Approve the same message twice in your wallet. It doesn't move any money."}
      />
      <Button className="min-h-11" busy={unlock.busy} onClick={() => unlock.run()}>Sign with your wallet</Button>
      {unlock.error && <div className="mt-4"><Notice tone="error">{unlock.error}</Notice></div>}
    </div>
  );
}


/** Two initials for a name, and a stable hue so each person and company keeps its colour. */
function initialsOf(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? "?") + (words.length > 1 ? (words[words.length - 1]?.[0] ?? "") : "")).toUpperCase();
}
function hueOf(name: string) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

/**
 * Initials on a small machined key: a square tile for a company, a disc for a person.
 * The letters' lightness comes from --shell-initial-l, so they stay readable in both themes.
 */
function KeyInitials({ name, size, shape }: { name: string; size: number; shape: "tile" | "disc" }) {
  return (
    <span
      aria-hidden
      className={`grid shrink-0 place-items-center font-semibold tracking-[0.02em] ${shape === "disc" ? "shell-disc rounded-full" : "shell-tile rounded-lg"}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.38), color: `oklch(var(--shell-initial-l) 0.07 ${hueOf(name)})` }}
    >
      {initialsOf(name)}
    </span>
  );
}

/** One company seen as one person: a row of the Business/Employee switcher. */
interface ViewRow { key: string; pk: string; person: string; wsId: string; company: string; role: Role }

const menuItemCls =
  "flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 md:min-h-10 text-left text-sm text-ink outline-none hover:bg-veil focus-visible:bg-veil focus-visible:outline-2 focus-visible:-outline-offset-2";
const menuHeadCls = "px-2.5 pt-1.5 pb-1 text-xs font-medium text-ink-soft";

/**
 * The person menu ("Acting as"). Wide screens: a plate at the foot of the sidebar. The compact rail (768–1023px): the avatar disc at the rail's foot, opening
 * sideways. Phones: the avatar in the top bar.
 *
 * It is also the Business/Employee switcher: every company each person on this device belongs to,
 * grouped by side (Business = owner or manager, Employee = employee, and Auditor when someone here is
 * one), one click to open it as that person. Other people's companies come from sessions already
 * saved here; nobody is asked to sign.
 */
function AccountMenu({
  onSwitch,
  onAdd,
  placement,
  compact = false,
}: {
  onSwitch: (pk: string) => Promise<void>;
  onAdd: () => Promise<void>;
  /** up: above the sidebar plate; side: right of the compact rail; down: below the top-bar avatar. */
  placement: "up" | "side" | "down";
  compact?: boolean;
}) {
  const { identity, workspace, memberships, opening, switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const toast = useToast();
  /** For a lost laptop, or a session someone may have copied. */
  const signOutEverywhere = async () => {
    try {
      await api("/api/auth/sign-out-everywhere", { method: "POST" });
      endSession(identity!.publicKey);
      await switchIdentity(null);
      nav("/");
      toast({ text: "Signed out on all devices." });
    } catch (e) {
      toast({ tone: "error", text: `Couldn't sign out on your other devices. ${humanError(e)}` });
    }
  };
  const [open, setOpen] = useState(false);
  const [directory, setDirectory] = useState<{ identity: Identity; memberships: Membership[] | null }[] | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const views = useRef(0); // counts the companies chosen here, so an earlier choice doesn't open over a later one
  useDismiss(open, () => setOpen(false), ref, btn);
  useEffect(() => {
    if (!open) return;
    let live = true;
    deviceMemberships().then((d) => live && setDirectory(d), () => {});
    // Start on the view that is open now, as a select would.
    requestAnimationFrame(() => {
      const current = menu.current?.querySelector<HTMLElement>('[aria-checked="true"]');
      (current ?? menu.current?.querySelector<HTMLElement>('[role^="menuitem"]'))?.focus();
    });
    return () => {
      live = false;
    };
  }, [open]);
  if (!identity) return null;
  const people = listIdentities();
  const kind = identity.kind === "wallet" ? "Wallet" : "Demo account";
  const role = workspace?.me.role;
  const viewLabel = !role ? kind : role === "owner" || role === "manager" ? "Business view" : role === "employee" ? "Employee view" : "Auditor view";

  // The active person's companies come from the live session; everyone else's from their saved session.
  const rows: ViewRow[] = [];
  const everyone = directory ?? [{ identity, memberships }];
  for (const d of everyone) {
    const ms = d.identity.publicKey === identity.publicKey ? memberships : (d.memberships ?? []);
    for (const m of ms) rows.push({ key: `${d.identity.publicKey}:${m.workspace_id}`, pk: d.identity.publicKey, person: d.identity.name, wsId: m.workspace_id, company: m.name, role: m.role });
  }
  const business = rows.filter((r) => r.role === "owner" || r.role === "manager");
  const employee = rows.filter((r) => r.role === "employee");
  const auditor = rows.filter((r) => r.role === "auditor");
  const isOn = (r: ViewRow) => r.pk === identity.publicKey && r.wsId === workspace?.id;

  const openView = async (r: ViewRow) => {
    setOpen(false);
    btn.current?.focus();
    if (isOn(r) && !opening) return;
    const view = ++views.current;
    try {
      if (r.pk !== identity.publicKey) await switchIdentity(r.pk);
      if (activeKey() !== r.pk || views.current !== view) return; // somebody else or another company was chosen meanwhile
      if ((await openWorkspace(r.wsId)) && !isOn(r)) nav("/");
    } catch (e) {
      if (r.pk !== identity.publicKey) nav("/"); // the page they were on belonged to the person before
      toast({ tone: "error", text: `Couldn't open ${r.company} as ${r.person}. ${humanError(e)}` });
    }
  };
  const goTo = (path: string, intent?: "company" | "employee") => {
    setOpen(false);
    if (intent) saveIntent(intent);
    nav(path);
  };
  const where =
    placement === "up" ? "bottom-full left-0 mb-2 w-[17rem]" : placement === "side" ? "bottom-0 left-full ml-3 w-[17rem]" : "top-full right-0 mt-2 w-[17rem]";

  const viewItem = (r: ViewRow) => (
    <button
      key={r.key}
      type="button"
      role="menuitemradio"
      aria-checked={isOn(r)}
      aria-label={`${r.company}, as ${r.person}, ${r.role}`}
      tabIndex={-1}
      className={menuItemCls}
      onClick={() => void openView(r)}
    >
      <KeyInitials name={r.company} size={24} shape="tile" />
      <span className="min-w-0 flex-1" aria-hidden>
        <span className="line-clamp-2 leading-tight break-words">{r.company}</span>
        <span className="mt-0.5 block truncate text-xs leading-tight text-ink-soft">
          {r.person}, {r.role}
        </span>
      </span>
      <Check className={`size-3.5 shrink-0 ${isOn(r) ? "text-ink" : "invisible"}`} aria-hidden />
    </button>
  );
  const emptyItem = (label: string, onClick: () => void) => (
    <button type="button" role="menuitem" tabIndex={-1} className={`${menuItemCls} text-ink-soft hover:text-ink focus-visible:text-ink`} onClick={onClick}>
      <span className="grid size-6 place-items-center rounded-lg border border-dashed border-edge" aria-hidden>
        <Plus className="size-3.5" />
      </span>
      {label}
    </button>
  );

  return (
    <div ref={ref} className={compact ? "relative" : "shell-card relative flex items-center gap-1 rounded-xl p-1"}>
      {open && (
        <div
          ref={menu}
          id={menuId}
          role="menu"
          aria-label="Switch view or person"
          onKeyDown={(e) => {
            menuKeys(e);
            if (e.key === "Tab") setOpen(false);
          }}
          className={`pop shell-menu absolute z-50 max-h-[min(34rem,calc(100dvh-5rem))] overflow-y-auto rounded-xl border border-edge bg-lift-2 p-1.5 ${where}`}
        >
          <div role="group" aria-labelledby={`${menuId}-biz`}>
            <div id={`${menuId}-biz`} className={menuHeadCls}>Business</div>
            {business.length ? business.map(viewItem) : emptyItem("Create a company…", () => goTo("/new", "company"))}
          </div>
          <div role="group" aria-labelledby={`${menuId}-emp`} className="mt-1">
            <div id={`${menuId}-emp`} className={menuHeadCls}>Employee</div>
            {employee.length ? employee.map(viewItem) : emptyItem("Join with an invite…", () => goTo("/join", "employee"))}
          </div>
          {auditor.length ? (
            <div role="group" aria-labelledby={`${menuId}-aud`} className="mt-1">
              <div id={`${menuId}-aud`} className={menuHeadCls}>Auditor</div>
              {auditor.map(viewItem)}
            </div>
          ) : null}
          <div className="mx-1 my-1.5 border-t border-rule" />
          <div role="group" aria-labelledby={`${menuId}-ppl`}>
            <div id={`${menuId}-ppl`} className={menuHeadCls}>People on this device</div>
            {people.map((p) => (
              <button
                key={p.publicKey}
                type="button"
                role="menuitemradio"
                aria-checked={p.publicKey === identity.publicKey}
                tabIndex={-1}
                className={menuItemCls}
                onClick={async () => {
                  setOpen(false);
                  if (p.publicKey !== identity.publicKey) await onSwitch(p.publicKey);
                }}
              >
                <KeyInitials name={p.name} size={24} shape="disc" />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                {/* Only to tell two people with the same name apart. */}
                {people.some((o) => o.name === p.name && o.publicKey !== p.publicKey) ? (
                  <span className="font-mono text-xs text-ink-faint" aria-hidden title={p.publicKey}>{p.publicKey.slice(-4)}</span>
                ) : null}
                <Check className={`size-3.5 shrink-0 ${p.publicKey === identity.publicKey ? "text-ink" : "invisible"}`} aria-hidden />
              </button>
            ))}
          </div>
          <div className="mx-1 my-1.5 border-t border-rule" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={`${menuItemCls} px-2.5 text-ink-soft hover:text-ink focus-visible:text-ink`}
            onClick={() => {
              setOpen(false);
              void onAdd();
            }}
          >
            Add or switch person…
          </button>
          {workspace && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={`${menuItemCls} px-2.5 text-ink-soft hover:text-ink focus-visible:text-ink`}
              onClick={() => {
                setOpen(false);
                openTour();
              }}
            >
              Take the quick tour
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={`${menuItemCls} px-2.5 text-ink-soft hover:text-ink focus-visible:text-ink`}
            onClick={() => {
              setOpen(false);
              endSession(identity.publicKey);
              void switchIdentity(null).then(() => nav("/"));
            }}
          >
            Sign out
          </button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={`${menuItemCls} px-2.5 text-ink-soft hover:text-ink focus-visible:text-ink`}
            onClick={() => {
              setOpen(false);
              void signOutEverywhere();
            }}
          >
            Sign out on all devices
          </button>
        </div>
      )}
      <button
        ref={btn}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={`shell-press group/acct flex items-center text-left ${compact ? "size-11 justify-center rounded-full md:size-10" : "min-h-11 min-w-0 flex-1 gap-2.5 rounded-lg px-1.5 py-1"}`}
      >
        <KeyInitials name={identity.name} size={compact ? 30 : 32} shape="disc" />
        <span className="sr-only">Acting as {identity.name}, switch person</span>
        {!compact && (
          <span className="min-w-0 flex-1" aria-hidden>
            <span className="block truncate text-sm leading-tight font-medium text-ink">{identity.name}</span>
            <span className="mt-0.5 block truncate text-xs leading-tight text-ink-faint group-hover/acct:text-ink-soft group-aria-expanded/acct:text-ink-soft" title={`${kind} ${identity.publicKey}`}>
              {viewLabel}
            </span>
          </span>
        )}
      </button>
    </div>
  );
}
