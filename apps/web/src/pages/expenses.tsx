import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Check as Tick, Minus, TriangleAlert, X } from "lucide-react";
import { formatAmount, parseAmount, withoutAskHint, type ConfidentialWallet } from "@ledgerline/core";
import {
  Address,
  Amount,
  AmountInput,
  Button,
  buttonCls,
  claimStatus,
  cols,
  Empty,
  Field,
  Info,
  Initials,
  Input,
  LoadError,
  Notice,
  PageHeader,
  RowEnd,
  Select,
  Sheet,
  SkeletonRows,
  Status,
  Tabs,
  TxLink,
  fmtDate,
  fmtDayMonth,
  humanError,
  inputCls,
  plainReason,
  rowHover,
  sentence,
  tabPanel,
  tableCls,
  tableWrap,
  td,
  th,
  txHashIn,
  useAction,
  useChanged,
  useLoad,
  useToast,
} from "../components/ui";
import { editable } from "../lib/amount";
import { api, apiFile } from "../lib/api";
import { PolicyReader, usePolicy } from "../components/company-policy";
import { ClaimCaps, MyCaps } from "../components/spending-caps";
import type { PersonCaps } from "../lib/caps";
import { EMPTY_FORM, categoryName, fillForm, foreignOf, leftIn, overLimit, parseCents, spentIn, takeBack, unitsOf, whatNext, withinBudgetAuto, type AutoMonth, type Extraction, type Policy } from "../lib/claim-form";
import { monthOf } from "../lib/month";
import { fitForUpload } from "../lib/receipt-file";
import { claimPayProblem } from "../lib/pay-problem";
import { approveCheckedClaim, checkClaimForApproval, signClaim, withdrawApproval, type CheckedClaim } from "../lib/sealed";
import { can, useSession, type Role } from "../lib/session";
import { changeUnrecorded, followUnrecorded, parseUnrecorded, type Unrecorded, type UnrecordedList } from "../lib/unrecorded";

const CATEGORIES = ["meals", "travel", "lodging", "software", "office", "equipment", "other"];

interface Check { rule: string; pass: boolean; severity: "hard" | "soft" | "note"; detail: string }
interface Expense {
  id: string; employee_user_id: string; employee_name: string; vendor: string; expense_date: string; amount: string; category: string;
  description: string | null; ai_source: string; edited: number; ai_confidence: number; policy_decision: string; status: string;
  decision_reason: string | null; payment_error: string | null; decided_by_name: string | null; tx_hash: string | null; paid_via: string | null; file_name: string | null; checks: Check[];
  /** The address fixed when the claim was submitted (null on claims from before pinning). */
  payee_address?: string | null;
  /** From before 23 December 2026: the server never pays it by itself. */
  by_hand?: boolean;
  /** Set on claims paid through the SealedPay contract: 'offered' until the claimant signs it, then 'filed'. */
  sealed_status?: "offered" | "filed" | null;
  /** Set while the receipt's amount is in another currency; the approver enters it in USD. */
  foreign_currency?: string | null;
  /** 1 when the receipt file was kept and can be opened. */
  receipt_kept?: number;
  /** Set once its sender took it back. */
  withdrawn_at?: string | null;
  /** It is above the amount a manager can approve. */
  owner_only?: boolean;
  /** AI turned it down and its sender, who is looking, can have a manager decide. */
  can_ask?: boolean;
}
type Upload = { uploadId: string; sha256: string; duplicate: boolean; extraction: Extraction };
type SubmitResult = { id: string; status: string; summary: string; checks: Check[]; sealed?: boolean };
type TabId = "review" | "all";

/** A typed amount as a plain decimal the API accepts; "" when it is not one. */
const normAmount = (text: string): string => parseCents(text).value;

/** What is wrong with a limit someone typed; 0 is fine, nothing is not. */
const limitError = (text: string): string | null => {
  const { value, error } = parseCents(text);
  return error ?? (value === "" ? "Enter an amount, or 0." : null);
};

const fmt = (units: string | bigint) => formatAmount(BigInt(units));

/** The date on a receipt: "22 Dec", or "22 Dec 2025" when it isn't this year. */
const receiptDate = (d: string) => (d.slice(0, 4) === String(new Date().getFullYear()) ? fmtDayMonth(d) : fmtDate(d));

/** An approved claim whose payment is still being made (by the operator, right after approval). */
const money = (e: Expense) => `${fmt(e.amount)} ${e.foreign_currency ?? "tUSDC"}`;
/** Changes whenever a claim is added or moves on, which is when balances have to be read again. */
const claimsKey = (list: Expense[]) => list.map((e) => `${e.id}:${e.status}`).join();

const inFlight = (e: Expense) => e.status === "paying" || (e.status === "approved" && !e.payment_error);

/** Approved, but the payment didn't happen: someone still has to pay it, so it stays with the claims to review. */
const unpaid = (e: Expense) => e.status === "failed" || (e.status === "approved" && !!e.payment_error);

/** Why a payment didn't go out, as a sentence: the server's own messages start in lower case. */
const payProblem = (m: string, role: Role, mine: boolean, byHand?: boolean) =>
  claimPayProblem(m, { role, mine, byHand }) ?? sentence(humanError(m)).replace(/[^.!?]$/, "$&.");

/**
 * Owner treasury payments that were sent but are not recorded yet, per claim. Kept in localStorage so a
 * reload or a tab switch never forgets the hash and offers to pay the same claim twice.
 */
function useUnrecorded(ws: string | undefined) {
  const key = `ll.unrecorded.${ws}`;
  const [map, setMap] = useState<UnrecordedList>({});
  const held = useRef(map);
  const hold = useCallback((next: UnrecordedList) => {
    held.current = next;
    setMap(next);
  }, []);
  useEffect(() => {
    hold(ws ? parseUnrecorded(storedText(key)) : {});
    // Another tab changed the list: show its payments here too, so nobody is offered to pay them again.
    const follow = (ev: StorageEvent) => {
      if (ev.key === key) hold(followUnrecorded(held.current, ev.oldValue, ev.newValue));
    };
    window.addEventListener("storage", follow);
    return () => window.removeEventListener("storage", follow);
  }, [ws, key, hold]);
  // Written straight away, not from a state update: a payment can finish after its page was left, and must still be kept.
  const set = useCallback(
    (id: string, tx: Unrecorded | null) => {
      const oldValue = storedText(key);
      const next = changeUnrecorded(held.current, oldValue, id, tx);
      hold(next);
      if (!ws) return;
      const newValue = JSON.stringify(next);
      try {
        localStorage.setItem(key, newValue);
      } catch {
        return; // storage full or blocked: this page still holds it
      }
      // Browsers only tell the other tabs. This tells the page if it was left and opened again meanwhile.
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue }));
    },
    [ws, key, hold],
  );
  return [map, set] as const;
}

function storedText(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function Expenses() {
  const { workspace, user } = useSession();
  const toast = useToast();
  const [claimOpen, setClaimOpen] = useState(false);
  const [params, setParams] = useSearchParams();
  const askedLimits = params.get("policy") === "1"; // "Edit limits" on Company opens them
  const [policyOpen, setPolicyOpen] = useState(askedLimits);
  // Taken out of the address, so a reload doesn't open them again.
  useEffect(() => {
    if (askedLimits) setParams((p) => { const next = new URLSearchParams(p); next.delete("policy"); return next; }, { replace: true, preventScrollReset: true });
  }, [askedLimits, setParams]);
  const [picked, setPicked] = useState<TabId | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [keptIds, setKeptIds] = useState<string[]>([]);
  const [rejecting, setRejecting] = useState<Expense | null>(null);
  const [confirming, setConfirming] = useState<Expense | null>(null);
  const [approving, setApproving] = useState<Expense | null>(null);
  const [withdrawing, setWithdrawing] = useState<Expense | null>(null);
  const [asking, setAsking] = useState<Expense | null>(null);
  const ws = workspace?.id;
  const { data: items, error, reload } = useLoad(() => (ws ? api<Expense[]>(`/api/workspaces/${ws}/expenses`) : Promise.resolve([] as Expense[])), [ws]);
  const load = useCallback(async () => {
    await reload();
  }, [reload]);
  // "Ask a manager" on Overview opens the question here.
  const askAbout = params.get("ask");
  useEffect(() => {
    if (!askAbout || !items) return;
    setAsking(items.find((e) => e.id === askAbout && e.can_ask) ?? null);
    setParams((p) => { const next = new URLSearchParams(p); next.delete("ask"); return next; }, { replace: true, preventScrollReset: true });
  }, [askAbout, items, setParams]);
  const [unrecorded, setUnrecorded] = useUnrecorded(ws);
  const changed = useChanged(items, (e) => e.id, claimStatus);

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
          about: `claim-${e.id}`,
          text: mine ? `You were reimbursed ${fmt(e.amount)} tUSDC for ${e.vendor}.` : `Paid ${fmt(e.amount)} tUSDC to ${e.employee_name} for ${e.vendor}.`,
          tx: e.tx_hash,
        });
      else if (e.status !== "rejected") {
        // Approved, but waiting for money or for the next try, is no alarm.
        const waits = e.status === "approved";
        toast({
          about: `claim-${e.id}`,
          tone: waits ? "info" : "error",
          text: `${e.vendor} (${fmt(e.amount)} tUSDC) ${waits ? "is approved but not paid yet" : "was not paid"}. ${payProblem(e.payment_error ?? "The payment failed.", workspace!.me.role, mine, e.by_hand)}`,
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

  const companyPolicy = usePolicy(workspace?.id);
  const [reading, setReading] = useState(false);
  if (!workspace || !user) return null;
  const all = items ?? [];
  const reviewer = can(workspace, "owner", "manager");
  const isOwner = workspace.me.role === "owner";
  // A claim only the owner can approve isn't in a manager's queue. They find it under All claims.
  const queue = all.filter((e) => ((e.status === "flagged" && (isOwner || !e.owner_only)) || unpaid(e)) && e.employee_user_id !== user.id);
  const canClaim = workspace.me.role !== "auditor" && workspace.me.onchain_status === "registered";
  // Nothing to switch between for an auditor, or before the first claim.
  const tabbed = reviewer && items?.length !== 0;
  const tab: TabId = !tabbed ? "all" : (picked ?? (queue.length ? "review" : "all"));
  // A claim leaves the queue once it's approved or being paid; one opened here stays on the review tab, so its progress and outcome stay in view.
  const rows = tab === "review" ? all.filter((e) => queue.includes(e) || keptIds.includes(e.id)) : all;
  const keep = (id: string) => {
    setPicked(tab);
    setKeptIds((ids) => (ids.includes(id) ? ids : [...ids, id]));
  };
  // While claims wait, reviewing them is the main thing to do here.
  const newClaim = <Button variant={queue.length ? "quiet" : "primary"} onClick={() => setClaimOpen(true)}>New claim</Button>;

  return (
    <div>
      <PageHeader
        title="Expenses"
        help="Claims within the limits and the expense policy are paid automatically. The rest wait for a manager."
        actions={
          <>
            <Link to="/claim-rules" className={buttonCls("quiet")}>Rules</Link>
            {companyPolicy.data ? (
              <Button variant="quiet" onClick={() => setReading(true)}>Policy</Button>
            ) : isOwner && companyPolicy.data === null ? (
              <Link to="/company?policy=1" className={buttonCls("quiet")}>Add policy</Link>
            ) : null}
            {isOwner ? <Button variant="quiet" onClick={() => setPolicyOpen(true)}>Spending limits</Button> : null}
          </>
        }
        primary={canClaim ? newClaim : undefined}
      />

      {/* Managers have caps too; an owner has none, and then nothing is drawn. */}
      {canClaim && !isOwner && <MyCaps className="mb-6" changed={claimsKey(all.filter((e) => e.employee_user_id === user.id))} />}

      {tabbed && (
        <div className="mb-4">
          <Tabs<TabId>
            label="Claims"
            panel="claims"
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

      <div {...(tabbed ? tabPanel("claims", tab) : {})}>
        {error && <div className="mb-4"><LoadError what="claims" error={error} onRetry={() => void reload()} /></div>}
        {items === undefined ? (
          error ? null : <SkeletonRows rows={4} label="Loading claims" />
        ) : rows.length === 0 ? (
          tab === "review" ? (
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
                  <th scope="col" className={`${th} ${cols.name}`}>Vendor</th>
                  <th scope="col" className={`${th} ${cols.extra}`}>Date</th>
                  <th scope="col" className={`${th} ${cols.amount}`}>Amount</th>
                  <th scope="col" className={`${th} ${cols.status}`}>Status</th>
                  <th scope="col" className={`${th} ${reviewer ? cols.end : cols.slot}`}><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((e) => (
                  <ExpenseRow
                    key={e.id}
                    e={e}
                    showEmployee={e.employee_user_id !== user.id}
                    buttons={reviewer}
                    changed={changed.has(e.id)}
                    reviewer={reviewer && e.employee_user_id !== user.id}
                    open={openId === e.id}
                    onToggle={() => {
                      keep(e.id);
                      setOpenId((id) => (id === e.id ? null : e.id));
                    }}
                    onReject={() => setRejecting(e)}
                    onWithdraw={() => setWithdrawing(e)}
                    onAsk={() => setAsking(e)}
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

      </div>

      {canClaim && <SubmitExpense open={claimOpen} onClose={() => setClaimOpen(false)} onSubmitted={() => setClaimOpen(false)} onDone={load} />}
      <ApproveSheet
        e={confirming}
        claims={items}
        onClose={() => setConfirming(null)}
        onReject={setRejecting}
        onApproved={(x) => {
          keep(x.id);
          setOpenId(x.id);
        }}
        onDone={load}
      />
      <ApproveSealedSheet
        e={approving}
        claims={items}
        onClose={() => setApproving(null)}
        onReject={setRejecting}
        onApproved={(x) => {
          keep(x.id);
          setOpenId(x.id);
        }}
        onDone={load}
      />
      {/* After the two above: they hand over to it, and the one that closes has to give the focus back first. */}
      <RejectSheet e={rejecting} onClose={() => setRejecting(null)} onDone={load} />
      <WithdrawSheet e={withdrawing} onClose={() => setWithdrawing(null)} onDone={load} />
      <AskSheet e={asking} onClose={() => setAsking(null)} onDone={load} />
      {isOwner && <LimitsSheet open={policyOpen} onClose={() => setPolicyOpen(false)} />}
    </div>
  );
}

export function SubmitExpense({ open, onClose, onSubmitted, onDone }: { open: boolean; onClose: () => void; onSubmitted: () => void; onDone: () => Promise<void> }) {
  const { workspace, wallet, user } = useSession();
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [proposal, setProposal] = useState<Upload | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  /** Goes up whenever the receipt changes, so the answer about an earlier one is ignored. */
  const turn = useRef(0);
  /** The last reading that filled in the form. */
  const filled = useRef<Extraction | null>(null);
  /** The claim last sent and its key. The same claim sent again keeps the key: that is what the server needs to recognise it. */
  const sent = useRef<{ claim: string; key: string } | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [tried, setTried] = useState(false);
  const policies = useLoad(() => api<Policy[]>(`/api/workspaces/${workspace!.id}/expense-policies`), [workspace?.id]);
  // Read again each time the form opens: every automatic claim uses some of it up.
  const auto = useLoad(() => api<AutoMonth>(`/api/workspaces/${workspace!.id}/auto-approval`), [workspace?.id, open]);
  const caps = useLoad(() => api<{ person: PersonCaps | null }>(`/api/workspaces/${workspace!.id}/spending-caps`), [workspace?.id, open]);
  // For what is left of a category's monthly limit. Without it the form only names the limits.
  const claims = useLoad(() => (open ? api<Expense[]>(`/api/workspaces/${workspace!.id}/expenses`) : Promise.resolve(undefined)), [workspace?.id, open]);

  const upload = async (f: File | null) => {
    const fd = new FormData();
    if (f) fd.append("file", await fitForUpload(f));
    if (text.trim()) fd.append("text", text);
    return api<Upload>(`/api/workspaces/${workspace!.id}/expenses/extract`, { body: fd });
  };
  /** The receipt is another one now, or none: drop its reading, also one that is still on its way. */
  const dropReading = () => {
    turn.current++;
    setProposal(null);
    setReading(false);
    setReadError(null);
  };
  /** Takes the last reading's details out of the form, so they never go out with another receipt. */
  const forgetReading = () => {
    const last = filled.current;
    filled.current = null;
    setForm((was) => takeBack(was, last));
  };
  /** The receipt was changed or removed, and nothing is reading the new one. */
  const receiptChanged = () => {
    dropReading();
    forgetReading();
  };
  /** Reads the receipt and fills in what it found. */
  const read = async (f: File | null) => {
    dropReading();
    const mine = turn.current;
    setReading(true);
    try {
      const r = await upload(f);
      if (mine !== turn.current) return;
      const last = filled.current;
      filled.current = r.extraction;
      setProposal(r);
      setForm((was) => fillForm(was, r.extraction, last));
    } catch (err) {
      console.error(err);
      if (mine !== turn.current) return;
      setReadError(humanError(err));
      forgetReading();
    } finally {
      if (mine === turn.current) setReading(false);
    }
  };
  const x = proposal?.extraction;
  const units = unitsOf(form.amount);
  const written = usePolicy(workspace?.id);
  const policy = policies.data?.find((p) => p.category === form.category);
  const month = form.date.slice(0, 7) || monthOf(new Date());
  const monthLeft = policy && claims.data && user ? { month, left: leftIn(policy, spentIn(claims.data, user.id, policy.category, month)) } : null;
  // A manager puts the US dollar amount on a claim in another currency, except where the claimant's signature fixes the amount.
  const foreign = foreignOf(x, units);
  const fixed = workspace?.sealed?.status === "ready";
  const amountWarning = foreign && fixed ? `This receipt is in ${foreign}. Enter what it is worth in US dollars, or the claim can't be approved.` : null;
  const amountParse = parseCents(form.amount).error;
  const errors = {
    vendor: form.vendor.trim() ? null : "Enter the vendor.",
    amount: amountParse ?? (units ? null : "Enter the amount, above 0."),
    date: form.date ? null : "Enter the date on the receipt.",
    // A receipt says what was bought, not why. Without it nobody can tell a client dinner from a night out.
    description: form.description.trim() ? null : "Say what it was for.",
  };
  const submit = useAction(async () => {
    // A receipt that was added but never read still goes with the claim, and is only uploaded once if sending fails.
    const mine = turn.current;
    const receipt = proposal ?? (file || text.trim() ? await upload(file) : null);
    if (mine === turn.current) setProposal(receipt);
    const details = { ...form, amount: normAmount(form.amount), description: form.description.trim() };
    // By the receipt's contents, not its upload: the same file chosen again is still the same claim.
    const claim = JSON.stringify([workspace!.id, receipt?.sha256, details]);
    if (sent.current?.claim !== claim) sent.current = { claim, key: crypto.randomUUID() };
    const r = await api<SubmitResult>(`/api/workspaces/${workspace!.id}/expenses`, { body: { uploadId: receipt?.uploadId, ...details, key: sent.current.key } });
    sent.current = null;
    const what = `${form.vendor}, ${fmt(units!)} ${foreignOf(receipt?.extraction, units) ?? "tUSDC"}.`;
    // Sent again after a lost answer, the claim saved the first time may be paid by now.
    const paying = r.status === "approved" || r.status === "paying";
    if (r.sealed) await signSubmitted(r.id, units!, what, wallet);
    else toast({
      tone: r.status === "rejected" ? "error" : paying || r.status === "paid" ? "ok" : "info",
      text: `${what} ${r.summary.replace(/\.?$/, ".")}${paying ? " Paying now." : ""}`,
    });
    setForm(EMPTY_FORM);
    setTried(false);
    dropReading();
    filled.current = null;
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
  // What the reader noticed (a refund, another currency); how it read the file is of no use here.
  const notes = sentence((x?.notes ?? "").split("; ").filter((n) => !/text layer/i.test(n)).join("; "));
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const showPaste = pasteOpen || text.length > 0;
  const close = () => {
    if (submit.busy) return;
    // The file input remounts empty when the drawer reopens, so drop the file it no longer shows, and its reading.
    if (file || reading) dropReading();
    setReadError(null);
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
      error={submit.error}
      tx={submit.tx}
      footer={
        <>
          <Button type="button" variant="quiet" disabled={submit.busy} onClick={close}>Cancel</Button>
          <Button type="submit" form="new-claim-form" busy={submit.busy} disabled={reading}>Submit claim</Button>
        </>
      }
    >
      <form onSubmit={(e) => { e.preventDefault(); if (text.trim()) void read(file); }} className="space-y-4">
        <Field label="Receipt" hint="Photo, or a PDF up to 4 MB. Whoever reviews your claim, and the company auditor, can open it. When AI reading is on, it and your claim are sent to Anthropic's Claude to be read and checked.">
          <input data-autofocus type="file" accept="image/*,application/pdf,text/plain" onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); if (f) void read(f); else receiptChanged(); }} className="block w-full text-sm text-ink-soft file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-veil file:px-3.5 file:py-1.5 file:text-sm file:font-medium file:text-ink hover:file:bg-veil-2" />
        </Field>
        {showPaste ? (
          <Field label="Receipt text">
            <textarea autoFocus value={text} onChange={(e) => { setText(e.target.value); receiptChanged(); }} rows={4} className={`${inputCls} font-mono text-[13px] leading-relaxed`} placeholder={"Blue Bottle Coffee\n2026-12-15\nTOTAL $18.40"} />
          </Field>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          {showPaste ? <Button variant="quiet" busy={reading} disabled={!text.trim()}>Read receipt</Button> : null}
          <button
            type="button"
            onClick={() => {
              if (showPaste) {
                setText("");
                if (text) receiptChanged();
              }
              setPasteOpen(!showPaste);
            }}
            className="text-sm text-ink-soft underline decoration-ink/30 underline-offset-[3px] hover:text-ink hover:decoration-ink max-sm:min-h-11"
          >
            {showPaste ? "Remove pasted text" : "Paste receipt text instead"}
          </button>
        </div>
        {reading && <p role="status" className="text-sm text-ink-soft">Reading the receipt…</p>}
        {readError && <Notice tone="error">{readError}</Notice>}
      </form>

      <form
        id="new-claim-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (reading || submit.busy) return;
          setTried(true);
          if (!errors.vendor && !errors.amount && !errors.date && !errors.description) void submit.run();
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
          <Field label={`Amount (${foreign && !fixed ? foreign : "tUSDC"})`} error={show("amount") ?? amountWarning}><Input inputMode="decimal" value={form.amount} onChange={set("amount")} placeholder="0.00" /></Field>
          <Field label="Date" error={show("date")}><Input type="date" value={form.date} onChange={set("date")} /></Field>
          <Field label="Category"><Select value={form.category} onChange={set("category")}>{CATEGORIES.map((c) => <option key={c} value={c}>{categoryName(c)}</option>)}</Select></Field>
        </div>
        {policy ? (
          <p className="-mt-1 text-xs text-ink-faint empty:hidden">
            {foreign && fixed
              ? null // the amount field already says what to do
              : whatNext(policy, units, { auto: auto.data, caps: caps.data?.person, month: monthLeft, hasFile: !!file, unread: !!x && (!x.amount || x.textFrom === "typed"), currency: x?.risk?.currency ?? null, foreign: !!foreign, isOwner: workspace?.me.role === "owner", companyPolicy: !!written.data })}
          </p>
        ) : policies.error ? (
          <p className="-mt-1 text-xs text-ink-faint">Couldn't load the spending limits. They still apply.</p>
        ) : null}
        <Field label="What was it for?" error={show("description")}><Input value={form.description} onChange={set("description")} maxLength={200} placeholder="Lunch with a client" /></Field>
      </form>
    </Sheet>
  );
}

function ExpenseRow({
  e,
  reviewer,
  showEmployee,
  buttons,
  changed,
  open,
  onToggle,
  onReject,
  onWithdraw,
  onAsk,
  onApprove,
  onDone,
  unrecorded,
  onUnrecorded,
}: {
  e: Expense;
  reviewer: boolean;
  showEmployee: boolean;
  /** The list has rows with a Review button, so every row keeps room for one. */
  buttons: boolean;
  /** New or changed since the last load: the row lights up for a moment. */
  changed: boolean;
  open: boolean;
  onToggle: () => void;
  onReject: () => void;
  onWithdraw: () => void;
  onAsk: () => void;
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
  /** Above what a manager can approve, and a manager is looking. */
  const notMine = !!e.owner_only && workspace!.me.role !== "owner";
  const sign = useAction(async () => {
    if (!wallet) throw new Error("Unlock your wallet first.");
    const tx = await signClaim(wallet, workspace!, e.id, BigInt(e.amount));
    toast({ text: `Signed ${e.vendor}, ${amount} tUSDC, and sent it for review.`, tx });
    await onDone();
  });
  const retry = useAction(async () => {
    await api(`${base}/pay`, { method: "POST" });
    toast({ about: `claim-${e.id}`, tone: "info", text: `Paying ${e.vendor}, ${amount} tUSDC.` });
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
    toast({ about: `claim-${e.id}`, text: `Paid ${amount} tUSDC to ${e.employee_name} for ${e.vendor} from the treasury.`, tx });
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
      toast({ about: `claim-${e.id}`, text: `${e.vendor} had already been paid. It's marked paid now.` });
      return onDone();
    }
    let tx: string;
    try {
      tx = await wallet!.pay(to, BigInt(e.amount), (sent) => api(`${base}/direct/sent`, { body: sent }).then(() => {}));
    } catch (err) {
      await api(`${base}/direct/failed`, { body: { error: humanError(err).slice(0, 300) } }).catch((x) => console.error(x));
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
  const steps = [sign, retry, payDirect, record];
  const failed = steps.find((a) => a.error);
  /** What an earlier button said went wrong is out of date once another is pressed. */
  const forgetErrors = () => steps.forEach((a) => a.setError(null));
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
  const reason = !e.withdrawn_at && (e.status === "rejected" || e.status === "flagged") && e.decision_reason ? plainReason(mine ? e.decision_reason : withoutAskHint(e.decision_reason)) : null; // the hint is for its sender
  const status = kept ? (
    <span className="inline-flex h-5 items-center gap-1.5 rounded-full bg-warn-soft px-2 text-xs font-medium whitespace-nowrap text-warn before:size-1.5 before:rounded-full before:bg-warn before:content-['']">
      {!recordable ? "Check payment" : kept.confirmed ? "Not recorded" : "Not confirmed"}
    </span>
  ) : (
    <Status status={claimStatus(e)} />
  );
  const reviewButton = (className: string) =>
    reviewer && e.status === "flagged" && !open && !unsigned && !notMine ? (
      <Button size="sm" variant="quiet" className={className} aria-label={`Review ${e.vendor}`} onClick={(ev) => { ev.stopPropagation(); onApprove(); }}>Review</Button>
    ) : null;

  return (
    <Fragment>
      <tr data-open={open || undefined} onClick={onToggle} className={`cursor-pointer ${rowHover} ${open ? "bg-lift" : ""} ${changed ? "row-changed" : ""}`}>
        <td className={`${td} ${cols.name}`}>
          <span className="flex min-w-0 items-center gap-3">
            <span className="shrink-0 max-sm:hidden"><Initials name={e.vendor} square /></span>
            <span className="min-w-0">
              <span className="font-medium text-ink max-lg:line-clamp-2 lg:block lg:truncate">{e.vendor}</span>
              <span className="block text-xs text-ink-faint">
                {showEmployee ? `${e.employee_name}, ` : null}
                {categoryName(e.category)}
                <span className="xl:hidden">, <span className="whitespace-nowrap tabular-nums">{receiptDate(e.expense_date)}</span></span>
              </span>
              {reason &&
                (e.status === "rejected" ? (
                  // In full: this is the answer the person who claimed it is looking for.
                  <span className="mt-0.5 block max-w-[34rem] text-[13px] leading-snug text-alert [overflow-wrap:anywhere]">
                    Rejected{e.decided_by_name ? ` by ${e.decided_by_name}` : ""}: {reason}
                  </span>
                ) : open ? null : (
                  <span className="mt-0.5 block max-w-[34rem] text-xs leading-snug text-ink-soft [overflow-wrap:anywhere]">{reason}</span>
                ))}
              {reviewButton("mt-2 min-h-11 sm:hidden")}
              {mine && e.can_ask && (
                <Button size="sm" variant="quiet" className="mt-2 max-sm:min-h-11" aria-label={`Ask a manager about ${e.vendor}`} onClick={(ev) => { ev.stopPropagation(); onAsk(); }}>Ask a manager</Button>
              )}
            </span>
          </span>
        </td>
        <td className={`${td} ${cols.extra} whitespace-nowrap text-ink-soft tabular-nums`}>{receiptDate(e.expense_date)}</td>
        <td className={`${td} ${cols.amount}`}>
          <div className="font-medium tabular-nums"><Amount units={e.amount} />{e.foreign_currency && ` ${e.foreign_currency}`}</div>
          <div className="mt-1 lg:hidden">{status}</div>
        </td>
        <td className={`${td} ${cols.status}`}>{status}</td>
        <td className={`${td} ${buttons ? cols.end : cols.slot}`}>
          <RowEnd name={e.vendor} action={reviewButton("")} open={open} onToggle={onToggle} controls={detailsId} />
        </td>
      </tr>
      {open && (
        <tr id={detailsId} className="bg-lift">
          <td colSpan={5} className="px-3 pt-1 pb-5">
            <div className="fold">
              <div className="grid gap-5 md:grid-cols-2">
                <div>
                  {/* A rejection is in the row above, a held claim's reasons are the checks listed below, and the server's default note says nothing new. */}
                  {e.decision_reason && !/^approved by supervisor$/i.test(e.decision_reason) && e.status !== "rejected" && !(e.status === "flagged" && e.checks.some((c) => !c.pass && c.severity !== "note")) && (
                    <p className="text-ink">{plainReason(e.decision_reason)}</p>
                  )}
                  {e.payment_error && e.status !== "paid" && e.status !== "paying" && !kept && <p className={`mt-1 ${e.status === "failed" ? "text-alert" : "text-warn"}`}>{payProblem(e.payment_error, workspace!.me.role, mine, e.by_hand)}</p>}
                  {e.checks.some((c) => !c.pass) && (
                    <ul className="mt-3 space-y-1.5 first:mt-0">
                      {e.checks.filter((c) => !c.pass).map((c) => (
                        <li key={c.rule} className="flex gap-2">
                          <CheckMark severity={c.severity} />
                          <span className="text-ink-soft">{sentence(c.detail)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {e.checks.some((c) => c.pass) && (
                    <details className="mt-2 text-ink-soft">
                      <summary className="inline-flex cursor-pointer list-none items-center gap-2 text-sm text-ok max-sm:min-h-11 [&::-webkit-details-marker]:hidden">
                        <Tick className="size-4 shrink-0" aria-hidden />
                        {e.checks.filter((c) => c.pass).length} checks passed
                      </summary>
                      <ul className="mt-1.5 space-y-1 pl-6">
                        {e.checks.filter((c) => c.pass).map((c) => <li key={c.rule}>{sentence(c.detail)}</li>)}
                      </ul>
                    </details>
                  )}
                </div>
                <div className="space-y-3">
                  {e.description && (
                    <div>
                      <p className="text-xs text-ink-faint">What it was for</p>
                      <p className="mt-0.5 break-words">{e.description}</p>
                    </div>
                  )}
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
                              <Button size="sm" variant="quiet" busy={record.busy} onClick={() => { forgetErrors(); void record.run(kept.tx); }}>Record again</Button>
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
                  {unsigned && mine && <Button onClick={() => { forgetErrors(); void sign.run(); }} busy={sign.busy}>Sign and send</Button>}
                  {(mine || notMine) && e.owner_only && e.status === "flagged" && <p className="text-ink-soft">Only the owner can approve this claim.</p>}
                  {mine && e.status === "flagged" && <Button variant="quiet" className="max-sm:min-h-11" disabled={sign.busy} onClick={onWithdraw}>Withdraw claim</Button>}
                  {reviewer && sealed && !unsigned && !notMine && e.status === "flagged" && (
                    <p className="text-xs leading-relaxed text-ink-soft">
                      Sealed claim: you'll see the exact amount and address before you sign.
                    </p>
                  )}
                  {reviewer && e.status === "flagged" && (
                    <div className="flex flex-wrap gap-2 max-sm:[&>*]:min-h-11">
                      {!notMine && <Button onClick={onApprove} disabled={unsigned}>Approve and pay</Button>}
                      <Button variant="danger" onClick={onReject}>Reject</Button>
                    </div>
                  )}
                  {reviewer && canPay && (
                    <div className="flex flex-wrap gap-2 max-sm:[&>*]:min-h-11">
                      <Button variant="quiet" onClick={() => { forgetErrors(); void retry.run(); }} busy={retry.busy} disabled={payDirect.busy}>{sealed ? "Pay approved claim" : "Pay from set-aside money"}</Button>
                      {workspace!.me.role === "owner" && !sealed && <Button variant="quiet" onClick={() => { forgetErrors(); void payDirect.run(); }} busy={payDirect.busy} disabled={retry.busy}>Pay from treasury now</Button>}
                      <Button variant="danger" onClick={onReject} disabled={retry.busy || payDirect.busy}>Reject</Button>
                    </div>
                  )}
                  {payDirect.busy && (
                    <p role="status" className="text-xs text-ink-soft">
                      Paying privately. This takes about half a minute; keep this page open.
                      {identity?.kind === "wallet" && " Your wallet may ask you to approve twice: once to collect money you received, once to pay."}
                    </p>
                  )}
                  {failed && <Notice tone="error" tx={failed.tx}>{failed.error}</Notice>}
                </div>
              </div>
            </div>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

/** What a check that didn't pass means for the claim: it failed, it needs a look, or it is only worth knowing. */
function CheckMark({ severity }: { severity: Check["severity"] }) {
  const Icon = severity === "hard" ? X : severity === "soft" ? TriangleAlert : Minus;
  return (
    <span role="img" aria-label={severity === "note" ? "note" : "failed"} className={`flex h-5 shrink-0 items-center ${severity === "hard" ? "text-alert" : severity === "soft" ? "text-warn" : "text-ink-faint"}`}>
      <Icon className="size-4" aria-hidden />
    </span>
  );
}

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
      {open.error && <div className="mt-2"><Notice tone="error">{open.error}</Notice></div>}
      <Sheet
        open={!!file}
        onClose={() => setFile(null)}
        title={`Receipt for ${e.vendor}`}
        description={<>Claimed: <Amount units={e.amount} />{e.foreign_currency ? ` ${e.foreign_currency}` : " tUSDC"}, dated {receiptDate(e.expense_date)}.</>}
      >
        {file?.image && <img src={file.url} alt={`Receipt sent with the ${e.vendor} claim`} className="mx-auto max-h-[60vh] max-w-full rounded-lg" />}
        {file && !file.image && (
          <a href={file.url} target="_blank" rel="noopener" className={buttonCls("primary")}>Open the PDF in a new tab</a>
        )}
      </Sheet>
    </div>
  );
}

/**
 * Approving a sealed claim: the browser opens the claim on chain and checks it pays the claimant's
 * owner-approved wallet, then shows the approver the amount and the full address. Only "Sign approval"
 * signs, and only the claim that was checked.
 */
function ApproveSealedSheet({ e, claims, onClose, onReject, onApproved, onDone }: { e: Expense | null; claims: Expense[] | undefined; onClose: () => void; onReject: (e: Expense) => void; onApproved: (e: Expense) => void; onDone: () => Promise<void> }) {
  const { workspace, wallet } = useSession();
  const toast = useToast();
  const [checked, setChecked] = useState<CheckedClaim | null>(null);
  const limitNow = useLimitNow(e, checked ? BigInt(checked.amount) : null, claims);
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
    toast({ about: `claim-${x.id}`, tone: "info", text: `Approved ${x.vendor}, ${fmt(x.amount)} tUSDC. It's being paid now.` });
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
    <Sheet
      open={e !== null}
      onClose={close}
      title="Review claim"
      description={e ? `${e.vendor}, ${receiptDate(e.expense_date)}` : undefined}
      error={sign.error}
      tx={sign.tx}
      footer={
        <>
          <Button variant="danger" className="mr-auto" disabled={sign.busy} onClick={() => { close(); if (e) onReject(e); }}>Reject</Button>
          <Button data-autofocus variant="quiet" disabled={sign.busy} onClick={close}>Cancel</Button>
          <Button className="max-sm:basis-full!" busy={sign.busy} disabled={!checked} onClick={async () => { if (e && checked && (await sign.run(e, checked))) close(); }}>Sign approval</Button>
        </>
      }
    >
      {e && (
        <div className="space-y-4">
          <ReceiptButton e={e} />
          <Purpose e={e} />
          {check.busy && <p role="status" className="text-sm text-ink-soft">Checking the claim…</p>}
          {check.error && <Notice tone="error">{check.error}</Notice>}
          {checked && (
            <>
              <p className="text-sm text-ink">
                Pays <span className="font-medium tabular-nums">{fmt(checked.amount)} tUSDC</span> to {checked.claimant}&rsquo;s wallet:
              </p>
              <Address value={checked.payee} />
              <p className="text-xs leading-relaxed text-ink-soft">
                This is the wallet the owner approved for {checked.claimant}. Once you sign, exactly this amount is paid to it, once.
              </p>
              <LimitNow text={limitNow} />
              <ClaimCaps claimId={e.id} amount={BigInt(checked.amount)} />
            </>
          )}
        </div>
      )}
    </Sheet>
  );
}

/**
 * The category limit that approving a claim would go over right now. Its own checks say how things stood when it was sent,
 * and others may have been approved since. Undefined until that is known; `amount` is null while nobody has said it in dollars.
 */
function useLimitNow(e: Expense | null, amount: bigint | null, claims: Expense[] | undefined): string | null | undefined {
  const { workspace } = useSession();
  const policies = useLoad(() => (e ? api<Policy[]>(`/api/workspaces/${workspace!.id}/expense-policies`) : Promise.resolve(undefined)), [workspace?.id, e?.id]);
  if (!e || !claims || !policies.data) return undefined;
  const p = policies.data.find((x) => x.category === e.category);
  const month = e.expense_date.slice(0, 7);
  return p ? overLimit(p, amount, { month, left: leftIn(p, spentIn(claims, e.employee_user_id, p.category, month)) }) : null;
}
/** The claimant's own words: what a reviewer weighs the receipt against. */
const Purpose = ({ e }: { e: Expense }) => (e.description ? <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">What it was for: <span className="text-ink">{e.description}</span></p> : null);
const LimitNow = ({ text }: { text: string | null | undefined }) => (text ? <p className="text-sm font-medium text-warn">{text} Approving lets this one through.</p> : null);

/**
 * The last look before a claim is paid: who gets how much, and every warning in full. A receipt in another
 * currency is paid at the USD amount entered here, since the number on it is not dollars.
 */
function ApproveSheet({ e, claims, onClose, onReject, onApproved, onDone }: { e: Expense | null; claims: Expense[] | undefined; onClose: () => void; onReject: (e: Expense) => void; onApproved: (e: Expense) => void; onDone: () => Promise<void> }) {
  const { workspace } = useSession();
  const toast = useToast();
  const [usd, setUsd] = useState("");
  const typed = parseCents(usd);
  const usdError = usd && !typed.error && !(Number(typed.value) > 0) ? "Enter an amount above zero." : typed.error;
  const foreign = e?.foreign_currency ?? null;
  const approve = useAction(async (x: Expense) => {
    await api(`/api/workspaces/${workspace!.id}/expenses/${x.id}/approve`, { body: foreign ? { amount: typed.value } : {} });
    toast({ about: `claim-${x.id}`, tone: "info", text: `Approved ${x.vendor}, ${fmt(foreign ? parseAmount(typed.value!) : x.amount)} tUSDC. It's being paid now.` });
    onApproved(x);
    await onDone();
    return true;
  });
  const close = () => {
    if (approve.busy) return;
    setUsd("");
    approve.setError(null);
    onClose();
  };
  const go = async () => {
    if (e && (!foreign || (typed.value && !usdError)) && (await approve.run(e))) close();
  };
  const amount = !e ? null : !foreign ? BigInt(e.amount) : typed.value && !usdError ? parseAmount(typed.value) : null;
  const limitNow = useLimitNow(e, amount, claims);
  const warnings = e?.checks.filter((c) => !c.pass && c.severity !== "note" && !(limitNow !== undefined && (c.rule === "per_claim_max" || c.rule === "monthly_max"))) ?? [];
  return (
    <Sheet
      open={e !== null}
      onClose={close}
      title="Review claim"
      description={e ? `${e.vendor}, ${receiptDate(e.expense_date)}` : undefined}
      error={approve.error}
      tx={approve.tx}
      footer={
        <>
          <Button type="button" variant="danger" className="mr-auto" disabled={approve.busy} onClick={() => { close(); if (e) onReject(e); }}>Reject</Button>
          <Button data-autofocus type="button" variant="quiet" disabled={approve.busy} onClick={close}>Cancel</Button>
          <Button type="submit" form="approve-claim-form" className="max-sm:basis-full!" busy={approve.busy} disabled={!!foreign && (!typed.value || !!usdError)}>Approve and pay</Button>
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
          <Purpose e={e} />
          {warnings.length > 0 && (
            <div>
              <p className="text-sm font-medium text-warn">Check before you pay</p>
              <ul className="m-0 mt-1.5 list-disc space-y-1.5 pl-5 text-sm text-ink-soft">
                {warnings.map((c) => <li key={c.rule}>{sentence(c.detail)}</li>)}
              </ul>
            </div>
          )}
          {foreign && (
            <Field label="Amount to pay, in USD" hint={`What ${money(e)} is worth in dollars.`} error={usdError}>
              <Input inputMode="decimal" value={usd} onChange={(ev) => setUsd(ev.target.value)} placeholder="0.00" data-autofocus />
            </Field>
          )}
          <LimitNow text={limitNow} />
          <ClaimCaps claimId={e.id} amount={amount} />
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
    if (reject.busy) return;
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
      description={e ? `${e.vendor}, ${receiptDate(e.expense_date)}` : undefined}
      error={reject.error}
      tx={reject.tx}
      footer={
        <>
          <Button type="button" variant="quiet" disabled={reject.busy} onClick={close}>Cancel</Button>
          <Button type="submit" form="reject-claim-form" variant="danger" busy={reject.busy}>Reject</Button>
        </>
      }
    >
      <form id="reject-claim-form" onSubmit={(ev) => { ev.preventDefault(); void go(); }} className="space-y-4">
        <Field label="Reason" hint="The employee sees this." error={tried && short ? "Say why, in a few words." : null}>
          <input ref={field} className={inputCls} placeholder="Reason to reject" value={reason} onChange={(ev) => setReason(ev.target.value)} />
        </Field>
      </form>
    </Sheet>
  );
}

/** Taking a claim back. It stays in the list, as withdrawn. */
function WithdrawSheet({ e, onClose, onDone }: { e: Expense | null; onClose: () => void; onDone: () => Promise<void> }) {
  const { workspace } = useSession();
  const toast = useToast();
  const withdraw = useAction(async (x: Expense) => {
    await api(`/api/workspaces/${workspace!.id}/expenses/${x.id}/withdraw`, { method: "POST" });
    toast({ tone: "info", text: `Withdrew ${x.vendor}, ${money(x)}.` });
    await onDone();
    return true;
  });
  const close = () => {
    if (withdraw.busy) return;
    withdraw.setError(null);
    onClose();
  };
  return (
    <Sheet
      open={e !== null}
      onClose={close}
      title="Withdraw claim"
      description={e ? `${e.vendor}, ${money(e)}` : undefined}
      error={withdraw.error}
      footer={
        <>
          <Button data-autofocus variant="quiet" disabled={withdraw.busy} onClick={close}>Keep claim</Button>
          <Button variant="danger" busy={withdraw.busy} onClick={async () => { if (e && (await withdraw.run(e))) close(); }}>Withdraw</Button>
        </>
      }
    >
      <p className="text-sm text-ink-soft">Nobody will review it. You can claim this receipt again, and a manager will check that claim.</p>
    </Sheet>
  );
}

/** A claim AI turned down, sent on to a manager as it is. */
function AskSheet({ e, onClose, onDone }: { e: Expense | null; onClose: () => void; onDone: () => Promise<void> }) {
  const { workspace, wallet } = useSession();
  const toast = useToast();
  const [note, setNote] = useState("");
  const ask = useAction(async (x: Expense) => {
    const r = await api<{ sealed: boolean; summary: string }>(`/api/workspaces/${workspace!.id}/expenses/${x.id}/ask`, { body: note.trim() ? { note: note.trim() } : {} });
    const what = `${x.vendor}, ${money(x)}.`;
    if (r.sealed) {
      // Asked either way: if signing fails or is declined, the row offers it again.
      try {
        if (!wallet) throw new Error("Unlock your wallet first.");
        const tx = await signClaim(wallet, workspace!, x.id, BigInt(x.amount));
        toast({ text: `${what} Signed and sent to a manager.`, tx });
      } catch (err) {
        toast({ tone: "error", text: `${what} Saved, but not sent yet: ${humanError(err)} Open it and choose Sign and send.` });
      }
    } else toast({ tone: "info", text: `${what} ${r.summary}.` });
    await onDone();
    return true;
  });
  const close = () => {
    if (ask.busy) return;
    setNote("");
    ask.setError(null);
    onClose();
  };
  const go = async () => {
    if (e && (await ask.run(e))) close();
  };
  return (
    <Sheet
      open={e !== null}
      onClose={close}
      title="Ask a manager"
      description={e ? `${e.vendor}, ${money(e)}` : undefined}
      error={ask.error}
      tx={ask.tx}
      footer={
        <>
          <Button type="button" variant="quiet" disabled={ask.busy} onClick={close}>Cancel</Button>
          <Button type="submit" form="ask-form" busy={ask.busy}>Send</Button>
        </>
      }
    >
      <form id="ask-form" onSubmit={(ev) => { ev.preventDefault(); void go(); }} className="space-y-4">
        {e?.description && <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">You said it was for: <span className="text-ink">{e.description}</span></p>}
        <Field label="Why was it for work? (optional)" hint="The manager sees this with your claim.">
          <Input data-autofocus value={note} onChange={(ev) => setNote(ev.target.value)} maxLength={200} placeholder="Dinner with the Acme team" />
        </Field>
      </form>
    </Sheet>
  );
}

const POLICY_FIELDS = [
  ["perClaimMax", "Per claim"],
  ["monthlyMax", "Per month"],
  ["receiptRequiredOver", "Receipt needed over"],
  ["autoApproveUnder", "Under"],
] as const;
type PolicyKey = (typeof POLICY_FIELDS)[number][0];
type AutoMode = "budget" | "under" | "never";
/** What was typed or chosen for a category. Anything else follows what is saved. */
type PolicyDraft = Partial<Record<PolicyKey, string>> & { mode?: AutoMode };

const toText = (u: string) => editable(BigInt(u));
const sameAmount = (text: string, units: string) => parseAmount(normAmount(text)) === BigInt(units);

/** A category as the form shows it: what was typed over what is saved, what is wrong with it, and what a save would send. */
function editedPolicy(p: Policy, d: PolicyDraft = {}) {
  const mode: AutoMode = d.mode ?? (withinBudgetAuto(p) ? "budget" : BigInt(p.autoApproveUnder) > 0n ? "under" : "never");
  const text = (k: PolicyKey) => d[k] ?? toText(p[k]);
  const errs = Object.fromEntries(POLICY_FIELDS.filter(([k]) => k !== "autoApproveUnder" || mode === "under").map(([k]) => [k, limitError(text(k))])) as Partial<Record<PolicyKey, string | null>>;
  const invalid = Object.values(errs).some(Boolean);
  const send: Record<PolicyKey, string> = {
    perClaimMax: text("perClaimMax"),
    monthlyMax: text("monthlyMax"),
    receiptRequiredOver: text("receiptRequiredOver"),
    autoApproveUnder: mode === "budget" ? text("perClaimMax") : mode === "never" ? "0" : text("autoApproveUnder"),
  };
  const changed = Object.keys(d).length > 0 && (invalid || POLICY_FIELDS.some(([k]) => !sameAmount(send[k], p[k])));
  return { mode, text, errs, invalid, send, changed };
}

/** Every limit in one form with one Save, which sends only what changed. */
function LimitsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { workspace } = useSession();
  const toast = useToast();
  const base = `/api/workspaces/${workspace!.id}`;
  const auto = useLoad(() => (open ? api<AutoMonth>(`${base}/auto-approval`) : Promise.resolve(undefined)), [base, open]);
  const policies = useLoad(() => (open ? api<Policy[]>(`${base}/expense-policies`) : Promise.resolve(undefined)), [base, open]);
  const [month, setMonth] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [shop, setShop] = useState<string | null>(null);
  const [spot, setSpot] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, PolicyDraft>>({});

  // The monthly total is optional: left empty there is none.
  const noTotal = month !== null && month.trim() === "";
  const monthError = month === null || noTotal ? null : limitError(month);
  const savedMonth = auto.data?.monthMax ?? null;
  const monthChanged = month !== null && !!auto.data && (noTotal ? savedMonth !== null : !!monthError || savedMonth === null || !sameAmount(month, savedMonth));
  // So is the amount above which only the owner approves.
  const savedOver = auto.data?.ownerOver ?? null;
  const noOver = over !== null && over.trim() === "";
  const overError = over === null || noOver ? null : limitError(over);
  const overChanged = over !== null && !!auto.data && (noOver ? savedOver !== null : !!overError || savedOver === null || !sameAmount(over, savedOver));
  // How much a shop nobody has approved before can be paid without a look. There is always one; 0 means every new shop.
  const savedShop = auto.data?.newShopOver;
  const shopError = shop === null ? null : limitError(shop);
  const shopChanged = shop !== null && savedShop !== undefined && (!!shopError || !sameAmount(shop, savedShop));
  // Claims that nothing holds, picked at random: the only thing that finds a perfect fake. 0 or empty means none.
  const savedSpot = auto.data?.spotCheckPercent;
  const spotNumber = spot === null ? 0 : Number(spot.trim() || "0");
  const spotError = spot !== null && !/^\d{0,3}$/.test(spot.trim()) ? "Enter a whole number from 0 to 100." : spotNumber > 100 ? "Enter 100 or less." : null;
  const spotChanged = spot !== null && savedSpot !== undefined && (!!spotError || spotNumber !== savedSpot);
  const rows = (policies.data ?? []).map((p) => ({ p, ...editedPolicy(p, drafts[p.category]) }));
  const edited = rows.filter((r) => r.changed);
  const changed = monthChanged || overChanged || shopChanged || spotChanged || edited.length > 0;
  const invalid = !!monthError || !!overError || !!shopError || !!spotError || edited.some((r) => r.invalid);

  const save = useAction(async () => {
    // Together, so the owner's wallet asks once: all of it is saved, or none.
    const categories = Object.fromEntries(edited.map((r) => [r.p.category, Object.fromEntries(POLICY_FIELDS.map(([k]) => [k, normAmount(r.send[k])]))]));
    await api(`${base}/spending-limits`, { method: "PUT", body: { categories, ...(monthChanged ? { monthMax: noTotal ? null : normAmount(month!) } : {}), ...(overChanged ? { ownerOver: noOver ? null : normAmount(over!) } : {}), ...(shopChanged ? { newShopOver: normAmount(shop!) } : {}), ...(spotChanged ? { spotCheckPercent: spotNumber } : {}) } });
    await Promise.all([auto.reload(), policies.reload()]);
    toast({ text: "Spending limits saved." });
    return true;
  });
  const close = () => {
    if (save.busy) return;
    leave();
  };
  const leave = () => {
    setMonth(null);
    setOver(null);
    setShop(null);
    setSpot(null);
    setDrafts({});
    save.setError(null);
    onClose();
  };
  const change = (category: string, d: PolicyDraft) => setDrafts((all) => ({ ...all, [category]: { ...all[category], ...d } }));

  return (
    <Sheet
      side
      open={open}
      onClose={close}
      title="Spending limits"
      help="By category, per person. A claim over a limit goes to a manager."
      error={save.error}
      footer={
        <>
          <Button type="button" variant="quiet" disabled={save.busy} onClick={close}>Cancel</Button>
          <Button type="submit" form="limits-form" busy={save.busy} disabled={invalid || !changed}>Save</Button>
        </>
      }
    >
      <form
        id="limits-form"
        noValidate
        onSubmit={async (e) => {
          e.preventDefault();
          if (!invalid && changed && (await save.run())) leave();
        }}
      >
        {/* Even a convincing fake receipt gets one person no further than this in a month without a manager looking. */}
        {auto.error && !auto.data ? (
          <LoadError what="the approval limits" error={auto.error} onRetry={() => void auto.reload()} />
        ) : savedMonth !== null || month !== null ? (
          // From before the weekly and monthly caps, which do the same and more: only shown where a company still has one.
          <div className="mb-6 border-b border-rule pb-6">
            <Field label="Approved automatically, per person each month" hint="Counts next to the weekly and monthly caps. Leave it empty to use only the caps." error={monthError}>
              <AmountInput placeholder="No total" value={month ?? toText(savedMonth!)} readOnly={!auto.data || save.busy} onChange={(e) => setMonth(e.target.value)} />
            </Field>
          </div>
        ) : null}
        {auto.data ? (
          <div className="mb-6 space-y-6">
            {savedShop !== undefined ? (
              <Field label="A manager checks new shops over" hint="Until someone approves a claim from that shop. Enter 0 to check every new shop." error={shopError}>
                <AmountInput value={shop ?? toText(savedShop)} readOnly={save.busy} onChange={(e) => setShop(e.target.value)} />
              </Field>
            ) : null}
            {savedSpot !== undefined ? (
              <Field label="Random checks, in every 100 automatic claims" hint="A manager looks at these before they are paid. Finds fakes that look perfect. Enter 0 for none." error={spotError}>
                <Input inputMode="numeric" className="tabular-nums" value={spot ?? String(savedSpot)} readOnly={save.busy} onChange={(e) => setSpot(e.target.value)} />
              </Field>
            ) : null}
            <Field label="Only the owner approves claims over" hint="Leave it empty to let managers approve any amount." error={overError}>
              <AmountInput placeholder="No amount" value={over ?? (savedOver === null ? "" : toText(savedOver))} readOnly={save.busy} onChange={(e) => setOver(e.target.value)} />
            </Field>
          </div>
        ) : null}
        <p className="mb-6 text-sm text-ink-soft">Weekly and monthly caps for each person are in <Link className="text-ink underline underline-offset-[3px]" to="/company">Settings</Link>.</p>
        <div>
          {policies.error && !policies.data ? (
            <LoadError what="the spending limits" error={policies.error} onRetry={() => void policies.reload()} />
          ) : !policies.data ? (
            <SkeletonRows rows={4} label="Loading the spending limits" />
          ) : (
            <div className="space-y-6">
              {rows.map(({ p, mode, text, errs }) => {
                const amountField = ([k, label]: (typeof POLICY_FIELDS)[number]) => (
                  <Field label={label} error={errs[k]}>
                    <AmountInput value={text(k)} readOnly={save.busy} onChange={(e) => change(p.category, { [k]: e.target.value })} />
                  </Field>
                );
                // On a phone the last three take the full width: the choices don't fit in half of it.
                const wide = "max-sm:col-span-2";
                return (
                  <section key={p.category} aria-labelledby={`limits-${p.category}`} className="border-t border-rule pt-6 first:border-t-0 first:pt-0">
                    <h3 id={`limits-${p.category}`} className="mb-3 text-sm font-medium text-ink">{categoryName(p.category)}</h3>
                    <div className="grid grid-cols-2 items-start gap-3">
                      {POLICY_FIELDS.slice(0, 3).map((f, i) => <div key={f[0]} className={i === 2 ? wide : undefined}>{amountField(f)}</div>)}
                      <div className={wide}>
                        <Field label="Approve automatically">
                          <Select value={mode} disabled={save.busy} onChange={(e) => change(p.category, { mode: e.target.value as AutoMode })}>
                            <option value="budget">Any amount allowed</option>
                            <option value="under">Under an amount</option>
                            <option value="never">Never</option>
                          </Select>
                        </Field>
                      </div>
                      {mode === "under" && <div className={`${wide} sm:col-start-2`}>{amountField(POLICY_FIELDS[3])}</div>}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </form>
    </Sheet>
  );
}
