/** Lend public tUSDC to the pool, or take it back with its interest. */
import { useState } from "react";
import { formatAmount, lendSupply, lendWithdraw } from "@ledgerline/core";
import { signingText } from "../../pages/money";
import { useSession } from "../../lib/session";
import { Button, Notice, Tabs, tabPanel, useAction, useToast } from "../ui";
import { AmountField, NeedPublic, Summary, editable, readAmount, valueText } from "./parts";
import { plain, type SheetProps } from "./types";

export type LendSide = "lend" | "withdraw";
export const rate = (bps: number) => `${(bps / 100).toFixed(2)}%`;

export function LendForm({ wallet, cfg, positions, onBusy, onDone, onWithdraw, start }: SheetProps & { start: LendSide }) {
  const { identity } = useSession();
  const toast = useToast();
  const [side, setSide] = useState<LendSide>(start);
  const [typed, setTyped] = useState("");
  const [all, setAll] = useState(false);
  const pool = positions.pool!;
  const lend = cfg.lend!.contractId;
  const mine = positions.account?.supplied ?? 0n;
  const wallet$ = positions.holdings[cfg.underlying!.contractId] ?? 0n;
  const free = mine < pool.cash ? mine : pool.cash;
  const available = side === "lend" ? wallet$ : free;
  // The balance grows every second, so "Everything" is kept as a choice and sent as everything, not as the figure on screen.
  const everything = side === "withdraw" && all && free === mine;
  const text = everything ? editable(mine) : typed;
  const amount = readAmount(text);
  const units = amount.units ?? 0n;
  const short = units > available;

  const go = useAction(async () => {
    onBusy(true);
    try {
      await plain(async () => {
        const r = side === "lend" ? await lendSupply(lend, units, wallet.signer, wallet.net) : await lendWithdraw(lend, everything ? null : units, wallet.signer, wallet.net);
        toast({ text: side === "lend" ? `Lent ${formatAmount(units)} tUSDC. It earns interest from now.` : `Took back ${valueText(units)} tUSDC.`, tx: r.hash });
      });
      await onDone();
    } finally {
      onBusy(false);
    }
  });

  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (units > 0n && !short) void go.run();
      }}
    >
      <Tabs
        panel="lend-side"
        label="Lend or withdraw"
        value={side}
        onChange={(v) => {
          if (go.busy) return;
          setSide(v);
          setTyped("");
          setAll(false);
        }}
        items={[
          { id: "lend", label: "Lend" },
          { id: "withdraw", label: "Take back" },
        ]}
      />
      <div {...tabPanel("lend-side", side)} className="space-y-4">
        <AmountField
          label={side === "lend" ? "Lend (tUSDC)" : "Take back (tUSDC)"}
          value={text}
          onChange={(v, isAll) => {
            setTyped(v);
            setAll(isAll);
          }}
          max={available}
          maxLabel={side === "withdraw" && free === mine ? "Everything" : "Max"}
          disabled={go.busy}
          error={amount.error ?? (short && side === "withdraw" ? (units > mine ? "More than you have lent." : "Borrowers have the rest right now. Take less, or try again later.") : null)}
          hint={side === "lend" ? `You have ${formatAmount(wallet$)} public tUSDC.` : `You have ${valueText(mine)} lent, interest included.`}
        />
        {side === "lend" && (short || wallet$ === 0n) ? (
          <Notice tone={short ? "error" : undefined}>
            <NeedPublic none={wallet$ === 0n} onWithdraw={onWithdraw} />
          </Notice>
        ) : null}
        {side === "lend" ? (
          <Summary label="Lending terms" lines={[{ label: "Earns now", strong: true, value: `${rate(pool.supplyRateBps)} a year` }]} />
        ) : free < mine ? (
          <Summary label="Lending terms" lines={[{ label: "You can take back now", strong: true, value: `${formatAmount(free)} tUSDC` }]} />
        ) : null}
        {go.error ? <Notice tone="error" tx={go.tx}>{go.error}</Notice> : null}
        <div className="flex justify-end max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
          <Button type="submit" busy={go.busy} disabled={units <= 0n || short}>
            {side === "lend" ? "Lend" : "Take back"}
          </Button>
        </div>
        {go.busy ? <Notice>{signingText(identity?.kind, { proof: false, n: 1, upTo: false, steps: side === "lend" ? "the deposit" : "the withdrawal" })}</Notice> : null}
      </div>
    </form>
  );
}
