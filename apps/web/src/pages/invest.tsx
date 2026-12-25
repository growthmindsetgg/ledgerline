/**
 * Invest: buy and sell test assets, lend tUSDC, borrow against the assets, and recurring buys.
 *
 * Every action is signed in this browser and goes straight to a contract on Stellar testnet: the
 * Soroswap router (docs/SIP-SPEC.md), the lending pool (docs/LEND-SPEC.md) or the plans contract.
 * Every figure is read from chain here; the server only says which contracts to use, and keeps the
 * history of recurring buys. The employer has no view of this page's data and no function in any of them.
 *
 * The assets are test assets and their prices are simulated.
 */
import { useEffect, useRef, useState } from "react";
import { readFeeds, readHoldings, readLendAccount, readLendPool, summarisePositions, type FeedPair, type SwapSide } from "@ledgerline/core";
import { BorrowForm, type BorrowSide } from "../components/invest/borrow-form";
import { LendForm, type LendSide } from "../components/invest/lend-form";
import { AssetsTable, LendingCard, PositionsCard } from "../components/invest/positions";
import { RecurringBuys } from "../components/invest/recurring";
import { TradeForm } from "../components/invest/trade-form";
import type { Positions, SipConfig } from "../components/invest/types";
import { Button, LoadError, Notice, PageHeader, Sheet, SkeletonRows, colMain, colSide, pageGrid, useLoad } from "../components/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { WithdrawForm, useBalances } from "./money";

type Open = { kind: "trade"; side: SwapSide; asset?: string } | { kind: "lend"; side: LendSide } | { kind: "borrow"; side: BorrowSide; asset?: string };

const TITLES = { trade: "Buy or sell", lend: "Lend tUSDC", borrow: "Borrow or repay" } as const;
const ABOUT = {
  trade: "Simulated price. Others can see this trade.",
  lend: "Earn interest from borrowers. If a loan can't be covered, lenders share the loss.",
  borrow: "Lock a test asset and take tUSDC. You get it back when you repay.",
} as const;

/** Positions and prices are read again this often, without any sign of it on screen. */
const REFRESH_MS = 20_000;
/** After this many failed reads in a row, say that the figures are old. */
const STALE_AFTER = 3;

/** The one explanation behind each sheet's "i". */
function helpFor(kind: Open["kind"], positions: Positions | undefined): string | undefined {
  if (kind === "trade") return "The price includes a 0.3% fee. If you would get less than the minimum shown, the trade doesn't happen.";
  if (kind === "lend") return "The rate changes with how much is borrowed. You can take back whatever borrowers aren't using at that moment.";
  if (kind !== "borrow") return undefined;
  const fees = (positions?.pool?.markets ?? []).map((m) => m.bonusBps / 100);
  return `If the price falls too far, some or all of what you locked can be sold to cover the loan, plus a ${Math.min(...fees)}% to ${Math.max(...fees)}% fee.`;
}

export function Invest() {
  const { workspace, wallet, identity } = useSession();
  const { balances, reload: reloadBalances } = useBalances();
  const config = useLoad(() => api<SipConfig>("/api/sip/config"), []);
  const cfg = config.data;
  const address = identity?.publicKey;
  const lendId = cfg?.lend?.contractId;

  const positions = useLoad<Positions | null>(async () => {
    if (!cfg?.enabled || !address || !cfg.underlying || !cfg.feeds) return null;
    const assets = cfg.assets ?? [];
    const [code, issuer] = cfg.underlying.asset.split(":") as [string, string];
    const [holdings, pool, account, feeds] = await Promise.all([
      readHoldings(address, [{ code, issuer, contractId: cfg.underlying.contractId }, ...assets]),
      lendId ? readLendPool(lendId) : null,
      lendId ? readLendAccount(lendId, address) : null,
      Promise.all(assets.map((a) => readFeeds(cfg.feeds!, a.contractId))),
    ]);
    const prices: Record<string, FeedPair> = Object.fromEntries(assets.map((a, i) => [a.contractId, feeds[i]!]));
    return { holdings, pool, account, summary: summarisePositions(assets.map((a) => a.contractId), holdings, prices, account) };
  }, [cfg?.enabled, address, lendId]);

  const [sheet, setSheet] = useState<Open | null>(null);
  // Withdraw opens on top of the trade, loan or plan it was needed for. That form stays open underneath with everything typed in it.
  const [withdraw, setWithdraw] = useState<{ amount?: bigint } | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    await Promise.all([config.reload(), positions.reload(), reloadBalances()]);
  };

  // Quietly every 20 seconds while someone is looking and nothing is being signed. What is on screen stays until the new
  // figures arrive, and the sheets keep what was typed.
  const quiet = useRef(false);
  quiet.current = busy;
  const [stale, setStale] = useState(false);
  const { reload: readPositions } = positions;
  const watching = !!cfg?.enabled && !!address;
  useEffect(() => {
    if (!watching) return;
    let stopped = false;
    let running = false;
    let timer: number | undefined;
    let last = Date.now();
    let failed = 0;
    const tick = async () => {
      window.clearTimeout(timer);
      if (stopped || running) return;
      if (document.visibilityState === "visible" && !quiet.current) {
        running = true;
        const ok = (await readPositions()) !== undefined;
        running = false;
        if (stopped) return;
        last = Date.now();
        failed = ok ? 0 : failed + 1;
        setStale(failed >= STALE_AFTER);
      }
      timer = window.setTimeout(() => void tick(), REFRESH_MS);
    };
    const wake = () => {
      if (document.visibilityState === "visible" && Date.now() - last > REFRESH_MS) void tick();
    };
    timer = window.setTimeout(() => void tick(), REFRESH_MS);
    document.addEventListener("visibilitychange", wake);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [watching, readPositions]);

  if (!workspace || !identity) return null;
  const pos = positions.data ?? undefined;
  const ready = !!wallet && !!pos && !!cfg?.assets?.length;
  const canLend = !!lendId;
  const close = () => !busy && setSheet(null);
  const shared =
    ready && cfg && wallet
      ? {
          wallet,
          cfg,
          positions: pos,
          onBusy: setBusy,
          // Not waited for: until it ended, a sheet opened next couldn't be closed.
          onDone: async () => {
            setSheet(null);
            void refresh();
          },
          onWithdraw: () => setWithdraw({}),
        }
      : null;

  return (
    <div>
      <PageHeader
        title="Invest"
        lede="Simulated prices. Amounts here are public."
        help="This uses your own public tUSDC. Your company can't touch it."
        primary={
          cfg?.enabled && wallet ? (
            <Button disabled={!ready} onClick={() => setSheet({ kind: "trade", side: "buy" })}>
              Buy
            </Button>
          ) : undefined
        }
        actions={
          cfg?.enabled && wallet ? (
            <Button variant="quiet" disabled={!ready} onClick={() => setSheet({ kind: "trade", side: "sell" })}>
              Sell
            </Button>
          ) : undefined
        }
      />

      {config.error && !cfg ? (
        <LoadError what="Invest" error={config.error} onRetry={() => void config.reload()} />
      ) : !cfg ? (
        <SkeletonRows rows={3} label="Loading Invest" />
      ) : !cfg.enabled ? (
        <Notice>Investing isn't available here yet.</Notice>
      ) : (
        <>
          {!wallet || (stale && pos) || (positions.error && !pos) ? (
            <div className="mb-4 flex flex-col gap-2 sm:mb-6">
              {!wallet ? <Notice>Unlock your wallet to buy, sell, lend or borrow.</Notice> : null}
              {stale && pos ? <Notice tone="warn">Can't update right now, so these figures may be a minute or more old. Still trying.</Notice> : null}
              {positions.error && !pos ? <LoadError what="your position" error={positions.error} onRetry={() => void positions.reload()} /> : null}
            </div>
          ) : null}

          <div className={pageGrid}>
            <div className={canLend ? colMain : "min-w-0 xl:col-span-12"}>
              <PositionsCard assets={cfg.assets ?? []} positions={pos} canLend={canLend} />
            </div>
            {canLend ? (
              <div className={colSide}>
                <LendingCard pool={pos?.pool ?? undefined} supplied={pos?.account?.supplied} disabled={!ready} onLend={(side) => setSheet({ kind: "lend", side })} />
              </div>
            ) : null}
          </div>

          <AssetsTable
            assets={cfg.assets ?? []}
            positions={pos}
            canTrade={ready}
            canLend={canLend}
            onTrade={(side, asset) => setSheet({ kind: "trade", side, asset })}
            onBorrow={(side, asset) => setSheet({ kind: "borrow", side, asset })}
          />

          <RecurringBuys cfg={cfg} balances={balances} onChanged={refresh} onWithdraw={(amount) => setWithdraw({ amount })} />
        </>
      )}

      <Sheet
        open={!!sheet}
        side
        onClose={close}
        title={sheet ? TITLES[sheet.kind] : ""}
        help={sheet ? helpFor(sheet.kind, pos) : undefined}
        description={busy ? "Working… keep this open until it finishes." : sheet ? ABOUT[sheet.kind] : undefined}
      >
        {!sheet || !shared ? null : sheet.kind === "trade" ? (
          <TradeForm {...shared} start={{ side: sheet.side, asset: sheet.asset }} />
        ) : sheet.kind === "lend" ? (
          <LendForm {...shared} start={sheet.side} />
        ) : (
          <BorrowForm {...shared} start={{ side: sheet.side, asset: sheet.asset }} />
        )}
      </Sheet>
      <Sheet open={!!withdraw} onClose={() => !busy && setWithdraw(null)} title="Withdraw to public tUSDC" description={busy ? "Working… keep this open until it finishes." : undefined}>
        <WithdrawForm
          balances={balances}
          start={withdraw?.amount}
          hint="Invest uses public tUSDC. Others can see the amount you move."
          onBusy={setBusy}
          // The new balance is read first, so the form underneath already counts it.
          onDone={async () => {
            await refresh();
            setWithdraw(null);
          }}
        />
      </Sheet>
    </div>
  );
}
