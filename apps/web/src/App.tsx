import { useEffect, useRef, useState } from "react";
import { NavLink, Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { Wordmark } from "./components/brand";
import { DemoGuide } from "./components/demo-guide";
import { Button, Info, Notice, shortAddr, useAction } from "./components/ui";
import { listIdentities } from "./lib/identity";
import { useSession, type Role } from "./lib/session";
import { Audit } from "./pages/audit";
import { Expenses } from "./pages/expenses";
import { Home } from "./pages/home";
import { Landing } from "./pages/landing";
import { Treasury, Wallet } from "./pages/money";
import { CreateWorkspace, Join, WalletSetup, Welcome } from "./pages/onboarding";
import { Payroll } from "./pages/payroll";
import { People } from "./pages/people";
import { Reports } from "./pages/reports";

const NAV: { to: string; label: string; roles: Role[] }[] = [
  { to: "/", label: "Overview", roles: ["owner", "manager", "employee", "auditor"] },
  { to: "/treasury", label: "Treasury", roles: ["owner"] },
  { to: "/payroll", label: "Payroll", roles: ["owner", "manager"] },
  { to: "/expenses", label: "Expenses", roles: ["owner", "manager", "employee", "auditor"] },
  { to: "/people", label: "People", roles: ["owner", "manager", "employee", "auditor"] },
  { to: "/wallet", label: "My wallet", roles: ["manager", "employee"] },
  { to: "/reports", label: "Reports", roles: ["owner", "manager", "auditor"] },
  { to: "/audit", label: "Audit", roles: ["owner", "manager", "auditor"] },
];

export function App() {
  const { ready, identity, workspace, loadError } = useSession();
  if (!ready)
    return (
      <div className="flex min-h-screen items-center justify-center gap-3 text-ink-soft">
        <span className="size-3 animate-spin rounded-full border-2 border-intaglio border-t-transparent" aria-hidden />
        Loading…
      </div>
    );
  if (loadError)
    return (
      <div className="mx-auto max-w-xl px-6 py-16">
        <div className="mb-10"><Wordmark /></div>
        {loadError.unreachable ? (
          <>
            <h1>Can't reach the Ledgerline server</h1>
            <p className="mt-2 text-ink-soft">
              The API did not answer ({loadError.message}). If you just started it, it may still be deploying or connecting to Stellar testnet. Start it with{" "}
              <code>pnpm dev:api</code>, then try again.
            </p>
          </>
        ) : (
          <>
            <h1>Couldn't sign in</h1>
            <p className="mt-2 text-ink-soft">The server refused the sign-in: {loadError.message}.</p>
          </>
        )}
        <Button className="mt-6" onClick={() => location.reload()}>Try again</Button>
      </div>
    );
  return (
    <Routes>
      <Route path="/join/:code" element={<Join />} />
      <Route path="/about" element={<Landing />} />
      {!identity ? (
        <>
          <Route path="/" element={<Landing />} />
          <Route path="/start" element={<Welcome />} />
          <Route path="/demo" element={<Welcome mode="demo" />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </>
      ) : (
        <>
          <Route path="/start" element={<Navigate to="/" replace />} />
          <Route path="/demo" element={<Navigate to="/" replace />} />
          <Route path="*" element={<Shell>{workspace ? <WorkspaceRoutes /> : <NoWorkspace />}</Shell>} />
        </>
      )}
    </Routes>
  );
}

function WorkspaceRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/setup" element={<WalletSetup />} />
      <Route path="/treasury" element={<Treasury />} />
      <Route path="/payroll" element={<Payroll />} />
      <Route path="/expenses" element={<Expenses />} />
      <Route path="/people" element={<People />} />
      <Route path="/wallet" element={<Wallet />} />
      <Route path="/reports" element={<Reports />} />
      <Route path="/audit" element={<Audit />} />
      <Route path="/new" element={<CreateWorkspace />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function NoWorkspace() {
  return (
    <Routes>
      <Route path="*" element={<CreateWorkspace />} />
    </Routes>
  );
}

const railSelect =
  "w-full rounded-lg border border-edge bg-[#0d1430] px-2.5 py-1.5 text-ink hover:border-ink-soft focus:border-intaglio focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-intaglio";

function Shell({ children }: { children: React.ReactNode }) {
  const { identity, workspace, memberships, switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const role = workspace?.me.role;
  const [guided, setGuided] = useState(() => localStorage.getItem("ledgerline.guided") === "1");
  return (
    <div className="min-h-screen md:grid md:grid-cols-[16rem_1fr]">
      <aside className="relative flex flex-col border-b border-rule bg-rail md:sticky md:top-0 md:h-screen md:overflow-y-auto md:border-r md:border-b-0">
        <div className="px-5 pt-5 pb-4">
          <Wordmark />
          {memberships.length > 0 && (
            <select
              aria-label="Workspace"
              className={`${railSelect} mt-4 text-sm`}
              value={workspace?.id ?? ""}
              onChange={async (e) => {
                if (e.target.value === "__new") {
                  await openWorkspace(null);
                  nav("/new");
                } else {
                  await openWorkspace(e.target.value);
                  nav("/");
                }
              }}
            >
              {memberships.map((m) => <option key={m.workspace_id} value={m.workspace_id}>{m.name} ({m.role})</option>)}
              <option value="__new">New company…</option>
            </select>
          )}
        </div>
        {role && (
          <nav className="nav-track flex gap-1 overflow-x-auto px-3 pb-3 [scrollbar-width:none] md:mt-2 md:flex-col md:gap-0.5 md:overflow-visible">
            {NAV.filter((n) => (workspace?.me.status === "offboarding" ? ["/", "/wallet"].includes(n.to) : n.roles.includes(role))).map((n) => (
              <NavLink
                key={n.to}
                to={n.to}
                end={n.to === "/"}
                className={({ isActive }) =>
                  `nav-link flex items-center gap-3 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-sm transition-colors md:py-2 ${
                    isActive ? "bg-lift/70 font-medium text-ink" : "text-ink-soft hover:bg-lift/40 hover:text-ink"
                  }`
                }
              >
                <span className="nav-node" aria-hidden />
                {n.label}
              </NavLink>
            ))}
          </nav>
        )}
        <div className="mt-auto px-3 py-3">
          <AccountMenu
            onSwitch={async (pk) => {
              await switchIdentity(pk);
              nav("/");
            }}
            onAdd={async () => {
              const demo = identity?.kind === "demo";
              await switchIdentity(null);
              nav(demo ? "/demo" : "/start");
            }}
          />
        </div>
      </aside>
      <main className="min-w-0 px-5 py-8 md:px-12 md:py-12">
        <div className="mx-auto max-w-5xl">
          {workspace?.me.status === "offboarding" && (
            <div className="mb-6">
              <Notice>
                You were offboarded from {workspace.name}. Your balance is still yours: unwrap it from My wallet before the owner closes your
                account, after which the token no longer lets this account move funds.
              </Notice>
            </div>
          )}
          <WalletGate>{children}</WalletGate>
        </div>
      </main>
      {guided && (
        <DemoGuide
          onClose={() => {
            localStorage.removeItem("ledgerline.guided");
            setGuided(false);
          }}
        />
      )}
    </div>
  );
}

/**
 * A connected-wallet person needs one wallet signature per company before any
 * page that uses their confidential balance. Auditors only use the auditor key.
 */
function WalletGate({ children }: { children: React.ReactNode }) {
  const { identity, workspace, walletLocked, unlockWallet } = useSession();
  const unlock = useAction(() => unlockWallet());
  if (!walletLocked || !identity || !workspace || workspace.me.role === "auditor") return <>{children}</>;
  const registered = workspace.me.onchain_status === "registered";
  return (
    <div className="max-w-xl">
      <h1 className="flex items-center gap-2 text-3xl">
        Unlock your private balance
        <Info label="Why sign?">
          Amounts on {workspace.name}'s token are encrypted. Your keys for it are derived from one message signature from your wallet, kept in memory on
          this tab only, and never sent anywhere.
          {registered ? "" : " This first time your wallet is asked twice, to check it signs consistently before the keys are registered on chain."}
        </Info>
      </h1>
      <p className="mt-3 text-ink-soft">{registered ? "Approve one message in your wallet." : "Approve the same message twice in your wallet."}</p>
      <Button className="mt-6 min-h-11" busy={unlock.busy} onClick={() => unlock.run()}>Sign with your wallet</Button>
      {unlock.error && <div className="mt-4"><Notice tone="error">{unlock.error}</Notice></div>}
    </div>
  );
}


/**
 * The person menu at the foot of the sidebar: who you are acting as, a switch
 * between people saved in this browser, and adding another.
 */
function AccountMenu({ onSwitch, onAdd }: { onSwitch: (pk: string) => Promise<void>; onAdd: () => Promise<void> }) {
  const { identity } = useSession();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  if (!identity) return null;
  const people = listIdentities();
  const kind = identity.kind === "wallet" ? "Wallet" : "Demo account";
  return (
    <div ref={ref} className="relative">
      {open && (
        <div role="menu" aria-label="Switch person" className="pop absolute bottom-full left-0 z-30 mb-2 w-full min-w-56 overflow-hidden rounded-xl border border-rule bg-lift p-1.5 shadow-[0_18px_50px_-12px_rgb(0_0_0/0.7)]">
          {people.map((p) => (
            <button
              key={p.publicKey}
              role="menuitemradio"
              aria-checked={p.publicKey === identity.publicKey}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-sheet"
              onClick={async () => {
                setOpen(false);
                if (p.publicKey !== identity.publicKey) await onSwitch(p.publicKey);
              }}
            >
              <Avatar name={p.name} />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              <span className="text-xs text-ink-faint tabular-nums">{p.publicKey.slice(-4)}</span>
              {p.publicKey === identity.publicKey && <span className="size-1.5 rounded-full bg-intaglio" aria-hidden />}
            </button>
          ))}
          <div className="my-1 border-t border-rule" />
          <button role="menuitem" className="w-full rounded-lg px-2.5 py-2 text-left text-sm text-ink-soft hover:bg-sheet hover:text-ink" onClick={() => { setOpen(false); void onAdd(); }}>
            Add or switch person…
          </button>
        </div>
      )}
      <button
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Acting as ${identity.name}. Switch person`}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-lift/60"
      >
        <Avatar name={identity.name} />
        <span className="min-w-0 flex-1">
          <span className="block text-[11px] text-ink-faint">Acting as</span>
          <span className="block truncate text-sm font-medium">{identity.name}</span>
        </span>
        <span className="text-right text-[11px] leading-tight text-ink-faint">
          {kind}
          <span className="block tabular-nums">{shortAddr(identity.publicKey)}</span>
        </span>
      </button>
    </div>
  );
}

function Avatar({ name }: { name: string }) {
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-full bg-seal-soft text-xs font-semibold text-seal" aria-hidden>
      {name.trim().charAt(0).toUpperCase()}
    </span>
  );
}
