/** The company's own expense policy: everyone reads it, the owner writes it or uploads a text file. */
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { Button, Card, Field, LoadError, PanelTitle, Sheet, Skeleton, fmtDate, inputCls, useAction, useLoad, useToast } from "./ui";

export interface CompanyPolicy { version: number; text: string; updated_at: string }
/** As on the server (company-policy.ts). */
const MAX = 10_000;

const EXAMPLE = `Meals: up to $30 a person when travelling, and up to $60 a person with a client. Say who was there.
Travel: trains, taxis and economy flights for work trips.
Hotels: up to $200 a night on work trips.
Software and office supplies needed for work are allowed.
Not allowed: alcohol, cinema, concerts, sports events, gifts, fines and personal shopping.
Team events and client evenings need a manager's approval.`;

export const usePolicy = (ws: string | undefined) => useLoad(() => (ws ? api<CompanyPolicy | null>(`/api/workspaces/${ws}/company-policy`) : Promise.resolve(null)), [ws]);

/** On Settings: the policy, or an invitation to write one. */
export function CompanyPolicyCard() {
  const { workspace } = useSession();
  const [search, setSearch] = useSearchParams();
  const [editing, setEditing] = useState(search.has("policy")); // from "Add policy" on Expenses
  const policy = usePolicy(workspace?.id);
  if (!workspace) return null;
  const isOwner = workspace.me.role === "owner";
  const p = policy.data;
  return (
    <Card as="section" aria-labelledby="policy-title">
      <PanelTitle
        id="policy-title"
        title="Expense policy"
        help="AI checks every claim against this. It rejects what the policy forbids and personal spending. If it isn't sure, a manager decides."
        aside={isOwner && policy.data !== undefined ? <Button variant="quiet" size="sm" className="max-sm:min-h-11" onClick={() => setEditing(true)}>{p ? "Edit" : "Add policy"}</Button> : undefined}
      />
      {policy.error && p === undefined ? (
        <div className="mt-3"><LoadError what="the policy" error={policy.error} onRetry={() => void policy.reload()} /></div>
      ) : p === undefined ? (
        <Skeleton className="mt-3 h-5 w-2/3" />
      ) : p ? (
        <PolicyText policy={p} />
      ) : (
        <p className="mt-2 text-sm text-ink-soft">{isOwner ? "Write what your team can spend on, or upload it as a text file." : "The owner hasn't written one yet."}</p>
      )}
      {isOwner && editing && p !== undefined ? <PolicySheet ws={workspace.id} saved={p?.text ?? ""} onClose={() => { setEditing(false); setSearch({}, { replace: true }); }} onSaved={policy.reload} /> : null}
    </Card>
  );
}

function PolicyText({ policy }: { policy: CompanyPolicy }) {
  return (
    <>
      <p tabIndex={0} aria-label="Expense policy" className="mt-2 max-h-72 overflow-y-auto text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{policy.text}</p>
      <p className="mt-2 text-xs text-ink-faint">Updated {fmtDate(policy.updated_at)}</p>
    </>
  );
}

/** On Expenses, for whoever is about to claim. */
export function PolicyReader({ open, policy, onClose }: { open: boolean; policy: CompanyPolicy; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title="Expense policy" footer={<Button variant="quiet" onClick={onClose}>Close</Button>}>
      <PolicyText policy={policy} />
    </Sheet>
  );
}

function PolicySheet({ ws, saved, onClose, onSaved }: { ws: string; saved: string; onClose: () => void; onSaved: () => Promise<unknown> }) {
  const toast = useToast();
  const [text, setText] = useState(saved);
  const [fileError, setFileError] = useState<string | null>(null);
  const save = useAction(async () => {
    await api(`/api/workspaces/${ws}/company-policy`, { method: "PUT", body: { text } });
    toast({ text: text.trim() ? "Policy saved. New claims are checked against it." : "Policy removed." });
    await onSaved();
    onClose();
  });
  const open = async (f: File | undefined) => {
    setFileError(null);
    if (!f) return;
    if (f.size > MAX * 4) return setFileError("That file is too long for a policy. Shorten it to a few pages.");
    const read = await f.text();
    // A Word file or a PDF is not text, whatever its name says.
    if (read.includes("\u0000") || read.includes("\uFFFD") || read.startsWith("%PDF")) return setFileError("That isn't a plain text file. Save it as .txt, or paste the text below.");
    setText(read.trim());
  };
  const tooLong = text.trim().length > MAX;
  return (
    <Sheet
      side
      open
      onClose={() => {
        if (!save.busy) onClose();
      }}
      title="Expense policy"
      help="Your team can read this. AI uses it to check claims, so write it plainly: what is allowed, up to how much, and what isn't."
      error={save.error}
      footer={
        <>
          <Button type="button" variant="quiet" disabled={save.busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" form="policy-form" busy={save.busy} disabled={tooLong || text.trim() === saved.trim()}>{saved && !text.trim() ? "Remove policy" : "Save"}</Button>
        </>
      }
    >
      <form id="policy-form" className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save.run(); }}>
        <Field label="Upload a text file" optional error={fileError}>
          <input type="file" accept=".txt,.md,text/plain,text/markdown" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; void open(f); }} className="block w-full text-sm text-ink-soft file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-veil file:px-3.5 file:py-1.5 file:text-sm file:font-medium file:text-ink hover:file:bg-veil-2" />
        </Field>
        <Field label="Policy" error={tooLong ? `Keep it under ${MAX.toLocaleString("en-US")} characters.` : null}>
          <textarea data-autofocus value={text} readOnly={save.busy} onChange={(e) => setText(e.target.value)} rows={14} className={`${inputCls} leading-relaxed`} placeholder="Meals up to $30 a person. No alcohol." />
        </Field>
        {!text.trim() ? <Button type="button" variant="quiet" size="sm" className="max-sm:min-h-11" onClick={() => setText(EXAMPLE)}>Start from an example</Button> : null}
      </form>
    </Sheet>
  );
}
