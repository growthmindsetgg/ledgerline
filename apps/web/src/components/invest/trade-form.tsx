/**
 * Buy or sell one test asset now: a single swap on Soroswap, signed by this wallet. Nothing is
 * approved, so nothing is left behind. The minimum shown is the one the router enforces.
 */
import { useEffect, useRef, useState } from "react";
import { SIP_DEFAULT_SLIPPAGE_BPS, SIP_MAX_SLIPPAGE_BPS, assetText, formatAmount, quoteSwap, swap, type SwapQuote, type SwapSide } from "@ledgerline/core";
import { signingText } from "../../pages/money";
import { useSession } from "../../lib/session";
import { Button, Field, Input, Notice, Select, Tabs, humanError, tabPanel, useAction, useToast } from "../ui";
import { Advanced, AmountField, NeedPublic, Summary, readAmount } from "./parts";
import { addToAccount, plain, shortName, type SheetProps } from "./types";

/** Ask the pool again this often while the sheet is open, so the figures never go stale. */
const REQUOTE_MS = 15_000;

export function TradeForm({ wallet, cfg, positions, onBusy, onDone, onWithdraw, start }: SheetProps & { start: { side: SwapSide; asset?: string } }) {
  const { identity } = useSession();
  const toast = useToast();
  const assets = cfg.assets ?? [];
  const tusdc = cfg.underlying!.contractId;
  const held = (id: string) => positions.holdings[id] ?? 0n;
  const [side, setSide] = useState<SwapSide>(start.side);
  const [assetId, setAssetId] = useState(start.asset ?? (start.side === "sell" ? assets.find((a) => held(a.contractId) > 0n)?.contractId : undefined) ?? assets[0]?.contractId ?? "");
  const [text, setText] = useState("");
  const [slip, setSlip] = useState(String(SIP_DEFAULT_SLIPPAGE_BPS / 100));
  const [quote, setQuote] = useState<{ key: string; q: SwapQuote } | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [step, setStep] = useState<string | null>(null);

  const a = assets.find((x) => x.contractId === assetId);
  const venue = { router: cfg.venue!.router, tusdc, feeds: cfg.feeds! };
  const amount = readAmount(text);
  const slipBps = /^\d*\.?\d*$/.test(slip.trim()) && slip.trim() !== "" ? Math.round(Number(slip) * 100) : NaN;
  const slipError = Number.isFinite(slipBps) && slipBps >= 0 && slipBps <= SIP_MAX_SLIPPAGE_BPS ? null : "Between 0% and 3%.";
  const units = amount.units ?? 0n;
  const available = held(side === "buy" ? tusdc : assetId);
  const short = units > available;
  const name = shortName(a);
  const outText = (u: bigint) => (side === "buy" ? `${assetText(u)} ${name}` : `${formatAmount(u)} tUSDC`);

  // The quote belongs to exactly these inputs; anything typed since hides it until the next one arrives.
  const key = `${side}:${assetId}:${units}:${slipBps}`;
  const latest = useRef(key);
  latest.current = key;
  const ready = !!a && units > 0n && !slipError;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!ready) return;
    const h = window.setTimeout(async () => {
      try {
        const q = await quoteSwap(venue, assetId, side, units, slipBps, wallet.net);
        if (latest.current === key) {
          setQuote({ key, q });
          setQuoteError(null);
        }
      } catch (e) {
        if (latest.current === key) setQuoteError(humanError(e));
      }
    }, 350);
    const again = window.setTimeout(() => setTick((t) => t + 1), REQUOTE_MS);
    return () => {
      window.clearTimeout(h);
      window.clearTimeout(again);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready, tick]);
  const q = quote?.key === key ? quote.q : null;

  const needsTrust = side === "buy" && positions.holdings[assetId] == null;
  const go = useAction(async () => {
    if (!a || !q) return;
    onBusy(true);
    try {
      await plain(async () => {
        if (needsTrust) {
          setStep(`Adding ${name} to your account…`);
          await addToAccount(wallet, a);
        }
        setStep(side === "buy" ? `Buying ${name}…` : `Selling ${name}…`);
        const r = await swap(venue, a.contractId, q, wallet.signer, wallet.net);
        toast({ text: side === "buy" ? `Bought ${assetText(r.amountOut)} ${name} for ${formatAmount(units)} tUSDC.` : `Sold ${assetText(units)} ${name} for ${formatAmount(r.amountOut)} tUSDC.`, tx: r.hash });
      });
      await onDone();
    } finally {
      setStep(null);
      onBusy(false);
    }
  });

  const gap = q ? q.belowFeedsBps / 100 : 0;
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (q && !q.problem && !short) void go.run();
      }}
    >
      <Tabs
        panel="trade-side"
        label="Buy or sell"
        value={side}
        onChange={(v) => {
          if (go.busy) return;
          setSide(v);
          setText("");
        }}
        items={[
          { id: "buy", label: "Buy" },
          { id: "sell", label: "Sell" },
        ]}
      />
      <div {...tabPanel("trade-side", side)} className="space-y-4">
        <Field label="Asset">
          <Select value={assetId} onChange={(e) => setAssetId(e.target.value)} disabled={go.busy}>
            {assets.map((x) => (
              <option key={x.contractId} value={x.contractId}>
                {x.name}
              </option>
            ))}
          </Select>
        </Field>
        <AmountField
          label={side === "buy" ? "Spend (tUSDC)" : "How much to sell"}
          value={text}
          onChange={setText}
          max={available}
          disabled={go.busy}
          error={amount.error ?? (short && side === "sell" ? "More than you hold." : null)}
          hint={side === "buy" ? `You have ${formatAmount(available)} public tUSDC.` : `You hold ${assetText(available)}.`}
        />
        {side === "buy" && (short || available === 0n) ? (
          <Notice tone={short ? "error" : undefined}>
            <NeedPublic none={available === 0n} onWithdraw={onWithdraw} />
          </Notice>
        ) : null}

        <Summary
          label="What you get"
          lines={[
            { label: "You get about", strong: true, value: q ? outText(q.estimatedOut) : ready && !quoteError ? <span className="text-ink-faint">Getting a price…</span> : "–" },
            { label: "You get at least", value: q && !q.problem ? outText(q.minOut) : "–" },
          ]}
        />
        <Advanced force={!!slipError}>
          <Field label="Price change you accept (%)" hint={`At most 3%.${q && q.fairOut > 0n ? ` This trade gives ${Math.abs(gap).toFixed(2)}% ${gap >= 0 ? "less" : "more"} than the market price.` : ""}`} error={slipError}>
            <Input inputMode="decimal" value={slip} onChange={(e) => setSlip(e.target.value)} disabled={go.busy} />
          </Field>
        </Advanced>

        {q?.problem ? <Notice tone="error">{q.problem}</Notice> : null}
        {quoteError && ready ? <Notice tone="error">Couldn't get a price: {quoteError}</Notice> : null}
        {go.error ? <Notice tone="error" tx={go.tx}>{go.error}</Notice> : null}
        <div className="flex justify-end max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
          <Button type="submit" busy={go.busy} disabled={!q || !!q.problem || short}>
            {side === "buy" ? "Buy" : "Sell"} {name}
          </Button>
        </div>
        {step ? <Notice>{step} {signingText(identity?.kind, { proof: false, n: needsTrust ? 2 : 1, upTo: false, steps: needsTrust ? "adding the asset, the trade" : "the trade" })}</Notice> : null}
      </div>
    </form>
  );
}
