/**
 * One person's whole position, added up from chain reads: what they hold, lent, locked and borrowed,
 * then the same per asset. Nothing here is stored or estimated by the app. Only what applies to this
 * person is on screen: no loan columns without a loan, no Sell without something to sell.
 */
import { assetText, priceText, type AssetPosition, type LendLoan, type LendPool, type SwapSide } from "@ledgerline/core";
import { Button, Card, Figure, PanelTitle, RowEnd, Skeleton, SkeletonRows, cols, rowHover, tableCls, tableWrap, td, th, type MenuItem } from "../ui";
import type { BorrowSide } from "./borrow-form";
import { rate, type LendSide } from "./lend-form";
import { HealthPill, toCent, valueText } from "./parts";
import type { Positions, SipAssetView } from "./types";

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
    <Card as="section" className="flex grow flex-col" aria-labelledby="position-title">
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
          <div className={`grid gap-x-4 border-t border-rule sm:gap-x-6 ${parts.length === 4 ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3"}`}>
            {parts.map((p) => (
              <div key={p.label} className="pt-3">
                <dt className="text-xs text-ink-soft">{p.label}</dt>
                <dd className="m-0 mt-1 text-base font-medium tabular-nums">{p.units === undefined ? <Skeleton className="h-5 w-20" /> : `${p.minus && p.units > 0n ? "−" : ""}${valueText(p.units)}`}</dd>
              </div>
            ))}
          </div>
        </dl>
      ) : null}
    </Card>
  );
}

/**
 * The same position, asset by asset, with the price at which each loan's locked asset starts being sold.
 * What a narrower screen hides from the columns stands under the asset's name.
 */
export function AssetsTable({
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
  const more = (row: AssetPosition): MenuItem[] => {
    const loan = canLend && hasLoan(row.loan);
    return [
      { label: "Buy", disabled: !canTrade, phoneOnly: true, onSelect: () => onTrade("buy", row.asset) },
      ...(row.held > 0n ? [{ label: "Sell", disabled: !canTrade, onSelect: () => onTrade("sell", row.asset) }] : []),
      ...(loan || (canLend && row.held > 0n) ? [{ label: loan ? "Repay" : "Borrow", disabled: !canTrade, onSelect: () => onBorrow(loan ? "repay" : "borrow", row.asset) }] : []),
    ];
  };

  const anyMore = !!s?.assets.some((r) => more(r).length > 1);

  return (
    <section className="mt-10" aria-labelledby="by-asset-title">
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
        <div className={`${tableWrap} mt-1`}>
          <table className={tableCls} aria-labelledby="by-asset-title">
            <thead>
              <tr>
                <th scope="col" className={`${th} ${cols.name} text-left`}>Asset</th>
                <th scope="col" className={`${th} ${cols.extra} text-right`}>Price (tUSDC)</th>
                <th scope="col" className={`${th} ${cols.amount}`}>You hold</th>
                {loans ? (
                  <>
                    <th scope="col" className={`${th} hidden w-36 text-right xl:table-cell`}>Borrowed (tUSDC)</th>
                    <th scope="col" className={`${th} hidden w-44 text-left lg:table-cell`}>Loan</th>
                  </>
                ) : null}
                <th scope="col" className={`${th} ${cols.end}`}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {s.assets.map((row) => {
                const name = assets.find((x) => x.contractId === row.asset)?.name ?? "Test asset";
                const l = hasLoan(row.loan) ? row.loan : null;
                const items = more(row);
                return (
                  <tr key={row.asset} className={rowHover}>
                    <td className={`${td} ${cols.name}`}>
                      <span className="line-clamp-2 font-medium text-ink">{name}</span>
                      <span className="mt-0.5 block text-xs text-ink-soft tabular-nums xl:hidden">{row.price !== null ? `${priceText(row.price)} tUSDC` : noPrice}</span>
                      {l && l.debt > 0n ? <span className="mt-0.5 block text-xs text-ink-soft tabular-nums xl:hidden">{valueText(l.debt)} tUSDC borrowed</span> : null}
                      {l && l.debt > 0n && l.price > 0n ? <span className="mt-1 block tabular-nums lg:hidden"><LoanState loan={l} /></span> : null}
                    </td>
                    <td className={`${td} ${cols.extra} text-right tabular-nums`}>{row.price !== null ? priceText(row.price) : noPrice}</td>
                    <td className={`${td} ${cols.amount} tabular-nums`}>
                      {row.held > 0n ? assetText(row.held) : dash}
                      {l && l.collateral > 0n ? <span className="mt-0.5 block text-xs text-ink-soft">{assetText(l.collateral)} locked</span> : null}
                    </td>
                    {loans ? (
                      <>
                        <td className={`${td} hidden w-36 text-right tabular-nums xl:table-cell`}>{l && l.debt > 0n ? valueText(l.debt) : dash}</td>
                        <td className={`${td} hidden w-44 tabular-nums lg:table-cell`}>{l ? <LoanState loan={l} /> : dash}</td>
                      </>
                    ) : null}
                    <td className={`${td} ${cols.end}`}>
                      <div className="flex items-center justify-end gap-2">
                        <RowEnd
                          name={name}
                          action={
                            <Button size="sm" variant="quiet" disabled={!canTrade} aria-label={`Buy ${name}`} onClick={() => onTrade("buy", row.asset)}>
                              Buy
                            </Button>
                          }
                          menu={items}
                        />
                        {/* Keeps Buy in one line down the table where a row has nothing more. */}
                        {anyMore && items.length === 1 ? <span aria-hidden className="size-8 shrink-0 max-sm:hidden" /> : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="mt-3"><SkeletonRows rows={3} label="Loading test assets" /></div>
      )}
    </section>
  );
}

/** The pool from a lender's side: what it pays and what is theirs. */
export function LendingCard({ pool, supplied, disabled, onLend }: { pool: LendPool | undefined; supplied: bigint | undefined; disabled: boolean; onLend: (side: LendSide) => void }) {
  return (
    <Card as="section" className="flex flex-col" aria-labelledby="lending-title">
      <PanelTitle
        id="lending-title"
        title="Lend tUSDC"
        help="Your tUSDC is lent to people who lock test assets. The rate changes. If a loan can't be covered, lenders share the loss."
      />
      <div className="mt-3 text-[1.75rem] leading-9 font-medium tracking-[-0.02em]">{pool ? <span className="figure">{rate(pool.supplyRateBps)}</span> : <Skeleton className="h-9 w-24" />}</div>
      <p className="mt-0.5 text-sm text-ink-soft">a year, right now</p>
      <div className="mt-auto flex flex-wrap gap-2 pt-5 max-sm:[&>*]:min-h-11 max-sm:[&>*]:flex-1">
        <Button size="sm" variant="quiet" disabled={disabled} onClick={() => onLend("lend")}>
          Lend
        </Button>
        {supplied ? (
          <Button size="sm" variant="quiet" disabled={disabled} onClick={() => onLend("withdraw")}>
            Take back
          </Button>
        ) : null}
      </div>
    </Card>
  );
}
