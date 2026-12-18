import { useEffect, useState, type ReactNode } from "react";
import { KeyRound, Lock, ShieldCheck } from "lucide-react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { TESTNET, createWorkspaceToken, friendbotFund, generateAuditorKey, type Deployments } from "@ledgerline/core";
import { Wordmark } from "../components/brand";
import { DemoAccountForm, WalletPicker } from "../components/connect";
import { Button, Field, Info, Initials, Input, Notice, PageHeader, TxLink, shortAddr, useAction } from "../components/ui";
import { api } from "../lib/api";
import { TwoViews } from "./landing";
import { addWalletIdentity, createIdentity, identitySigner, listIdentities, removeIdentity, saveAuditorSecret } from "../lib/identity";
import { useSession } from "../lib/session";

/**
 * Sign in. `/start` is the default and is wallet-first; `/demo` is the separate
 * demo entrance with testnet keys kept in this browser. Returning people of
 * the same kind are listed first.
 */
export function Welcome({ mode = "wallet" }: { mode?: "wallet" | "demo" }) {
  const { switchIdentity } = useSession();
  const nav = useNavigate();
  const [search] = useSearchParams();
  const demo = mode === "demo";
  const [ids, setIds] = useState(listIdentities());
  const [guided, setGuided] = useState(demo && search.get("guided") !== "0");
  const [pending, setPending] = useState<{ address: string; walletId: string; walletName: string } | null>(null);
  const pick = useAction((pk: string) => switchIdentity(pk));
  const mine = ids.filter((i) => (demo ? i.kind === "demo" : i.kind === "wallet"));

  const enter = async (pk: string) => {
    if (demo && guided) localStorage.setItem("ledgerline.guided", "1");
    if (!demo) localStorage.removeItem("ledgerline.guided");
    await switchIdentity(pk);
    nav("/");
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
                (SEP-53). You approve one sign-in message, one more per company to unlock your private balance, and each payment's transaction.
              </>
            )}
          </Info>
        </h1>
        <p className="mt-1 text-ink-soft">{demo ? "No wallet needed." : "Connect a Stellar wallet set to Testnet."}</p>

        {mine.length > 0 && !pending && (
          <section className="mt-8" aria-labelledby="continue-h">
            <h2 id="continue-h" className="text-sm font-medium text-ink-soft">Continue as</h2>
            <ul className="surface mt-2 divide-y divide-rule overflow-hidden rounded-[14px]">
              {mine.map((i) => (
                <li key={i.publicKey} className="flex items-center justify-between gap-3 px-3 transition-colors duration-[120ms] hover:bg-lift">
                  <button className="flex min-h-14 flex-1 items-center gap-3 text-left" onClick={() => pick.run(i.publicKey).then(() => nav("/"))} disabled={pick.busy}>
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
                  const id = createIdentity(name);
                  setIds(listIdentities());
                  await enter(id.publicKey);
                }}
              />
              <label className="mt-4 flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                <input type="checkbox" className="size-4" checked={guided} onChange={(e) => setGuided(e.target.checked)} />
                Show the guided demo
              </label>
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

const POINTS = [
  { icon: KeyRound, title: "Keys stay on your device", body: "Wallet keys stay in your wallet; demo keys stay in this browser." },
  { icon: Lock, title: "Amounts are encrypted", body: "The chain shows who was paid and when, never how much." },
  { icon: ShieldCheck, title: "Your auditor sees it all", body: "The company auditor decrypts every amount and matches it to the books." },
];

/** Sign-in pages: the form on the left, what Ledgerline keeps private on the right (wide screens only). */
function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <div className="relative isolate min-h-screen overflow-hidden">
      <div className="atmosphere pointer-events-none absolute inset-y-0 right-0 -z-10 h-[48rem] w-full lg:w-3/5" aria-hidden />
      <header className="mx-auto flex max-w-[1200px] items-center justify-between px-5 py-4 sm:px-6">
        <Link to="/" aria-label="Ledgerline home" className="inline-flex min-h-11 items-center"><Wordmark /></Link>
        <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-rule px-2.5 text-xs text-ink-soft">
          <span className="size-1.5 rounded-full bg-ok" aria-hidden />
          Testnet
        </span>
      </header>
      <main className="mx-auto grid max-w-[1200px] items-start gap-12 px-5 pt-6 pb-20 sm:px-6 sm:pt-12 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:gap-16 lg:pt-20 xl:gap-24">
        <div className="min-w-0">{children}</div>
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

type Step = { label: string; state: "todo" | "doing" | "done" | "error"; tx?: string | null; detail?: string };

function Steps({ steps }: { steps: Step[] }) {
  return (
    <ol className="surface relative mt-6 space-y-3.5 rounded-[14px] p-5 before:absolute before:top-8 before:bottom-8 before:left-[31px] before:w-px before:bg-rule">
      {steps.map((s, i) => (
        <li key={i} className="relative flex items-baseline gap-3.5 text-sm">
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
            {i + 1}
          </span>
          <span className={`pt-0.5 ${s.state === "todo" ? "text-ink-soft" : ""}`}>
            {s.label}
            {s.state === "doing" && <span className="ml-2 text-ink-soft">working…</span>}
            {s.tx && <span className="ml-2"><TxLink hash={s.tx} /></span>}
            {s.detail && <span className="ml-2 text-ink-soft">{s.detail}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

function useSteps(labels: string[]) {
  const [steps, setSteps] = useState<Step[]>(labels.map((label) => ({ label, state: "todo" })));
  const step = async <T,>(i: number, fn: () => Promise<T>, txOf?: (r: T) => string | null | undefined, detail?: (r: T) => string): Promise<T> => {
    setSteps((s) => s.map((x, j) => (j === i ? { ...x, state: "doing" } : x)));
    try {
      const r = await fn();
      setSteps((s) => s.map((x, j) => (j === i ? { ...x, state: "done", tx: txOf?.(r) ?? null, detail: detail?.(r) } : x)));
      return r;
    } catch (e) {
      setSteps((s) => s.map((x, j) => (j === i ? { ...x, state: "error" } : x)));
      throw e;
    }
  };
  return { steps, step };
}

/** Owner creates a company: auditor key, confidential token + allowlist via the factory (signed here), then the server records it. */
export function CreateWorkspace() {
  const { identity, openWorkspace, refresh } = useSession();
  const nav = useNavigate();
  const [name, setName] = useState("");
  const { steps, step } = useSteps([
    "Fund your account with testnet XLM",
    "Prepare workspace keys on the server",
    "Register the workspace auditor key",
    "Deploy your confidential token and allowlist (you sign)",
    "Record the workspace",
  ]);
  const go = useAction(async () => {
    if (!identity) return;
    const { deployments } = await api<{ deployments: Deployments }>("/api/chain/config");
    await step(0, () => friendbotFund(identity.publicKey, TESTNET));
    const draft = await step(1, () => api<{ draftId: string; agent: string }>("/api/workspaces/draft", { method: "POST" }));
    const auditor = generateAuditorKey();
    const reg = await step(
      2,
      () => api<{ auditorId: number; tx: string }>("/api/chain/auditor-keys", { body: { publicKeyHex: toHex(auditor.publicKey) } }),
      (r) => r.tx,
      (r) => `auditor #${r.auditorId}`,
    );
    const created = await step(
      3,
      () => createWorkspaceToken(deployments, identitySigner(identity), reg.auditorId, TESTNET, draft.agent),
      undefined,
      (r) => `token ${shortAddr(r.token)}`,
    );
    const ws = await step(4, () =>
      api<{ id: string }>("/api/workspaces", {
        body: { draftId: draft.draftId, name, token: created.token, policy: created.policy, auditorId: reg.auditorId, fromLedger: created.fromLedger },
      }),
    );
    saveAuditorSecret(identity.publicKey, ws.id, auditor.secret.toString(16));
    await refresh();
    await openWorkspace(ws.id);
    nav("/setup");
  });
  return (
    <div className="max-w-xl">
      <PageHeader
        title="Create a company"
        lede="You become its owner."
        help="Creating a company deploys its own confidential tUSDC token and allowlist on Stellar testnet. Balances and payment amounts on it are encrypted; only the holder and the company's auditor can read them."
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
        <Button busy={go.busy} disabled={name.trim().length < 2}>Create workspace</Button>
      </form>
      {steps.some((s) => s.state !== "todo") && <Steps steps={steps} />}
      {go.error && <div className="mt-4"><Notice tone="error">{go.error}</Notice></div>}
    </div>
  );
}

/** Any member's on-chain setup: XLM, tUSDC trustline, allowlist (server agent), registration (ZK proof in this browser). */
export function WalletSetup() {
  const { identity, workspace, wallet, refresh } = useSession();
  const nav = useNavigate();
  const { steps, step } = useSteps([
    "Fund your account with testnet XLM",
    "Add a tUSDC trustline",
    "Get added to the company allowlist",
    "Register your confidential account (proof made in this browser)",
    "Confirm with the server",
  ]);
  const go = useAction(async () => {
    if (!identity || !workspace || !wallet) return;
    await step(0, () => friendbotFund(identity.publicKey, TESTNET));
    await step(1, () => wallet.ensureTrustline(), (h) => h, (h) => (h ? "" : "already there"));
    await step(2, () => api<{ tx: string | null }>(`/api/workspaces/${workspace.id}/members/me/allowlist`, { method: "POST" }), (r) => r.tx, (r) => (r.tx ? "" : "already allowed"));
    const reg = await step(3, () => wallet.register(), (h) => h, (h) => (h ? "" : "already registered"));
    await step(4, () => api(`/api/workspaces/${workspace.id}/members/me/registered`, { body: { tx: reg } }));
    await refresh();
    nav("/");
  });
  if (!workspace) return null;
  return (
    <div className="max-w-xl">
      <PageHeader
        title="Set up your wallet"
        lede="About 10 seconds."
        help={`This funds your account with testnet XLM, adds a tUSDC trustline, adds you to ${workspace.name}'s allowlist, and registers your confidential account with a proof made in this browser. Your keys never leave this device.`}
      />
      <Button onClick={() => go.run()} busy={go.busy}>Set up wallet</Button>
      {steps.some((s) => s.state !== "todo") && <Steps steps={steps} />}
      {go.error && <div className="mt-4"><Notice tone="error">{go.error}</Notice></div>}
    </div>
  );
}

/** Accept an invite link. An auditor link carries the decryption key in the URL fragment, which never reaches the server. */
export function Join() {
  const { code } = useParams();
  const { identity, switchIdentity, openWorkspace, refresh } = useSession();
  const nav = useNavigate();
  const [invite, setInvite] = useState<{ role: string; label: string | null; workspace_name: string; accepted_by: string | null } | null>(null);
  const [asNew, setAsNew] = useState(false);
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
    await switchIdentity(pk);
    await acceptAs(pk);
  };
  if (err) return <AuthFrame><Notice tone="error">{err}</Notice></AuthFrame>;
  if (!invite) return null;
  return (
    <AuthFrame>
      <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.025em]">Join {invite.workspace_name}</h1>
      <p className="mt-1 text-ink-soft">{invite.label ? `${invite.label}, invited as ${invite.role}.` : `Invited as ${invite.role}.`}</p>
      {invite.accepted_by ? (
        <div className="mt-6"><Notice>This invite has already been used.</Notice></div>
      ) : identity && !asNew ? (
        <div className="mt-6 space-y-4">
          <p>
            Joining as <span className="font-medium">{identity.name}</span>.{" "}
            <button className="text-ink-soft underline decoration-ink/30 underline-offset-[3px] hover:text-ink hover:decoration-ink" onClick={() => setAsNew(true)}>Join as someone new instead</button>
          </p>
          <Button onClick={() => accept.run()} busy={accept.busy}>Accept invite</Button>
          {accept.error && <Notice tone="error">{accept.error}</Notice>}
        </div>
      ) : (
        <div className="mt-8">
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
          <button type="button" className="mt-6 min-h-10 text-sm text-ink-soft hover:text-ink" onClick={() => setOther((o) => !o)}>
            {demoFirst !== other ? "Join with a Stellar wallet instead" : "Use a demo account instead"}
          </button>
        </div>
      )}
    </AuthFrame>
  );
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
