/**
 * The employee's Overview: their pay, claims waiting to be paid, and their own money, on one page.
 * Everything here is real data: the balance is decrypted in this browser (useBalances), payslips come
 * from /payroll/mine and claims from /expenses (which the API scopes to the employee). The Invest card
 * reads the employee's own SIP plans (/sip/mine) and shows only while they have one.
 */
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Amount, Button, LoadError, PageHeader, PanelTitle, Sheet, SkeletonRows, StatusPill, TxIcon, buttonCls, claimStatus, fmtDate, plainReason, useLoad, useToast } from "../components/ui";
import { formatAmount, sipReason } from "@ledgerline/core";
import { api } from "../lib/api";
import { balanceHelp } from "../lib/money";
import { moneyRows, type MoneyRow } from "../lib/overview";
import { useSession } from "../lib/session";
import { SubmitExpense } from "./expenses";
import { BalanceHero, TransferForm, WithdrawForm, useBalances, type Payslip } from "./money";

/** The fields of a claim this page reads (GET /expenses returns more). */
interface Claim {
  id: string;
  vendor: string;
  category: string;
  expense_date: string;
  created_at?: string;
  /** When the payment was made (also the time of an attempt that failed). */
  paying_since?: string | null;
  amount: string;
  status: string;
  decision_reason: string | null;
  payment_error: string | null;
  tx_hash: string | null;
}

const PENDING = ["flagged", "approved", "paying", "failed"];
const cardCls = "surface rounded-[14px] p-5 min-[1600px]:p-6";
const linkCls = "text-sm font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink";

/** What happens next with a claim, only where its status pill doesn't already say it. */
function claimNote(c: Claim): string {
  if (c.status === "approved") return c.payment_error ? "The owner will pay it." : "Payment on its way.";
  if (c.status === "failed") return "Payment didn't go through. The owner can try again.";
  return "";
}

type Panel = null | "claim" | "send" | "withdraw";

export function EmployeeHome() {
  const { workspace, identity } = useSession();
  const toast = useToast();
  const { balances, error, reload } = useBalances();
  const ws = workspace?.id;
  const pay = useLoad(() => (ws ? api<Payslip[]>(`/api/workspaces/${ws}/payroll/mine`) : Promise.resolve([] as Payslip[])), [ws]);
  const claims = useLoad(() => (ws ? api<Claim[]>(`/api/workspaces/${ws}/expenses`) : Promise.resolve([] as Claim[])), [ws]);
  const [sheet, setSheet] = useState<Panel>(null);
  const [busy, setBusy] = useState(false);

  // When a claim the page was waiting on gets paid, say so and refresh the balance it landed in.
  const seen = useRef<Map<string, Claim> | null>(null);
  useEffect(() => {
    const items = claims.data;
    if (!items) return;
    const before = seen.current;
    seen.current = new Map(items.map((c) => [c.id, c]));
    if (!before) return;
    const paid = items.filter((c) => c.status === "paid" && before.has(c.id) && before.get(c.id)!.status !== "paid");
    for (const c of paid) toast({ text: `You were reimbursed for ${c.vendor}. It's in your private balance.`, tx: c.tx_hash });
    if (paid.length) void reload();
  }, [claims.data, reload, toast]);

  if (!workspace || !identity) return null;
  const registered = workspace.me.onchain_status === "registered";
  const offboarding = workspace.me.status === "offboarding";
  const canClaim = registered && !offboarding;
  // Everyone who is leaving gets this page, managers and auditors too. With a private wallet they can still cash out;
  // without one (an auditor never has one) there is no balance here, and nothing to set up any more.
  const hasBalance = !offboarding || registered;
  const first = identity.name.trim().split(/\s+/)[0] ?? identity.name;
  const slips = pay.data;
  const pending = (claims.data ?? []).filter((c) => PENDING.includes(c.status));
  const { paid, unpaid } = moneyRows(slips ?? [], claims.data ?? []);
  // Each sheet closes only itself: going from Transfer straight to Withdraw fires Transfer's close event after Withdraw opens.
  const closeOnly = (p: Panel) => () => {
    if (!busy) setSheet((s) => (s === p ? null : s));
  };
  const newClaim = <Button onClick={() => setSheet("claim")}>New claim</Button>;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        lede={`Hi ${first}.`}
        primary={canClaim ? newClaim : !registered && !offboarding ? <Link to="/setup" className={buttonCls("primary")}>Set up your private wallet</Link> : undefined}
        actions={
          hasBalance ? (
            <>
              <Button variant="quiet" disabled={!registered} onClick={() => setSheet("send")}>Transfer</Button>
              <Button variant="quiet" disabled={!registered} onClick={() => setSheet("withdraw")}>Withdraw</Button>
            </>
          ) : undefined
        }
      />

      {hasBalance ? (
        <BalanceHero
          title="My balance"
          help={balanceHelp(false)}
          balances={balances}
          error={error}
          emptyText="Nothing here yet. Your pay and reimbursements land here."
          unregisteredText="Set up your private wallet to get paid here."
        />
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:gap-6 lg:grid-cols-12">
        <section className={`${cardCls} min-w-0 lg:col-span-6`} aria-labelledby="pending-title">
          <PanelTitle
            id="pending-title"
            title={pending.length ? `Claims in progress (${pending.length})` : "Claims in progress"}
            aside={!offboarding ? <Link to="/expenses" className={linkCls}>All claims</Link> : undefined}
          />
          {claims.error && !claims.data ? (
            <div className="mt-3"><LoadError what="your claims" error={claims.error} onRetry={() => void claims.reload()} /></div>
          ) : !claims.data ? (
            <div className="mt-3"><SkeletonRows rows={3} label="Loading your claims" /></div>
          ) : pending.length === 0 ? (
            <p className="mt-3 text-sm text-ink-soft">Nothing waiting.</p>
          ) : (
            <ul className="m-0 mt-2 list-none p-0">
              {pending.map((c) => (
                <li key={c.id} className="flex min-h-14 items-center gap-3 border-b border-rule py-2.5 text-sm last:border-b-0">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-ink">{c.vendor}</span>
                    <span className="block text-xs text-ink-soft">
                      <span className="capitalize">{c.category}</span>, {fmtDate(c.expense_date)}. {claimNote(c)}
                    </span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1">
                    <span className="font-medium tabular-nums"><Amount units={c.amount} /></span>
                    <StatusPill status={claimStatus(c)} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className={`${cardCls} min-w-0 lg:col-span-6`} aria-labelledby="history-title">
          <PanelTitle id="history-title" title="Paid to you" aside={slips && slips.length > 0 ? <Link to="/wallet" className={linkCls}>All pay</Link> : undefined} />
          {pay.error && !slips ? (
            <div className="mt-3"><LoadError what="your pay" error={pay.error} onRetry={() => void pay.reload()} /></div>
          ) : null}
          {paid.length > 0 ? (
            <MoneyList rows={paid} />
          ) : (!slips && !pay.error) || (!claims.data && !claims.error) ? (
            <div className="mt-3"><SkeletonRows rows={3} label="Loading your history" /></div>
          ) : slips && claims.data ? (
            <p className="mt-3 text-sm text-ink-soft">No pay or reimbursements yet.</p>
          ) : null}
          {claims.error && !claims.data ? <p className="mt-3 text-sm text-ink-soft">Your reimbursements didn't load.</p> : null}
        </section>

        {unpaid.length > 0 ? (
          <section className={`${cardCls} min-w-0 lg:col-span-12`} aria-labelledby="unpaid-title">
            <PanelTitle id="unpaid-title" title="Not paid" />
            <MoneyList rows={unpaid} />
          </section>
        ) : null}
      </div>

      <InvestCard />

      {canClaim && (
        <SubmitExpense
          open={sheet === "claim"}
          onClose={() => setSheet((s) => (s === "claim" ? null : s))}
          onSubmitted={() => setSheet((s) => (s === "claim" ? null : s))}
          onDone={async () => {
            await claims.reload();
          }}
        />
      )}

      <Sheet open={sheet === "send"} onClose={closeOnly("send")} title="Transfer" description={busy && sheet === "send" ? "Working… keep this open until it finishes." : undefined}>
        <TransferForm
          balances={balances}
          onBusy={setBusy}
          onWithdraw={() => setSheet("withdraw")}
          onDone={async () => {
            await reload();
            setSheet(null);
          }}
        />
      </Sheet>

      <Sheet open={sheet === "withdraw"} onClose={closeOnly("withdraw")} title="Withdraw" description={busy && sheet === "withdraw" ? "Working… keep this open until it finishes." : undefined}>
        <WithdrawForm
          balances={balances}
          hint="The amount you withdraw becomes public."
          onBusy={setBusy}
          onDone={async () => {
            await reload();
            setSheet(null);
          }}
        />
      </Sheet>
    </div>
  );
}

/** Pay and reimbursements, one row each. */
function MoneyList({ rows }: { rows: MoneyRow[] }) {
  return (
    <ul className="m-0 mt-2 list-none p-0">
      {rows.map((h) => (
        <li key={h.key} className="flex min-h-14 items-center gap-3 border-b border-rule py-2.5 text-sm last:border-b-0">
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-ink">{h.title}</span>
            <span className="block text-xs text-ink-soft">
              {h.kind}, {fmtDate(h.date)}
              {h.tx ? <TxIcon hash={h.tx} what={h.title} /> : null}
            </span>
            {h.status === "failed" && <span className="mt-0.5 block text-[13px] leading-snug text-ink-soft">Payment didn't go through. The owner can try again.</span>}
            {h.status === "rejected" && <span className="mt-0.5 block text-[13px] leading-snug text-alert">{h.reason ? plainReason(h.reason) : "Ask your manager why."}</span>}
          </span>
          <span className="flex shrink-0 flex-col items-end gap-1">
            <span className={`font-medium tabular-nums ${h.status === "rejected" ? "text-ink-soft line-through decoration-ink-faint" : ""}`}>
              <Amount units={h.amount} />
            </span>
            <StatusPill status={h.status} />
          </span>
        </li>
      ))}
    </ul>
  );
}

interface SipMineSummary {
  enabled: boolean;
  plans: { plan: { id: number; status: string; terms: { amount: string } }; quote: { ok: boolean; reason: number; nextRunAt: number } | null }[];
}

/** The employee's recurring buys (the adjustable SIP), in one card. Their own plans only. */
function InvestCard() {
  const mine = useLoad(() => api<SipMineSummary>("/api/sip/mine"), []);
  const data = mine.data;
  if (!data || !data.enabled) return null;
  const live = data.plans.filter((p) => p.plan.status !== "cancelled" && p.quote?.reason !== 5);
  if (live.length === 0) return null;
  const next = live
    .filter((p) => p.plan.status === "active" && p.quote)
    .map((p) => p.quote!)
    .sort((a, b) => a.nextRunAt - b.nextRunAt)[0];
  return (
    <section className={cardCls} aria-labelledby="invest-title">
      <PanelTitle
        id="invest-title"
        title="Recurring buys"
        aside={<Link to="/invest" className={linkCls}>Open Invest</Link>}
      />
      <p className="mt-2 text-sm text-ink-soft">
        {`${live.length} ${live.length === 1 ? "plan" : "plans"}, ${formatAmount(live.reduce((s, p) => s + BigInt(p.plan.terms.amount), 0n))} tUSDC each time. ${
          next ? (next.ok ? "A buy is due now." : next.reason === 6 || next.reason === 7 || next.reason === 4 ? `Next buy ${fmtDate(next.nextRunAt * 1000)}.` : `Waiting: ${sipReason(next.reason)}.`) : ""
        }`}{" "}
        <span className="text-ink">Buys are public.</span>
      </p>
    </section>
  );
}
