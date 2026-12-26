/**
 * For the person who signs with the owner: what waits for their signature, in words made in this browser from the
 * transaction itself, never from what the server says it is.
 */
import { useEffect } from "react";
import { describeTransaction, ownersConfirmation, ownersTransaction, signatureBy, type KnownContracts, type Told } from "@ledgerline/core";
import { api } from "../lib/api";
import { confirmationParts } from "../lib/co-sign";
import { identitySigner, signMessage, type Identity } from "../lib/identity";
import { useSession, type WorkspaceInfo } from "../lib/session";
import { Button, Card, Empty, fmtDateTime, humanError, LoadError, Notice, PageHeader, sentence, SkeletonRows, useAction, useLoad, useToast } from "../components/ui";

interface Request { id: string; kind: "transaction" | "message"; payload: string; createdAt: string; expiresAt: string }
interface Waiting { owner: string | null; names?: Record<string, string>; requests: Request[] }

const known = (ws: WorkspaceInfo): KnownContracts => ({
  [ws.deployments.auditAnchor]: "app",
  [ws.deployments.auditorRegistry]: "app",
  [ws.deployments.underlying.contractId]: "dollar",
  ...(ws.sealed ? { [ws.sealed.contract]: "sealed" as const } : {}),
  [ws.contracts.policy]: "people",
  [ws.contracts.token]: "money",
});

/** What a request does, or why it must not be signed here. */
function read(r: Request, owner: string, ws: WorkspaceInfo, names: Record<string, string>): Told & { refuse?: string } {
  try {
    if (r.kind === "transaction") return describeTransaction(ownersTransaction(r.payload, owner), known(ws), (a) => names[a] ?? null);
    if (!ownersConfirmation(r.payload, owner)) return { does: [], warnings: [], refuse: "This text isn't one of the owner's confirmations, so it can't be signed here." };
    const { action, website } = confirmationParts(r.payload);
    return { does: [sentence(action)], warnings: website === location.host ? [] : [`The request names the website ${website}, and you're on ${location.host}.`] };
  } catch (e) {
    return { does: [], warnings: [], refuse: humanError(e) };
  }
}

async function secondSignature(r: Request, owner: string, me: Identity): Promise<string> {
  if (r.kind === "message") return signMessage(me, r.payload);
  const signed = ownersTransaction(await identitySigner(me).sign(ownersTransaction(r.payload, owner).toXDR()), owner);
  const mine = signatureBy(signed, me.publicKey);
  if (!mine) throw new Error("Your wallet signed with a different account. Switch it to the account you use here and try again.");
  return mine;
}

function RequestCard({ r, owner, names, workspace, identity, onDone }: { r: Request; owner: string; names: Record<string, string>; workspace: WorkspaceInfo; identity: Identity; onDone: () => void }) {
  const toast = useToast();
  const told = read(r, owner, workspace, names);
  const at = `/api/workspaces/${workspace.id}/co-sign/requests/${r.id}`;
  const sign = useAction(async () => {
    await api(`${at}/sign`, { body: { signature: await secondSignature(r, owner, identity) } });
    toast({ tone: "ok", text: "Signed. The owner's page carries on by itself." });
    onDone();
  });
  const decline = useAction(async () => {
    await api(`${at}/stop`, { method: "POST" });
    toast({ tone: "info", text: "Declined. Nothing was sent." });
    onDone();
  });
  const title = `cosign-${r.id}`;
  return (
    <Card as="section" aria-labelledby={title}>
      <h2 id={title} className="text-base font-medium text-ink">{told.does[0] ?? "A request that can't be signed"}</h2>
      {told.does.length > 1 ? (
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink">
          {told.does.slice(1).map((d, i) => <li key={i} className="[overflow-wrap:anywhere]">{d}</li>)}
        </ul>
      ) : null}
      <p className="mt-2 text-sm text-ink-soft">Asked {fmtDateTime(r.createdAt)}. Runs out {fmtDateTime(r.expiresAt)}.</p>
      {told.refuse ? <div className="mt-4"><Notice tone="error">{told.refuse}</Notice></div> : null}
      {told.warnings.length ? (
        <div className="mt-4">
          <Notice tone="warn">
            <span className="block font-medium">Talk to the owner before you sign this.</span>
            {told.warnings.map((w) => <span key={w} className="block [overflow-wrap:anywhere]">{w}</span>)}
          </Notice>
        </div>
      ) : null}
      {sign.error || decline.error ? <div className="mt-4"><Notice tone="error">{sign.error ?? decline.error}</Notice></div> : null}
      <div className="mt-5 flex flex-wrap gap-3">
        {told.refuse ? null : <Button busy={sign.busy} disabled={decline.busy} onClick={() => void sign.run()}>Sign</Button>}
        <Button variant="quiet" busy={decline.busy} disabled={sign.busy} onClick={() => void decline.run()}>Decline</Button>
      </div>
    </Card>
  );
}

export function CoSign() {
  const { identity, workspace } = useSession();
  const waiting = useLoad(() => api<Waiting>(`/api/workspaces/${workspace!.id}/co-sign/requests`), [workspace?.id]);
  const { reload } = waiting;
  // The owner is waiting at their screen, so this looks often while the page is in front.
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && void reload(), 4_000);
    return () => clearInterval(t);
  }, [reload]);
  const d = waiting.data;
  return (
    <div>
      <PageHeader title="Second signature" lede="Some owners need a second person to sign with them. Read what each request does, and sign only what you expect." />
      {!d && waiting.error ? (
        <LoadError what="the requests" error={waiting.error} onRetry={() => void reload()} />
      ) : !d ? (
        <SkeletonRows label="Loading requests" />
      ) : !d.owner ? (
        <Empty>You don't sign with the owner of this company. Only the owner can ask you to, under Settings.</Empty>
      ) : d.requests.length === 0 ? (
        <Empty>Nothing needs your signature. When the owner asks for one, it shows here by itself.</Empty>
      ) : (
        <div className="space-y-4">
          {d.requests.map((r) => <RequestCard key={r.id} r={r} owner={d.owner!} names={d.names ?? {}} workspace={workspace!} identity={identity!} onDone={() => void reload()} />)}
        </div>
      )}
    </div>
  );
}
