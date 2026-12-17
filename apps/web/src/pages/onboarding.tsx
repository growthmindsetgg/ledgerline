import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { TESTNET, createWorkspaceToken, friendbotFund, generateAuditorKey, secretSigner, type Deployments } from "@ledgerline/core";
import { Mark, OrbitSky, Wordmark } from "../components/brand";
import { Button, Field, Input, Notice, PageHeader, TxLink, shortAddr, useAction } from "../components/ui";
import { api } from "../lib/api";
import { createIdentity, listIdentities, removeIdentity, saveAuditorSecret } from "../lib/identity";
import { useSession } from "../lib/session";

/** Pick or create the person using the app on this device. */
export function Welcome() {
  const { switchIdentity } = useSession();
  const [ids, setIds] = useState(listIdentities());
  const [name, setName] = useState("");
  const create = useAction(async () => {
    const id = createIdentity(name);
    setIds(listIdentities());
    setName("");
    await switchIdentity(id.publicKey);
  });
  const pick = useAction((pk: string) => switchIdentity(pk));

  return (
    <div className="starfield relative min-h-screen overflow-hidden">
      <OrbitSky className="pointer-events-none absolute top-1/2 left-[80%] hidden w-[56rem] max-w-none -translate-x-1/2 -translate-y-1/2 xl:block" />
      <div className="relative mx-auto max-w-6xl px-6 py-14 sm:py-20">
      <div className="max-w-xl">
      <h1 className="flex items-center gap-3.5 text-[2.9rem] sm:text-6xl"><Mark size={52} />Ledgerline</h1>
      <p className="mt-5 mb-8 text-lg leading-relaxed text-ink-soft sm:text-xl">
        Payroll, expenses and treasury for a company that pays in stablecoins, with salaries and reimbursements kept confidential on Stellar.
      </p>
      <Notice>
        Runs on Stellar testnet with test dollars (tUSDC). Each person below is a Stellar key kept in this browser, so you can play owner,
        manager, employee and auditor on one device.
      </Notice>

      {ids.length > 0 && (
        <div className="mt-10">
          <h2>Continue as</h2>
          <ul className="relative mt-3 divide-y divide-rule overflow-hidden rounded-xl border border-rule bg-sheet">
            {ids.map((i) => (
              <li key={i.publicKey} className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-lift/50">
                <button className="flex items-center gap-3 text-left hover:text-intaglio" onClick={() => pick.run(i.publicKey)} disabled={pick.busy}>
                  <span className="flex size-8 items-center justify-center rounded-full border border-edge bg-lift text-sm font-semibold text-ink" aria-hidden>{i.name.trim().charAt(0).toUpperCase()}</span>
                  <span className="font-medium">{i.name}</span> <span className="text-sm text-ink-soft tabular-nums">{shortAddr(i.publicKey)}</span>
                </button>
                <button
                  className="text-xs text-ink-soft hover:text-alert"
                  onClick={() => {
                    if (confirm(`Forget ${i.name}'s key on this device? Any testnet funds it holds become unreachable.`)) {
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
        </div>
      )}

      <form
        className="mt-10 flex flex-wrap items-start gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) void create.run();
        }}
      >
        <div className="min-w-56 flex-1">
          <Field label="New person" hint="A display name. A fresh Stellar testnet key is created for them.">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Olivia (owner)" maxLength={40} />
          </Field>
        </div>
        <Button className="mt-[26px]" busy={create.busy} disabled={!name.trim()}>Add person</Button>
      </form>
      {create.error && <div className="mt-3"><Notice tone="error">{create.error}</Notice></div>}
      </div>
      </div>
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
      () => createWorkspaceToken(deployments, secretSigner(identity.secret, TESTNET), reg.auditorId, TESTNET, draft.agent),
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
  const [name, setName] = useState("");
  const [asNew, setAsNew] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api<typeof invite>(`/api/invites/${code}`).then(setInvite, (e) => setErr(e.message));
  }, [code]);
  const accept = useAction(async () => {
    let id = asNew ? null : identity;
    if (!id) {
      id = createIdentity(name || invite?.label || "New member");
      await switchIdentity(id.publicKey);
    }
    const r = await api<{ workspaceId: string; role: string }>(`/api/invites/${code}/accept`, { method: "POST" });
    const k = new URLSearchParams(location.hash.slice(1)).get("k");
    if (k && r.role === "auditor") saveAuditorSecret(id.publicKey, r.workspaceId, k);
    history.replaceState(null, "", location.pathname); // drop the key from the address bar
    await openWorkspace(r.workspaceId);
    await refresh();
    nav(r.role === "auditor" ? "/audit" : "/setup");
  });
  if (err) return <div className="mx-auto max-w-xl px-6 py-16"><div className="mb-10"><Wordmark /></div><Notice tone="error">{err}</Notice></div>;
  if (!invite) return null;
  return (
    <div className="mx-auto max-w-xl px-6 py-16">
      <div className="mb-10"><Wordmark /></div>
      <h1>Join {invite.workspace_name}</h1>
      <p className="mt-2 text-ink-soft">You are invited as {invite.role}{invite.label ? ` (${invite.label})` : ""}.</p>
      <div className="mt-6 space-y-4">
        {identity && !asNew ? (
          <p>
            Joining as <span className="font-medium">{identity.name}</span>.{" "}
            <button className="text-intaglio underline decoration-intaglio/35 underline-offset-[3px] hover:decoration-intaglio" onClick={() => setAsNew(true)}>Join as someone new instead</button>
          </p>
        ) : (
          <Field label="Your name" hint="Creates a Stellar testnet key for you in this browser.">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={invite.label ?? "Your name"} />
          </Field>
        )}
        <Button onClick={() => accept.run()} busy={accept.busy} disabled={!!invite.accepted_by}>
          Accept invite
        </Button>
        {invite.accepted_by && <Notice>This invite has already been used.</Notice>}
        {accept.error && <Notice tone="error">{accept.error}</Notice>}
      </div>
    </div>
  );
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
