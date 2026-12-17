import { useCallback, useEffect, useState } from "react";
import { Amount, Button, Field, Input, Notice, PageHeader, Section, Select, StatusPill, TxLink, inputCls, useAction } from "../components/ui";
import { api } from "../lib/api";
import { can, useSession } from "../lib/session";

const CATEGORIES = ["meals", "travel", "lodging", "software", "office", "equipment", "other"];

interface Check { rule: string; pass: boolean; severity: "hard" | "soft"; detail: string }
interface Expense {
  id: string; employee_user_id: string; employee_name: string; vendor: string; expense_date: string; amount: string; category: string;
  description: string | null; ai_source: string; edited: number; ai_confidence: number; policy_decision: string; status: string;
  decision_reason: string | null; payment_error: string | null; decided_by_name: string | null; tx_hash: string | null; paid_via: string | null; file_name: string | null; checks: Check[];
}
interface Extraction { vendor: string | null; amount: string | null; date: string | null; category: string; description: string | null; confidence: number; source: string; model?: string; notes?: string }
interface Policy { category: string; perClaimMax: string; monthlyMax: string; receiptRequiredOver: string; autoApproveUnder: string }

export function Expenses() {
  const { workspace, user } = useSession();
  const [items, setItems] = useState<Expense[]>([]);
  const ws = workspace?.id;
  const load = useCallback(async () => {
    if (ws) setItems(await api<Expense[]>(`/api/workspaces/${ws}/expenses`));
  }, [ws]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!items.some((e) => e.status === "paying")) return;
    const h = setInterval(() => void load(), 3000);
    return () => clearInterval(h);
  }, [items, load]);
  if (!workspace || !user) return null;
  const reviewer = can(workspace, "owner", "manager");
  const queue = items.filter((e) => e.status === "flagged" && e.employee_user_id !== user.id);
  const canClaim = workspace.me.role !== "auditor" && workspace.me.onchain_status === "registered";

  return (
    <div>
      <PageHeader
        title="Expenses"
        lede="Upload a receipt and the assistant fills in the claim. Your company's policy, not the assistant, decides what happens next."
      />
      {canClaim && <SubmitExpense onDone={load} />}
      {reviewer && (
        <Section title="Waiting for your review" aside={<span className="text-sm text-ink-soft">{queue.length} open</span>}>
          {queue.length === 0 ? <p className="text-ink-soft">Nothing to review.</p> : queue.map((e) => <ExpenseRow key={e.id} e={e} reviewer onDone={load} />)}
        </Section>
      )}
      <Section title={reviewer ? "All claims" : "My claims"}>
        {items.length === 0 ? <p className="text-ink-soft">No claims yet.</p> : items.map((e) => <ExpenseRow key={e.id} e={e} reviewer={reviewer && e.employee_user_id !== user.id} onDone={load} />)}
      </Section>
      {workspace.me.role === "owner" && <PolicyEditor />}
    </div>
  );
}

function SubmitExpense({ onDone }: { onDone: () => Promise<void> }) {
  const { workspace } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState("");
  const [proposal, setProposal] = useState<{ uploadId: string; duplicate: boolean; extraction: Extraction } | null>(null);
  const [form, setForm] = useState({ vendor: "", amount: "", date: "", category: "other", description: "" });
  const [result, setResult] = useState<{ status: string; summary: string; checks: Check[] } | null>(null);

  const extract = useAction(async () => {
    const fd = new FormData();
    if (file) fd.append("file", file);
    if (text.trim()) fd.append("text", text);
    const r = await api<{ uploadId: string; duplicate: boolean; extraction: Extraction }>(`/api/workspaces/${workspace!.id}/expenses/extract`, { body: fd });
    setProposal(r);
    setResult(null);
    const x = r.extraction;
    setForm({ vendor: x.vendor ?? "", amount: x.amount ?? "", date: x.date ?? "", category: x.category, description: x.description ?? "" });
  });
  const submit = useAction(async () => {
    const r = await api<{ status: string; summary: string; checks: Check[] }>(`/api/workspaces/${workspace!.id}/expenses`, {
      body: { uploadId: proposal?.uploadId, ...form, description: form.description || undefined },
    });
    setResult(r);
    setForm({ vendor: "", amount: "", date: "", category: "other", description: "" });
    setProposal(null);
    setFile(null);
    setText("");
    await onDone();
  });
  const x = proposal?.extraction;
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <Section title="New claim">
      <div className="grid gap-8 rounded-2xl border border-rule bg-sheet/60 p-5 sm:p-6 lg:grid-cols-2 lg:gap-0">
        <form onSubmit={(e) => { e.preventDefault(); void extract.run(); }} className="space-y-4 lg:border-r lg:border-rule lg:pr-8">
          <Field label="Receipt" hint="Image, PDF or text file, up to 8 MB">
            <input type="file" accept="image/*,application/pdf,text/plain" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="block w-full text-sm text-ink-soft file:mr-3 file:cursor-pointer file:rounded-lg file:border file:border-edge file:bg-lift file:px-3 file:py-1.5 file:text-sm file:text-ink hover:file:border-ink-soft" />
          </Field>
          <Field label="Or paste the receipt text">
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className={`${inputCls} font-mono text-[13px] leading-relaxed`} placeholder={"Blue Bottle Coffee\n2026-12-15\nTOTAL $18.40"} />
          </Field>
          <Button busy={extract.busy} disabled={!file && !text.trim()}>Read receipt</Button>
          {extract.error && <Notice tone="error">{extract.error}</Notice>}
        </form>

        <form onSubmit={(e) => { e.preventDefault(); void submit.run(); }} className="space-y-4 lg:pl-8">
          {x && (
            <Notice tone={x.confidence >= 0.8 ? "ok" : "info"}>
              {x.source === "claude" ? `Read by Claude (${x.model ?? "model"})` : x.source === "rules" ? "Read by the built-in text parser" : "Not read automatically"}, confidence {Math.round(x.confidence * 100)}%.
              {x.notes ? ` ${x.notes}.` : ""} Check the fields; changing any of them sends the claim to a reviewer.
              {proposal?.duplicate && <strong className="block text-alert">This receipt was already claimed.</strong>}
            </Notice>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field label="Vendor"><Input value={form.vendor} onChange={set("vendor")} /></Field>
            <Field label="Amount (USD)"><Input inputMode="decimal" value={form.amount} onChange={set("amount")} placeholder="0.00" /></Field>
            <Field label="Date"><Input type="date" value={form.date} onChange={set("date")} /></Field>
            <Field label="Category"><Select value={form.category} onChange={set("category")}>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</Select></Field>
          </div>
          <Field label="What was it for?"><Input value={form.description} onChange={set("description")} maxLength={200} /></Field>
          <Button busy={submit.busy} disabled={!form.vendor || !(Number(form.amount) > 0) || !form.date}>Submit claim</Button>
          {submit.error && <Notice tone="error">{submit.error}</Notice>}
          {result && (
            <Notice tone={result.status === "rejected" ? "error" : result.status === "approved" ? "ok" : "info"}>
              {result.summary.replace(/\.?$/, ".")}
              {result.status === "approved" && " The expense operator is paying it now."}
            </Notice>
          )}
        </form>
      </div>
    </Section>
  );
}

function ExpenseRow({ e, reviewer, onDone }: { e: Expense; reviewer: boolean; onDone: () => Promise<void> }) {
  const { workspace, wallet } = useSession();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const base = `/api/workspaces/${workspace!.id}/expenses/${e.id}`;
  const approve = useAction(async () => { await api(`${base}/approve`, { body: {} }); await onDone(); });
  const reject = useAction(async () => { await api(`${base}/reject`, { body: { reason } }); await onDone(); });
  const retry = useAction(async () => { await api(`${base}/pay`, { method: "POST" }); await onDone(); });
  const payDirect = useAction(async () => {
    const members = await api<{ user_id: string; stellar_address: string }[]>(`/api/workspaces/${workspace!.id}/members`);
    const to = members.find((m) => m.user_id === e.employee_user_id)!.stellar_address;
    const tx = await wallet!.pay(to, BigInt(e.amount));
    await api(`${base}/paid`, { body: { tx } });
    await onDone();
  });
  const err = approve.error ?? reject.error ?? retry.error ?? payDirect.error;
  return (
    <div className={`border-b border-rule ${open ? "bg-sheet/50" : ""}`}>
      <button className="grid w-full grid-cols-[1fr_auto] items-baseline gap-x-4 gap-y-1 rounded-md px-2 py-3 text-left transition-colors hover:bg-lift/40 sm:grid-cols-[1fr_auto_auto]" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>
          <span className="font-medium">{e.vendor}</span> <span className="text-sm text-ink-soft">{e.category} · {e.expense_date} · {e.employee_name}</span>
        </span>
        <Amount units={e.amount} className="font-medium" />
        <span className="col-start-2 justify-self-end sm:col-start-auto"><StatusPill status={e.status} /></span>
      </button>
      {open && (
        <div className="grid gap-4 px-2 pt-1 pb-4 text-sm md:grid-cols-2">
          <div>
            <div className="text-ink-soft">{e.decision_reason}</div>
            {e.payment_error && e.status !== "paid" && <div className="mt-1 text-alert">{e.payment_error}</div>}
            <ul className="mt-2 space-y-1">
              {e.checks.map((c) => (
                <li key={c.rule} className="flex gap-2">
                  <span className={c.pass ? "text-ok" : c.severity === "hard" ? "text-alert" : "text-seal"} aria-label={c.pass ? "passed" : "failed"}>{c.pass ? "✓" : c.severity === "hard" ? "✕" : "!"}</span>
                  <span>{c.detail}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="space-y-2">
            <div className="text-ink-soft">
              Fields from {{ manual: "manual entry", rules: "the built-in parser", claude: "Claude", none: "manual entry" }[e.ai_source] ?? e.ai_source}{e.edited ? ", edited by the employee" : ""}; receipt {e.file_name === "pasted-text.txt" ? "pasted as text" : (e.file_name ?? "none")}.
              {e.decided_by_name && ` Decided by ${e.decided_by_name}.`}
            </div>
            {e.tx_hash && <div>Paid by {e.paid_via}: <TxLink hash={e.tx_hash} label="view transaction" /></div>}
            {reviewer && e.status === "flagged" && (
              <div className="flex flex-wrap items-end gap-2">
                <Button onClick={() => approve.run()} busy={approve.busy}>Approve and pay</Button>
                <Input className="w-48" placeholder="Reason to reject" value={reason} onChange={(ev) => setReason(ev.target.value)} />
                <Button variant="danger" onClick={() => reject.run()} busy={reject.busy} disabled={reason.trim().length < 2}>Reject</Button>
              </div>
            )}
            {reviewer && (e.status === "approved" || e.status === "failed") && (
              <div className="flex flex-wrap gap-2">
                <Button variant="quiet" onClick={() => retry.run()} busy={retry.busy}>Pay with expense operator</Button>
                {workspace!.me.role === "owner" && <Button variant="quiet" onClick={() => payDirect.run()} busy={payDirect.busy}>Pay from treasury now</Button>}
              </div>
            )}
            {err && <Notice tone="error">{err}</Notice>}
          </div>
        </div>
      )}
    </div>
  );
}

function PolicyEditor() {
  const { workspace } = useSession();
  const [rows, setRows] = useState<Policy[]>([]);
  const load = useCallback(async () => setRows(await api<Policy[]>(`/api/workspaces/${workspace!.id}/expense-policies`)), [workspace]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <Section title="Spending policy">
      <p className="mb-3 max-w-2xl text-sm text-ink-soft">
        Claims over a per-claim or monthly limit are rejected outright. Claims under the auto-approve amount that pass every check are paid by the
        expense operator without review, within its on-chain allowance. Set auto-approve to 0 to review everything.
      </p>
      <div className="table-wrap"><table className="ledger min-w-[40rem]">
        <thead><tr><th>Category</th><th className="num">Per claim</th><th className="num">Per month</th><th className="num">Receipt over</th><th className="num">Auto-approve under</th><th /></tr></thead>
        <tbody>{rows.map((p) => <PolicyRow key={p.category} p={p} onDone={load} />)}</tbody>
      </table></div>
    </Section>
  );
}

function PolicyRow({ p, onDone }: { p: Policy; onDone: () => Promise<void> }) {
  const { workspace } = useSession();
  const fmt = (u: string) => (Number(BigInt(u)) / 1e7).toString();
  const [v, setV] = useState({ perClaimMax: fmt(p.perClaimMax), monthlyMax: fmt(p.monthlyMax), receiptRequiredOver: fmt(p.receiptRequiredOver), autoApproveUnder: fmt(p.autoApproveUnder) });
  const save = useAction(async () => { await api(`/api/workspaces/${workspace!.id}/expense-policies/${p.category}`, { method: "PUT", body: v }); await onDone(); });
  const cell = (k: keyof typeof v) => (
    <td className="num"><Input className="ml-auto max-w-28 min-w-20 text-right" inputMode="decimal" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value.replace(/[^\d.]/g, "") })} /></td>
  );
  return (
    <tr className="[&>td]:align-middle">
      <td className="font-medium capitalize">{p.category}</td>{cell("perClaimMax")}{cell("monthlyMax")}{cell("receiptRequiredOver")}{cell("autoApproveUnder")}
      <td className="text-right"><Button variant="quiet" className="px-2.5 py-1 text-xs" busy={save.busy} onClick={() => save.run()}>Save</Button>{save.error && <div className="text-xs text-alert">{save.error}</div>}</td>
    </tr>
  );
}
