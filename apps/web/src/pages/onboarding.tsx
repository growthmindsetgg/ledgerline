import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { TESTNET, createWorkspaceToken, friendbotFund, generateAuditorKey, type Deployments } from "@ledgerline/core";
import { Wordmark } from "../components/brand";
import { DemoAccountForm, WalletPicker } from "../components/connect";
import { Button, Field, Input, Notice, PageHeader, TxLink, shortAddr, useAction } from "../components/ui";
import { api } from "../lib/api";
import { addWalletIdentity, createIdentity, identitySigner, listIdentities, removeIdentity, saveAuditorSecret } from "../lib/identity";
import { useSession } from "../lib/session";

/** Sign in: connect a Stellar wallet or create a demo account; returning people are listed first. */
export function Welcome() {
  const { switchIdentity } = useSession();
  const nav = useNavigate();
  const [search] = useSearchParams();
  const [ids, setIds] = useState(listIdentities());
  const [guided, setGuided] = useState(search.get("guided") === "1");
  const [pending, setPending] = useState<{ address: string; walletId: string; walletName: string } | null>(null);
  const pick = useAction((pk: string) => switchIdentity(pk));

  const enter = async (pk: string) => {
    if (guided) localStorage.setItem("ledgerline.guided", "1");
    await switchIdentity(pk);
    nav("/");
  };

  return (
    <div className="starfield relative min-h-screen">
      <header className="mx-auto flex max-w-6xl items-center justify-between px-6 py-5">
        <Link to="/" aria-label="Ledgerline home"><Wordmark /></Link>
        <Link to="/" className="text-sm text-ink-soft hover:text-ink">What is Ledgerline?</Link>
      </header>
      <main className="mx-auto max-w-6xl px-6 pt-6 pb-20">
        <h1 className="text-4xl tracking-tight sm:text-5xl">Sign in to Ledgerline</h1>
        <p className="mt-3 max-w-2xl text-lg text-ink-soft">
          Every person is a Stellar testnet account. Use your own wallet, or a demo account kept in this browser so you can play owner, employee
          and auditor side by side.
        </p>

        {ids.length > 0 && (
          <section className="mt-10 max-w-2xl" aria-labelledby="continue-h">
            <h2 id="continue-h" className="text-lg">Continue as</h2>
            <ul className="mt-3 divide-y divide-rule overflow-hidden rounded-xl border border-rule bg-sheet">
              {ids.map((i) => (
                <li key={i.publicKey} className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-lift/50">
                  <button className="flex min-h-11 items-center gap-3 text-left hover:text-intaglio" onClick={() => pick.run(i.publicKey).then(() => nav("/"))} disabled={pick.busy}>
                    <span className="flex size-8 items-center justify-center rounded-full border border-edge bg-lift text-sm font-semibold text-ink" aria-hidden>{i.name.trim().charAt(0).toUpperCase()}</span>
                    <span className="font-medium">{i.name}</span>
                    <span className="text-sm text-ink-soft tabular-nums">{shortAddr(i.publicKey)}</span>
                    <span className="rounded-full border border-rule px-2 py-0.5 text-[11px] text-ink-soft">{i.kind === "wallet" ? "wallet" : "demo"}</span>
                  </button>
                  <button
                    className="min-h-11 px-2 text-xs text-ink-soft hover:text-alert"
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

        <div className="mt-12 grid gap-10 lg:grid-cols-[1.25fr_1fr]">
          <section aria-labelledby="wallet-h">
            <h2 id="wallet-h" className="text-xl">Connect a Stellar wallet</h2>
            <p className="mt-1 mb-4 text-sm text-ink-soft">Your keys stay in your wallet. Ledgerline only sees your address and the signatures you approve.</p>
            {pending ? (
              <div className="surface rounded-xl p-5">
                <p className="text-sm text-ink-soft">
                  Connected {pending.walletName} <span className="tabular-nums text-ink">{shortAddr(pending.address)}</span>. One more thing:
                </p>
                <div className="mt-4">
                  <DemoAccountForm
                    cta="Continue"
                    hintText="Shown to your team in Ledgerline. Next, your wallet asks you to sign a sign-in message."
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

          <section aria-labelledby="demo-h" className="h-fit rounded-xl border border-rule bg-sheet p-5 sm:p-6">
            <h2 id="demo-h" className="text-xl">Use a demo account</h2>
            <p className="mt-1 mb-5 text-sm text-ink-soft">No install. Best for trying every role on one device. Testnet only: the key lives in this browser.</p>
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
          </section>
        </div>

        <section aria-labelledby="next-h" className="mt-14 max-w-3xl">
          <h2 id="next-h" className="text-lg">What happens next</h2>
          <ol className="mt-4 grid gap-5 sm:grid-cols-3">
            {[
              ["Sign in", "You sign one message to prove you hold the account. Nothing is sent on chain."],
              ["Get test funds", "New accounts are funded with testnet XLM by Friendbot; the company faucet issues tUSDC, a test dollar."],
              ["Create or join a company", "Create one and you are its owner, or open an invite link and get the role it carries."],
            ].map(([t, d], i) => (
              <li key={t} className="border-l border-rule pl-4">
                <div className="text-sm text-ink-soft tabular-nums">Step {i + 1}</div>
                <div className="mt-1 font-medium">{t}</div>
                <p className="mt-1 text-sm text-ink-soft">{d}</p>
              </li>
            ))}
          </ol>
        </section>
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
        lede="Deploys a confidential tUSDC token for your company. Balances and payment amounts on it are encrypted; you and a designated auditor can read them."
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
      <Steps steps={steps} />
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
        title="Set up your confidential wallet"
        lede={`Your keys for ${workspace.name}'s token are derived from your Stellar key in this browser. Nothing secret is sent to the server.`}
      />
      <Button onClick={() => go.run()} busy={go.busy}>Set up wallet</Button>
      <Steps steps={steps} />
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
        <div className="mt-8 space-y-10">
          <section aria-labelledby="join-wallet-h">
            <h2 id="join-wallet-h" className="text-lg">Join with your Stellar wallet</h2>
            <div className="mt-3">
              <WalletPicker
                onConnected={async (address, walletId, walletName) => {
                  const existing = listIdentities().find((i) => i.publicKey === address);
                  addWalletIdentity(existing?.name ?? invite.label ?? `${walletName} ${address.slice(-4)}`, address, walletId);
                  await joinNew(address);
                }}
              />
            </div>
          </section>
          <section aria-labelledby="join-demo-h" className="rounded-xl border border-rule bg-sheet p-5">
            <h2 id="join-demo-h" className="text-lg">Or join with a demo account</h2>
            <div className="mt-3">
              <DemoAccountForm cta="Accept invite" defaultName={invite.label ?? ""} onCreate={async (n) => joinNew(createIdentity(n).publicKey)} />
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
