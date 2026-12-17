import { useState } from "react";
import { NavLink, Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { Wordmark } from "./components/brand";
import { DemoGuide } from "./components/demo-guide";
import { Button, Notice, shortAddr, useAction } from "./components/ui";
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
          <Route path="*" element={<Navigate to="/" replace />} />
        </>
      ) : (
        <>
          <Route path="/start" element={<Navigate to="/" replace />} />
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
      <aside className="starfield relative flex flex-col border-b border-rule bg-rail md:sticky md:top-0 md:h-screen md:overflow-y-auto md:border-r md:border-b-0">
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
        <div className="mt-auto border-t border-rule bg-rail/80 px-5 py-4 text-sm">
          <label className="block text-xs text-ink-soft" htmlFor="person">Acting as</label>
          <select
            id="person"
            className={`${railSelect} mt-1.5`}
            value={identity?.publicKey ?? ""}
            onChange={async (e) => {
              await switchIdentity(e.target.value || null);
              nav(e.target.value ? "/" : "/start");
            }}
          >
            {listIdentities().map((i, _, all) => (
              <option key={i.publicKey} value={i.publicKey}>
                {i.name}
                {all.filter((o) => o.name === i.name).length > 1 ? ` (…${i.publicKey.slice(-4)})` : ""}
              </option>
            ))}
            <option value="">Add or switch person…</option>
          </select>
          {identity && (
            <div className="mt-2 flex items-center gap-2 text-xs text-ink-soft">
              <span className="size-1.5 rounded-full bg-ok shadow-[0_0_6px_var(--color-ok)]" aria-hidden />
              <span className="tabular-nums">{shortAddr(identity.publicKey)}</span>
              <span>{identity.kind === "wallet" ? "wallet" : "demo"} · testnet</span>
            </div>
          )}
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
      <h1 className="text-3xl">Unlock your private balance</h1>
      <p className="mt-3 text-ink-soft">
        Amounts on {workspace.name}'s token are encrypted. Your keys for it are derived from one message signature from your wallet, kept in memory
        on this tab only, and never sent anywhere.
        {registered ? "" : " This first time your wallet is asked twice, to check it signs consistently before the keys are registered on chain."}
      </p>
      <Button className="mt-6 min-h-11" busy={unlock.busy} onClick={() => unlock.run()}>Sign with your wallet</Button>
      {unlock.error && <div className="mt-4"><Notice tone="error">{unlock.error}</Notice></div>}
    </div>
  );
}

