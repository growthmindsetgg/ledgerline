import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { TESTNET, createWorkspaceToken, friendbotFund, generateAuditorKey, type Deployments } from "@ledgerline/core";
import { Wordmark } from "../components/brand";
import { DemoAccountForm, WalletPicker } from "../components/connect";
import { Button, Field, Info, Input, Notice, PageHeader, TxLink, shortAddr, useAction } from "../components/ui";
import { api } from "../lib/api";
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
    <div className="starfield relative min-h-screen">
      <header className="mx-auto flex max-w-5xl items-center justify-between px-6 py-5">
        <Link to="/" aria-label="Ledgerline home"><Wordmark /></Link>
        <Link to="/about" className="text-sm text-ink-soft hover:text-ink">What is Ledgerline?</Link>
      </header>
      <main className="mx-auto max-w-[30rem] px-6 pt-8 pb-20 sm:pt-14">
        {demo && (
          <div className="mb-8 rounded-xl border border-seal/30 bg-seal-soft/60 px-4 py-3 text-sm text-ink">
            Demo mode. Accounts here are testnet keys kept in this browser, for trying Ledgerline only.
          </div>
        )}
        <h1 className="flex items-center gap-2 text-3xl sm:text-4xl">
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
        <p className="mt-2 text-ink-soft">{demo ? "No wallet or install needed." : "Connect a Stellar wallet set to Testnet."}</p>

        {mine.length > 0 && !pending && (
          <section className="mt-8" aria-labelledby="continue-h">
            <h2 id="continue-h" className="text-sm font-medium text-ink-soft">Continue as</h2>
            <ul className="mt-2 divide-y divide-rule/70 overflow-hidden rounded-xl border border-rule bg-sheet">
              {mine.map((i) => (
                <li key={i.publicKey} className="flex items-center justify-between gap-3 px-3 transition-colors hover:bg-lift/50">
                  <button className="flex min-h-14 flex-1 items-center gap-3 text-left" onClick={() => pick.run(i.publicKey).then(() => nav("/"))} disabled={pick.busy}>
                    <span className="flex size-8 items-center justify-center rounded-full bg-lift text-sm font-semibold text-ink" aria-hidden>{i.name.trim().charAt(0).toUpperCase()}</span>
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
            <div className="surface rounded-xl p-5">
              <DemoAccountForm
                onCreate={async (name) => {
                  const id = createIdentity(name);
                  setIds(listIdentities());
                  await enter(id.publicKey);
                }}
              />
              <label className="mt-4 flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                <input type="checkbox" className="size-4 accent-intaglio" checked={guided} onChange={(e) => setGuided(e.target.checked)} />
                Show the guided demo (8 steps, about 10 minutes)
              </label>
            </div>
          ) : pending ? (
            <div className="surface rounded-xl p-5">
              <p className="text-sm text-ink-soft">
                Connected {pending.walletName} <span className="tabular-nums text-ink">{shortAddr(pending.address)}</span>.
              </p>
              <div className="mt-4">
                <DemoAccountForm
                  cta="Continue"
                  hintText="Shown to your team. Next, your wallet asks you to sign a sign-in message."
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

        <p className="mt-10 text-sm text-ink-soft">
          {demo ? (
            <>Have a Stellar wallet? <Link className="text-intaglio hover:underline" to="/start">Sign in with it</Link></>
          ) : (
            <>No wallet? <Link className="text-intaglio hover:underline" to="/demo">Try the demo</Link> with a test account kept in this browser.</>
          )}
        </p>
      </main>
    </div>
  );
}

type Step = { label: string; state: "todo" | "doing" | "done" | "error"; tx?: string | null; detail?: string };

function Steps({ steps }: { steps: Step[] }) {
  return (
    <ol className="relative mt-8 space-y-3.5 before:absolute before:top-3 before:bottom-3 before:left-[11px] before:w-px before:bg-rule">
      {steps.map((s, i) => (
        <li key={i} className="relative flex items-baseline gap-3.5 text-sm">
          <span
            className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums ${
              s.state === "done"
                ? "bg-ok text-paper"
                : s.state === "doing"
                  ? "bg-intaglio text-paper shadow-[0_0_0_4px_rgb(240_195_106/0.18),0_0_14px_rgb(240_195_106/0.6)]"
                  : s.state === "error"
                    ? "bg-alert text-paper"
                    : "border border-edge bg-paper text-ink-soft"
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
        title="Create a company workspace"
        lede="You become its owner."
        help="Creating a company deploys its own confidential tUSDC token and allowlist on Stellar testnet. Balances and payment amounts on it are encrypted; only the holder and the company's auditor can read them."
      />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim().length >= 2) void go.run();
        }}
        className="flex items-end gap-3"
      >
        <div className="flex-1">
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
        title="Set up your private account"
        lede="One step, about 10 seconds."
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
  if (err) return <div className="mx-auto max-w-xl px-6 py-16"><div className="mb-10"><Wordmark /></div><Notice tone="error">{err}</Notice></div>;
  if (!invite) return null;
  return (
    <div className="mx-auto max-w-xl px-6 py-16">
      <div className="mb-10"><Wordmark /></div>
      <h1>Join {invite.workspace_name}</h1>
      <p className="mt-2 text-ink-soft">You are invited as {invite.role}{invite.label ? ` (${invite.label})` : ""}.</p>
      {invite.accepted_by ? (
        <div className="mt-6"><Notice>This invite has already been used.</Notice></div>
      ) : identity && !asNew ? (
        <div className="mt-6 space-y-4">
          <p>
            Joining as <span className="font-medium">{identity.name}</span>.{" "}
            <button className="text-intaglio underline decoration-intaglio/35 underline-offset-[3px] hover:decoration-intaglio" onClick={() => setAsNew(true)}>Join as someone new instead</button>
          </p>
          <Button onClick={() => accept.run()} busy={accept.busy}>Accept invite</Button>
          {accept.error && <Notice tone="error">{accept.error}</Notice>}
        </div>
      ) : (
        <div className="mt-8">
          {demoFirst !== other ? (
            <section aria-labelledby="join-demo-h" className="surface rounded-xl p-5">
              <h2 id="join-demo-h" className="text-lg">Join with a demo account</h2>
              <p className="mt-1 mb-4 text-sm text-ink-soft">A testnet key kept in this browser.</p>
              <DemoAccountForm cta="Accept invite" defaultName={invite.label ?? ""} onCreate={async (n) => joinNew(createIdentity(n).publicKey)} />
            </section>
          ) : (
            <section aria-labelledby="join-wallet-h">
              <h2 id="join-wallet-h" className="text-lg">Join with your Stellar wallet</h2>
              <p className="mt-1 mb-4 text-sm text-ink-soft">Set your wallet to Testnet first.</p>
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
    </div>
  );
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
