import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { formatAmount, parseAmount, type ConfidentialWallet } from "@ledgerline/core";
import {
  Amount,
  Button,
  buttonCls,
  claimStatus,
  Empty,
  Field,
  Info,
  Initials,
  Input,
  LoadError,
  Notice,
  PageHeader,
  Select,
  Sheet,
  SkeletonRows,
  StatusPill,
  Tabs,
  TxLink,
  fmtDate,
  humanError,
  inputCls,
  parseAmountInput,
  plainReason,
  rowHover,
  sentence,
  tableStill,
  tableWrap,
  td,
  th,
  txHashIn,
  useAction,
  useLoad,
  useToast,
} from "../components/ui";
import { api, apiFile } from "../lib/api";
import { fitForUpload } from "../lib/receipt-file";
import { useMedia } from "../lib/media";
import { claimPayProblem } from "../lib/pay-problem";
import { approveCheckedClaim, checkClaimForApproval, signClaim, withdrawApproval, type CheckedClaim } from "../lib/sealed";
import { can, useSession, type Role } from "../lib/session";

const CATEGORIES = ["meals", "travel", "lodging", "software", "office", "equipment", "other"];

interface Check { rule: string; pass: boolean; severity: "hard" | "soft" | "note"; detail: string }
interface Expense {
  id: string; employee_user_id: string; employee_name: string; vendor: string; expense_date: string; amount: string; category: string;
  description: string | null; ai_source: string; edited: number; ai_confidence: number; policy_decision: string; status: string;
  decision_reason: string | null; payment_error: string | null; decided_by_name: string | null; tx_hash: string | null; paid_via: string | null; file_name: string | null; checks: Check[];
  /** The address fixed when the claim was submitted (null on claims from before pinning). */
  payee_address?: string | null;
  /** Set on claims paid through the SealedPay contract: 'offered' until the claimant signs it, then 'filed'. */
  sealed_status?: "offered" | "filed" | null;
  /** Set while the receipt's amount is in another currency; the approver enters it in USD. */
  foreign_currency?: string | null;
  /** 1 when the receipt file was kept and can be opened. */
  receipt_kept?: number;
}
interface Extraction { vendor: string | null; amount: string | null; date: string | null; category: string; description: string | null; confidence: number; source: string; textFrom?: string | null; model?: string; notes?: string; risk?: { currency?: string | null } }
interface Policy { category: string; perClaimMax: string; monthlyMax: string; receiptRequiredOver: string; autoApproveUnder: string }
type SubmitResult = { id: string; status: string; summary: string; checks: Check[]; sealed?: boolean };
type TabId = "review" | "all";

/** A typed amount as a plain decimal the API accepts ("12." -> "12", ".5" -> "0.5"); "" when it is not one. */
function normAmount(text: string): string {
  const { value, error } = parseAmountInput(text);
  if (error || !value || value === ".") return "";
  return value.replace(/^\./, "0.").replace(/\.$/, "");
}

/** A typed amount in base units; null when empty, not a plain number, or zero. */
function unitsOf(text: string): bigint | null {
  const n = normAmount(text);
  if (!n) return null;
  const u = parseAmount(n);
  return u > 0n ? u : null;
}

const fmt = (units: string | bigint) => formatAmount(BigInt(units));

/** An approved claim whose payment is still being made (by the operator, right after approval). */
const money = (e: Expense) => `${fmt(e.amount)} ${e.foreign_currency ?? "tUSDC"}`;
const inFlight = (e: Expense) => e.status === "paying" || (e.status === "approved" && !e.payment_error);

/** Approved, but the payment didn't happen: someone still has to pay it, so it stays with the claims to review. */
const unpaid = (e: Expense) => e.status === "failed" || (e.status === "approved" && !!e.payment_error);

/** Why a payment didn't go out, as a sentence: the server's own messages start in lower case. */
const payProblem = (m: string, role: Role, mine: boolean) =>
  claimPayProblem(m, { role, mine }) ?? sentence(humanError(m, role)).replace(/[^.!?]$/, "$&.");

/** An owner treasury payment not recorded yet. `confirmed`: the wallet saw it succeed; otherwise it timed out unconfirmed. */
type Unrecorded = { tx: string; confirmed: boolean };

/**
 * Owner treasury payments that were sent but are not recorded yet, per claim. Kept in localStorage so a
 * reload or a tab switch never forgets the hash and offers to pay the same claim twice.
 */
function useUnrecorded(ws: string | undefined) {
  const key = `ll.unrecorded.${ws}`;
  const [map, setMap] = useState<Record<string, Unrecorded>>({});
  useEffect(() => {
    try {
      setMap(ws ? (JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, Unrecorded>) : {});
    } catch {
      setMap({});
    }
  }, [ws, key]);
  const set = useCallback(
    (id: string, tx: Unrecorded | null) =>
      setMap((m) => {
        const next = { ...m };
        if (tx) next[id] = tx;
        else delete next[id];
        if (ws) localStorage.setItem(key, JSON.stringify(next));
        return next;
      }),
    [ws, key],
  );
  return [map, set] as const;
}

export function Expenses() {
  const { workspace, user } = useSession();
  const toast = useToast();
  const [claimOpen, setClaimOpen] = useState(false);
  const [params] = useSearchParams();
  const [policyOpen, setPolicyOpen] = useState(params.get("policy") === "1"); // "Edit limits" on Company opens it
  const [picked, setPicked] = useState<TabId | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [keptIds, setKeptIds] = useState<string[]>([]);
  const [rejecting, setRejecting] = useState<Expense | null>(null);
  const [confirming, setConfirming] = useState<Expense | null>(null);
  const [approving, setApproving] = useState<Expense | null>(null);
  const ws = workspace?.id;
  const { data: items, error, reload } = useLoad(() => (ws ? api<Expense[]>(`/api/workspaces/${ws}/expenses`) : Promise.resolve([] as Expense[])), [ws]);
  const load = useCallback(async () => {
    await reload();
  }, [reload]);
  const [unrecorded, setUnrecorded] = useUnrecorded(ws);

  // Say when a payment the page was waiting on finishes.
  const seen = useRef<Map<string, Expense> | null>(null);
  useEffect(() => {
    if (!items || !user) return;
    const before = seen.current;
    seen.current = new Map(items.map((e) => [e.id, e]));
    if (!before) return;
    for (const e of items) {
      const was = before.get(e.id);
      if (!was || !inFlight(was) || inFlight(e)) continue;
      const mine = e.employee_user_id === user.id;
      // The owner paying from this browser already sees how it ends, next to the button.
      if (e.paid_via === "owner" && !mine) continue;
      if (e.status === "paid")
        toast({
          text: mine ? `You were reimbursed ${fmt(e.amount)} tUSDC for ${e.vendor}.` : `Paid ${fmt(e.amount)} tUSDC to ${e.employee_name} for ${e.vendor}.`,
          tx: e.tx_hash,
        });
      else if (e.status !== "rejected") {
        // Approved, but waiting for money or for the next try, is no alarm.
        const waits = e.status === "approved";
        toast({
          tone: waits ? "info" : "error",
          text: `${e.vendor} (${fmt(e.amount)} tUSDC) ${waits ? "is approved but not paid yet" : "was not paid"}. ${payProblem(e.payment_error ?? "The payment failed.", workspace!.me.role, mine)}`,
        });
      }
    }
  }, [items, user, toast, workspace?.me.role]);

  // Recorded (perhaps from another tab) with this very hash: nothing left to do. A claim paid by a different
  // transaction keeps the entry, because the treasury payment is then a second payment the owner must see.
  useEffect(() => {
    for (const e of items ?? []) {
      const u = unrecorded[e.id];
      if (u && e.status === "paid" && e.tx_hash === u.tx) setUnrecorded(e.id, null);
    }
  }, [items, unrecorded, setUnrecorded]);

  // The breakpoints the table's columns appear at (Tailwind's sm and xl).
  const sm = useMedia("(min-width: 40rem)");
  const xl = useMedia("(min-width: 80rem)");

  if (!workspace || !user) return null;
  const all = items ?? [];
  const reviewer = can(workspace, "owner", "manager");
  const queue = all.filter((e) => (e.status === "flagged" || unpaid(e)) && e.employee_user_id !== user.id);
  const canClaim = workspace.me.role !== "auditor" && workspace.me.onchain_status === "registered";
  const isOwner = workspace.me.role === "owner";
  // An employee sees only their own claims, with the category under the vendor instead of in a column.
  const categories = workspace.me.role !== "employee";
  const columns = !sm ? 2 : xl && categories ? 5 : 4;
  const tab: TabId = picked ?? (queue.length ? "review" : "all");
  // A claim leaves the queue once it's approved or being paid; one opened here stays on the review tab, so its progress and outcome stay in view.
  const rows = reviewer && tab === "review" ? all.filter((e) => queue.includes(e) || keptIds.includes(e.id)) : all;
  const keep = (id: string) => {
    setPicked(tab);
    setKeptIds((ids) => (ids.includes(id) ? ids : [...ids, id]));
  };
  const newClaim = <Button onClick={() => setClaimOpen(true)}>New claim</Button>;

  return (
    <div>
      <PageHeader
        title="Expenses"
        help="Claims within the limits are paid automatically. Anything unusual waits for a person."
        actions={isOwner ? <Button variant="quiet" onClick={() => setPolicyOpen(true)}>Spending limits</Button> : undefined}
        primary={canClaim ? newClaim : undefined}
      />

      {reviewer && (
        <div className="mb-4">
          <Tabs<TabId>
            label="Claims"
            value={tab}
            onChange={(t) => {
              setPicked(t);
              setKeptIds([]);
            }}
            items={[
              { id: "review", label: "Needs review", count: queue.length },
              { id: "all", label: "All claims" },
            ]}
          />
        </div>
      )}

      {error && <div className="mb-4"><LoadError what="claims" error={error} onRetry={() => void reload()} /></div>}
      {items === undefined ? (
        error ? null : <SkeletonRows rows={4} label="Loading claims" />
      ) : rows.length === 0 ? (
        reviewer && tab === "review" ? (
          <Empty>Nothing to review.</Empty>
        ) : !canClaim && workspace.me.role !== "auditor" ? (
          <Empty action={<Link to="/setup" className={buttonCls("quiet")}>Set up wallet</Link>}>No claims yet. Set up your wallet to submit one.</Empty>
        ) : (
          <Empty>No claims yet.</Empty>
        )
      ) : (
        <div className={tableWrap}>
          <table className={tableStill}>
            <thead>
              <tr>
                <th className={th}>Vendor</th>
                <th className={`${th} hidden w-28 sm:table-cell`}>Date</th>
                {categories && <th className={`${th} hidden w-28 xl:table-cell`}>Category</th>}
                <th className={`${th} w-38 text-right sm:w-32`}>Amount</th>
                <th className={`${th} hidden sm:table-cell ${reviewer ? "w-52" : "w-40"}`}>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <ExpenseRow
                  key={e.id}
                  e={e}
                  showEmployee={e.employee_user_id !== user.id}
                  reviewer={reviewer && e.employee_user_id !== user.id}
                  categories={categories}
                  columns={columns}
                  open={openId === e.id}
                  onToggle={() => {
                    keep(e.id);
                    setOpenId((id) => (id === e.id ? null : e.id));
                  }}
                  onReject={() => setRejecting(e)}
                  onApprove={() => (e.sealed_status ? setApproving(e) : setConfirming(e))}
                  onDone={load}
                  unrecorded={unrecorded[e.id] ?? null}
                  onUnrecorded={(tx) => setUnrecorded(e.id, tx)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canClaim && <SubmitExpense open={claimOpen} onClose={() => setClaimOpen(false)} onSubmitted={() => setClaimOpen(false)} onDone={load} />}
      <ApproveSheet
        e={confirming}
        onClose={() => setConfirming(null)}
        onReject={(x) => {
          setConfirming(null);
          setRejecting(x);
        }}
        onApproved={(x) => {
          keep(x.id);
          setOpenId(x.id);
        }}
        onDone={load}
      />
      <ApproveSealedSheet
        e={approving}
        onClose={() => setApproving(null)}
        onReject={(x) => {
          setApproving(null);
          setRejecting(x);
        }}
        onApproved={(x) => {
          keep(x.id);
          setOpenId(x.id);
        }}
        onDone={load}
      />
      {/* After the two review windows: it takes over from them, and closing it has to put the focus back on the row. */}
      <RejectSheet e={rejecting} onClose={() => setRejecting(null)} onDone={load} />
      {isOwner && (
        <Sheet
          side
          open={policyOpen}
          onClose={() => setPolicyOpen(false)}
          title="Spending limits"
          help="Per person. A claim over a limit is rejected."
        >
          <PolicyEditor />
        </Sheet>
      )}
    </div>
  );
}

/** What one person may have approved without a manager in a month, across every category (null: no total), and how much of it the caller has used. */
interface AutoMonth { monthMax: string | null; used: string }

/** Every claim the limits allow is approved without a manager. The same test as packages/core/src/policy.ts. */
const withinBudgetAuto = (p: Policy) => BigInt(p.autoApproveUnder) > 0n && BigInt(p.autoApproveUnder) >= BigInt(p.perClaimMax);

/** One line under the claim form: the limits, then, once there is an amount, what happens to it or what it still needs. */
function whatNext(p: Policy, auto: AutoMonth | undefined, units: bigint | null, hasFile: boolean, unread: boolean, isOwner: boolean, currency: string | null) {
  if (!units) return `${sentence(p.category)}: up to ${fmt(p.perClaimMax)} a claim, ${fmt(p.monthlyMax)} a month.`;
  if (units > BigInt(p.perClaimMax)) return null; // the amount field already says it is over the limit
  if (isOwner) return "A manager or another owner has to approve your own claims.";
  if (currency) return `This receipt is in ${currency}, so a manager checks the amount in dollars.`;
  if (units > BigInt(p.receiptRequiredOver) && !hasFile) return "Attach a photo or PDF of the receipt, or a manager has to check this one.";
  if (units > BigInt(p.receiptRequiredOver) && unread) return "We couldn't read the amount on this receipt, so a manager checks this one.";
  if (units >= BigInt(p.autoApproveUnder) && !withinBudgetAuto(p)) return "A manager checks this one.";
  if (auto && auto.monthMax !== null && BigInt(auto.used) + units > BigInt(auto.monthMax)) return "You've reached what is paid automatically each month, so a manager checks this one.";
  return "Paid automatically, unless something looks wrong.";
}

const EMPTY_FORM = { vendor: "", amount: "", date: "", category: "other", description: "" };

export function SubmitExpense({ open, onClose, onSubmitted, onDone }: { open: boolean; onClose: () => void; onSubmitted: () => void; onDone: () => Promise<void> }) {
  const { workspace, wallet } = useSession();
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [proposal, setProposal] = useState<{ uploadId: string; duplicate: boolean; extraction: Extraction } | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [tried, setTried] = useState(false);
  const policies = useLoad(() => api<Policy[]>(`/api/workspaces/${workspace!.id}/expense-policies`), [workspace?.id]);
  // Read again each time the form opens: every automatic claim uses some of it up.
  const auto = useLoad(() => api<AutoMonth>(`/api/workspaces/${workspace!.id}/auto-approval`), [workspace?.id, open]);

  const upload = async (f: File | null) => {
    const fd = new FormData();
    if (f) fd.append("file", await fitForUpload(f));
    if (text.trim()) fd.append("text", text);
    const r = await api<{ uploadId: string; duplicate: boolean; extraction: Extraction }>(`/api/workspaces/${workspace!.id}/expenses/extract`, { body: fd });
    setProposal(r);
    return r;
  };
  /** Reads the receipt and fills in what it found; anything it couldn't read keeps what was typed. */
  const extract = useAction(async (f: File | null) => {
    const x = (await upload(f)).extraction;
    setForm((was) => ({
      vendor: x.vendor ?? was.vendor,
      amount: x.amount ?? was.amount,
      date: x.date ?? was.date,
      category: x.source === "none" ? was.category : x.category,
      description: x.description ?? was.description,
    }));
  });
  const units = unitsOf(form.amount);
  const policy = policies.data?.find((p) => p.category === form.category);
  const amountParse = parseAmountInput(form.amount).error;
  const errors = {
    vendor: form.vendor.trim() ? null : "Enter the vendor.",
    amount: amountParse ?? (units ? null : "Enter the amount, above 0."),
    date: form.date ? null : "Enter the date on the receipt.",
  };
  // The amount as printed, in another currency: the limits are in dollars, so they wait until somebody enters it in dollars.
  const currency = proposal?.extraction.risk?.currency ?? null;
  const foreign = currency && units && proposal?.extraction.amount && units === unitsOf(proposal.extraction.amount) ? currency : null;
  const overLimit = units && policy && !foreign && units > BigInt(policy.perClaimMax) ? `Over the ${policy.category} limit of ${fmt(policy.perClaimMax)} tUSDC per claim. This claim will be rejected.` : null;
  const submit = useAction(async () => {
    // A receipt that was added but never read still goes with the claim.
    const receipt = proposal ?? (file || text.trim() ? await upload(file) : null);
    const r = await api<SubmitResult>(`/api/workspaces/${workspace!.id}/expenses`, {
      body: { uploadId: receipt?.uploadId, ...form, amount: normAmount(form.amount), description: form.description || undefined },
    });
    const what = `${form.vendor}, ${fmt(units!)} tUSDC.`;
    if (r.sealed) await signSubmitted(r.id, units!, what, wallet);
    else toast({
      tone: r.status === "rejected" ? "error" : r.status === "approved" ? "ok" : "info",
      text: `${what} ${r.summary.replace(/\.?$/, ".")}${r.status === "approved" ? " Paying now." : ""}`,
    });
    setForm(EMPTY_FORM);
    setTried(false);
    setProposal(null);
    setFile(null);
    setText("");
    setPasteOpen(false);
    onSubmitted();
    await onDone();
  });
  /** The claim is saved either way: if signing fails or is declined, the row offers it again. */
  async function signSubmitted(id: string, amount: bigint, what: string, w: ConfidentialWallet | null) {
    try {
      if (!w) throw new Error("Unlock your wallet first.");
      const tx = await signClaim(w, workspace!, id, amount);
      toast({ text: `${what} Signed and sent for review.`, tx });
    } catch (e) {
      toast({ tone: "error", text: `${what} Saved, but not sent yet: ${humanError(e)} Open it and choose Sign and send.` });
    }
  }
  const x = proposal?.extraction;
  // What the reader noticed (a refund, another currency); how it read the file is of no use here.
  const notes = sentence((x?.notes ?? "").split("; ").filter((n) => !/text layer/i.test(n)).join("; "));
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const showPaste = pasteOpen || text.length > 0;
  const close = () => {
    // The file input remounts empty when the drawer reopens, so drop the file it no longer shows, and its reading.
    if (file) setProposal(null);
    setFile(null);
    onClose();
  };
  const show = (k: keyof typeof errors) => (k === "amount" && amountParse ? amountParse : tried ? errors[k] : null);

  return (
    <Sheet
      side
      open={open}
      onClose={close}
      title="New claim"
      footer={
        <>
          <Button type="button" variant="quiet" onClick={close}>Cancel</Button>
          <Button type="submit" form="new-claim-form" busy={submit.busy}>Submit claim</Button>
        </>
      }
    >
      <form onSubmit={(e) => { e.preventDefault(); if (text.trim()) void extract.run(file); }} className="space-y-4">
        <Field label="Receipt" hint="Photo, or a PDF up to 4 MB. Whoever reviews your claim, and the company auditor, can open it.">
          <input type="file" accept="image/*,application/pdf,text/plain" onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); setProposal(null); if (f) void extract.run(f); }} className="block w-full text-sm text-ink-soft file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-veil file:px-3.5 file:py-1.5 file:text-sm file:font-medium file:text-ink hover:file:bg-veil-2" />
        </Field>
        {showPaste ? (
          <Field label="Receipt text">
            <textarea autoFocus value={text} onChange={(e) => { setText(e.target.value); setProposal(null); }} rows={4} className={`${inputCls} font-mono text-[13px] leading-relaxed`} placeholder={"Blue Bottle Coffee\n2026-12-15\nTOTAL $18.40"} />
          </Field>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          {showPaste ? <Button variant="quiet" busy={extract.busy} disabled={!text.trim()}>Read receipt</Button> : null}
          <button
            type="button"
            onClick={() => {
              if (showPaste) {
                setText("");
                if (text) setProposal(null);
              }
              setPasteOpen(!showPaste);
            }}
            className="text-sm text-ink-soft underline decoration-ink/30 underline-offset-[3px] hover:text-ink hover:decoration-ink"
          >
            {showPaste ? "Remove pasted text" : "Paste receipt text instead"}
          </button>
        </div>
        {extract.busy && <p role="status" className="text-sm text-ink-soft">Reading the receipt…</p>}
        {extract.error && <Notice tone="error">{extract.error}</Notice>}
      </form>

      <form
        id="new-claim-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setTried(true);
          if (!errors.vendor && !errors.amount && !errors.date) void submit.run();
        }}
        className="mt-6 space-y-4 border-t border-rule pt-6"
      >
        {x && (
          <div className="space-y-1.5 text-sm">
            <p className="flex flex-wrap items-center gap-1.5 text-ink-soft">
              {x.source === "none" ? "Receipt attached. Fill in the details." : "Read from the receipt. Check the details."}
              {notes ? <Info label="About the reading">{notes}.</Info> : null}
            </p>
            {proposal?.duplicate && <p className="font-medium text-alert">This receipt was already claimed.</p>}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Vendor" error={show("vendor")}><Input value={form.vendor} onChange={set("vendor")} /></Field>
          <Field label="Amount (tUSDC)" error={show("amount") ?? overLimit}><Input inputMode="decimal" value={form.amount} onChange={set("amount")} placeholder="0.00" /></Field>
          <Field label="Date" error={show("date")}><Input type="date" value={form.date} onChange={set("date")} /></Field>
          <Field label="Category"><Select value={form.category} onChange={set("category")}>{CATEGORIES.map((c) => <option key={c} value={c}>{sentence(c)}</option>)}</Select></Field>
        </div>
        {foreign ? (
          <p className="-mt-1 text-xs text-ink-soft">This receipt is in {foreign}. Whoever approves it enters the amount in dollars.</p>
        ) : policy ? (
          <p className="-mt-1 text-xs text-ink-faint empty:hidden">{whatNext(policy, auto.data, units, !!file, !!x && (!x.amount || x.textFrom === "typed"), workspace?.me.role === "owner", currency)}</p>
        ) : policies.error ? (
          <p className="-mt-1 text-xs text-ink-faint">Couldn't load the spending limits. They still apply.</p>
        ) : null}
        <Field label="What was it for?" optional><Input value={form.description} onChange={set("description")} maxLength={200} /></Field>
        {submit.error && <Notice tone="error">{submit.error}</Notice>}
      </form>
    </Sheet>
  );
}

function ExpenseRow({
  e,
  reviewer,
  showEmployee,
  categories,
  columns,
  open,
  onToggle,
  onReject,
  onApprove,
  onDone,
  unrecorded,
  onUnrecorded,
}: {
  e: Expense;
  reviewer: boolean;
  showEmployee: boolean;
  /** Whether the table has a Category column. */
  categories: boolean;
  /** How many columns are on screen, so the opened part spans them and no more. */
  columns: number;
  open: boolean;
  onToggle: () => void;
  onReject: () => void;
  /** Opens the confirmation: nothing is approved from the list in one click. */
  onApprove: () => void;
  onDone: () => Promise<void>;
  unrecorded: Unrecorded | null;
  onUnrecorded: (u: Unrecorded | null) => void;
}) {
  const { workspace, wallet, identity } = useSession();
  const toast = useToast();
  const base = `/api/workspaces/${workspace!.id}/expenses/${e.id}`;
  const amount = fmt(e.amount);
  const [notFound, setNotFound] = useState(false);
  const sealed = !!e.sealed_status;
  const unsigned = e.sealed_status === "offered" && e.status === "flagged";
  const mine = !showEmployee;
  const sign = useAction(async () => {
    if (!wallet) throw new Error("Unlock your wallet first.");
    const tx = await signClaim(wallet, workspace!, e.id, BigInt(e.amount));
    toast({ text: `Signed ${e.vendor}, ${amount} tUSDC, and sent it for review.`, tx });
    await onDone();
  });
  const retry = useAction(async () => {
    await api(`${base}/pay`, { method: "POST" });
    toast({ tone: "info", text: `Paying ${e.vendor}, ${amount} tUSDC.` });
    await onDone();
  });
  // Record an owner treasury payment. The money has already moved, so a failure here keeps the hash and offers
  // "Record again"; it never marks the claim failed or offers to pay it a second time.
  const record = useAction(async (tx: string) => {
    setNotFound(false);
    try {
      await api(`${base}/paid`, { body: { tx } });
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      if (/transaction failed on chain/i.test(m)) {
        onUnrecorded(null); // the transfer failed, so nothing was paid and it can be paid again
        await onDone();
        throw new Error("That payment failed on chain, so nothing was paid. You can pay this claim again.");
      }
      if (/expense is paid/i.test(m)) {
        await onDone(); // recorded meanwhile: the page compares the recorded hash with this one
        return;
      }
      if (/not found on chain/i.test(m)) {
        setNotFound(true);
        throw new Error("The network hasn't confirmed this payment yet. Check the transaction link, then choose Record again.");
      }
      throw err;
    }
    onUnrecorded(null);
    toast({ text: `Paid ${amount} tUSDC to ${e.employee_name} for ${e.vendor} from the treasury.`, tx });
    await onDone();
  });
  const payDirect = useAction(async () => {
    const members = await api<{ user_id: string; stellar_address: string | null }[]>(`/api/workspaces/${workspace!.id}/members`);
    // Pay the address fixed when the claim was submitted; older claims fall back to the member's wallet.
    const to = e.payee_address ?? members.find((m) => m.user_id === e.employee_user_id)?.stellar_address;
    if (!to) throw new Error(`${e.employee_name} is no longer a member with a wallet here, so the treasury can't pay this claim. Reject it, or pay them outside Ledgerline.`);
    // Claims it, so nothing else pays it meanwhile. An earlier payment may have landed with its answer lost: then it is paid already.
    const now = await api<{ status: string }>(`${base}/direct`, { method: "POST" });
    if (now.status === "paid") {
      toast({ text: `${e.vendor} had already been paid. It's marked paid now.` });
      return onDone();
    }
    let tx: string;
    try {
      tx = await wallet!.pay(to, BigInt(e.amount), (sent) => api(`${base}/direct/sent`, { body: sent }).then(() => {}));
    } catch (err) {
      await api(`${base}/direct/failed`, { body: {} }).catch((x) => console.error(x));
      void onDone();
      // A confirmation timeout carries the hash of a transfer that may still land: keep it, so nobody pays twice.
      // "failed on-chain" means nothing moved.
      const h = txHashIn(err);
      if (h && !/failed on-chain/i.test(err instanceof Error ? err.message : String(err))) onUnrecorded({ tx: h, confirmed: false });
      throw err;
    }
    onUnrecorded({ tx, confirmed: true });
    await record.run(tx);
  });
  const err = sign.error ?? retry.error ?? payDirect.error ?? record.error;
  const receipt = e.file_name === "pasted-text.txt" ? "Receipt pasted as text." : e.file_name ? `Receipt: ${e.file_name}.` : "No receipt attached.";
  const detailsId = `claim-${e.id}`;
  // While the payment is being recorded this is a normal step, not a problem to warn about.
  const kept = payDirect.busy ? null : unrecorded;
  const canPay = !kept && (e.status === "approved" || e.status === "failed");
  const recordable = e.status === "approved" || e.status === "failed" || (e.status === "paying" && e.paid_via === "owner");
  const dismiss = () => {
    onUnrecorded(null);
    record.setError(null);
    payDirect.setError(null);
    setNotFound(false);
  };
  const reason = (e.status === "rejected" || e.status === "flagged") && e.decision_reason ? plainReason(e.decision_reason) : null;
  const status = kept ? (
    <span className="inline-flex h-5 items-center gap-1.5 rounded-full bg-warn-soft px-2 text-xs font-medium whitespace-nowrap text-warn before:size-1.5 before:rounded-full before:bg-warn before:content-['']">
      {!recordable ? "Check payment" : kept.confirmed ? "Not recorded" : "Not confirmed"}
    </span>
  ) : (
    <StatusPill status={claimStatus(e)} />
  );

  return (
    <Fragment>
      <tr onClick={onToggle} className={`cursor-pointer ${rowHover} ${open ? "bg-lift" : ""}`}>
        <td className={`${td} h-[60px]`}>
          <span className="flex min-w-0 items-center gap-3">
            <Initials name={e.vendor} size={28} square />
            <span className="min-w-0 wrap-anywhere">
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
                {showEmployee && categories && <span className="hidden capitalize sm:inline xl:hidden">, {e.category}</span>}
                <span className="tabular-nums sm:hidden">, {fmtDate(e.expense_date)}</span>
              </span>
              {reason &&
                (e.status === "rejected" ? (
                  // In full: this is the answer the person who claimed it is looking for.
                  <span className="mt-0.5 block max-w-[34rem] text-[13px] leading-snug text-alert">
                    Rejected{e.decided_by_name ? ` by ${e.decided_by_name}` : ""}: {reason}
                  </span>
                ) : open ? null : (
                  <span className="mt-0.5 block max-w-[34rem] text-xs leading-snug text-ink-soft">{reason}</span>
                ))}
            </span>
          </span>
        </td>
        <td className={`${td} hidden whitespace-nowrap text-ink-soft tabular-nums sm:table-cell`}>{fmtDate(e.expense_date)}</td>
        {categories && <td className={`${td} hidden text-ink-soft capitalize xl:table-cell`}>{e.category}</td>}
        <td className={`${td} text-right`}>
          <div className="font-medium tabular-nums"><Amount units={e.amount} />{e.foreign_currency && ` ${e.foreign_currency}`}</div>
          <div className="mt-1 sm:hidden">{status}</div>
        </td>
        <td className={`${td} hidden sm:table-cell`}>
          <span className="flex flex-wrap items-center gap-2">
            {status}
            {reviewer && e.status === "flagged" && !open && !unsigned && (
              <Button size="sm" variant="quiet" onClick={(ev) => { ev.stopPropagation(); onApprove(); }}>Review</Button>
            )}
          </span>
        </td>
      </tr>
      {open && (
        <tr id={detailsId} className="bg-lift">
          <td colSpan={columns} className="border-b border-rule px-3 pt-1 pb-5">
            <div className="grid gap-5 md:grid-cols-2">
              <div>
                {/* A rejection is in the row above, a held claim's reasons are the checks listed below, and the server's default note says nothing new. */}
                {e.decision_reason && !/^approved by supervisor$/i.test(e.decision_reason) && e.status !== "rejected" && !(e.status === "flagged" && e.checks.some((c) => !c.pass && c.severity !== "note")) && (
                  <p className="text-ink">{plainReason(e.decision_reason)}</p>
                )}
                {e.payment_error && unpaid(e) && !kept && <p className={`mt-1 ${e.status === "failed" ? "text-alert" : "text-warn"}`}>{payProblem(e.payment_error, workspace!.me.role, mine)}</p>}
                {e.checks.some((c) => !c.pass) && (
                  <ul className="mt-3 space-y-1.5">
                    {e.checks.filter((c) => !c.pass).map((c) => (
                      <li key={c.rule} className="flex gap-2">
                        <span className={c.severity === "hard" ? "text-alert" : c.severity === "soft" ? "text-warn" : "text-ink-faint"} aria-label={c.severity === "note" ? "note" : "failed"}>{c.severity === "hard" ? "✕" : c.severity === "soft" ? "!" : "·"}</span>
                        <span className="text-ink-soft">{sentence(c.detail)}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {e.checks.some((c) => c.pass) && (
                  <details className="mt-2 text-ink-soft">
                    <summary className="cursor-pointer list-none text-sm text-ok [&::-webkit-details-marker]:hidden">✓ {e.checks.filter((c) => c.pass).length} checks passed</summary>
                    <ul className="mt-1.5 space-y-1 pl-4">
                      {e.checks.filter((c) => c.pass).map((c) => <li key={c.rule}>{sentence(c.detail)}</li>)}
                    </ul>
                  </details>
                )}
              </div>
              <div className="space-y-3">
                <p className="text-xs leading-relaxed text-ink-faint">
                  {receipt}
                  {e.decided_by_name && ` Decided by ${e.decided_by_name}.`}
                </p>
                <ReceiptButton e={e} />
                {e.tx_hash && <p><TxLink hash={e.tx_hash} label="View payment" /></p>}
                {kept && (
                  <div role="status" className="rounded-xl border border-warn/30 bg-warn-soft px-3.5 py-2.5 text-sm">
                    {!recordable ? (
                      <>
                        <p className="font-medium text-warn">{e.status === "paid" ? (kept.confirmed ? "Paid twice" : "Check for a second payment") : "Treasury payment on a rejected claim"}</p>
                        <p className="mt-0.5 text-ink-soft">
                          {e.status === "paid" ? (
                            <>
                              This claim is already marked paid (<TxLink hash={e.tx_hash} label="transaction" />), and the treasury{" "}
                              {kept.confirmed ? `also sent ${amount} tUSDC` : "also sent a payment the network hadn't confirmed"} (<TxLink hash={kept.tx} label="transaction" />).{" "}
                              {kept.confirmed ? `Settle the extra payment with ${e.employee_name} outside Ledgerline.` : "Check whether it went through."}
                            </>
                          ) : (
                            <>
                              The treasury {kept.confirmed ? `sent ${amount} tUSDC to ${e.employee_name}` : "sent a payment the network hadn't confirmed"} (<TxLink hash={kept.tx} label="transaction" />) and the claim is now rejected.{" "}
                              {kept.confirmed ? "Settle it with them outside Ledgerline." : "Check whether it went through."}
                            </>
                          )}
                        </p>
                        <div className="mt-2"><Button size="sm" variant="ghost" onClick={dismiss}>Dismiss</Button></div>
                      </>
                    ) : (
                      <>
                        <p className="font-medium text-warn">{kept.confirmed ? "Paid, but not recorded here yet" : "Sent, not confirmed yet"}</p>
                        <p className="mt-0.5 text-ink-soft">
                          {kept.confirmed
                            ? `The treasury sent ${amount} tUSDC to ${e.employee_name}. Don't pay it again. Choose Record again to mark it paid.`
                            : `A payment of ${amount} tUSDC to ${e.employee_name} was sent but the network hadn't confirmed it. Check the transaction before paying again.`}{" "}
                          <TxLink hash={kept.tx} label="View transaction" />
                        </p>
                        {workspace!.me.role === "owner" && (
                          <div className="mt-2 flex flex-wrap gap-2">
                            <Button size="sm" variant="quiet" busy={record.busy} onClick={() => void record.run(kept.tx)}>Record again</Button>
                            {!kept.confirmed && notFound && (
                              <Button size="sm" variant="ghost" onClick={dismiss}>Not on the explorer? Clear it</Button>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
                {unsigned && (
                  <p className="text-ink-soft">
                    {mine ? "Not sent yet. Sign it with your wallet to send it for review." : `Waiting for ${e.employee_name} to sign this claim.`}
                  </p>
                )}
                {unsigned && mine && <Button onClick={() => sign.run()} busy={sign.busy}>Sign and send</Button>}
                {reviewer && sealed && !unsigned && e.status === "flagged" && (
                  <p className="text-xs leading-relaxed text-ink-soft">
                    Sealed claim: you'll see the exact amount and address before you sign.
                  </p>
                )}
                {reviewer && e.status === "flagged" && (
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={onApprove} disabled={unsigned}>Approve and pay</Button>
                    <Button variant="danger" onClick={onReject}>Reject</Button>
                  </div>
                )}
                {reviewer && canPay && (
                  <div className="flex flex-wrap gap-2">
                    <Button variant="danger" onClick={onReject} disabled={retry.busy || payDirect.busy}>Reject</Button>
                    <Button variant="quiet" onClick={() => retry.run()} busy={retry.busy} disabled={payDirect.busy}>{sealed ? "Pay approved claim" : "Pay from set-aside money"}</Button>
                    {workspace!.me.role === "owner" && !sealed && <Button variant="quiet" onClick={() => payDirect.run()} busy={payDirect.busy} disabled={retry.busy}>Pay from treasury now</Button>}
                  </div>
                )}
                {payDirect.busy && (
                  <p role="status" className="text-xs text-ink-soft">
                    Paying privately. This takes about half a minute; keep this page open.
                    {identity?.kind === "wallet" && " Your wallet may ask you to approve twice: once to collect money you received, once to pay."}
                  </p>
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

/**
 * Approving a sealed claim: the browser opens the claim on chain and checks it pays the claimant's
 * owner-approved wallet, then shows the approver the amount and the full address. Only "Sign approval"
 * signs, and only the claim that was checked.
 */
/** Opens the receipt beside what was claimed. Nothing for claims whose file wasn't kept. */
function ReceiptButton({ e }: { e: Expense }) {
  const { workspace } = useSession();
  const [file, setFile] = useState<{ url: string; image: boolean } | null>(null);
  const open = useAction(async () => {
    const blob = await apiFile(`/api/workspaces/${workspace!.id}/expenses/${e.id}/receipt`);
    setFile({ url: URL.createObjectURL(blob), image: blob.type.startsWith("image/") });
  });
  useEffect(() => () => { if (file) URL.revokeObjectURL(file.url); }, [file]);
  if (!e.receipt_kept) return null;
  return (
    <div onClick={(ev) => ev.stopPropagation()}>
      <Button size="sm" variant="quiet" busy={open.busy} onClick={() => void open.run()}>Open receipt</Button>
      {open.error && <p role="alert" className="mt-1.5 text-sm text-alert">{open.error}</p>}
      <Sheet
        open={!!file}
        onClose={() => setFile(null)}
        title={`Receipt for ${e.vendor}`}
        description={<>Claimed: <Amount units={e.amount} />{e.foreign_currency ? ` ${e.foreign_currency}` : " tUSDC"}, dated {fmtDate(e.expense_date)}.</>}
      >
        {file?.image && <img src={file.url} alt={`Receipt sent with the ${e.vendor} claim`} className="mx-auto max-h-[60vh] max-w-full rounded-lg" />}
        {file && !file.image && (
          <a href={file.url} target="_blank" rel="noopener" className={buttonCls("primary")}>Open the PDF in a new tab</a>
        )}
      </Sheet>
    </div>
  );
}

function ApproveSealedSheet({ e, onClose, onReject, onApproved, onDone }: { e: Expense | null; onClose: () => void; onReject: (e: Expense) => void; onApproved: (e: Expense) => void; onDone: () => Promise<void> }) {
  const { workspace, wallet } = useSession();
  const toast = useToast();
  const [checked, setChecked] = useState<CheckedClaim | null>(null);
  const showing = useRef<string | null>(null);
  const check = useAction(async (x: Expense) => {
    if (!wallet) throw new Error("Unlock your wallet first: approving a sealed claim takes your signature.");
    const c = await checkClaimForApproval(wallet, workspace!, x);
    if (showing.current === x.id) setChecked(c); // never show one claim's check under another
  });
  const { run: runCheck, setError: setCheckError } = check;
  useEffect(() => {
    showing.current = e?.id ?? null;
    setChecked(null);
    setCheckError(null);
    if (e) void runCheck(e);
  }, [e]); // runCheck is recreated each render; the check runs once per claim opened
  const sign = useAction(async (x: Expense, c: CheckedClaim) => {
    await approveCheckedClaim(wallet!, workspace!, c);
    await api(`/api/workspaces/${workspace!.id}/expenses/${x.id}/approve`, { body: {} });
    toast({ tone: "info", text: `Approved ${x.vendor}, ${fmt(x.amount)} tUSDC. It's being paid now.` });
    onApproved(x);
    await onDone();
    return true;
  });
  const close = () => {
    if (sign.busy) return;
    setChecked(null);
    sign.setError(null);
    onClose();
  };
  return (
    <Sheet open={e !== null} onClose={close} title="Review sealed claim" description={e ? `${e.vendor}, ${fmtDate(e.expense_date)}` : undefined}>
      {e && (
        <div className="space-y-4">
          <ReceiptButton e={e} />
          {check.busy && <p role="status" className="text-sm text-ink-soft">Checking the claim…</p>}
          {check.error && <Notice tone="error">{check.error}</Notice>}
          {checked && (
            <>
              <p className="text-sm text-ink">
                Pays <span className="font-medium tabular-nums">{fmt(checked.amount)} tUSDC</span> to {checked.claimant}&rsquo;s wallet:
              </p>
              <div className="well rounded-[10px] px-3 py-2.5 font-mono text-xs leading-relaxed break-all text-ink">{checked.payee}</div>
              <p className="text-xs leading-relaxed text-ink-soft">
                This is the wallet the owner approved for {checked.claimant}. Once you sign, exactly this amount is paid to it, once.
              </p>
            </>
          )}
          {sign.error && <Notice tone="error">{sign.error}</Notice>}
          <div className="flex flex-wrap gap-2">
            <Button busy={sign.busy} disabled={!checked} onClick={async () => { if (checked && (await sign.run(e, checked))) close(); }}>Sign approval</Button>
            <Button variant="danger" disabled={sign.busy} onClick={() => { close(); onReject(e); }}>Reject</Button>
          </div>
        </div>
      )}
    </Sheet>
  );
}

/**
 * The last look before a claim is paid: who gets how much, and every warning in full. A receipt in another
 * currency is paid at the USD amount entered here, since the number on it is not dollars.
 */
function ApproveSheet({ e, onClose, onReject, onApproved, onDone }: { e: Expense | null; onClose: () => void; onReject: (e: Expense) => void; onApproved: (e: Expense) => void; onDone: () => Promise<void> }) {
  const { workspace } = useSession();
  const toast = useToast();
  const [usd, setUsd] = useState("");
  const typed = parseAmountInput(usd);
  const usdError = usd && !typed.error && !(Number(typed.value) > 0) ? "Enter an amount above zero." : typed.error;
  const foreign = e?.foreign_currency ?? null;
  const approve = useAction(async (x: Expense) => {
    await api(`/api/workspaces/${workspace!.id}/expenses/${x.id}/approve`, { body: foreign ? { amount: typed.value } : {} });
    toast({ tone: "info", text: `Approved ${x.vendor}, ${fmt(foreign ? parseAmount(typed.value!) : x.amount)} tUSDC. It's being paid now.` });
    onApproved(x);
    await onDone();
    return true;
  });
  const close = () => {
    setUsd("");
    approve.setError(null);
    onClose();
  };
  const go = async () => {
    if (e && (!foreign || (typed.value && !usdError)) && (await approve.run(e))) close();
  };
  const warnings = e?.checks.filter((c) => !c.pass && c.severity !== "note") ?? [];
  return (
    <Sheet
      open={e !== null}
      onClose={close}
      title="Review claim"
      description={e ? `${e.vendor}, ${fmtDate(e.expense_date)}` : undefined}
      footer={
        <>
          <Button type="button" variant="danger" disabled={approve.busy} onClick={() => { close(); if (e) onReject(e); }}>Reject</Button>
          <Button type="submit" form="approve-claim-form" busy={approve.busy} disabled={!!foreign && (!typed.value || !!usdError)}>Approve and pay</Button>
        </>
      }
    >
      {e && <div className="mb-4 empty:hidden"><ReceiptButton e={e} /></div>}
      {e && (
        <form id="approve-claim-form" onSubmit={(ev) => { ev.preventDefault(); void go(); }} className="space-y-4">
          <p>
            Pay <strong className="font-medium">{e.employee_name}</strong>{" "}
            <strong className="font-medium tabular-nums">{foreign ? "for a receipt of " : ""}{money(e)}</strong>.
          </p>
          {warnings.length > 0 && (
            <div>
              <p className="text-sm font-medium text-warn">Check before you pay</p>
              <ul className="m-0 mt-1.5 list-disc space-y-1.5 pl-5 text-sm text-ink-soft">
                {warnings.map((c) => <li key={c.rule}>{sentence(c.detail)}</li>)}
              </ul>
            </div>
          )}
          {foreign && (
            <Field label="Amount to pay, in USD" hint={`What ${money(e)} is worth in dollars. The spending limits apply to this amount.`} error={usdError}>
              <Input inputMode="decimal" value={usd} onChange={(ev) => setUsd(ev.target.value)} placeholder="0.00" autoFocus />
            </Field>
          )}
          {approve.error && <Notice tone="error">{approve.error}</Notice>}
        </form>
      )}
    </Sheet>
  );
}

function RejectSheet({ e, onClose, onDone }: { e: Expense | null; onClose: () => void; onDone: () => Promise<void> }) {
  const { workspace, wallet } = useSession();
  const toast = useToast();
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  // Runs after the Sheet has opened its dialog, so focus lands in the reason field rather than on Close.
  useEffect(() => {
    if (e) field.current?.focus();
  }, [e]);
  const reject = useAction(async (x: Expense) => {
    // An approval on chain keeps the claim payable, so it is withdrawn there first.
    if (x.sealed_status === "filed") await withdrawApproval(wallet, workspace!, x.id);
    await api(`/api/workspaces/${workspace!.id}/expenses/${x.id}/reject`, { body: { reason } });
    toast({ text: `Rejected ${x.vendor}, ${money(x)}. ${x.employee_name} has been told why.` });
    await onDone();
    return true;
  });
  const close = () => {
    setReason("");
    setTried(false);
    reject.setError(null);
    onClose();
  };
  const short = reason.trim().length < 2;
  const go = async () => {
    setTried(true);
    if (!e || short) return;
    if (await reject.run(e)) close();
  };
  return (
    <Sheet
      open={e !== null}
      onClose={close}
      title="Reject claim"
      description={e ? `${e.vendor}, ${fmtDate(e.expense_date)}` : undefined}
      footer={
        <>
          <Button type="button" variant="quiet" onClick={close}>Cancel</Button>
          <Button type="submit" form="reject-claim-form" variant="danger" busy={reject.busy}>Reject</Button>
        </>
      }
    >
      <form id="reject-claim-form" onSubmit={(ev) => { ev.preventDefault(); void go(); }} className="space-y-4">
        <Field label="Reason" hint="The employee sees this." error={tried && short ? "Say why, in a few words." : null}>
          <input ref={field} className={inputCls} placeholder="Reason to reject" value={reason} onChange={(ev) => setReason(ev.target.value)} />
        </Field>
        {reject.error && <Notice tone="error">{reject.error}</Notice>}
      </form>
    </Sheet>
  );
}

/** Optional. With a total, even a convincing fake receipt gets one person no further than this in a month without a manager looking. */
function AutoMonthRow() {
  const { workspace } = useSession();
  const toast = useToast();
  const { data, error, reload } = useLoad(() => api<AutoMonth>(`/api/workspaces/${workspace!.id}/auto-approval`), [workspace?.id]);
  const [typed, setTyped] = useState<string | null>(null);
  const value = typed ?? (data?.monthMax ? toText(data.monthMax) : "");
  const invalid = typed === null || typed.trim() === "" ? null : parseAmountInput(typed).error;
  const save = useAction(async () => {
    await api(`/api/workspaces/${workspace!.id}/auto-approval`, { method: "PUT", body: { monthMax: value.trim() === "" ? null : normAmount(value) } });
    toast({ text: value.trim() === "" ? "No monthly total for automatic approval." : "Automatic approval limit saved." });
    await reload();
    setTyped(null);
  });
  if (error && !data) return <LoadError what="the automatic approval limit" error={error} onRetry={() => void reload()} />;
  return (
    <div className="well mb-4 rounded-xl px-3.5 py-3">
      <Field label="Approved automatically, per person each month" hint="All categories together. Leave it empty for no total: the limits below still apply." error={invalid}>
        <div className="flex gap-2">
          <Input className="text-right" inputMode="decimal" aria-label="Approved automatically, per person each month" placeholder="No total" value={value} disabled={!data} onChange={(e) => setTyped(e.target.value)} />
          <Button type="button" variant="quiet" busy={save.busy} disabled={typed === null || !!invalid} onClick={() => void save.run()}>Save</Button>
        </div>
      </Field>
      {save.error && <p role="alert" className="mt-2 text-xs text-alert">{save.error}</p>}
    </div>
  );
}

function PolicyEditor() {
  const { workspace } = useSession();
  const { data: rows, error, reload } = useLoad(() => api<Policy[]>(`/api/workspaces/${workspace!.id}/expense-policies`), [workspace?.id]);
  const done = useCallback(async () => {
    await reload();
  }, [reload]);
  if (error && !rows) return <LoadError what="the spending limits" error={error} onRetry={() => void reload()} />;
  if (!rows) return <SkeletonRows rows={4} label="Loading the spending limits" />;
  return (
    <>
      <AutoMonthRow />
      <div className="divide-y divide-rule">{rows.map((p) => <PolicyRow key={`${p.category}:${p.perClaimMax}:${p.monthlyMax}:${p.receiptRequiredOver}:${p.autoApproveUnder}`} p={p} onDone={done} />)}</div>
    </>
  );
}

const POLICY_FIELDS = [
  ["perClaimMax", "Per claim"],
  ["monthlyMax", "Per month"],
  ["receiptRequiredOver", "Receipt needed over"],
  ["autoApproveUnder", "Under"],
] as const;
type PolicyText = Record<(typeof POLICY_FIELDS)[number][0], string>;
type AutoMode = "budget" | "under" | "never";

const toText = (u: string) => (Number(BigInt(u)) / 1e7).toString();
const policyText = (p: Policy): PolicyText => ({ perClaimMax: toText(p.perClaimMax), monthlyMax: toText(p.monthlyMax), receiptRequiredOver: toText(p.receiptRequiredOver), autoApproveUnder: toText(p.autoApproveUnder) });
const savePolicy = (ws: string, category: string, v: PolicyText) =>
  api(`/api/workspaces/${ws}/expense-policies/${category}`, { method: "PUT", body: Object.fromEntries(POLICY_FIELDS.map(([k]) => [k, normAmount(v[k]) || "0"])) });

function PolicyRow({ p, onDone }: { p: Policy; onDone: () => Promise<void> }) {
  const { workspace } = useSession();
  const toast = useToast();
  const [v, setV] = useState(() => policyText(p));
  const [mode, setMode] = useState<AutoMode>(withinBudgetAuto(p) ? "budget" : BigInt(p.autoApproveUnder) > 0n ? "under" : "never");
  const fields = POLICY_FIELDS.filter(([k]) => k !== "autoApproveUnder" || mode === "under");
  const errs = Object.fromEntries(fields.map(([k]) => [k, parseAmountInput(v[k]).error ?? (v[k].trim() === "" ? "Enter an amount, or 0." : null)])) as Partial<Record<keyof PolicyText, string | null>>;
  const invalid = Object.values(errs).some(Boolean);
  const save = useAction(async () => {
    await savePolicy(workspace!.id, p.category, { ...v, autoApproveUnder: mode === "budget" ? v.perClaimMax : mode === "never" ? "0" : v.autoApproveUnder });
    toast({ text: `${sentence(p.category)} policy saved.` });
    await onDone();
  });
  return (
    <div className="py-5 first:pt-1">
      <div className="mb-3 flex items-center justify-between gap-4">
        <h3 className="text-sm font-medium capitalize">{p.category}</h3>
        <Button variant="quiet" size="sm" busy={save.busy} onClick={() => !invalid && save.run()}>Save</Button>
      </div>
      <div className="grid grid-cols-2 gap-3">
        {fields.map(([k, label]) => (
          <Field key={k} label={label} error={errs[k]}>
            <Input className="text-right" inputMode="decimal" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
          </Field>
        ))}
        <div className={mode === "under" ? "order-first col-span-2" : ""}>
          <Field label="Approve automatically">
            <Select value={mode} onChange={(e) => setMode(e.target.value as AutoMode)}>
              <option value="budget">Any amount allowed</option>
              <option value="under">Under an amount</option>
              <option value="never">Never</option>
            </Select>
          </Field>
        </div>
      </div>
      {save.error && <p role="alert" className="mt-2 text-xs text-alert">{save.error}</p>}
    </div>
  );
}
