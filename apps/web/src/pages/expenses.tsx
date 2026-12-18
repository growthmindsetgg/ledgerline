import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { CategoryBar } from "../components/charts";
import { Amount, Button, buttonCls, Empty, Field, Info, Initials, Input, Notice, PageHeader, PanelTitle, Select, Sheet, StatusPill, Tabs, TxLink, inputCls, rowHover, tableCls, tableWrap, td, th, useAction } from "../components/ui";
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
type SubmitResult = { status: string; summary: string; checks: Check[] };
type TabId = "review" | "all";

export function Expenses() {
  const { workspace, user } = useSession();
  const [items, setItems] = useState<Expense[]>([]);
  const [claimOpen, setClaimOpen] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [result, setResult] = useState<SubmitResult | null>(null);
  const [picked, setPicked] = useState<TabId | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [keptId, setKeptId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<Expense | null>(null);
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
  const isOwner = workspace.me.role === "owner";
  const tab: TabId = picked ?? (queue.length ? "review" : "all");
  // A claim just approved leaves the queue; keep it on the review tab so its payment outcome and fallbacks stay in view.
  const rows = reviewer && tab === "review" ? items.filter((e) => queue.includes(e) || e.id === keptId) : items;
  const newClaim = (
    <Button onClick={() => { setResult(null); setClaimOpen(true); }}>New claim</Button>
  );

  return (
    <div>
      <PageHeader
        title="Expenses"
        help="Upload a receipt and the assistant fills in the claim. Your company's policy, not the assistant, decides what happens."
        actions={isOwner ? <Button variant="quiet" onClick={() => setPolicyOpen(true)}>Spending policy</Button> : undefined}
        primary={canClaim ? newClaim : undefined}
      />

      {result && (
        <div className="mb-6">
          <Notice tone={result.status === "rejected" ? "error" : result.status === "approved" ? "ok" : "info"}>
            {result.summary.replace(/\.?$/, ".")}
            {result.status === "approved" && " Paying now."}
          </Notice>
        </div>
      )}

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12 lg:gap-6">
        <div className="min-w-0 lg:col-span-8">
          {reviewer && (
            <div className="mb-4">
              <Tabs<TabId>
                label="Claims"
                value={tab}
                onChange={(t) => {
                  setPicked(t);
                  setKeptId(null);
                }}
                items={[
                  { id: "review", label: "Needs review", count: queue.length },
                  { id: "all", label: "All claims" },
                ]}
              />
            </div>
          )}

          {rows.length === 0 ? (
            reviewer && tab === "review" ? (
              <Empty>Nothing to review.</Empty>
            ) : !canClaim && workspace.me.role !== "auditor" ? (
              <Empty action={<Link to="/setup" className={buttonCls("quiet")}>Set up wallet</Link>}>No claims yet. Set up your wallet to submit one.</Empty>
            ) : (
              <Empty>No claims yet.</Empty>
            )
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    <th className={th}>Vendor</th>
                    <th className={`${th} hidden sm:table-cell`}>Date</th>
                    <th className={`${th} hidden md:table-cell`}>Category</th>
                    <th className={`${th} text-right`}>Amount</th>
                    <th className={`${th} hidden sm:table-cell`}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((e) => (
                    <ExpenseRow
                      key={e.id}
                      e={e}
                      showEmployee={e.employee_user_id !== user.id}
                      reviewer={reviewer && e.employee_user_id !== user.id}
                      open={openId === e.id}
                      onToggle={() => setOpenId((id) => (id === e.id ? null : e.id))}
                      onApproved={() => {
                        setPicked(tab);
                        setKeptId(e.id);
                        setOpenId(e.id);
                      }}
                      onReject={() => setRejecting(e)}
                      onDone={load}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <ClaimsSummary items={items} />
      </div>

      {canClaim && (
        <SubmitExpense
          open={claimOpen}
          onClose={() => setClaimOpen(false)}
          onSubmitted={(r) => {
            setResult(r);
            setClaimOpen(false);
          }}
          onDone={load}
        />
      )}
      <RejectSheet e={rejecting} onClose={() => setRejecting(null)} onDone={load} />
      {isOwner && (
        <Sheet
          side
          open={policyOpen}
          onClose={() => setPolicyOpen(false)}
          title="Spending policy"
          description={
            <span className="inline-flex items-center gap-1">
              Limits per category.
              <Info label="How the spending policy works">
                Claims over a per-claim or monthly limit are rejected outright. Claims under the auto-approve amount that pass every check are paid by
                the expense operator without review, within its on-chain allowance. Set auto-approve to 0 to review everything.
              </Info>
            </span>
          }
        >
          <PolicyEditor />
        </Sheet>
      )}
    </div>
  );
}

/** A side panel: claims by outcome, and what was paid by category, from the claims on this page. */
function ClaimsSummary({ items }: { items: Expense[] }) {
  const sum = (xs: Expense[]) => xs.reduce((a, e) => a + BigInt(e.amount), 0n);
  const waiting = items.filter((e) => e.status === "flagged");
  const paid = items.filter((e) => e.status === "paid");
  const rejected = items.filter((e) => e.status === "rejected");
  const byCategory: Record<string, string> = {};
  for (const e of paid) byCategory[e.category] = (BigInt(byCategory[e.category] ?? "0") + BigInt(e.amount)).toString();
  const line = (label: string, xs: Expense[], dot: string) => (
    <div className="flex min-h-12 items-center gap-3 border-b border-rule text-sm last:border-b-0">
      <span className={`size-1.5 shrink-0 rounded-full ${dot}`} aria-hidden />
      <dt className="flex-1 text-ink-soft">{label}</dt>
      <dd className="text-xs text-ink-faint tabular-nums">{xs.length} {xs.length === 1 ? "claim" : "claims"}</dd>
      <dd className="w-24 text-right font-medium tabular-nums"><Amount units={sum(xs)} /></dd>
    </div>
  );
  if (items.length === 0) {
    const steps = [
      ["Receipt read", "Upload a receipt or paste its text; the fields are filled in for you."],
      ["Policy checked", "Your spending policy, not the reading, decides: paid, sent to review, or rejected."],
      ["Paid privately", "The expense operator pays approved claims from its allowance, amount encrypted."],
    ];
    return (
      <section className="surface h-fit min-w-0 rounded-[14px] p-5 min-[1600px]:p-6 lg:col-span-4" aria-labelledby="claims-how">
        <PanelTitle id="claims-how" title="How a claim is decided" />
        <ol className="m-0 mt-3 list-none space-y-4 p-0">
          {steps.map(([t, d], i) => (
            <li key={t} className="flex gap-3">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-lift-2 text-xs font-medium tabular-nums text-ink-soft" aria-hidden>{i + 1}</span>
              <span>
                <span className="block text-sm font-medium">{t}</span>
                <span className="block text-[13px] leading-relaxed text-ink-soft">{d}</span>
              </span>
            </li>
          ))}
        </ol>
      </section>
    );
  }
  return (
    <section className="surface h-fit min-w-0 rounded-[14px] p-5 min-[1600px]:p-6 lg:col-span-4" aria-labelledby="claims-sum">
      <PanelTitle id="claims-sum" title="Claims so far" />
      <dl className="mt-2">
        {line("Waiting for review", waiting, "bg-warn")}
        {line("Paid", paid, "bg-ok")}
        {line("Rejected", rejected, "bg-alert")}
      </dl>
      <h3 className="mt-6 mb-4 text-[13px] font-medium text-ink-soft">Paid by category</h3>
      <CategoryBar compact data={byCategory} empty={<p className="text-sm text-ink-soft">Paid claims show up here by category.</p>} />
    </section>
  );
}

function SubmitExpense({ open, onClose, onSubmitted, onDone }: { open: boolean; onClose: () => void; onSubmitted: (r: SubmitResult) => void; onDone: () => Promise<void> }) {
  const { workspace } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [proposal, setProposal] = useState<{ uploadId: string; duplicate: boolean; extraction: Extraction } | null>(null);
  const [form, setForm] = useState({ vendor: "", amount: "", date: "", category: "other", description: "" });

  const extract = useAction(async () => {
    const fd = new FormData();
    if (file) fd.append("file", file);
    if (text.trim()) fd.append("text", text);
    const r = await api<{ uploadId: string; duplicate: boolean; extraction: Extraction }>(`/api/workspaces/${workspace!.id}/expenses/extract`, { body: fd });
    setProposal(r);
    const x = r.extraction;
    setForm({ vendor: x.vendor ?? "", amount: x.amount ?? "", date: x.date ?? "", category: x.category, description: x.description ?? "" });
  });
  const submit = useAction(async () => {
    const r = await api<SubmitResult>(`/api/workspaces/${workspace!.id}/expenses`, {
      body: { uploadId: proposal?.uploadId, ...form, description: form.description || undefined },
    });
    setForm({ vendor: "", amount: "", date: "", category: "other", description: "" });
    setProposal(null);
    setFile(null);
    setText("");
    setPasteOpen(false);
    onSubmitted(r);
    await onDone();
  });
  const x = proposal?.extraction;
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const showPaste = pasteOpen || text.length > 0;
  const close = () => {
    // The file input remounts empty when the drawer reopens, so drop the file it no longer shows.
    setFile(null);
    onClose();
  };
  const source = x ? (x.source === "claude" ? "Read by Claude" : x.source === "rules" ? "Read by the built-in text parser" : "Not read automatically") : "";

  return (
    <Sheet
      side
      open={open}
      onClose={close}
      title="New claim"
      footer={
        <>
          <Button type="button" variant="quiet" onClick={close}>Cancel</Button>
          <Button type="submit" form="new-claim-form" busy={submit.busy} disabled={!form.vendor || !(Number(form.amount) > 0) || !form.date}>Submit claim</Button>
        </>
      }
    >
      <form onSubmit={(e) => { e.preventDefault(); void extract.run(); }} className="space-y-4">
        <Field label="Receipt" hint="Image, PDF or text, up to 8 MB">
          <input type="file" accept="image/*,application/pdf,text/plain" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="block w-full text-sm text-ink-soft file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-veil file:px-3.5 file:py-1.5 file:text-sm file:font-medium file:text-ink hover:file:bg-veil-2" />
        </Field>
        {showPaste ? (
          <Field label="Receipt text">
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className={`${inputCls} font-mono text-[13px] leading-relaxed`} placeholder={"Blue Bottle Coffee\n2026-12-15\nTOTAL $18.40"} />
          </Field>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button busy={extract.busy} disabled={!file && !text.trim()}>Read receipt</Button>
          <button
            type="button"
            onClick={() => {
              if (showPaste) setText("");
              setPasteOpen(!showPaste);
            }}
            className="text-sm text-ink-soft underline decoration-ink/30 underline-offset-[3px] hover:text-ink hover:decoration-ink"
          >
            {showPaste ? "Remove pasted text" : "Paste receipt text instead"}
          </button>
        </div>
        {extract.error && <Notice tone="error">{extract.error}</Notice>}
      </form>

      <form id="new-claim-form" onSubmit={(e) => { e.preventDefault(); void submit.run(); }} className="mt-6 space-y-4 border-t border-rule pt-6">
        {x && (
          <div className="space-y-1.5 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`rounded-full px-2 py-0.5 text-xs font-medium tabular-nums ${x.confidence >= 0.8 ? "bg-ok-soft text-ok" : "bg-lift text-ink-soft"}`}>
                {Math.round(x.confidence * 100)}% confidence
              </span>
              <span className="text-xs text-ink-faint">{source}{x.source === "claude" ? ` (${x.model ?? "model"})` : ""}</span>
              <Info label="About the reading">
                Changing any field sends the claim to a reviewer.{x.notes ? ` ${x.notes}.` : ""}
              </Info>
            </div>
            {proposal?.duplicate && <p className="font-medium text-alert">This receipt was already claimed.</p>}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Vendor"><Input value={form.vendor} onChange={set("vendor")} /></Field>
          <Field label="Amount (USD)"><Input inputMode="decimal" value={form.amount} onChange={set("amount")} placeholder="0.00" /></Field>
          <Field label="Date"><Input type="date" value={form.date} onChange={set("date")} /></Field>
          <Field label="Category"><Select value={form.category} onChange={set("category")}>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</Select></Field>
        </div>
        <Field label="What was it for?"><Input value={form.description} onChange={set("description")} maxLength={200} /></Field>
        {submit.error && <Notice tone="error">{submit.error}</Notice>}
      </form>
    </Sheet>
  );
}

function ExpenseRow({
  e,
  reviewer,
  showEmployee,
  open,
  onToggle,
  onApproved,
  onReject,
  onDone,
}: {
  e: Expense;
  reviewer: boolean;
  showEmployee: boolean;
  open: boolean;
  onToggle: () => void;
  onApproved: () => void;
  onReject: () => void;
  onDone: () => Promise<void>;
}) {
  const { workspace, wallet } = useSession();
  const base = `/api/workspaces/${workspace!.id}/expenses/${e.id}`;
  const approve = useAction(async () => { await api(`${base}/approve`, { body: {} }); onApproved(); await onDone(); });
  const retry = useAction(async () => { await api(`${base}/pay`, { method: "POST" }); await onDone(); });
  const payDirect = useAction(async () => {
    const members = await api<{ user_id: string; stellar_address: string }[]>(`/api/workspaces/${workspace!.id}/members`);
    const to = members.find((m) => m.user_id === e.employee_user_id)!.stellar_address;
    const tx = await wallet!.pay(to, BigInt(e.amount));
    await api(`${base}/paid`, { body: { tx } });
    await onDone();
  });
  const err = approve.error ?? retry.error ?? payDirect.error;
  const source = { manual: "manual entry", rules: "the built-in parser", claude: "Claude", none: "manual entry" }[e.ai_source] ?? e.ai_source;
  const receipt = e.file_name === "pasted-text.txt" ? "pasted as text" : (e.file_name ?? "none");
  const detailsId = `claim-${e.id}`;

  return (
    <Fragment>
      <tr onClick={onToggle} className={`cursor-pointer ${rowHover} ${open ? "bg-lift" : ""}`}>
        <td className={`${td} h-[60px]`}>
          <span className="flex min-w-0 items-center gap-3">
            <Initials name={e.vendor} size={28} square />
            <span className="min-w-0">
              <button
                type="button"
                aria-expanded={open}
                aria-controls={detailsId}
                onClick={(ev) => { ev.stopPropagation(); onToggle(); }}
                className="block text-left font-medium text-ink"
              >
                {e.vendor}
              </button>
              <span className="block text-xs text-ink-faint">
                {showEmployee ? e.employee_name : <span className="capitalize">{e.category}</span>}
                <span className="tabular-nums sm:hidden">, {e.expense_date}</span>
              </span>
            </span>
          </span>
        </td>
        <td className={`${td} hidden whitespace-nowrap text-ink-soft tabular-nums sm:table-cell`}>{e.expense_date}</td>
        <td className={`${td} hidden text-ink-soft capitalize md:table-cell`}>{e.category}</td>
        <td className={`${td} text-right`}>
          <div className="font-medium tabular-nums"><Amount units={e.amount} /></div>
          <div className="mt-1 sm:hidden"><StatusPill status={e.status} /></div>
        </td>
        <td className={`${td} hidden sm:table-cell`}><StatusPill status={e.status} /></td>
      </tr>
      {open && (
        <tr id={detailsId} className="bg-lift">
          <td colSpan={5} className="border-b border-rule px-3 pt-1 pb-5">
            <div className="grid gap-5 md:grid-cols-2">
              <div>
                {e.decision_reason && <p className="text-ink">{e.decision_reason}</p>}
                {e.payment_error && e.status !== "paid" && <p className="mt-1 text-alert">{e.payment_error}</p>}
                {e.checks.some((c) => !c.pass) && (
                  <ul className="mt-3 space-y-1.5">
                    {e.checks.filter((c) => !c.pass).map((c) => (
                      <li key={c.rule} className="flex gap-2">
                        <span className={c.severity === "hard" ? "text-alert" : "text-warn"} aria-label="failed">{c.severity === "hard" ? "✕" : "!"}</span>
                        <span className="text-ink-soft">{c.detail}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {e.checks.some((c) => c.pass) && (
                  <details className="mt-2 text-ink-soft">
                    <summary className="cursor-pointer list-none text-sm text-ok [&::-webkit-details-marker]:hidden">✓ {e.checks.filter((c) => c.pass).length} checks passed</summary>
                    <ul className="mt-1.5 space-y-1 pl-4">
                      {e.checks.filter((c) => c.pass).map((c) => <li key={c.rule}>{c.detail}</li>)}
                    </ul>
                  </details>
                )}
              </div>
              <div className="space-y-3">
                <p className="text-xs leading-relaxed text-ink-faint">
                  Fields from {source}{e.edited ? ", edited by the employee" : ""}. Receipt {receipt}.
                  {e.decided_by_name && ` Decided by ${e.decided_by_name}.`}
                </p>
                {e.tx_hash && <p>Paid by {e.paid_via}: <TxLink hash={e.tx_hash} label="view transaction" /></p>}
                {reviewer && e.status === "flagged" && (
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => approve.run()} busy={approve.busy}>Approve and pay</Button>
                    <Button variant="danger" onClick={onReject}>Reject</Button>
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
          </td>
        </tr>
      )}
    </Fragment>
  );
}

function RejectSheet({ e, onClose, onDone }: { e: Expense | null; onClose: () => void; onDone: () => Promise<void> }) {
  const { workspace } = useSession();
  const [reason, setReason] = useState("");
  const field = useRef<HTMLInputElement>(null);
  // Runs after the Sheet has opened its dialog, so focus lands in the reason field rather than on Close.
  useEffect(() => {
    if (e) field.current?.focus();
  }, [e]);
  const reject = useAction(async (id: string) => {
    await api(`/api/workspaces/${workspace!.id}/expenses/${id}/reject`, { body: { reason } });
    await onDone();
    return true;
  });
  const close = () => {
    setReason("");
    reject.setError(null);
    onClose();
  };
  const go = async () => {
    if (!e || reason.trim().length < 2) return;
    if (await reject.run(e.id)) close();
  };
  return (
    <Sheet
      open={e !== null}
      onClose={close}
      title="Reject claim"
      description={e ? `${e.vendor}, ${e.expense_date}` : undefined}
      footer={
        <>
          <Button type="button" variant="quiet" onClick={close}>Cancel</Button>
          <Button type="submit" form="reject-claim-form" variant="danger" busy={reject.busy} disabled={reason.trim().length < 2}>Reject</Button>
        </>
      }
    >
      <form id="reject-claim-form" onSubmit={(ev) => { ev.preventDefault(); void go(); }} className="space-y-4">
        <Field label="Reason">
          <input ref={field} className={inputCls} placeholder="Reason to reject" value={reason} onChange={(ev) => setReason(ev.target.value)} />
        </Field>
        {reject.error && <Notice tone="error">{reject.error}</Notice>}
      </form>
    </Sheet>
  );
}

function PolicyEditor() {
  const { workspace } = useSession();
  const [rows, setRows] = useState<Policy[]>([]);
  const load = useCallback(async () => setRows(await api<Policy[]>(`/api/workspaces/${workspace!.id}/expense-policies`)), [workspace]);
  useEffect(() => {
    void load();
  }, [load]);
  return <div className="divide-y divide-rule">{rows.map((p) => <PolicyRow key={p.category} p={p} onDone={load} />)}</div>;
}

const POLICY_FIELDS = [
  ["perClaimMax", "Per claim"],
  ["monthlyMax", "Per month"],
  ["receiptRequiredOver", "Receipt over"],
  ["autoApproveUnder", "Auto-approve under"],
] as const;

function PolicyRow({ p, onDone }: { p: Policy; onDone: () => Promise<void> }) {
  const { workspace } = useSession();
  const fmt = (u: string) => (Number(BigInt(u)) / 1e7).toString();
  const [v, setV] = useState({ perClaimMax: fmt(p.perClaimMax), monthlyMax: fmt(p.monthlyMax), receiptRequiredOver: fmt(p.receiptRequiredOver), autoApproveUnder: fmt(p.autoApproveUnder) });
  const save = useAction(async () => { await api(`/api/workspaces/${workspace!.id}/expense-policies/${p.category}`, { method: "PUT", body: v }); await onDone(); });
  return (
    <div className="py-5 first:pt-1">
      <div className="mb-3 flex items-center justify-between gap-4">
        <h3 className="text-sm font-medium capitalize">{p.category}</h3>
        <Button variant="quiet" className="min-h-8 px-3 py-1 text-xs" busy={save.busy} onClick={() => save.run()}>Save</Button>
      </div>
      <div className="grid grid-cols-2 gap-3">
        {POLICY_FIELDS.map(([k, label]) => (
          <label key={k} className="block">
            <span className="text-xs text-ink-soft">{label}</span>
            <Input className="mt-1 text-right" inputMode="decimal" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value.replace(/[^\d.]/g, "") })} />
          </label>
        ))}
      </div>
      {save.error && <p className="mt-2 text-xs text-alert">{save.error}</p>}
    </div>
  );
}
