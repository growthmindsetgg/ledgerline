import { useState } from "react";
import { coSignerOps, needsTwo, readSigning, submitOperations, type SigningRules } from "@ledgerline/core";
import { api } from "../lib/api";
import { ownerSigner } from "../lib/owner-signer";
import type { Identity } from "../lib/identity";
import { useSession, type WorkspaceInfo } from "../lib/session";
import { Button, Card, Field, LoadError, Notice, PanelTitle, Select, shortAddr, SkeletonRows, useAction, useConfirm, useLoad, useToast } from "./ui";

interface Person { userId: string; name: string; address: string }
interface Setting { signers: string[]; people: Person[]; otherCompanies: string[] }

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** Settings, for the owner: who has to sign together with them (packages/core/src/co-sign.ts). */
export function TwoPersonSigning({ identity, workspace }: { identity: Identity; workspace: WorkspaceInfo }) {
  const { refresh } = useSession();
  const toast = useToast();
  const [ask, dialog] = useConfirm();
  const [picked, setPicked] = useState<string[] | null>(null);
  const at = `/api/workspaces/${workspace.id}/co-sign`;
  const load = useLoad(async () => {
    const [setting, rules] = await Promise.all([api<Setting>(at), readSigning(identity.publicKey)]);
    // Stellar decides. If the last change went through and the answer was lost, catch up with it.
    const real = rules && needsTwo(rules) ? rules.signers.map((s) => s.key) : [];
    if (!same(real, setting.signers) && real.every((a) => setting.people.some((p) => p.address === a))) {
      await api(`${at}/refresh`, { body: { signers: real } });
      await refresh();
      return { ...setting, signers: real, rules };
    }
    return { ...setting, rules };
  }, [workspace.id, identity.publicKey], { live: false });

  const change = useAction(async (next: string[], now: SigningRules) => {
    await submitOperations(ownerSigner(identity, workspace.id, needsTwo(now)), coSignerOps(now, next));
    await api(`${at}/refresh`, { body: { signers: next } });
    setPicked(null);
    await Promise.all([refresh(), load.reload()]);
    toast({ tone: "ok", text: next.length ? "Two-person signing is on." : "Two-person signing is off." });
  });

  const d = load.data;
  const signers = d?.signers ?? [];
  const chosen = picked ?? signers;
  const name = (a: string) => d?.people.find((p) => p.address === a)?.name ?? shortAddr(a);
  const pick = (i: number, a: string) => {
    const next = [chosen[0] ?? "", chosen[1] ?? ""];
    next[i] = a;
    if (!next[0]) next[1] = "";
    setPicked(next.filter(Boolean));
  };
  const save = () =>
    ask({
      title: signers.length ? "Change who signs with you?" : "Turn on two-person signing?",
      body: (
        <span className="block space-y-3">
          <span className="block">From then on nothing leaves your account, and no company setting that needs your signature changes, until {chosen.map(name).join(" or ")} signs too.</span>
          {chosen.length === 1 ? <span className="block">If {name(chosen[0]!)} loses their key, the company's money is stuck for good. Nobody can undo that, Ledgerline included. Choosing a backup person avoids it.</span> : null}
          <span className="block">If you lose your own key, this doesn't bring it back.</span>
          {d?.otherCompanies.length ? <span className="block">It covers your other companies as well: {d.otherCompanies.join(", ")}.</span> : null}
        </span>
      ),
      yes: signers.length ? "Change" : "Turn on",
      onYes: () => void change.run(chosen, d!.rules!),
    });
  const off = () =>
    ask({
      title: "Turn off two-person signing?",
      body: `Your key alone will control the company again. ${signers.map(name).join(" or ")} has to sign this last change.`,
      yes: "Turn off",
      no: "Keep it on",
      onYes: () => void change.run([], d!.rules!),
    });

  return (
    <Card as="section" aria-labelledby="two-person-title">
      <PanelTitle
        id="two-person-title"
        title="Two-person signing"
        help="Stellar itself then asks for two signatures, so a stolen key can't move the company's money alone. Someone with your key could still sign in and read what you can read."
        aside={<span className="text-sm text-ink-soft">{d ? (signers.length ? "On" : "Off") : ""}</span>}
      />
      <p className="mt-1 max-w-[75ch] text-sm text-ink-soft">
        {signers.length
          ? `${signers.map(name).join(" or ")} signs together with you. They see what each request does before they sign.`
          : "Your key alone controls this company. Choose a person you trust, and everything you sign needs them too."}
      </p>
      {!d && load.error ? (
        <div className="mt-4"><LoadError what="this setting" error={load.error} onRetry={() => void load.reload()} /></div>
      ) : !d ? (
        <div className="mt-4"><SkeletonRows rows={1} label="Loading who signs with you" /></div>
      ) : !d.rules ? (
        <div className="mt-4"><Notice>Your account isn't open on Stellar yet.</Notice></div>
      ) : d.people.length === 0 && !signers.length ? (
        <div className="mt-4"><Notice>First add someone under Team and approve their wallet{d.otherCompanies.length ? ", in each of your companies" : ""}. Then you can choose them here.</Notice></div>
      ) : (
        <>
          <div className="mt-4 grid max-w-2xl gap-4 sm:grid-cols-2">
            {[0, 1].map((i) => (
              <Field key={i} label={i ? "Backup person" : "Signs with you"} optional={i === 1} hint={i ? "Either of the two can sign with you." : undefined}>
                <Select value={chosen[i] ?? ""} disabled={change.busy || (i === 1 && !chosen[0])} onChange={(e) => pick(i, e.target.value)}>
                  <option value="">{i ? "Nobody" : "Choose a person"}</option>
                  {[...d.people, ...signers.filter((s) => !d.people.some((p) => p.address === s)).map((s) => ({ userId: s, name: shortAddr(s), address: s }))]
                    .filter((p) => p.address !== chosen[1 - i])
                    .map((p) => <option key={p.address} value={p.address}>{p.name}</option>)}
                </Select>
              </Field>
            ))}
          </div>
          {change.error ? <div className="mt-4"><Notice tone="error" tx={change.tx}>{change.error}</Notice></div> : null}
          <div className="mt-5 flex flex-wrap gap-3">
            <Button busy={change.busy} disabled={!chosen.length || same(chosen, signers)} onClick={save}>{signers.length ? "Save change" : "Turn on"}</Button>
            {signers.length ? <Button variant="quiet" disabled={change.busy} onClick={off}>Turn off</Button> : null}
          </div>
        </>
      )}
      {dialog}
    </Card>
  );
}
