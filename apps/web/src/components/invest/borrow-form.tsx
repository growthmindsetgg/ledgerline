/**
 * Borrow tUSDC against a test asset, or repay. One loan per asset: each stands on its own locked amount.
 * The figures after "then" are worked out here by the contract's rules; the contract decides.
 */
import { useState } from "react";
import { LEND_REASONS, assetText, formatAmount, lendBorrow, lendRepay, previewLoan, priceText, repayAllAmount } from "@ledgerline/core";
import { signingText } from "../../pages/money";
import { useSession } from "../../lib/session";
import { Button, Field, Notice, Select, Tabs, tabPanel, useAction, useToast } from "../ui";
import { rate } from "./lend-form";
import { AmountField, HealthPill, NeedPublic, Summary, editable, readAmount, valueText } from "./parts";
import { plain, shortName, type Line, type SheetProps } from "./types";

export type BorrowSide = "borrow" | "repay";
const min = (a: bigint, b: bigint) => (a < b ? a : b);

export function BorrowForm({ wallet, cfg, positions, onBusy, onDone, onWithdraw, start }: SheetProps & { start: { side: BorrowSide; asset?: string } }) {
  const { identity } = useSession();
  const toast = useToast();
  const pool = positions.pool!;
  const lend = cfg.lend!.contractId;
  const assets = (cfg.assets ?? []).filter((a) => pool.markets.some((m) => m.asset === a.contractId));
  const loanOf = (id: string) => positions.account?.loans.find((l) => l.asset === id);
  const open = assets.filter((a) => (loanOf(a.contractId)?.collateral ?? 0n) > 0n);
  const [side, setSide] = useState<BorrowSide>(start.side);
  const first = (s: BorrowSide) => (s === "repay" ? (open[0] ?? assets[0]) : (assets.find((a) => (positions.holdings[a.contractId] ?? 0n) > 0n) ?? open[0] ?? assets[0]))?.contractId ?? "";
  const [assetId, setAssetId] = useState(start.asset ?? first(start.side));
  const [collText, setCollText] = useState("");
  const [cashTyped, setCashTyped] = useState("");
  const [all, setAll] = useState(false);
  const reset = () => {
    setCollText("");
    setCashTyped("");
    setAll(false);
  };

  const a = assets.find((x) => x.contractId === assetId);
  const name = shortName(a);
  const m = pool.markets.find((x) => x.asset === assetId);
  const loan = loanOf(assetId);
  const debt = loan?.debt ?? 0n;
  const locked = loan?.collateral ?? 0n;
  const price = loan?.price ?? 0n;
  const inWallet = positions.holdings[assetId] ?? 0n;
  const cash = positions.holdings[cfg.underlying!.contractId] ?? 0n;
  const coll = readAmount(collText);
  // "All of it" follows the debt as interest is added while the sheet is open.
  const cashText = all && side === "repay" ? editable(debt) : cashTyped;
  const money = readAmount(cashText);
  const collU = coll.units ?? 0n;
  const moneyU = money.units ?? 0n;
  const borrowing = side === "borrow";

  // Interest keeps running, so "repay it all" signs a little extra, which comes straight back.
  // The same goes for any amount at or above the debt.
  const repayAll = !borrowing && debt > 0n && moneyU >= debt;
  const signed = repayAll ? repayAllAmount(debt) : moneyU;
  const unlockAll = !borrowing && locked > 0n && collU === locked;
  const nextDebt = borrowing ? debt + moneyU : repayAll ? 0n : debt - moneyU;
  const nextLocked = borrowing ? locked + collU : locked - min(collU, locked);
  const next = m ? previewLoan(m, nextLocked, nextDebt, price) : null;
  const room = m ? m.debtCap - m.borrowed : 0n;
  // Leave a little under the limit: the price moves while the wallet signs.
  const mostNow = next ? min(min(((next.limit - debt) * 99n) / 100n, pool.cash), room) : 0n;
  const most = mostNow - (mostNow % 100_000n); // whole cents

  let problem: string | null = null;
  if (borrowing && moneyU > 0n) {
    if (loan?.priceReason) problem = `${LEND_REASONS[loan.priceReason] ?? "There is no price for this asset right now"}. You can still lock more.`;
    else if (moneyU > pool.cash) problem = `Only ${formatAmount(pool.cash)} tUSDC can be borrowed right now.`;
    else if (moneyU > room) problem = `${LEND_REASONS[813]}.`;
    else if (next && !next.withinLimit) problem = `With this much locked you can borrow ${formatAmount(next.limit > debt ? next.limit - debt : 0n)} tUSDC${debt > 0n ? " more" : ""}. Lock more or borrow less.`;
  } else if (!borrowing && collU > 0n && nextDebt > 0n) {
    if (loan?.priceReason) problem = `${LEND_REASONS[loan.priceReason] ?? "There is no price for this asset right now"}. You can still repay.`;
    else if (next && !next.withinLimit) problem = "That has to stay locked for what you still owe. Repay more or take back less.";
  }
  const collError = coll.error ?? (borrowing ? (collU > inWallet ? "More than you hold." : null) : collU > locked ? "More than is locked." : null);
  const moneyError = money.error;
  const short = !borrowing && moneyU > 0n && signed > cash;
  const canGo = !!a && (collU > 0n || moneyU > 0n) && !collError && !moneyError && !problem && !short;

  const go = useAction(async () => {
    if (!a) return;
    onBusy(true);
    try {
      await plain(async () => {
        const r = borrowing
          ? await lendBorrow(lend, a.contractId, collU, moneyU, wallet.signer, wallet.net)
          : await lendRepay(lend, a.contractId, signed, unlockAll ? null : collU, wallet.signer, wallet.net);
        const did = borrowing
          ? [collU > 0n ? `locked ${assetText(collU)} ${name}` : "", moneyU > 0n ? `borrowed ${formatAmount(moneyU)} tUSDC` : ""]
          : [moneyU > 0n ? `repaid ${repayAll ? "the whole loan" : `${formatAmount(moneyU)} tUSDC`}` : "", collU > 0n ? `took back ${assetText(collU)} ${name}` : ""];
        const text = did.filter(Boolean).join(" and ");
        toast({ text: `${text.charAt(0).toUpperCase()}${text.slice(1)}.`, tx: r.hash });
      });
      await onDone();
    } finally {
      onBusy(false);
    }
  });

  const fall = next && price > 0n && next.liqPrice > 0n ? Number(((price - next.liqPrice) * 1_000n) / price) / 10 : null;
  const lines: Line[] = [
    { label: "You will owe", strong: true, value: `${valueText(nextDebt)} tUSDC` },
    borrowing ? { label: "Interest now", value: `${rate(pool.borrowRateBps)} a year` } : { label: "Still locked", value: `${assetText(nextLocked)} ${name}` },
    { label: "How safe", value: next && nextDebt > 0n && next.healthBps > 0n ? <HealthPill bps={next.healthBps} /> : "–" },
    {
      label: "Sold off below",
      value: next && next.liqPrice > 0n ? <>{priceText(next.liqPrice)} tUSDC{fall !== null ? <span className="block text-xs text-ink-faint">{fall > 0 ? `if the price falls ${fall.toFixed(1)}%` : "the price is already there"}</span> : null}</> : "–",
    },
  ];

  const collateralField = (
    <AmountField
      label={borrowing ? `Lock ${name}` : `Take back ${name}`}
      optional={borrowing ? locked > 0n : true}
      value={collText}
      onChange={setCollText}
      max={borrowing ? inWallet : locked}
      maxLabel={borrowing ? "Max" : "All"}
      disabled={go.busy}
      error={collError}
      hint={borrowing ? `You hold ${assetText(inWallet)}${locked > 0n ? `. ${assetText(locked)} is already locked` : ""}.` : `${assetText(locked)} is locked.`}
    />
  );
  const moneyField = (
    <AmountField
      label={borrowing ? "Borrow (tUSDC)" : "Repay (tUSDC)"}
      optional={!borrowing && debt === 0n}
      value={cashText}
      onChange={(v, isAll) => {
        setCashTyped(v);
        setAll(isAll && !borrowing);
      }}
      max={borrowing ? most : debt}
      maxLabel={borrowing ? "Max" : "All of it"}
      disabled={go.busy || (!borrowing && debt === 0n)}
      error={moneyError}
      hint={borrowing ? `Up to ${formatAmount(most > 0n ? most : 0n)} with this much locked.` : `You owe ${valueText(debt)} and have ${formatAmount(cash)} public tUSDC.`}
    />
  );

  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (canGo) void go.run();
      }}
    >
      <Tabs
        panel="borrow-side"
        label="Borrow or repay"
        value={side}
        onChange={(v) => {
          if (go.busy) return;
          setSide(v);
          if (v === "repay" && locked === 0n) setAssetId(first("repay"));
          reset();
        }}
        items={[
          { id: "borrow", label: "Borrow" },
          { id: "repay", label: "Repay" },
        ]}
      />
      <div {...tabPanel("borrow-side", side)} className="space-y-4">
        {!borrowing && open.length === 0 ? (
          <Notice>You have no loans.</Notice>
        ) : (
          <>
            <Field label={borrowing ? "Borrow against" : "Loan"}>
              <Select
                value={assetId}
                disabled={go.busy}
                onChange={(e) => {
                  setAssetId(e.target.value);
                  reset();
                }}
              >
                {(borrowing ? assets : open).map((x) => (
                  <option key={x.contractId} value={x.contractId}>
                    {x.name}
                  </option>
                ))}
              </Select>
            </Field>
            {borrowing ? collateralField : moneyField}
            {borrowing ? moneyField : collateralField}
            <Summary label="Your loan afterwards" lines={lines} />
            {problem ? <Notice tone="error">{problem}</Notice> : null}
            {short ? (
              <Notice tone="error">
                <NeedPublic onWithdraw={onWithdraw} />
              </Notice>
            ) : null}
            {go.busy ? <Notice>{signingText(identity?.kind, { proof: false, n: 1, upTo: false, steps: borrowing ? "the loan" : "the repayment" })}</Notice> : null}
            {go.error ? <Notice tone="error" tx={go.tx}>{go.error}</Notice> : null}
            <div className="flex justify-end max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
              <Button type="submit" busy={go.busy} disabled={!canGo}>
                {borrowing ? (moneyU > 0n || collU === 0n ? "Borrow" : `Lock ${name}`) : moneyU > 0n || collU === 0n ? "Repay" : `Take back ${name}`}
              </Button>
            </div>
          </>
        )}
      </div>
    </form>
  );
}
