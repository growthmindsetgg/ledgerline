import { useEffect, useRef, useState } from "react";
import { NavLink, Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { Wordmark } from "./components/brand";
import { DemoGuide } from "./components/demo-guide";
import { Icon } from "./components/icons";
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
import { Proof } from "./pages/proof";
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
        <span className="size-3 animate-spin rounded-full border-2 border-ink-soft border-t-transparent" aria-hidden />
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
              {loadError.message}. Start it with <code>pnpm dev:api</code> and try again.
            </p>
          </>
        ) : (
          <>
            <h1>Couldn't sign in</h1>
            <p className="mt-2 text-ink-soft">{loadError.message}.</p>
          </>
        )}
        <Button className="mt-6" onClick={() => location.reload()}>Try again</Button>
      </div>
    );
  return (
    <Routes>
      <Route path="/join/:code" element={<Join />} />
      <Route path="/about" element={<Landing />} />
      <Route path="/proof" element={<Proof />} />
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
  "w-full rounded-lg border border-edge bg-sheet px-2.5 py-1.5 font-medium text-ink hover:border-ink-soft focus:border-seal focus:outline-none";

function Shell({ children }: { children: React.ReactNode }) {
  const { identity, workspace, memberships, switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const role = workspace?.me.role;
  const [guided, setGuided] = useState(() => localStorage.getItem("ledgerline.guided") === "1");
  return (
    <div className="min-h-screen md:grid md:grid-cols-[15rem_1fr]">
      <aside className="relative z-20 flex flex-col border-b border-rule bg-rail md:sticky md:top-0 md:h-screen md:overflow-y-auto md:border-r md:border-b-0">
        <div className="px-4 pt-4 pb-3 md:px-4 md:pt-5">
          <div className="flex min-h-10 items-center px-1"><Wordmark /></div>
          {memberships.length > 0 && (
            <select
              aria-label="Workspace"
              className={`${railSelect} mt-3 text-sm md:mt-4`}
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
              {memberships.map((m) => <option key={m.workspace_id} value={m.workspace_id}>{m.name}</option>)}
              <option value="__new">New company…</option>
            </select>
          )}
        </div>
        {role && (
          <nav className="flex gap-1 overflow-x-auto px-3 pb-3 [scrollbar-width:none] md:mt-1 md:flex-col md:gap-px md:overflow-visible">
            {NAV.filter((n) => (workspace?.me.status === "offboarding" ? ["/", "/wallet"].includes(n.to) : n.roles.includes(role))).map((n) => (
              <NavLink
                key={n.to}
                to={n.to}
                end={n.to === "/"}
                className={({ isActive }) =>
                  `nav-link flex min-h-9 items-center gap-2.5 whitespace-nowrap rounded-md px-2.5 text-sm transition-colors ${
                    isActive ? "bg-[#e9ebef] font-medium text-ink" : "text-ink-soft hover:bg-lift hover:text-ink"
                  }`
                }
              >
                <Icon name={n.to} className="nav-icon size-4 shrink-0 text-ink-faint" />
                {n.label}
              </NavLink>
            ))}
          </nav>
        )}
        {/* On phones the person menu sits top right, beside the wordmark; on wider screens at the foot of the sidebar. */}
        <div className="absolute top-4 right-3 md:static md:mt-auto md:border-t md:border-rule md:px-3 md:py-3">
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
      <main className={`min-w-0 px-5 py-7 md:px-10 md:py-10 ${guided ? "pb-24 md:pb-24" : ""}`}>
        <div className="mx-auto max-w-[66rem]">
          {workspace?.me.status === "offboarding" && (
            <div className="mb-6">
              <Notice>
                You were offboarded from {workspace.name}. Withdraw your balance from My wallet before the owner closes your account.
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
      <h1 className="flex items-center gap-1.5">
        Unlock your private balance
        <Info label="Why sign?">
          Amounts on {workspace.name}'s token are encrypted. Your keys for it are derived from one message signature from your wallet, kept in memory on
          this tab only, and never sent anywhere.
          {registered ? "" : " This first time your wallet is asked twice, to check it signs consistently before the keys are registered on chain."}
        </Info>
      </h1>
      <p className="mt-1 text-sm text-ink-soft">{registered ? "Approve one message in your wallet." : "Approve the same message twice in your wallet."}</p>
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
        <div role="menu" aria-label="Switch person" className="pop absolute top-full right-0 z-30 mt-2 w-64 overflow-hidden rounded-xl border border-rule bg-sheet p-1.5 shadow-[0_12px_32px_-8px_rgb(20_22_26/0.2)] md:top-auto md:right-auto md:bottom-full md:left-0 md:mt-0 md:mb-2 md:w-full">
          {people.map((p) => (
            <button
              key={p.publicKey}
              role="menuitemradio"
              aria-checked={p.publicKey === identity.publicKey}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-lift"
              onClick={async () => {
                setOpen(false);
                if (p.publicKey !== identity.publicKey) await onSwitch(p.publicKey);
              }}
            >
              <Avatar name={p.name} />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              <span className="text-xs text-ink-faint tabular-nums">{p.publicKey.slice(-4)}</span>
              {p.publicKey === identity.publicKey && <span className="size-1.5 rounded-full bg-seal" aria-hidden />}
            </button>
          ))}
          <div className="my-1 border-t border-rule" />
          <button role="menuitem" className="w-full rounded-lg px-2.5 py-2 text-left text-sm text-ink-soft hover:bg-lift hover:text-ink" onClick={() => { setOpen(false); void onAdd(); }}>
            Add or switch person…
          </button>
        </div>
      )}
      <button
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Acting as ${identity.name}. Switch person`}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-10 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-lift md:w-full"
      >
        <Avatar name={identity.name} />
        <span className="min-w-0 flex-1">
          <span className="block text-[11px] leading-tight text-ink-faint">Acting as</span>
          <span className="block max-w-28 truncate text-sm font-medium md:max-w-none">{identity.name}</span>
        </span>
        <span className="hidden text-right text-[11px] leading-tight text-ink-faint tabular-nums md:inline" title={`${kind} ${identity.publicKey}`}>
          {shortAddr(identity.publicKey)}
        </span>
      </button>
    </div>
  );
}

function Avatar({ name }: { name: string }) {
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-full bg-[#e3e6ea] text-xs font-semibold text-ink" aria-hidden>
      {name.trim().charAt(0).toUpperCase()}
    </span>
  );
}
