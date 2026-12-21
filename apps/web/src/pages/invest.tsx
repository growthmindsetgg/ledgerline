/**
 * Invest: the employee's adjustable SIP (contracts/sip, docs/SIP-SPEC.md).
 *
 * Recurring buys of test assets from the employee's own public tUSDC. The browser signs every
 * change with the employee's key, straight to the SIP contract: create, edit, skip next, pause,
 * resume, stop, and the capped, expiring tUSDC allowance. A keeper (the API cron) runs due buys.
 * The employer has no view of this page's data and no function in the contract.
 *
 * Everything is on Stellar testnet. The assets are test assets and their prices are simulated.
 */
import { useMemo, useState, type ReactNode } from "react";
import { Asset, Operation, rpc } from "@stellar/stellar-sdk";
import {
  SIP_DEFAULT_SLIPPAGE_BPS,
  SIP_MAX_ALLOWANCE_LEDGERS,
  SIP_MAX_SLIPPAGE_BPS,
  SIP_PERIODS,
  formatAmount,
  horizonUrl,
  parseAmount,
  prepareInvoke,
  sipArgs,
  sipReason,
  sipUnits,
  submitOperations,
  termsToScVal,
  type SipTerms,
} from "@ledgerline/core";
import { Amount, Button, Field, Input, LoadError, Notice, PageHeader, PanelTitle, Select, Sheet, SkeletonRows, StatusPill, TxLink, fmtDate, fmtDateTime, humanError, parseAmountInput, tableCls, tableWrap, td, th, useAction, useLoad, useToast } from "../components/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { WithdrawForm, useBalances, signingText } from "./money";

// ----- API shapes (bigints arrive as strings) ------------------------------------------------

interface FeedPoint {
  price: string;
  timestamp: number;
}
interface SipAssetView {
  code: string;
  issuer: string;
  contractId: string;
  name: string;
  basePrice: string;
  decimals: number;
  feeds: { a: FeedPoint | null; b: FeedPoint | null } | null;
}
interface SipConfig {
  enabled: boolean;
  reason?: string;
  sip?: string;
  keeperConfigured?: boolean;
  underlying?: { asset: string; contractId: string };
  venue?: { kind: string; router: string };
  assets?: SipAssetView[];
  priceError?: string | null;
}
interface TermsView {
  asset: string;
  amount: string;
  periodSecs: number;
  startAt: number;
  endAt: number;
  maxSlippageBps: number;
  maxPrice: string | null;
  stepUpBps: number;
  maxAmount: string;
}
interface PlanView {
  id: number;
  owner: string;
  terms: TermsView;
  status: "active" | "paused" | "cancelled";
  lastPeriod: number | null;
  skipPeriod: number | null;
  runs: number;
  totalIn: string;
  totalOut: string;
  lastRunAt: number;
  createdAt: number;
}
interface QuoteView {
  ok: boolean;
  reason: number;
  period: number;
  amount: string;
  minOut: string;
  priceLow: string;
  priceHigh: string;
  nextRunAt: number;
}
interface Mine {
  enabled: boolean;
  sip?: string;
  plans: { plan: PlanView; quote: QuoteView | null; lastSkip: { reason: number; at: string } | null }[];
  runs: { plan_id: number; period: number; tx_hash: string; amount_in: string; amount_out: string; ran_at: string }[];
  allowance: { amount: string; expirationLedger: number; latestLedger: number; expiresAt: string | null; expired: boolean } | null;
}

const FEED_SCALE = 10n ** 14n;
const DAY = 86_400;
/** Ledgers are about 5 seconds apart on testnet. */
const LEDGER_SECS = 5;
const periodLabel = (secs: number) => SIP_PERIODS.find((p) => p.secs === secs)?.label ?? `Every ${Math.round(secs / DAY)} days`;
const statusWord = (s: PlanView["status"], ended: boolean) => (s === "cancelled" ? "stopped" : ended ? "ended" : s);
const cardCls = "surface rounded-[14px] p-5 min-[1600px]:p-6";

/** A 14-decimal feed price as tUSDC units (7 decimals). */
const feedToUnits = (p: string) => (BigInt(p) * 10_000_000n) / FEED_SCALE;

function TestBadge() {
  return <span className="inline-flex h-5 items-center rounded-full bg-warn-soft px-2 text-xs font-medium whitespace-nowrap text-warn">Test asset, not a real share</span>;
}

/** Always visible on this page. */
function PublicLine() {
  return (
    <p className="text-[13px] text-ink-soft">
      <span className="font-medium text-ink">This buy is public on Stellar.</span> The amount spent and the asset bought can be seen by anyone, because a swap needs ordinary tokens. Prices shown here are simulated.
    </p>
  );
}

export function Invest() {
  const { workspace, wallet, identity } = useSession();
  const toast = useToast();
  const { balances, reload: reloadBalances } = useBalances();
  const config = useLoad(() => api<SipConfig>("/api/sip/config"), []);
  const mine = useLoad(() => api<Mine>("/api/sip/mine"), []);
  const [sheet, setSheet] = useState<null | { kind: "new" } | { kind: "edit"; plan: PlanView } | { kind: "allowance" } | { kind: "withdraw" }>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    await Promise.all([mine.reload(), config.reload(), reloadBalances()]);
  };
  const refreshing = useAction(refresh);

  const cfg = config.data;
  const assets = cfg?.assets ?? [];
  const assetOf = (id: string) => assets.find((a) => a.contractId === id);

  const act = useAction(async (label: string, method: string, id: number) => {
    if (!wallet || !cfg?.sip) return;
    const r = await (await prepareInvoke(cfg.sip, method, [sipArgs.u64(id)], wallet.signer, wallet.net)).submit();
    if (!r.ok) throw new Error(`${label} failed on chain (tx ${r.hash})`);
    toast({ text: `${label}: done.`, tx: r.hash });
    await mine.reload();
  });

  if (!workspace || !identity) return null;
  const pub = balances?.publicBalance ?? null;
  const allowance = mine.data?.allowance ?? null;
  const allowanceLeft = allowance && !allowance.expired ? BigInt(allowance.amount) : 0n;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Invest"
        lede="Recurring buys of test assets from your public tUSDC, on Stellar testnet. Change, skip, pause or stop a plan at any time."
        help="Your plan lives in a contract that only your signature can change. Anyone may trigger a due buy, but it buys only the asset you chose, at most once a period, at no worse than your limits, and delivers it to you. The company can't create, change, stop or see your plans."
        primary={
          cfg?.enabled && wallet ? (
            <Button onClick={() => setSheet({ kind: "new" })} disabled={!assets.length}>
              New plan
            </Button>
          ) : undefined
        }
        actions={
          <Button variant="ghost" busy={refreshing.busy} onClick={() => void refreshing.run()}>
            Refresh
          </Button>
        }
      />

      <PublicLine />

      {config.error && !cfg ? (
        <LoadError what="the investing setup" error={config.error} onRetry={() => void config.reload()} />
      ) : !cfg ? (
        <SkeletonRows rows={3} label="Loading the investing setup" />
      ) : !cfg.enabled ? (
        <Notice>Investing isn't set up on this server yet. {cfg.reason}</Notice>
      ) : (
        <>
          {!wallet ? <Notice>Unlock your wallet to make or change a plan.</Notice> : null}
          {cfg.keeperConfigured === false ? <Notice>The keeper that runs due buys isn't running on this server, so buys wait until it is. Your plans and limits are unaffected.</Notice> : null}

          <div className="grid grid-cols-1 gap-3 sm:gap-6 lg:grid-cols-12">
            <section className={`${cardCls} min-w-0 lg:col-span-7`} aria-labelledby="assets-title">
              <PanelTitle
                id="assets-title"
                title="Test assets"
                help="Made-up assets issued by Ledgerline on testnet so the plan can be tried end to end. No listed stocks or stock price feeds were found on Stellar. Two separate feeds price each asset; a buy is skipped if they disagree by more than 1% or either is older than 10 minutes."
              />
              <ul className="m-0 mt-2 list-none p-0">
                {assets.map((a) => {
                  const pa = a.feeds?.a ? feedToUnits(a.feeds.a.price) : null;
                  const pb = a.feeds?.b ? feedToUnits(a.feeds.b.price) : null;
                  const updated = Math.max(a.feeds?.a?.timestamp ?? 0, a.feeds?.b?.timestamp ?? 0);
                  return (
                    <li key={a.contractId} className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 border-b border-rule py-2.5 text-sm last:border-b-0">
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2 font-medium text-ink">
                          {a.name} <span className="font-mono text-xs text-ink-soft">{a.code}</span> <TestBadge />
                        </span>
                        <span className="block text-xs text-ink-soft">
                          {updated ? `Simulated price, updated ${fmtDateTime(updated * 1000)}` : "No simulated price yet"}
                        </span>
                      </span>
                      <span className="shrink-0 text-right tabular-nums">
                        {pa !== null && pb !== null ? (
                          <>
                            <span className="block font-medium">{sipUnits(pa < pb ? pa : pb, 7, 2)} to {sipUnits(pa < pb ? pb : pa, 7, 2)} tUSDC</span>
                            <span className="block text-xs text-ink-faint">feed A {sipUnits(pa, 7, 3)}, feed B {sipUnits(pb, 7, 3)}</span>
                          </>
                        ) : (
                          <span className="text-ink-faint">–</span>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {cfg.priceError ? <p className="mt-2 text-xs text-alert">Couldn't read the feeds: {cfg.priceError}</p> : null}
            </section>

            <section className={`${cardCls} min-w-0 self-start lg:col-span-5`} aria-labelledby="funds-title">
              <PanelTitle
                id="funds-title"
                title="Money for buys"
                help="A keeper can't withdraw from your private balance for you, so plans spend public tUSDC. Withdraw a few periods at once for fewer approvals. The allowance caps what the SIP contract may take in total, and it expires; testnet allows at most about 180 days."
              />
              <dl className="mt-3 text-sm">
                <Row label="Public tUSDC">{balances ? <Amount units={pub ?? 0n} /> : <span className="text-ink-faint">–</span>}</Row>
                <Row label="Allowance left">
                  {mine.data ? <span className="tabular-nums">{formatAmount(allowanceLeft)} tUSDC</span> : <span className="text-ink-faint">–</span>}
                </Row>
                <Row label="Allowance expires" last>
                  {allowance?.expiresAt && !allowance.expired ? `about ${fmtDate(allowance.expiresAt)}` : allowance?.expired ? <span className="text-alert">Expired</span> : <span className="text-ink-faint">Not set</span>}
                </Row>
              </dl>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="quiet" size="sm" disabled={!wallet || !balances?.registered} onClick={() => setSheet({ kind: "withdraw" })}>
                  Withdraw to public tUSDC
                </Button>
                <Button variant="quiet" size="sm" disabled={!wallet} onClick={() => setSheet({ kind: "allowance" })}>
                  Change allowance
                </Button>
              </div>
            </section>
          </div>

          <section aria-labelledby="plans-title">
            <PanelTitle id="plans-title" title="Your plans" />
            {act.error ? <div className="mt-2"><Notice tone="error">{act.error}</Notice></div> : null}
            {mine.error && !mine.data ? (
              <div className="mt-3"><LoadError what="your plans" error={mine.error} onRetry={() => void mine.reload()} /></div>
            ) : !mine.data ? (
              <div className="mt-3"><SkeletonRows rows={3} label="Loading your plans" /></div>
            ) : mine.data.plans.length === 0 ? (
              <div className={`${cardCls} mt-3`}>
                <p className="text-sm text-ink-soft">No plans yet. Pick a test asset, an amount and how often, and the keeper buys it for you each period.</p>
              </div>
            ) : (
              <div className="mt-3 grid grid-cols-1 gap-3 sm:gap-6 lg:grid-cols-2">
                {mine.data.plans.map(({ plan, quote, lastSkip }) => (
                  <PlanCard
                    key={plan.id}
                    plan={plan}
                    quote={quote}
                    lastSkip={lastSkip}
                    asset={assetOf(plan.terms.asset)}
                    busy={act.busy || !wallet}
                    onEdit={() => setSheet({ kind: "edit", plan })}
                    onAction={(label, method) => void act.run(label, method, plan.id)}
                  />
                ))}
              </div>
            )}
          </section>

          <section aria-labelledby="buys-title">
            <PanelTitle id="buys-title" title="What was bought" help="Buys the keeper made, and any found on chain in the last 7 days. Each links to the transaction on stellar.expert." />
            {!mine.data ? null : mine.data.runs.length === 0 ? (
              <p className="mt-2 text-sm text-ink-soft">Nothing bought yet.</p>
            ) : (
              <div className={`${tableWrap} mt-2`}>
                <table className={tableCls}>
                  <thead>
                    <tr>
                      <th className={th}>Date</th>
                      <th className={th}>Plan</th>
                      <th className={`${th} text-right`}>Spent</th>
                      <th className={`${th} text-right`}>Received</th>
                      <th className={`${th} hidden sm:table-cell`}>On chain</th>
                    </tr>
                  </thead>
                  <tbody>
                    {mine.data.runs.map((r) => {
                      const p = mine.data!.plans.find((x) => x.plan.id === r.plan_id)?.plan;
                      const a = p ? assetOf(p.terms.asset) : undefined;
                      return (
                        <tr key={r.tx_hash}>
                          <td className={`${td} tabular-nums`}>{fmtDateTime(r.ran_at)}</td>
                          <td className={td}>
                            {a?.name ?? "Plan"} <span className="text-xs text-ink-faint">#{r.plan_id}</span>
                            <div className="text-xs sm:hidden"><TxLink hash={r.tx_hash} label="View transaction" /></div>
                          </td>
                          <td className={`${td} text-right tabular-nums`}>{formatAmount(BigInt(r.amount_in))} tUSDC</td>
                          <td className={`${td} text-right tabular-nums`}>{sipUnits(BigInt(r.amount_out))} {a?.code ?? ""}</td>
                          <td className={`${td} hidden sm:table-cell`}><TxLink hash={r.tx_hash} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {cfg?.enabled && wallet && cfg.sip && cfg.underlying ? (
        <>
          <Sheet
            open={sheet?.kind === "new" || sheet?.kind === "edit"}
            side
            onClose={() => !busy && setSheet(null)}
            title={sheet?.kind === "edit" ? `Edit plan #${sheet.plan.id}` : "New plan"}
            description={busy ? "Working… keep this open until it finishes." : "Test assets only. This buy is public on Stellar."}
          >
            {sheet?.kind === "new" || sheet?.kind === "edit" ? (
              <PlanForm
                sip={cfg.sip}
                tusdc={cfg.underlying.contractId}
                assets={assets}
                plan={sheet.kind === "edit" ? sheet.plan : null}
                allowanceLeft={allowanceLeft}
                allowanceExpiresAt={allowance && !allowance.expired ? allowance.expiresAt : null}
                onBusy={setBusy}
                onDone={async () => {
                  setSheet(null);
                  await refresh();
                }}
              />
            ) : null}
          </Sheet>
          <Sheet open={sheet?.kind === "allowance"} onClose={() => !busy && setSheet(null)} title="Change allowance" description="The total the SIP contract may take from your public tUSDC, across all your plans, until it expires.">
            <AllowanceForm
              sip={cfg.sip}
              tusdc={cfg.underlying.contractId}
              current={allowanceLeft}
              onBusy={setBusy}
              onDone={async () => {
                setSheet(null);
                await mine.reload();
              }}
            />
          </Sheet>
          <Sheet open={sheet?.kind === "withdraw"} onClose={() => !busy && setSheet(null)} title="Withdraw" description={busy ? "Working… keep this open until it finishes." : undefined}>
            <WithdrawForm
              balances={balances}
              hint="Plans spend public tUSDC. The amount you withdraw becomes public on chain."
              onBusy={setBusy}
              onDone={async () => {
                await reloadBalances();
                setSheet(null);
              }}
            />
          </Sheet>
        </>
      ) : null}
    </div>
  );
}

function Row({ label, children, last = false }: { label: string; children: ReactNode; last?: boolean }) {
  return (
    <div className={`flex min-h-11 items-center justify-between gap-4 ${last ? "" : "border-b border-rule"}`}>
      <dt className="text-ink-soft">{label}</dt>
      <dd className="text-right">{children}</dd>
    </div>
  );
}

function PlanCard({
  plan,
  quote,
  lastSkip,
  asset,
  busy,
  onEdit,
  onAction,
}: {
  plan: PlanView;
  quote: QuoteView | null;
  lastSkip: { reason: number; at: string } | null;
  asset: SipAssetView | undefined;
  busy: boolean;
  onEdit: () => void;
  onAction: (label: string, method: string) => void;
}) {
  const t = plan.terms;
  const ended = quote?.reason === 5;
  const stopped = plan.status === "cancelled";
  const status = statusWord(plan.status, ended);
  const amount = quote ? BigInt(quote.amount) : BigInt(t.amount);
  let next: ReactNode;
  if (stopped) next = "Stopped. It won't buy again.";
  else if (ended) next = "Ended. Edit it to set a later end date.";
  else if (plan.status === "paused") next = "Paused. Resume to buy again.";
  else if (!quote) next = "Couldn't read the next buy.";
  else if (quote.ok) next = <>Due now: {formatAmount(amount)} tUSDC, at least {sipUnits(BigInt(quote.minOut))} {asset?.code}</>;
  else if (quote.reason === 6 || quote.reason === 7 || quote.reason === 4) {
    // The contract's quote gives the start of the next period even when that period is the skipped one, so step past it here.
    const nextPeriod = quote.nextRunAt >= t.startAt ? Math.floor((quote.nextRunAt - t.startAt) / t.periodSecs) : -1;
    const skipped = plan.skipPeriod !== null && plan.skipPeriod === nextPeriod && quote.nextRunAt > Date.now() / 1000;
    next = skipped ? (
      <>
        {fmtDateTime((quote.nextRunAt + t.periodSecs) * 1000)}, {formatAmount(amount)} tUSDC <span className="text-ink-soft">(the buy on {fmtDate(quote.nextRunAt * 1000)} is skipped)</span>
      </>
    ) : (
      <>{fmtDateTime(quote.nextRunAt * 1000)}, {formatAmount(amount)} tUSDC</>
    );
  }
  else next = <>Due, but waiting: {sipReason(quote.reason)}.</>;
  const skipShown = lastSkip && lastSkip.reason !== 0 && lastSkip.reason !== 6 && lastSkip.reason !== 4 ? lastSkip : null;
  return (
    <article className={`${cardCls} min-w-0`} aria-label={`Plan ${plan.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">
            {asset?.name ?? "Unknown asset"} <span className="font-mono text-xs text-ink-soft">{asset?.code}</span>
          </h3>
          <p className="mt-0.5 text-xs text-ink-soft">
            Plan #{plan.id}. {formatAmount(BigInt(t.amount))} tUSDC {periodLabel(t.periodSecs).toLowerCase()}, until {fmtDate(t.endAt * 1000)}
          </p>
        </div>
        <span className="flex items-center gap-2">
          <TestBadge />
          <StatusPill status={status} />
        </span>
      </div>
      <dl className="mt-3 text-sm">
        <Row label="Next buy">{next}</Row>
        <Row label="Limits">
          <span className="text-[13px]">
            slippage {(t.maxSlippageBps / 100).toFixed(1)}%{t.maxPrice ? `, at most ${formatAmount(BigInt(t.maxPrice))} tUSDC each` : ""}
            {t.stepUpBps ? `, step-up ${(t.stepUpBps / 100).toFixed(1)}% a year up to ${formatAmount(BigInt(t.maxAmount))}` : ""}
          </span>
        </Row>
        <Row label="Bought so far" last>
          <span className="tabular-nums">
            {sipUnits(BigInt(plan.totalOut))} {asset?.code} for {formatAmount(BigInt(plan.totalIn))} tUSDC ({plan.runs} {plan.runs === 1 ? "buy" : "buys"})
          </span>
        </Row>
      </dl>
      {skipShown ? <p className="mt-2 text-xs text-warn">Last skipped {fmtDateTime(skipShown.at)}: {sipReason(skipShown.reason)}.</p> : null}
      {!stopped ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="quiet" disabled={busy} onClick={onEdit}>Edit</Button>
          <Button size="sm" variant="quiet" disabled={busy || plan.status !== "active" || ended} onClick={() => onAction("Next buy skipped", "skip_next")}>Skip next</Button>
          {plan.status === "paused" ? (
            <Button size="sm" variant="quiet" disabled={busy} onClick={() => onAction("Plan resumed", "resume")}>Resume</Button>
          ) : (
            <Button size="sm" variant="quiet" disabled={busy || ended} onClick={() => onAction("Plan paused", "pause")}>Pause</Button>
          )}
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm("Stop this plan for good? It won't buy again, and it can't be restarted. What you bought stays yours.")) onAction("Plan stopped", "cancel");
            }}
          >
            Stop
          </Button>
        </div>
      ) : null}
    </article>
  );
}

/** Does `address` hold a trustline for this classic asset? */
async function hasTrustline(address: string, code: string, issuer: string, net: Parameters<typeof horizonUrl>[0]): Promise<boolean> {
  const res = await fetch(`${horizonUrl(net)}/accounts/${address}`);
  if (!res.ok) throw new Error(`Couldn't check your account (${res.status}). Try again.`);
  const acct = (await res.json()) as { balances: { asset_code?: string; asset_issuer?: string }[] };
  return acct.balances.some((b) => b.asset_code === code && b.asset_issuer === issuer);
}

/** Approve the SIP contract for `amount` tUSDC until about `days` from now (at most ~180 days). */
async function approveAllowance(wallet: NonNullable<ReturnType<typeof useSession>["wallet"]>, tusdc: string, sip: string, amount: bigint, days: number): Promise<string> {
  const latest = (await new rpc.Server(wallet.net.rpcUrl).getLatestLedger()).sequence;
  const ledgers = Math.min(SIP_MAX_ALLOWANCE_LEDGERS - 1_000, Math.ceil((days * DAY) / LEDGER_SECS));
  const { addr, i128, u32 } = sipArgs;
  const r = await (await prepareInvoke(tusdc, "approve", [addr(wallet.address), addr(sip), i128(amount), u32(latest + ledgers)], wallet.signer, wallet.net)).submit();
  if (!r.ok) throw new Error(`The allowance failed on chain (tx ${r.hash})`);
  return r.hash;
}

const MAX_ALLOWANCE_DAYS = Math.floor((SIP_MAX_ALLOWANCE_LEDGERS * LEDGER_SECS) / DAY) - 1;

function PlanForm({
  sip,
  tusdc,
  assets,
  plan,
  allowanceLeft,
  allowanceExpiresAt,
  onBusy,
  onDone,
}: {
  sip: string;
  tusdc: string;
  assets: SipAssetView[];
  plan: PlanView | null;
  allowanceLeft: bigint;
  allowanceExpiresAt: string | null;
  onBusy: (b: boolean) => void;
  onDone: () => Promise<void>;
}) {
  const { wallet, identity } = useSession();
  const toast = useToast();
  const t = plan?.terms;
  // The end date is a local calendar day; the plan ends at the end of that day, local time.
  const toDateInput = (secs: number) => {
    const d = new Date(secs * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const [asset, setAsset] = useState(t?.asset ?? assets[0]?.contractId ?? "");
  const [amount, setAmount] = useState(t ? formatAmount(BigInt(t.amount)).replace(/,/g, "") : "25");
  const [period, setPeriod] = useState(t?.periodSecs ?? SIP_PERIODS[0].secs);
  const [slippage, setSlippage] = useState(((t?.maxSlippageBps ?? SIP_DEFAULT_SLIPPAGE_BPS) / 100).toString());
  const [maxPrice, setMaxPrice] = useState(t?.maxPrice ? formatAmount(BigInt(t.maxPrice)).replace(/,/g, "") : "");
  const [stepUp, setStepUp] = useState(t?.stepUpBps ? (t.stepUpBps / 100).toString() : "");
  const [ceiling, setCeiling] = useState(t?.stepUpBps ? formatAmount(BigInt(t.maxAmount)).replace(/,/g, "") : "");
  const [endDate, setEndDate] = useState(toDateInput(t?.endAt ?? Math.floor(Date.now() / 1000) + 365 * DAY));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const a = assets.find((x) => x.contractId === asset);

  const parsed = useMemo(() => {
    const errs: Record<string, string> = {};
    const amt = parseAmountInput(amount);
    let amountU = 0n;
    if (amt.error) errs.amount = amt.error;
    else if (!amt.value) errs.amount = "Enter an amount.";
    else {
      amountU = parseAmount(amt.value);
      if (amountU <= 0n) errs.amount = "Enter more than zero.";
    }
    const slip = Number(slippage);
    if (!Number.isFinite(slip) || slip < 0 || slip > SIP_MAX_SLIPPAGE_BPS / 100) errs.slippage = "Between 0% and 3%.";
    let maxPriceU: bigint | null = null;
    if (maxPrice.trim()) {
      const mp = parseAmountInput(maxPrice);
      if (mp.error || !mp.value) errs.maxPrice = mp.error ?? "Enter a price or leave it empty.";
      else if ((maxPriceU = parseAmount(mp.value)) <= 0n) errs.maxPrice = "Enter more than zero.";
    }
    let stepBps = 0;
    let ceilingU = 0n;
    if (stepUp.trim()) {
      const s = Number(stepUp);
      if (!Number.isFinite(s) || s <= 0 || s > 50) errs.stepUp = "Between 0.1% and 50% a year, or leave it empty.";
      else stepBps = Math.round(s * 100);
      const c = parseAmountInput(ceiling);
      if (c.error || !c.value) errs.ceiling = "Step-up needs a ceiling.";
      else if ((ceilingU = parseAmount(c.value)) < amountU) errs.ceiling = "The ceiling can't be below the amount.";
    }
    const endAt = Math.floor(new Date(`${endDate}T23:59:59`).getTime() / 1000);
    if (!Number.isFinite(endAt) || endAt <= Date.now() / 1000 + DAY) errs.endDate = "Pick a date at least a day from now.";
    return { errs, amountU, slipBps: Math.round(slip * 100), maxPriceU, stepBps, ceilingU, endAt };
  }, [amount, slippage, maxPrice, stepUp, ceiling, endDate]);

  // The allowance this plan needs until the allowance's longest expiry (or the end date, if sooner).
  const horizon = Math.min(parsed.endAt, Math.floor(Date.now() / 1000) + MAX_ALLOWANCE_DAYS * DAY);
  const runs = Math.max(1, Math.ceil((horizon - Date.now() / 1000) / period));
  const perRunMax = parsed.stepBps ? parsed.ceilingU : parsed.amountU;
  const need = perRunMax * BigInt(runs);
  const [allowanceText, setAllowanceText] = useState<string | null>(null);
  const suggested = plan ? (allowanceLeft >= need ? allowanceLeft : need) : allowanceLeft + need;
  const allowanceU = allowanceText === null ? suggested : parseAmountInput(allowanceText).value ? parseAmount(parseAmountInput(allowanceText).value) : 0n;
  const allowanceDays = Math.min(MAX_ALLOWANCE_DAYS, Math.ceil((parsed.endAt - Date.now() / 1000) / DAY));
  const changeAllowance = allowanceU !== allowanceLeft || !allowanceExpiresAt;

  const submit = async () => {
    if (!wallet || !a) return;
    if (Object.keys(parsed.errs).length) {
      setError("Fix the fields marked above.");
      return;
    }
    setError(null);
    setBusy(true);
    onBusy(true);
    try {
      if (!plan || plan.terms.asset !== asset) {
        setStep(`Checking your account can hold ${a.code}…`);
        if (!(await hasTrustline(wallet.address, a.code, a.issuer, wallet.net))) {
          setStep(`Adding ${a.code} to your account…`);
          await submitOperations(wallet.signer, [Operation.changeTrust({ asset: new Asset(a.code, a.issuer) })], wallet.net);
        }
      }
      if (changeAllowance && allowanceU > 0n) {
        setStep("Setting the allowance…");
        await approveAllowance(wallet, tusdc, sip, allowanceU, allowanceDays);
      }
      const now = Math.floor(Date.now() / 1000);
      const terms: SipTerms = {
        asset,
        amount: parsed.amountU,
        periodSecs: period,
        // A new plan starts now (a minute back, so the ledger's clock is past it). An edit keeps its schedule; a new
        // frequency counts from the last buy, so the next buy is one new period after it, not straight away.
        startAt: !plan ? now - 60 : period === plan.terms.periodSecs ? plan.terms.startAt : plan.lastRunAt > 0 ? plan.lastRunAt : now - 60,
        endAt: parsed.endAt,
        maxSlippageBps: parsed.slipBps,
        maxPrice: parsed.maxPriceU,
        stepUpBps: parsed.stepBps,
        maxAmount: parsed.stepBps ? parsed.ceilingU : 0n,
      };
      setStep(plan ? "Saving your changes…" : "Creating the plan…");
      const args = plan ? [sipArgs.u64(plan.id), termsToScVal(terms)] : [sipArgs.addr(wallet.address), termsToScVal(terms)];
      const r = await (await prepareInvoke(sip, plan ? "update" : "create", args, wallet.signer, wallet.net)).submit();
      if (!r.ok) throw new Error(`The plan failed on chain (tx ${r.hash})`);
      toast({ text: plan ? "Plan updated. The change applies from the next buy." : `Plan created: ${formatAmount(parsed.amountU)} tUSDC of ${a.code} ${periodLabel(period).toLowerCase()}. The first buy is due now.`, tx: r.hash });
      await onDone();
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
      onBusy(false);
      setStep(null);
    }
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Field label="Test asset" hint={a ? <>Simulated price around {a.basePrice} tUSDC. <TestBadge /></> : undefined}>
        <Select value={asset} onChange={(e) => setAsset(e.target.value)} disabled={busy}>
          {assets.map((x) => (
            <option key={x.contractId} value={x.contractId}>
              {x.name} ({x.code})
            </option>
          ))}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Amount per buy (tUSDC)" error={parsed.errs.amount}>
          <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy} autoFocus />
        </Field>
        <Field label="How often">
          <Select value={period} onChange={(e) => setPeriod(Number(e.target.value))} disabled={busy}>
            {SIP_PERIODS.map((p) => (
              <option key={p.secs} value={p.secs}>
                {p.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Slippage (%)" hint="Default 1%, at most 3%." error={parsed.errs.slippage}>
          <Input inputMode="decimal" value={slippage} onChange={(e) => setSlippage(e.target.value)} disabled={busy} />
        </Field>
        <Field label="Highest price (tUSDC)" optional hint="Skip a buy above this price." error={parsed.errs.maxPrice}>
          <Input inputMode="decimal" value={maxPrice} onChange={(e) => setMaxPrice(e.target.value)} disabled={busy} placeholder="No limit" />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Step-up a year (%)" optional hint="Raises the amount once a year." error={parsed.errs.stepUp}>
          <Input inputMode="decimal" value={stepUp} onChange={(e) => setStepUp(e.target.value)} disabled={busy} placeholder="None" />
        </Field>
        <Field label="Step-up ceiling (tUSDC)" optional={!stepUp.trim()} error={stepUp.trim() ? parsed.errs.ceiling : undefined}>
          <Input inputMode="decimal" value={ceiling} onChange={(e) => setCeiling(e.target.value)} disabled={busy || !stepUp.trim()} />
        </Field>
      </div>
      <Field label="End date" error={parsed.errs.endDate}>
        <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} disabled={busy} />
      </Field>
      <Field
        label="Allowance for all your plans (tUSDC)"
        hint={
          <>
            The most the SIP contract may take in total until about {fmtDate(Date.now() + allowanceDays * DAY * 1000)}. This plan needs about {formatAmount(need)} for {runs} {runs === 1 ? "buy" : "buys"} in that time. Left now: {formatAmount(allowanceLeft)}.
            {!changeAllowance ? " Unchanged." : ""}
          </>
        }
      >
        <Input inputMode="decimal" value={allowanceText ?? formatAmount(suggested).replace(/,/g, "")} onChange={(e) => setAllowanceText(e.target.value)} disabled={busy} />
      </Field>
      <p className="text-[13px] text-ink-soft">
        <span className="font-medium text-ink">This buy is public on Stellar.</span> Plans spend your public tUSDC, not your private balance.
      </p>
      {step ? <Notice>{step} {signingText(identity?.kind, { proof: false, n: plan ? 2 : 3, upTo: true, steps: plan ? "the allowance if it changed, the plan" : "adding the asset if needed, the allowance, the plan" })}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <div className="flex justify-end gap-2">
        <Button type="submit" busy={busy}>{plan ? "Save changes" : "Create plan"}</Button>
      </div>
    </form>
  );
}

function AllowanceForm({ sip, tusdc, current, onBusy, onDone }: { sip: string; tusdc: string; current: bigint; onBusy: (b: boolean) => void; onDone: () => Promise<void> }) {
  const { wallet } = useSession();
  const toast = useToast();
  const [amount, setAmount] = useState(formatAmount(current).replace(/,/g, ""));
  const [days, setDays] = useState(String(MAX_ALLOWANCE_DAYS));
  const save = useAction(async () => {
    if (!wallet) return;
    const p = parseAmountInput(amount);
    if (p.error || !p.value) throw new Error(p.error ?? "Enter an amount, or 0 to remove the allowance.");
    const d = Math.max(1, Math.min(MAX_ALLOWANCE_DAYS, Math.floor(Number(days) || 0)));
    onBusy(true);
    try {
      const hash = await approveAllowance(wallet, tusdc, sip, parseAmount(p.value), d);
      toast({ text: parseAmount(p.value) === 0n ? "Allowance removed. No plan can buy until you set one." : `Allowance set to ${formatAmount(parseAmount(p.value))} tUSDC for about ${d} days.`, tx: hash });
      await onDone();
    } finally {
      onBusy(false);
    }
  });
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save.run();
      }}
    >
      <Field label="Allowance (tUSDC)" hint="This replaces the current allowance. 0 removes it, which stops every plan from buying.">
        <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={save.busy} autoFocus />
      </Field>
      <Field label="Expires in (days)" hint={`At most ${MAX_ALLOWANCE_DAYS} days on testnet.`}>
        <Input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} disabled={save.busy} />
      </Field>
      {save.error ? <Notice tone="error">{save.error}</Notice> : null}
      <div className="flex justify-end">
        <Button type="submit" busy={save.busy}>Save allowance</Button>
      </div>
    </form>
  );
}
