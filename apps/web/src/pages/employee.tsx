/**
 * The employee's Overview: their pay, claims waiting to be paid, and their own money, on one page.
 * Everything here is real data: the balance is decrypted in this browser (useBalances), payslips come
 * from /payroll/mine and claims from /expenses (which the API scopes to the employee). The Invest card
 * reads the employee's own SIP plans (/sip/mine).
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { FileUp } from "lucide-react";
import { Amount, Button, LoadError, PageHeader, PanelTitle, Sheet, SkeletonRows, StatusPill, TxLink, buttonCls, fmtDate, useLoad, useToast } from "../components/ui";
import { formatAmount, sipReason } from "@ledgerline/core";
import { api } from "../lib/api";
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
  amount: string;
  status: string;
  decision_reason: string | null;
  payment_error: string | null;
  tx_hash: string | null;
}

const PENDING = ["flagged", "approved", "paying", "failed"];
const cardCls = "surface rounded-[14px] p-5 min-[1600px]:p-6";
const linkCls = "text-sm font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink";

/** Where a claim stands, in a few words the employee can act on. */
function claimNote(c: Claim): string {
  if (c.status === "flagged") return "Waiting for a manager's review";
  if (c.status === "paying") return "Being paid now";
  if (c.status === "approved") return c.payment_error ? "Approved; the owner will pay it from the treasury" : "Approved; payment on its way";
  if (c.status === "failed") return "Payment didn't go through; the owner can retry";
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
  const first = identity.name.trim().split(/\s+/)[0] ?? identity.name;
  const slips = pay.data;
  const latest = slips?.[0];
  const paidTotal = (slips ?? []).filter((p) => p.status === "paid").reduce((a, p) => a + BigInt(p.amount), 0n);
  const pending = (claims.data ?? []).filter((c) => PENDING.includes(c.status));
  const history: { key: string; kind: string; title: string; date: string; amount: string; status: string; tx: string | null; reason?: string | null }[] = [
    ...(slips ?? []).map((p) => ({ key: `p-${p.id}`, kind: "Pay", title: p.period_label, date: p.created_at, amount: p.amount, status: p.status, tx: p.tx_hash })),
    ...(claims.data ?? [])
      .filter((c) => c.status === "paid" || c.status === "rejected")
      .map((c) => ({ key: `c-${c.id}`, kind: "Reimbursement", title: c.vendor, date: c.created_at ?? c.expense_date, amount: c.amount, status: c.status, tx: c.tx_hash, reason: c.status === "rejected" ? c.decision_reason : null })),
  ]
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, 8);
  // Each sheet closes only itself: going from Transfer straight to Withdraw fires Transfer's close event after Withdraw opens.
  const closeOnly = (p: Panel) => () => {
    if (!busy) setSheet((s) => (s === p ? null : s));
  };
  const upload = (
    <Button onClick={() => setSheet("claim")}>
      <FileUp className="size-4" aria-hidden />
      Upload invoice
    </Button>
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        lede={`Hi ${first}.`}
        primary={canClaim ? upload : !registered ? <Link to="/setup" className={buttonCls("primary")}>Set up your private wallet</Link> : undefined}
        actions={
          <>
            <Button variant="quiet" disabled={!registered} onClick={() => setSheet("send")}>Transfer</Button>
            <Button variant="quiet" disabled={!registered} onClick={() => setSheet("withdraw")}>Withdraw</Button>
          </>
        }
      />

      <div className="grid grid-cols-1 gap-3 sm:gap-6 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-8">
          <BalanceHero
            title="My balance"
            balances={balances}
            error={error}
            emptyText="Nothing here yet. Your pay and reimbursements land here."
            unregisteredText="Set up your private wallet first. Your pay and reimbursements land here after that."
          />
        </div>

        <section className={`${cardCls} min-w-0 self-start lg:col-span-4`} aria-labelledby="payslip-title">
          <PanelTitle id="payslip-title" title="Latest payslip" aside={slips && slips.length > 0 ? <Link to="/wallet" className={linkCls}>All pay</Link> : undefined} />
          {pay.error && !slips ? (
            <div className="mt-3"><LoadError what="your pay" error={pay.error} onRetry={() => void pay.reload()} /></div>
          ) : !slips ? (
            <div className="mt-3"><SkeletonRows rows={3} label="Loading your pay" /></div>
          ) : latest ? (
            <dl className="mt-3 text-sm">
              <Row label={latest.period_label}><span className="font-medium tabular-nums"><Amount units={latest.amount} /></span></Row>
              <Row label="Status"><StatusPill status={latest.status} /></Row>
              <Row label="On chain">{latest.tx_hash ? <TxLink hash={latest.tx_hash} /> : <span className="text-ink-faint">–</span>}</Row>
              <Row label="Paid in total" last><span className="font-medium tabular-nums"><Amount units={paidTotal} /></span></Row>
            </dl>
          ) : (
            <p className="mt-3 text-sm text-ink-soft">No pay yet. Your payslip shows up here once {workspace.name} runs payroll.</p>
          )}
        </section>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:gap-6 lg:grid-cols-12">
        <section className={`${cardCls} min-w-0 lg:col-span-6`} aria-labelledby="pending-title">
          <PanelTitle
            id="pending-title"
            title={pending.length ? `Pending bill payments (${pending.length})` : "Pending bill payments"}
            help="Claims within budget are paid automatically. The rest wait for a manager."
            aside={!offboarding ? <Link to="/expenses" className={linkCls}>All claims</Link> : undefined}
          />
          {claims.error && !claims.data ? (
            <div className="mt-3"><LoadError what="your claims" error={claims.error} onRetry={() => void claims.reload()} /></div>
          ) : !claims.data ? (
            <div className="mt-3"><SkeletonRows rows={3} label="Loading your claims" /></div>
          ) : pending.length === 0 ? (
            <div className="mt-3">
              <p className="text-sm text-ink-soft">
                Nothing waiting.
              </p>
              {canClaim ? (
                <Button variant="quiet" size="sm" className="mt-3" onClick={() => setSheet("claim")}>Upload invoice</Button>
              ) : null}
            </div>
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
                    <StatusPill status={c.status} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className={`${cardCls} min-w-0 lg:col-span-6`} aria-labelledby="history-title">
          <PanelTitle id="history-title" title="History" help="Your latest pay and reimbursements. Transfers you send yourself are on chain and in your balance, not listed here." />
          {!slips && !claims.data ? (
            <div className="mt-3"><SkeletonRows rows={3} label="Loading your history" /></div>
          ) : history.length === 0 ? (
            <p className="mt-3 text-sm text-ink-soft">No pay or reimbursements yet.</p>
          ) : (
            <ul className="m-0 mt-2 list-none p-0">
              {history.map((h) => (
                <li key={h.key} className="flex min-h-14 items-center gap-3 border-b border-rule py-2.5 text-sm last:border-b-0">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-ink">{h.title}</span>
                    <span className="block text-xs text-ink-soft">
                      {h.kind}, {fmtDate(h.date)}
                      {h.tx ? (
                        <>
                          {" "}
                          <TxLink hash={h.tx} label="View on chain" />
                        </>
                      ) : null}
                    </span>
                    {h.status === "rejected" && <span className="mt-0.5 block text-[13px] leading-snug text-alert">{h.reason ? `Rejected: ${h.reason}` : "Rejected. Ask your manager why."}</span>}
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
          )}
        </section>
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
          hint="The amount you withdraw becomes public on chain."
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

function Row({ label, children, last = false }: { label: string; children: ReactNode; last?: boolean }) {
  return (
    <div className={`flex min-h-11 items-center justify-between gap-4 ${last ? "" : "border-b border-rule"}`}>
      <dt className="text-ink-soft">{label}</dt>
      <dd>{children}</dd>
    </div>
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
  if (data && !data.enabled) return null;
  const live = (data?.plans ?? []).filter((p) => p.plan.status !== "cancelled" && p.quote?.reason !== 5);
  const next = live
    .filter((p) => p.plan.status === "active" && p.quote)
    .map((p) => p.quote!)
    .sort((a, b) => a.nextRunAt - b.nextRunAt)[0];
  return (
    <section className={cardCls} aria-labelledby="invest-title">
      <PanelTitle
        id="invest-title"
        title="Invest"
        help="Recurring buys of test assets from your public tUSDC, through a contract only your signature can change. Testnet only: the assets are made up and their prices are simulated."
        aside={<Link to="/invest" className={linkCls}>{live.length ? "Manage plans" : "Start a plan"}</Link>}
      />
      {mine.error && !data ? (
        <div className="mt-3"><LoadError what="your plans" error={mine.error} onRetry={() => void mine.reload()} /></div>
      ) : !data ? (
        <div className="mt-3"><SkeletonRows rows={1} label="Loading your plans" /></div>
      ) : (
        <p className="mt-2 text-sm text-ink-soft">
          {live.length === 0
            ? "No plans yet. Pick a test asset, an amount and every 1, 2 or 4 weeks; change, skip, pause or stop it at any time."
            : `${live.length} ${live.length === 1 ? "plan" : "plans"}, ${formatAmount(live.reduce((s, p) => s + BigInt(p.plan.terms.amount), 0n))} tUSDC a period in total. ${
                next ? (next.ok ? "A buy is due now." : next.reason === 6 || next.reason === 7 || next.reason === 4 ? `Next buy ${fmtDate(next.nextRunAt * 1000)}.` : `Waiting: ${sipReason(next.reason)}.`) : ""
              }`}{" "}
          <span className="text-ink">This buy is public on Stellar.</span>
        </p>
      )}
    </section>
  );
}
