/**
 * The employee's Overview: their pay, claims waiting to be paid, and their own money, on one page.
 * Everything here is real data: the balance is decrypted in this browser (useBalances), payslips come
 * from /payroll/mine and claims from /expenses (which the API scopes to the employee). The Recurring buys
 * card reads the employee's own SIP plans (/sip/mine) and shows only while they have one.
 */
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  Amount,
  Button,
  Card,
  CardLink,
  LoadError,
  PageHeader,
  PanelTitle,
  Sheet,
  SkeletonRows,
  StatusPill,
  TxLink,
  buttonCls,
  claimStatus,
  fmtDate,
  fmtPayday,
  pageGrid,
  plainReason,
  useChanged,
  useLoad,
  useToast,
} from "../components/ui";
import { TourPrompt } from "../components/welcome-tour";
import { formatAmount, sipReason } from "@ledgerline/core";
import { MyCaps } from "../components/spending-caps";
import { api } from "../lib/api";
import { categoryName } from "../lib/claim-form";
import { balanceHelp } from "../lib/money";
import { moneyRows, type MoneyRow } from "../lib/overview";
import { useSession, type Role } from "../lib/session";
import { claimPayProblem } from "../lib/pay-problem";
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
  /** From before 23 December 2026: the server never pays it by itself. */
  by_hand?: boolean;
  tx_hash: string | null;
  /** Set while the amount is still the receipt's, in this currency and not in dollars. */
  foreign_currency: string | null;
}

const PENDING = ["flagged", "approved", "paying", "failed"];
/** The latest payments on this page; the rest are under All pay. */
const PAID_SHOWN = 5;

/** What happens next with a claim, only where its status pill doesn't already say it. */
function claimNote(c: Claim, role: Role): string {
  if (c.status === "approved") return c.payment_error ? (claimPayProblem(c.payment_error, { role, mine: true, byHand: c.by_hand }) ?? "The owner will pay it.") : "Payment on its way.";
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
  const buys = useRecurringBuys();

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
  const payday = workspace.nextPayrollAt && !offboarding && new Date(workspace.nextPayrollAt).getTime() > Date.now() ? fmtPayday(workspace.nextPayrollAt, workspace.paydayZone) : null;
  // Two columns once there is enough for the side one; with a claim or two, rows of cards, so none is mostly empty.
  const columns = pending.length + unpaid.length + (buys ? 1 : 0) >= 5;
  const wide = !hasBalance ? "xl:col-span-12" : "";
  // Each sheet closes only itself: going from Transfer straight to Withdraw fires Transfer's close event after Withdraw opens.
  const closeOnly = (p: Panel) => () => {
    if (!busy) setSheet((s) => (s === p ? null : s));
  };
  const newClaim = <Button onClick={() => setSheet("claim")}>New claim</Button>;

  return (
    <div>
      <PageHeader
        title="Overview"
        lede={payday ? `Next payday ${payday}` : `Hi ${first}.`}
        primary={canClaim ? newClaim : !registered && !offboarding ? <Link to="/setup" className={buttonCls("primary")}>Set up your private wallet</Link> : undefined}
        actions={
          hasBalance ? (
            <Button variant="quiet" disabled={!registered} onClick={() => setSheet("withdraw")}>Withdraw</Button>
          ) : undefined
        }
      />

      <TourPrompt />

      {/* Phone: balance, claims, paid, not paid, buys. The two wrappers become columns on a wide page when both have enough to show. */}
      <div className={pageGrid}>
        <div className={columns ? "contents min-w-0 flex-col gap-6 xl:col-span-8 xl:flex" : "contents"}>
          {hasBalance ? (
            <div className={columns ? "" : "xl:col-span-8"}>
              <BalanceHero
                title="My balance"
                help={balanceHelp(false)}
                balances={balances}
                error={error}
                emptyText="Nothing here yet. Your pay and reimbursements land here."
                unregisteredText="Set up your private wallet to get paid here."
              >
                <Button variant="quiet" className="max-sm:min-h-11" disabled={!registered} onClick={() => setSheet("send")}>Transfer</Button>
                <Link to="/wallet" className={`${buttonCls("ghost")} max-sm:min-h-11`}>Open my wallet</Link>
              </BalanceHero>
            </div>
          ) : null}

          <Card as="section" className={`order-2 ${columns ? "xl:order-none xl:grow" : "xl:col-span-12"}`} aria-labelledby="history-title">
            <PanelTitle id="history-title" title="Paid to you" aside={slips && slips.length > 0 ? <CardLink to="/wallet">All pay</CardLink> : undefined} />
            {pay.error && !slips ? (
              <div className="mt-3"><LoadError what="your pay" error={pay.error} onRetry={() => void pay.reload()} /></div>
            ) : null}
            {paid.length > 0 ? (
              <MoneyList rows={paid.slice(0, PAID_SHOWN)} all={paid} />
            ) : (!slips && !pay.error) || (!claims.data && !claims.error) ? (
              <div className="mt-2"><SkeletonRows rows={3} label="Loading your history" /></div>
            ) : slips && claims.data ? (
              <p className="mt-2 flex min-h-11 items-center text-sm text-ink-soft">No pay or reimbursements yet.</p>
            ) : null}
            {claims.error && !claims.data ? <p className="mt-3 text-sm text-ink-soft">Your reimbursements didn't load.</p> : null}
          </Card>
        </div>

        <div className={columns ? "contents min-w-0 flex-col gap-6 xl:col-span-4 xl:flex [&>*:last-child]:grow" : "contents"}>
          <Card as="section" className={`order-1 ${columns ? "xl:order-none" : wide || "xl:col-span-4"}`} aria-labelledby="pending-title">
            <PanelTitle
              id="pending-title"
              title={pending.length ? `Claims in progress (${pending.length})` : "Claims in progress"}
              aside={!offboarding ? <CardLink to="/expenses">All claims</CardLink> : undefined}
            />
            {claims.error && !claims.data ? (
              <div className="mt-3"><LoadError what="your claims" error={claims.error} onRetry={() => void claims.reload()} /></div>
            ) : !claims.data ? (
              <div className="mt-2"><SkeletonRows rows={2} label="Loading your claims" /></div>
            ) : pending.length === 0 ? (
              <p className="mt-2 flex min-h-11 items-center text-sm text-ink-soft">Nothing waiting.</p>
            ) : (
              <ul className="m-0 mt-2 list-none p-0">
                {pending.map((c) => (
                  <li key={c.id} className="flex min-h-14 items-center gap-3 border-b border-rule py-2.5 text-sm last:border-b-0">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-ink">{c.vendor}</span>
                      <span className="block text-xs text-ink-soft">
                        {categoryName(c.category)}, {fmtDate(c.expense_date)}. {claimNote(c, workspace.me.role)}
                      </span>
                    </span>
                    <span className="flex shrink-0 flex-col items-end gap-1">
                      <span className="font-medium tabular-nums"><Amount units={c.amount} />{c.foreign_currency && ` ${c.foreign_currency}`}</span>
                      <StatusPill status={claimStatus(c)} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {canClaim && <MyCaps className={`order-1 ${columns ? "xl:order-none" : "xl:col-span-12"}`} stacked={columns} changed={(claims.data ?? []).map((c) => `${c.id}:${c.status}`).join()} />}

          {unpaid.length > 0 ? (
            <Card as="section" className={`order-3 ${columns ? "xl:order-none" : buys ? "xl:col-span-8" : "xl:col-span-12"}`} aria-labelledby="unpaid-title">
              <PanelTitle id="unpaid-title" title="Not paid" />
              <MoneyList rows={unpaid} currencies={new Map((claims.data ?? []).map((c) => [`c-${c.id}`, c.foreign_currency]))} />
            </Card>
          ) : null}

          {buys ? (
            <Card as="section" className={`order-4 ${columns ? "xl:order-none" : unpaid.length > 0 ? "xl:col-span-4" : "xl:col-span-12"}`} aria-labelledby="invest-title">
              <PanelTitle id="invest-title" title="Recurring buys" aside={<CardLink to="/invest">Open Invest</CardLink>} />
              <p className="mt-2 text-sm text-ink-soft">
                {buys} <span className="text-ink">Buys are public.</span>
              </p>
            </Card>
          ) : null}
        </div>
      </div>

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

/**
 * Pay and reimbursements, one row each, ending in the payment on Stellar. A row that has just arrived is marked once;
 * `all` is the uncut list, so an older row moving up isn't.
 */
function MoneyList({ rows, all = rows, currencies }: { rows: MoneyRow[]; all?: MoneyRow[]; /** By row key, for a claim that isn't in dollars. */ currencies?: Map<string, string | null> }) {
  const changed = useChanged(all, (r) => r.key, (r) => r.status);
  const links = rows.some((r) => r.tx);
  return (
    <ul className="m-0 mt-2 list-none p-0">
      {rows.map((h) => (
        <li key={h.key} className={`flex min-h-14 items-center gap-4 border-b border-rule py-2.5 text-sm last:border-b-0 ${changed.has(h.key) ? "row-changed" : ""}`}>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-ink">{h.title}</span>
            <span className="block text-xs text-ink-soft">{h.kind}, {fmtDate(h.date)}</span>
            {h.status === "failed" && <span className="mt-0.5 block text-[13px] leading-snug text-ink-soft">Payment didn't go through. The owner can try again.</span>}
            {h.status === "rejected" && <span className="mt-0.5 block text-[13px] leading-snug text-alert [overflow-wrap:anywhere]">{h.reason ? plainReason(h.reason) : "Ask your manager why."}</span>}
            {h.ask && <Link to={`/expenses?ask=${h.ask}`} className={`mt-2 ${buttonCls("quiet", "sm")} max-sm:min-h-11`}>Ask a manager</Link>}
          </span>
          <span className="flex shrink-0 flex-col items-end gap-1">
            <span className={`font-medium tabular-nums ${h.status === "rejected" ? "text-ink-soft line-through decoration-ink-faint" : ""}`}>
              <Amount units={h.amount} />{currencies?.get(h.key) && ` ${currencies.get(h.key)}`}
            </span>
            {h.status !== "paid" ? <StatusPill status={h.status} /> : null}
          </span>
          {/* Its own column, so the amounts stay in line when a row has no payment to open. */}
          {links ? <span className="w-8 shrink-0 text-right text-[13px]"><TxLink hash={h.tx} label="View" /></span> : null}
        </li>
      ))}
    </ul>
  );
}

interface SipMineSummary {
  enabled: boolean;
  plans: { plan: { id: number; status: string; terms: { amount: string } }; quote: { ok: boolean; reason: number; nextRunAt: number } | null }[];
}

/** The employee's own recurring buys (the adjustable SIP) in a sentence or two; null while they have none. */
function useRecurringBuys(): string | null {
  const mine = useLoad(() => api<SipMineSummary>("/api/sip/mine"), []);
  const data = mine.data;
  if (!data || !data.enabled) return null;
  const live = data.plans.filter((p) => p.plan.status !== "cancelled" && p.quote?.reason !== 5);
  if (live.length === 0) return null;
  const next = live
    .filter((p) => p.plan.status === "active" && p.quote)
    .map((p) => p.quote!)
    .sort((a, b) => a.nextRunAt - b.nextRunAt)[0];
  const each = formatAmount(live.reduce((s, p) => s + BigInt(p.plan.terms.amount), 0n));
  const when = !next ? "" : next.ok ? " A buy is due now." : next.reason === 6 || next.reason === 7 || next.reason === 4 ? ` Next buy ${fmtDate(next.nextRunAt * 1000)}.` : ` Waiting: ${sipReason(next.reason)}.`;
  return `${live.length} ${live.length === 1 ? "plan" : "plans"}, ${each} tUSDC each time.${when}`;
}
