/**
 * Recurring buys (contracts/sip, docs/SIP-SPEC.md): plans that buy a test asset from the person's own
 * public tUSDC. The browser signs every change with their key, straight to the contract: create, edit,
 * skip next, pause, resume, stop, and the capped, expiring tUSDC allowance. A keeper runs due buys.
 */
import { useMemo, useState, type ReactNode } from "react";
import { rpc } from "@stellar/stellar-sdk";
import {
  SIP_DEFAULT_SLIPPAGE_BPS,
  SIP_MAX_ALLOWANCE_LEDGERS,
  SIP_MIN_BUY,
  SIP_MAX_SLIPPAGE_BPS,
  SIP_PERIODS,
  firstBuyShort,
  formatAmount,
  horizonUrl,
  nextToSkip,
  planLimit,
  plannedSpend,
  prepareInvoke,
  sipArgs,
  sipErrorCode,
  sipReason,
  sipUnits,
  termsToScVal,
  type Balances,
  type SipTerms,
} from "@ledgerline/core";
import { signingText } from "../../pages/money";
import { api } from "../../lib/api";
import { useSession } from "../../lib/session";
import { Amount, Button, Card, Empty, Field, Input, LoadError, MoreMenu, Notice, PanelTitle, Select, Sheet, SkeletonRows, StatusPill, TxLink, cardCls, colMain, colSide, cols, fmtDate, fmtDateTime, humanError, pageGrid, rowHover, tableCls, tableWrap, td, th, useAction, useConfirm, useLoad, useToast } from "../ui";
import { Advanced, editable, readAmount } from "./parts";
import { addToAccount, shortName, type SipAssetView, type SipConfig, type Wallet } from "./types";

// ----- API shapes (bigints arrive as strings) ------------------------------------------------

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

const DAY = 86_400;
/** Ledgers are about 5 seconds apart on testnet. */
const LEDGER_SECS = 5;
const periodLabel = (secs: number) => SIP_PERIODS.find((p) => p.secs === secs)?.label ?? `Every ${Math.round(secs / DAY)} days`;
const statusWord = (s: PlanView["status"], ended: boolean) => (s === "cancelled" ? "stopped" : ended ? "ended" : s);

/** The contract's terms from the strings the API sends. */
const termsOf = (t: TermsView): SipTerms => ({ ...t, amount: BigInt(t.amount), maxPrice: t.maxPrice === null ? null : BigInt(t.maxPrice), maxAmount: BigInt(t.maxAmount) });
/** How far ahead money for buys, the limit and a plan's end are checked. */
const AHEAD_DAYS = 30;

/** Sign and send one change to the plans contract. A refusal says why in plain words. */
async function sendPlan(wallet: Wallet, sip: string, method: string, args: Parameters<typeof prepareInvoke>[2]) {
  try {
    return await (await prepareInvoke(sip, method, args, wallet.signer, wallet.net)).submit();
  } catch (e) {
    const code = sipErrorCode(e);
    throw code === null ? e : new Error(`${sipReason(code)}. Your plans haven't changed.`);
  }
}

export function RecurringBuys({ cfg, balances, onChanged, onWithdraw }: { cfg: SipConfig; balances: Balances | null; onChanged: () => Promise<unknown>; onWithdraw: (amount?: bigint) => void }) {
  const { wallet } = useSession();
  const toast = useToast();
  const mine = useLoad(() => api<Mine>("/api/sip/mine"), []);
  const [sheet, setSheet] = useState<null | { kind: "new" } | { kind: "edit"; plan: PlanView } | { kind: "allowance"; amount?: bigint }>(null);
  const [busy, setBusy] = useState(false);
  const assets = cfg.assets ?? [];
  const assetOf = (id: string) => assets.find((a) => a.contractId === id);
  const refresh = async () => {
    await Promise.all([mine.reload(), onChanged()]);
  };

  /** `terms` only for "update": the plan's terms with a change. */
  const act = useAction(async (label: string, method: string, id: number, terms?: SipTerms) => {
    if (!wallet || !cfg.sip) return;
    const args = [sipArgs.u64(id), ...(terms ? [termsToScVal(terms)] : [])];
    const r = await sendPlan(wallet, cfg.sip, method, args);
    if (!r.ok) throw new Error(`That didn't go through, so your plan hasn't changed (tx ${r.hash}).`);
    toast({ text: `${label}.`, tx: r.hash });
    await mine.reload();
  });

  const allowance = mine.data?.allowance ?? null;
  const allowanceLeft = allowance && !allowance.expired ? BigInt(allowance.amount) : 0n;
  // What the plans will spend in the next 30 days, and whether the public balance and the limit cover it.
  const nowSecs = Math.floor(Date.now() / 1000);
  const needWithin = (days: number) =>
    (mine.data?.plans ?? []).reduce((sum, p) => sum + plannedSpend({ ...p.plan, terms: termsOf(p.plan.terms) }, nowSecs, nowSecs + days * DAY).total, 0n);
  const need = needWithin(AHEAD_DAYS);
  const inPublic = balances?.publicBalance ?? null;
  const short = inPublic !== null && need > inPublic ? need - inPublic : 0n;
  // Only a limit that ends while a plan still has buys after it matters.
  const limitDays = allowance?.expiresAt ? Math.max(0, Math.floor((Date.parse(allowance.expiresAt) / 1000 - nowSecs) / DAY)) : 0;
  const limitEndsSoon = allowanceLeft > 0n && limitDays < AHEAD_DAYS && needWithin(MAX_ALLOWANCE_DAYS) > needWithin(limitDays);
  const limitShort = need > allowanceLeft || limitEndsSoon;
  // Someone with no plans and no limit left has nothing to manage here yet.
  const funded = !!mine.data && (mine.data.plans.some((p) => p.plan.status !== "cancelled") || allowanceLeft > 0n);

  return (
    <>
      <section className="mt-10" aria-labelledby="plans-title">
        <PanelTitle
          id="plans-title"
          title="Recurring buys"
          help="Buys a test asset for you on a schedule. Only you can change or stop it."
          aside={
            wallet ? (
              <Button size="sm" variant="quiet" className="max-sm:min-h-11" onClick={() => setSheet({ kind: "new" })} disabled={!assets.length}>
                New plan
              </Button>
            ) : undefined
          }
        />
        {cfg.keeperConfigured === false ? <div className="mt-3"><Notice tone="warn">Automatic buys are paused right now. Your plans stay as they are.</Notice></div> : null}
        {act.error ? <div className="mt-3"><Notice tone="error" tx={act.tx}>{act.error}</Notice></div> : null}
        <div className={`mt-3 ${funded ? pageGrid : ""}`}>
          <div className={funded ? colMain : "min-w-0"}>
            {mine.error && !mine.data ? (
              <LoadError what="your plans" error={mine.error} onRetry={() => void mine.reload()} />
            ) : !mine.data ? (
              <SkeletonRows rows={3} label="Loading your plans" />
            ) : mine.data.plans.length === 0 ? (
              <Empty>No plans yet. Pick an asset, an amount and how often to buy.</Empty>
            ) : (
              <>
                {mine.data.plans.map(({ plan, quote, lastSkip }) => (
                  <PlanCard
                    key={plan.id}
                    plan={plan}
                    quote={quote}
                    lastSkip={lastSkip}
                    asset={assetOf(plan.terms.asset)}
                    busy={act.busy || !wallet}
                    onEdit={() => setSheet({ kind: "edit", plan })}
                    onAction={(label, method, terms) => void act.run(label, method, plan.id, terms)}
                  />
                ))}
              </>
            )}
          </div>

          {funded ? (
            <div className={colSide}>
              <Card as="section" aria-labelledby="funds-title">
                <PanelTitle
                  id="funds-title"
                  title="Money for buys"
                  help="The most your plans may spend. When it runs out or ends, buying stops."
                />
                <dl className="mt-3 text-sm">
                  <Row label="Public tUSDC">{balances ? <Amount units={balances.publicBalance} /> : <span className="text-ink-faint">–</span>}</Row>
                  <Row label={`Needed in the next ${AHEAD_DAYS} days`}>
                    {mine.data ? <span className="tabular-nums">{formatAmount(need)} tUSDC</span> : <span className="text-ink-faint">–</span>}
                  </Row>
                  <Row label="Plans may still spend">
                    {mine.data ? <span className="tabular-nums">{formatAmount(allowanceLeft)} tUSDC</span> : <span className="text-ink-faint">–</span>}
                  </Row>
                  <Row label="Limit ends" last>
                    {allowance?.expiresAt && !allowance.expired ? `about ${fmtDate(allowance.expiresAt)}` : allowance?.expired ? <span className="text-alert">Ended</span> : <span className="text-ink-faint">Not set</span>}
                  </Row>
                </dl>
                {short > 0n || limitShort ? (
                  <div className="mt-3 space-y-2">
                    {short > 0n ? <Notice tone="warn">Your public tUSDC is {formatAmount(short)} short of the buys planned for the next {AHEAD_DAYS} days. A buy it can't cover has to wait.</Notice> : null}
                    {limitShort ? (
                      <Notice tone="warn">
                        {allowanceLeft === 0n
                          ? "Your plans have no spending limit left, so nothing will be bought."
                          : need > allowanceLeft
                            ? `Your spending limit runs out within ${AHEAD_DAYS} days. Buying stops then.`
                            : `Your spending limit ends about ${fmtDate(allowance!.expiresAt!)}. Buying stops then.`}
                      </Notice>
                    ) : null}
                  </div>
                ) : null}
                <div className="mt-4 flex flex-wrap gap-2 max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
                  <Button variant="quiet" size="sm" disabled={!wallet || !balances?.registered} onClick={() => onWithdraw(short || undefined)}>
                    {short > 0n ? `Add ${formatAmount(short)} tUSDC` : "Add public tUSDC"}
                  </Button>
                  <Button variant="quiet" size="sm" disabled={!wallet} onClick={() => setSheet({ kind: "allowance", amount: limitShort ? needWithin(MAX_ALLOWANCE_DAYS) : undefined })}>
                    {limitShort ? "Renew limit" : "Change limit"}
                  </Button>
                </div>
              </Card>
            </div>
          ) : null}
        </div>
      </section>

      {!mine.data || mine.data.runs.length === 0 ? null : (
        <section className="mt-10" aria-labelledby="buys-title">
          <PanelTitle id="buys-title" title="What your plans bought" />
          <div className={`${tableWrap} mt-1`}>
            <table className={tableCls} aria-labelledby="buys-title">
              <thead>
                <tr>
                  <th scope="col" className={`${th} ${cols.name} text-left`}>Asset</th>
                  <th scope="col" className={`${th} hidden w-44 text-left lg:table-cell`}>Date</th>
                  <th scope="col" className={`${th} hidden w-36 text-right sm:table-cell`}>Spent</th>
                  <th scope="col" className={`${th} ${cols.amount}`}>Received</th>
                  <th scope="col" className={`${th} w-16 text-right`}><span className="sr-only">Transaction</span></th>
                </tr>
              </thead>
              <tbody>
                {mine.data.runs.map((r) => {
                  const p = mine.data!.plans.find((x) => x.plan.id === r.plan_id)?.plan;
                  const a = p ? assetOf(p.terms.asset) : undefined;
                  return (
                    <tr key={r.tx_hash} className={rowHover}>
                      <td className={`${td} ${cols.name}`}>
                        <span className="line-clamp-2 font-medium text-ink">{a?.name ?? "Test asset"}</span>
                        <span className="mt-0.5 block text-xs text-ink-soft tabular-nums sm:hidden">{formatAmount(BigInt(r.amount_in))} tUSDC spent</span>
                        <span className="mt-0.5 block text-xs text-ink-soft tabular-nums lg:hidden">{fmtDateTime(r.ran_at)}</span>
                      </td>
                      <td className={`${td} hidden w-44 text-ink-soft tabular-nums lg:table-cell`}>{fmtDateTime(r.ran_at)}</td>
                      <td className={`${td} hidden w-36 text-right tabular-nums sm:table-cell`}>{formatAmount(BigInt(r.amount_in))} tUSDC</td>
                      <td className={`${td} ${cols.amount} tabular-nums`}>{sipUnits(BigInt(r.amount_out))}</td>
                      <td className={`${td} w-16 text-right`}><TxLink hash={r.tx_hash} label="View" /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {wallet && cfg.sip && cfg.underlying ? (
        <>
          <Sheet
            open={sheet?.kind === "new" || sheet?.kind === "edit"}
            side
            onClose={() => {
              if (busy) return;
              setSheet(null);
              // A save that failed halfway may already have changed the spending limit shown on the page.
              void mine.reload();
            }}
            title={sheet?.kind === "edit" ? "Edit plan" : "New plan"}
            help="Each buy is skipped if the price moved more than you accept, so you never pay far above the market price."
            description={busy ? "Working… keep this open until it finishes." : "Test assets at simulated prices. Others can see these buys."}
          >
            {sheet?.kind === "new" || sheet?.kind === "edit" ? (
              <PlanForm
                sip={cfg.sip}
                tusdc={cfg.underlying.contractId}
                assets={assets}
                plan={sheet.kind === "edit" ? sheet.plan : null}
                inPublic={inPublic}
                onAddMoney={onWithdraw}
                allowanceLeft={allowanceLeft}
                allowanceExpiresAt={allowance && !allowance.expired ? allowance.expiresAt : null}
                others={(mine.data?.plans ?? [])
                  .filter((p) => p.plan.status !== "cancelled" && (sheet.kind !== "edit" || p.plan.id !== sheet.plan.id))
                  .map((p) => ({ ...p.plan, terms: termsOf(p.plan.terms) }))}
                onBusy={setBusy}
                // Not waited for: until it ended, a sheet opened next couldn't be closed.
                onDone={async () => {
                  setSheet(null);
                  void refresh();
                }}
              />
            ) : null}
          </Sheet>
          <Sheet open={sheet?.kind === "allowance"} onClose={() => !busy && setSheet(null)} title={sheet?.kind === "allowance" && sheet.amount !== undefined ? "Renew limit" : "Change limit"} description={busy ? "Working… keep this open until it finishes." : "The most your plans may take from your public tUSDC in total, until the limit ends."}>
            <AllowanceForm
              sip={cfg.sip}
              tusdc={cfg.underlying.contractId}
              current={allowanceLeft}
              suggested={sheet?.kind === "allowance" ? sheet.amount : undefined}
              onBusy={setBusy}
              onDone={async () => {
                setSheet(null);
                void mine.reload();
              }}
            />
          </Sheet>
        </>
      ) : null}
    </>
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
  onAction: (label: string, method: string, terms?: SipTerms) => void;
}) {
  const [ask, dialog] = useConfirm();
  const t = plan.terms;
  const nowSecs = Math.floor(Date.now() / 1000);
  const ended = quote?.reason === 5 || t.endAt <= nowSecs;
  const stopped = plan.status === "cancelled";
  const nextSkipped = plan.skipPeriod !== null && plan.skipPeriod === nextToSkip(plan, nowSecs);
  const status = statusWord(plan.status, ended);
  const amount = quote ? BigInt(quote.amount) : BigInt(t.amount);
  let next: ReactNode;
  if (stopped) next = "Stopped. It won't buy again.";
  else if (ended) next = "Ended. Extend it to buy again.";
  else if (plan.status === "paused") next = "Paused. Resume to buy again.";
  else if (!quote) next = "Couldn't read the next buy.";
  else if (quote.ok) next = <>Due now: {formatAmount(amount)} tUSDC, at least {sipUnits(BigInt(quote.minOut))} {shortName(asset)}</>;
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
  const endsSoon = t.endAt < nowSecs + AHEAD_DAYS * DAY;
  const yearOn = Math.max(nowSecs, t.endAt) + 365 * DAY;
  const skipShown = lastSkip && lastSkip.reason !== 0 && lastSkip.reason !== 6 && lastSkip.reason !== 4 ? lastSkip : null;
  return (
    <article className={cardCls} aria-label={`Plan for ${shortName(asset)}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium break-words text-ink">{asset?.name ?? "Unknown asset"}</h3>
          <p className="mt-0.5 text-xs text-ink-soft">
            {formatAmount(BigInt(t.amount))} tUSDC {periodLabel(t.periodSecs).toLowerCase()}, until {fmtDate(t.endAt * 1000)}
          </p>
        </div>
        <span className="shrink-0"><StatusPill status={status} /></span>
      </div>
      <dl className="mt-3 text-sm">
        <Row label="Next buy">{next}</Row>
        {t.maxPrice ? <Row label="Highest price">{formatAmount(BigInt(t.maxPrice))} tUSDC</Row> : null}
        {t.stepUpBps ? <Row label="Yearly raise">{(t.stepUpBps / 100).toFixed(1)}%, up to {formatAmount(BigInt(t.maxAmount))} tUSDC</Row> : null}
        <Row label="Bought so far" last>
          <span className="tabular-nums">
            {plan.runs === 0 ? "Nothing yet" : `${sipUnits(BigInt(plan.totalOut))} for ${formatAmount(BigInt(plan.totalIn))} tUSDC`}
          </span>
        </Row>
      </dl>
      {skipShown ? <p className="mt-2 text-xs text-warn">Last skipped {fmtDateTime(skipShown.at)}: {sipReason(skipShown.reason)}.</p> : null}
      {!stopped && endsSoon ? (
        <p className="mt-2 text-xs text-ink-soft">
          {ended ? `This plan ended on ${fmtDate(t.endAt * 1000)}. ${plan.status === "active" ? "If you extend it, the next buy may happen right away." : ""}` : `This plan ends on ${fmtDate(t.endAt * 1000)}. It stops buying then.`}
        </p>
      ) : null}
      {!stopped ? (
        <div className="mt-4 flex items-center gap-2">
          {endsSoon ? (
            <Button size="sm" variant="quiet" className="max-sm:min-h-11 max-sm:flex-1" disabled={busy} onClick={() => onAction(`Plan extended to ${fmtDate(yearOn * 1000)}`, "update", { ...termsOf(t), endAt: yearOn })}>Extend a year</Button>
          ) : null}
          <Button size="sm" variant="quiet" className="max-sm:min-h-11 max-sm:flex-1" disabled={busy} onClick={onEdit}>Edit</Button>
          <MoreMenu
            name={`the plan for ${shortName(asset) || "an unknown asset"}`}
            items={[
              { label: "Skip next", disabled: busy || plan.status !== "active" || ended || nextSkipped, onSelect: () => onAction("Next buy skipped", "skip_next") },
              plan.status === "paused"
                ? { label: "Resume", disabled: busy, onSelect: () => onAction("Plan resumed", "resume") }
                : { label: "Pause", disabled: busy || ended, onSelect: () => onAction("Plan paused", "pause") },
              {
                label: "Stop plan",
                danger: true,
                disabled: busy,
                onSelect: () => ask({ title: "Stop this plan for good?", body: "It won't buy again, and it can't be restarted. What you bought stays yours.", yes: "Stop plan", onYes: () => onAction("Plan stopped", "cancel") }),
              },
            ]}
          />
        </div>
      ) : null}
      {dialog}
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
  if (!r.ok) throw new Error(`The spending limit wasn't set, so nothing changed (tx ${r.hash}).`);
  return r.hash;
}

const MAX_ALLOWANCE_DAYS = Math.floor((SIP_MAX_ALLOWANCE_LEDGERS * LEDGER_SECS) / DAY) - 1;

function PlanForm({
  sip,
  tusdc,
  assets,
  plan,
  inPublic,
  onAddMoney,
  allowanceLeft,
  allowanceExpiresAt,
  others,
  onBusy,
  onDone,
}: {
  sip: string;
  tusdc: string;
  assets: SipAssetView[];
  plan: PlanView | null;
  /** Public tUSDC in the account; null until it is known. */
  inPublic: bigint | null;
  /** Open Withdraw on top of this form. */
  onAddMoney: (units: bigint) => void;
  allowanceLeft: bigint;
  allowanceExpiresAt: string | null;
  /** The person's other plans, which share the spending limit. */
  others: Parameters<typeof plannedSpend>[0][];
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
  const [amount, setAmount] = useState(t ? editable(BigInt(t.amount)) : "25");
  const [period, setPeriod] = useState(t?.periodSecs ?? SIP_PERIODS[0].secs);
  const [slippage, setSlippage] = useState(((t?.maxSlippageBps ?? SIP_DEFAULT_SLIPPAGE_BPS) / 100).toString());
  const [maxPrice, setMaxPrice] = useState(t?.maxPrice ? editable(BigInt(t.maxPrice)) : "");
  const [stepUp, setStepUp] = useState(t?.stepUpBps ? (t.stepUpBps / 100).toString() : "");
  const [ceiling, setCeiling] = useState(t?.stepUpBps ? editable(BigInt(t.maxAmount)) : "");
  const [endDate, setEndDate] = useState(toDateInput(t?.endAt ?? Math.floor(Date.now() / 1000) + 365 * DAY));
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const a = assets.find((x) => x.contractId === asset);

  const parsed = useMemo(() => {
    const errs: Record<string, string> = {};
    const amt = readAmount(amount);
    const amountU = amt.units ?? 0n;
    if (amt.error) errs.amount = amt.error;
    else if (amt.units === null) errs.amount = "Enter an amount.";
    else if (amountU < SIP_MIN_BUY) errs.amount = `Enter at least ${formatAmount(SIP_MIN_BUY)} tUSDC.`;
    const slip = slippage.trim() ? Number(slippage) : NaN;
    if (!Number.isFinite(slip) || slip < 0 || slip > SIP_MAX_SLIPPAGE_BPS / 100) errs.slippage = "Between 0% and 3%.";
    let maxPriceU: bigint | null = null;
    if (maxPrice.trim()) {
      const mp = readAmount(maxPrice);
      maxPriceU = mp.units;
      if (mp.units === null) errs.maxPrice = mp.error ?? "Enter a price or leave it empty.";
      else if (mp.units === 0n) errs.maxPrice = "Enter more than zero.";
    }
    let stepBps = 0;
    let ceilingU = 0n;
    if (stepUp.trim()) {
      const s = Number(stepUp);
      if (!Number.isFinite(s) || s < 0.1 || s > 50) errs.stepUp = "Between 0.1% and 50% a year, or leave it empty.";
      else stepBps = Math.round(s * 100);
      const c = readAmount(ceiling);
      ceilingU = c.units ?? 0n;
      if (c.units === null) errs.ceiling = c.error ?? "Enter the highest amount it may reach.";
      else if (ceilingU < amountU) errs.ceiling = "This can't be below the amount per buy.";
    }
    // An emptied date field is no date at all, which counts as 0 here.
    const endAt = Math.floor(new Date(`${endDate}T23:59:59`).getTime() / 1000) || 0;
    if (endAt <= Date.now() / 1000 + DAY) errs.endDate = "Pick a date at least a day from now.";
    return { errs, amountU, slipBps: Math.round(slip * 100), maxPriceU, stepBps, ceilingU, endAt };
  }, [amount, slippage, maxPrice, stepUp, ceiling, endDate]);

  // One spending limit covers all plans: what is suggested here never takes away from the others.
  const nowSecs = Math.floor(Date.now() / 1000);
  const limit = planLimit({
    now: nowSecs,
    maxDays: MAX_ALLOWANCE_DAYS,
    next: { perBuy: parsed.stepBps ? parsed.ceilingU : parsed.amountU, periodSecs: period, endAt: parsed.endAt },
    was: t ? { perBuy: BigInt(t.stepUpBps ? t.maxAmount : t.amount), periodSecs: t.periodSecs, endAt: t.endAt } : null,
    others,
    left: allowanceLeft,
    leftUntil: allowanceExpiresAt ? Math.floor(Date.parse(allowanceExpiresAt) / 1000) : null,
  });
  const [allowanceText, setAllowanceText] = useState<string | null>(null);
  const typedLimit = allowanceText === null ? null : readAmount(allowanceText);
  const allowanceU = typedLimit ? (typedLimit.units ?? 0n) : limit.suggested;
  const limitError = typedLimit ? (typedLimit.error ?? (allowanceU === 0n ? "Enter more than zero." : null)) : null;
  const changeAllowance = allowanceU !== allowanceLeft || limit.renew;
  const limitEnds = changeAllowance || !allowanceExpiresAt ? (nowSecs + limit.days * DAY) * 1000 : allowanceExpiresAt;

  // A new plan buys right away, so the money for that has to be there.
  const missing = plan ? 0n : firstBuyShort(parsed.amountU, inPublic);

  const invalid = Object.keys(parsed.errs).length > 0 || !!limitError;

  const submit = async () => {
    if (!wallet || !a || missing > 0n) return;
    setTried(true);
    setError(null);
    if (invalid) return;
    setBusy(true);
    onBusy(true);
    let limitSet = false;
    try {
      if (!plan || plan.terms.asset !== asset) {
        setStep("Checking your account…");
        if (!(await hasTrustline(wallet.address, a.code, a.issuer, wallet.net))) {
          setStep(`Adding ${shortName(a)} to your account…`);
          await addToAccount(wallet, a);
        }
      }
      if (changeAllowance && allowanceU > 0n) {
        setStep("Setting the spending limit…");
        await approveAllowance(wallet, tusdc, sip, allowanceU, limit.days);
        limitSet = true;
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
      const r = await sendPlan(wallet, sip, plan ? "update" : "create", args);
      if (!r.ok) throw new Error(`The plan wasn't saved (tx ${r.hash}). Try again.`);
      toast({ text: plan ? "Plan updated. The change applies from the next buy." : `Plan created: ${formatAmount(parsed.amountU)} tUSDC of ${shortName(a)} ${periodLabel(period).toLowerCase()}. The first buy is due now.`, tx: r.hash });
      await onDone();
    } catch (e) {
      // The limit is a transaction of its own, so it stands even when the plan wasn't saved.
      setError(`${humanError(e)}${limitSet ? ` The spending limit was set before that: your plans may now spend up to ${formatAmount(allowanceU)} tUSDC.` : ""}`);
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
      <Field label="Test asset">
        <Select value={asset} onChange={(e) => setAsset(e.target.value)} disabled={busy}>
          {assets.map((x) => (
            <option key={x.contractId} value={x.contractId}>
              {x.name}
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
      <Field label="End date" error={parsed.errs.endDate}>
        <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} disabled={busy} />
      </Field>
      {limitError || parsed.errs.amount || parsed.errs.endDate || parsed.errs.ceiling ? null : <p className="text-[13px] text-ink-soft">
        Your plans may spend up to <span className="font-medium text-ink tabular-nums">{formatAmount(allowanceU)} public tUSDC</span> in total until about {fmtDate(limitEnds)}.
      </p>}
      <Advanced force={["slippage", "maxPrice", "stepUp", "ceiling"].some((k) => parsed.errs[k]) || !!limitError}>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Price change you accept (%)" hint="At most 3%." error={parsed.errs.slippage}>
            <Input inputMode="decimal" value={slippage} onChange={(e) => setSlippage(e.target.value)} disabled={busy} />
          </Field>
          <Field label="Highest price (tUSDC)" optional hint="No buy above this." error={parsed.errs.maxPrice}>
            <Input inputMode="decimal" value={maxPrice} onChange={(e) => setMaxPrice(e.target.value)} disabled={busy} placeholder="No limit" />
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Raise each year (%)" optional error={parsed.errs.stepUp}>
            <Input inputMode="decimal" value={stepUp} onChange={(e) => setStepUp(e.target.value)} disabled={busy} placeholder="None" />
          </Field>
          <Field label="Raise up to (tUSDC)" optional={!stepUp.trim()} error={stepUp.trim() ? parsed.errs.ceiling : undefined}>
            <Input inputMode="decimal" value={ceiling} onChange={(e) => setCeiling(e.target.value)} disabled={busy || !stepUp.trim()} />
          </Field>
        </div>
        <Field label="Spending limit for all your plans (tUSDC)" hint={parsed.errs.amount || parsed.errs.endDate || parsed.errs.ceiling ? undefined : `This plan needs about ${formatAmount(limit.need)} by then.`} error={limitError}>
          <Input inputMode="decimal" value={allowanceText ?? editable(limit.suggested)} onChange={(e) => setAllowanceText(e.target.value)} disabled={busy} />
        </Field>
      </Advanced>
      {missing > 0n ? (
        <Notice tone="warn">
          The first buy happens right away. Your public tUSDC is {formatAmount(missing)} short of it.{" "}
          <button type="button" className="underline" onClick={() => onAddMoney(missing)}>Add {formatAmount(missing)} tUSDC</button>
        </Notice>
      ) : null}
      {error || (tried && invalid) ? <Notice tone="error">{error ?? "Fix the fields marked above."}</Notice> : null}
      <div className="flex justify-end gap-2 max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
        <Button type="submit" busy={busy} disabled={missing > 0n}>{plan ? "Save changes" : "Create plan"}</Button>
      </div>
      {step ? <Notice>{step} {signingText(identity?.kind, { proof: false, n: plan ? 2 : 3, upTo: true, steps: plan ? "the spending limit if it changed, the plan" : "adding the asset if needed, the spending limit, the plan" })}</Notice> : null}
    </form>
  );
}

function AllowanceForm({ sip, tusdc, current, suggested, onBusy, onDone }: { sip: string; tusdc: string; current: bigint; /** What the plans need by the longest end date, when the limit is being renewed. */ suggested?: bigint; onBusy: (b: boolean) => void; onDone: () => Promise<void> }) {
  const { wallet, identity } = useSession();
  const toast = useToast();
  const [amount, setAmount] = useState(editable(suggested !== undefined && suggested > current ? suggested : current));
  const [days, setDays] = useState(String(MAX_ALLOWANCE_DAYS));
  const limit = readAmount(amount);
  const amountError = limit.error ?? (limit.units === null ? "Enter an amount, or 0 to stop all buying." : null);
  const d = /^\d{1,4}$/.test(days.trim()) ? Number(days) : 0;
  const daysError = d >= 1 && d <= MAX_ALLOWANCE_DAYS ? null : `Enter a number of days from 1 to ${MAX_ALLOWANCE_DAYS}.`;
  const save = useAction(async () => {
    if (!wallet || limit.units === null || daysError) return;
    onBusy(true);
    try {
      const hash = await approveAllowance(wallet, tusdc, sip, limit.units, d);
      toast({ text: limit.units === 0n ? "Limit removed. No plan can buy until you set one." : `Your plans may spend up to ${formatAmount(limit.units)} tUSDC over about ${d} ${d === 1 ? "day" : "days"}.`, tx: hash });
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
      <Field label="Spending limit (tUSDC)" hint={suggested ? `Your plans need about ${formatAmount(suggested)} over the next ${MAX_ALLOWANCE_DAYS} days. 0 stops every plan from buying.` : "0 stops every plan from buying."} error={amountError}>
        <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={save.busy} autoFocus />
      </Field>
      <Field label="Ends in (days)" hint={`At most ${MAX_ALLOWANCE_DAYS} days.`} error={daysError}>
        <Input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} disabled={save.busy} />
      </Field>
      {save.error ? <Notice tone="error" tx={save.tx}>{save.error}</Notice> : null}
      <div className="flex justify-end max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
        <Button type="submit" busy={save.busy} disabled={!!amountError || !!daysError}>Save limit</Button>
      </div>
      {save.busy ? <Notice>{signingText(identity?.kind, { proof: false, n: 1, upTo: false, steps: "the spending limit" })}</Notice> : null}
    </form>
  );
}
