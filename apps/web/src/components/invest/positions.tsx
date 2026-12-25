/**
 * One person's whole position, added up from chain reads: what they hold, lent, locked and borrowed,
 * then the same per asset. Nothing here is stored or estimated by the app. Only what applies to this
 * person is on screen: no loan columns without a loan, no Sell without something to sell.
 */
import { assetText, priceText, type AssetPosition, type LendLoan, type LendPool, type SwapSide } from "@ledgerline/core";
import { Button, Figure, PanelTitle, Skeleton, tableCls, tableWrap, td, th } from "../ui";
import type { BorrowSide } from "./borrow-form";
import { rate, type LendSide } from "./lend-form";
import { HealthPill, toCent, valueText } from "./parts";
import type { Positions, SipAssetView } from "./types";

const cardCls = "surface rounded-[14px] p-5 min-[1600px]:p-6";
const dash = <span className="text-ink-faint">–</span>;
const noPrice = <span className="text-xs text-warn">No price right now</span>;
const hasLoan = (l: LendLoan | null): l is LendLoan => !!l && (l.collateral > 0n || l.debt > 0n);

/** A loan in a word, and the price its locked asset starts being sold at. */
function LoanState({ loan }: { loan: LendLoan }) {
  if (loan.debt <= 0n || loan.price <= 0n) return dash;
  return (
    <>
      <HealthPill bps={loan.healthBps} />
      <span className="mt-0.5 block text-xs whitespace-nowrap text-ink-faint">Sold off below {priceText(loan.liqPrice)}</span>
    </>
  );
}

/** The whole position in a few figures, and the loan to watch. */
export function PositionsCard({ assets, positions, canLend }: { assets: SipAssetView[]; positions: Positions | undefined; canLend: boolean }) {
  const s = positions?.summary;
  const weakest = s?.weakest ? assets.find((a) => a.contractId === s.weakest!.asset) : undefined;
  const parts: { label: string; units: bigint | undefined; minus?: boolean }[] = [
    { label: "You hold", units: s?.held },
    ...(canLend ? [{ label: "Lent", units: s?.supplied }, ...(s && s.collateral > 0n ? [{ label: "Locked for loans", units: s.collateral }] : []), { label: "Borrowed", units: s?.borrowed, minus: true }] : []),
  ];
  const note = !s ? null : s.incomplete ? <span className="text-warn">Something here has no price right now, so the total leaves it out.</span> : s.net === 0n && s.borrowed === 0n ? `Nothing here yet. Buy a test asset${canLend ? " or lend tUSDC" : ""} to start.` : null;
  return (
    <section className={`${cardCls} flex h-full flex-col`} aria-labelledby="position-title">
      <PanelTitle id="position-title" title="Your position" help="What you hold and lent, minus what you borrowed. Your wallet isn't counted." />
      <div className="mt-3 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="text-[2rem] leading-10 font-medium tracking-[-0.03em] sm:text-[2.5rem] sm:leading-[48px]">{s ? <Figure units={toCent(s.net)} suffix="tUSDC" /> : <Skeleton className="h-10 w-48" />}</div>
        {s && s.weakest ? (
          <p className="flex flex-wrap items-center gap-2 text-sm text-ink-soft">
            {s.assets.filter((r) => (r.loan?.debt ?? 0n) > 0n).length > 1 ? <>Riskiest loan: {weakest?.name}</> : "Your loan"}
            <HealthPill bps={s.lowestHealthBps} />
          </p>
        ) : null}
      </div>
      {note ? <p className="mt-1.5 text-sm text-ink-soft">{note}</p> : null}

      {parts.length > 1 ? (
        <dl className="mt-auto pt-5">
          <div className={`grid grid-cols-2 gap-x-6 border-t border-rule ${parts.length === 4 ? "sm:grid-cols-4" : "sm:grid-cols-3"}`}>
            {parts.map((p) => (
              <div key={p.label} className="pt-3">
                <dt className="text-xs text-ink-soft">{p.label}</dt>
                <dd className="m-0 mt-1 text-base font-medium tabular-nums">{p.units === undefined ? <Skeleton className="h-5 w-20" /> : `${p.minus && p.units > 0n ? "−" : ""}${valueText(p.units)}`}</dd>
              </div>
            ))}
          </div>
        </dl>
      ) : null}
    </section>
  );
}

/** The same position, asset by asset, with the price at which each loan's locked asset starts being sold. */
export function AssetsCard({
  assets,
  positions,
  canTrade,
  canLend,
  onTrade,
  onBorrow,
}: {
  assets: SipAssetView[];
  positions: Positions | undefined;
  canTrade: boolean;
  canLend: boolean;
  onTrade: (side: SwapSide, asset: string) => void;
  onBorrow: (side: BorrowSide, asset: string) => void;
}) {
  const s = positions?.summary;
  const loans = canLend && !!s?.assets.some((r) => hasLoan(r.loan));
  // Only what this person can do with this asset now.
  const actions = (row: AssetPosition, name: string) => {
    const loan = canLend && hasLoan(row.loan);
    return (
      <span className="flex items-center gap-1.5 xl:justify-end">
        <Button size="sm" variant="quiet" disabled={!canTrade} onClick={() => onTrade("buy", row.asset)}>
          Buy<span className="sr-only"> {name}</span>
        </Button>
        {row.held > 0n ? (
          <Button size="sm" variant="quiet" disabled={!canTrade} onClick={() => onTrade("sell", row.asset)}>
            Sell<span className="sr-only"> {name}</span>
          </Button>
        ) : null}
        {loan || (canLend && row.held > 0n) ? (
          <Button size="sm" variant="quiet" disabled={!canTrade} onClick={() => onBorrow(loan ? "repay" : "borrow", row.asset)}>
            {loan ? "Repay" : "Borrow"}
            <span className="sr-only"> {loan ? "the loan on" : "against"} {name}</span>
          </Button>
        ) : null}
      </span>
    );
  };

  return (
    <section className={cardCls} aria-labelledby="by-asset-title">
      <PanelTitle
        id="by-asset-title"
        title="Test assets"
        help={
          loans
            ? "Prices are made up for testing. Watch and At risk mean the price is nearing the point where the locked asset is sold."
            : "Prices are made up for testing and change every few minutes. These aren't real gold, silver or shares."
        }
      />
      {s ? (
        <>
          {/* Wide screens: a table. */}
          <div className={`${tableWrap} mt-2 hidden xl:block`}>
            <table className={tableCls}>
              <thead>
                <tr>
                  <th className={th}>Asset</th>
                  <th className={`${th} w-28 text-right`}>Price (tUSDC)</th>
                  <th className={`${th} w-24 text-right`}>You hold</th>
                  {loans ? (
                    <>
                      <th className={`${th} w-24 text-right`}>Locked</th>
                      <th className={`${th} w-34 text-right`}>Borrowed (tUSDC)</th>
                      <th className={`${th} w-38`}>Loan</th>
                    </>
                  ) : null}
                  <th className={`${th} w-52`}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {s.assets.map((row) => {
                  const a = assets.find((x) => x.contractId === row.asset);
                  const l = hasLoan(row.loan) ? row.loan : null;
                  return (
                    <tr key={row.asset} className="last:[&>td]:border-b-0">
                      <td className={`${td} font-medium text-ink`}>{a?.name}</td>
                      <td className={`${td} text-right tabular-nums`}>{row.price !== null ? priceText(row.price) : noPrice}</td>
                      <td className={`${td} text-right tabular-nums`}>{row.held > 0n ? assetText(row.held) : dash}</td>
                      {loans ? (
                        <>
                          <td className={`${td} text-right tabular-nums`}>{l && l.collateral > 0n ? assetText(l.collateral) : dash}</td>
                          <td className={`${td} text-right tabular-nums`}>{l && l.debt > 0n ? valueText(l.debt) : dash}</td>
                          <td className={`${td} tabular-nums`}>{l ? <LoanState loan={l} /> : dash}</td>
                        </>
                      ) : null}
                      <td className={td}>{actions(row, a?.name ?? "")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Narrow screens: one block an asset, with only the lines that apply. */}
          <ul className="m-0 mt-1 list-none p-0 xl:hidden">
            {s.assets.map((row) => {
              const a = assets.find((x) => x.contractId === row.asset);
              const l = hasLoan(row.loan) ? row.loan : null;
              const line = (label: string, value: React.ReactNode) => (
                <div className="flex items-baseline justify-between gap-4 py-1">
                  <dt className="text-ink-soft">{label}</dt>
                  <dd className="m-0 text-right tabular-nums">{value}</dd>
                </div>
              );
              return (
                <li key={row.asset} className="border-b border-rule py-4 text-sm last:border-b-0 last:pb-0">
                  <div className="flex items-baseline justify-between gap-4">
                    <span className="font-medium text-ink">{a?.name}</span>
                    <span className="whitespace-nowrap tabular-nums">{row.price !== null ? `${priceText(row.price)} tUSDC` : noPrice}</span>
                  </div>
                  {row.held > 0n || l ? (
                    <dl className="m-0 mt-1.5">
                      {row.held > 0n ? line("You hold", assetText(row.held)) : null}
                      {l && l.collateral > 0n ? line("Locked", assetText(l.collateral)) : null}
                      {l && l.debt > 0n ? line("Borrowed", `${valueText(l.debt)} tUSDC`) : null}
                      {l && l.debt > 0n ? line("Loan", <LoanState loan={l} />) : null}
                    </dl>
                  ) : null}
                  <div className="mt-2.5">{actions(row, a?.name ?? "")}</div>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <Skeleton className="mt-4 h-40 w-full" />
      )}
    </section>
  );
}

/** The pool from a lender's side: what it pays and what is theirs. */
export function LendingCard({ pool, supplied, disabled, onLend }: { pool: LendPool | undefined; supplied: bigint | undefined; disabled: boolean; onLend: (side: LendSide) => void }) {
  return (
    <section className={`${cardCls} flex flex-col`} aria-labelledby="lending-title">
      <PanelTitle
        id="lending-title"
        title="Lend tUSDC"
        help="Your tUSDC is lent to people who lock test assets. The rate changes. If a loan can't be covered, lenders share the loss."
      />
      <div className="mt-3 text-[1.75rem] leading-9 font-medium tracking-[-0.02em]">{pool ? <span className="figure">{rate(pool.supplyRateBps)}</span> : <Skeleton className="h-9 w-24" />}</div>
      <p className="mt-0.5 text-sm text-ink-soft">a year, right now</p>
      <div className="mt-auto flex flex-wrap gap-2 pt-5">
        <Button size="sm" variant="quiet" disabled={disabled} onClick={() => onLend("lend")}>
          Lend
        </Button>
        {supplied ? (
          <Button size="sm" variant="quiet" disabled={disabled} onClick={() => onLend("withdraw")}>
            Take back
          </Button>
        ) : null}
      </div>
    </section>
  );
}
