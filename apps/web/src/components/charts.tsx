/**
 * Hand-built SVG charts, themed through the colour tokens (no chart library): a six-month
 * stacked bar chart with its legend on the left, and a single stacked bar for
 * a category breakdown. Both draw a designed empty state when every value is
 * zero: faint gridlines, one line of guidance and one action.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { formatAmount } from "@ledgerline/core";
import { sentence } from "./ui";

const UNIT = 10_000_000; // token base units per tUSDC

/** "2026-07" -> "Jul" (or "Jul 2026" with `year`), in English like the rest of the app. */
export function monthShort(ym: string, year = false) {
  const d = new Date(`${ym}-01T00:00:00`);
  return Number.isNaN(d.getTime()) ? ym : d.toLocaleString("en-GB", year ? { month: "short", year: "numeric" } : { month: "short" });
}

/** Compact axis label: 950, 1.2K, 40K, 1.5M, and 2.5 or 0.25 where the steps are that small. */
export function compact(n: number) {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${+(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}K`;
  // Seven decimals is the smallest amount there is; it also drops the noise of 3 * 0.1.
  return `${+n.toFixed(7)}`;
}

/** A round step so 4 ticks cover the maximum. */
export function niceStep(max: number) {
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const f = raw / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** A path for a bar with only its top corners rounded. */
function topRounded(x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, h, w / 2);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
}

export interface Series {
  key: string;
  label: string;
  /** A Tailwind fill/bg colour suffix, e.g. "seal" or "series-2". */
  color: string;
}

const FILL: Record<string, string> = { seal: "fill-seal", "series-2": "fill-series-2" };
const BG: Record<string, string> = { seal: "bg-seal", "series-2": "bg-series-2" };

/**
 * Six months of payroll and expenses as vertical stacked bars, legend with
 * totals on the left (the Mercury payroll pattern). Values are base units.
 */
export function StackedBars({
  months,
  series,
  values,
  empty,
}: {
  months: string[];
  series: Series[];
  /** values[seriesIndex][monthIndex], in base units. */
  values: bigint[][];
  empty: ReactNode;
}) {
  const [box, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const totals = series.map((_, s) => values[s]!.reduce((a, b) => a + b, 0n));
  const grand = totals.reduce((a, b) => a + b, 0n);
  const isEmpty = grand === 0n;
  const colTotals = months.map((_, m) => series.reduce((a, _s, s) => a + Number(values[s]![m]!) / UNIT, 0));
  const max = Math.max(...colTotals, 0);
  const step = isEmpty ? 1 : niceStep(max);
  const top = step * 4;

  const H = 208;
  const padTop = 8;
  const padBottom = 26;
  const axisW = isEmpty ? 0 : 44;
  const plotW = Math.max(0, width - axisW);
  const plotH = H - padTop - padBottom;
  const colW = months.length ? plotW / months.length : 0;
  const barW = Math.max(14, Math.min(36, colW * 0.42));
  const y = (v: number) => padTop + plotH - (v / top) * plotH;

  return (
    <div className="@container">
      <div className="flex flex-col gap-6 @lg:flex-row @lg:gap-8">
        {/* With nothing paid yet the legend would be a column of zeros, so the empty chart takes the full width. */}
        <div className={isEmpty ? "hidden" : "@lg:w-56 @lg:shrink-0"}>
          <ul className="m-0 list-none space-y-2.5 p-0">
            {series.map((s, i) => (
              <li key={s.key} className="flex items-center gap-2.5 text-sm">
                <span className={`size-2 shrink-0 rounded-[2px] ${BG[s.color]}`} aria-hidden />
                <span className="flex-1 text-ink-soft">{s.label}</span>
                <span className="font-medium text-ink tabular-nums">{formatAmount(totals[i]!)}</span>
              </li>
            ))}
            {/* With one series the total is the same number again. */}
            {series.length > 1 && (
              <li className="flex items-center gap-2.5 border-t border-rule pt-2.5 text-sm">
                <span className="size-2 shrink-0" aria-hidden />
                <span className="flex-1 text-ink-soft">Total</span>
                <span className="font-medium text-ink tabular-nums">{formatAmount(grand)}</span>
              </li>
            )}
          </ul>
        </div>
        <div ref={box} className="relative min-w-0 flex-1" onMouseLeave={() => setHover(null)}>
          {width > 0 && (
            <svg
              width={width}
              height={H}
              role="img"
              aria-label={
                isEmpty
                  ? "No payments in the last six months"
                  : `Paid out per month: ${months.map((m, i) => `${monthShort(m)} ${colTotals[i]!.toFixed(2)}`).join(", ")}`
              }
              className="block overflow-visible"
            >
              {[0, 1, 2, 3, 4].map((t) => (
                <g key={t}>
                  <line x1={0} x2={plotW} y1={y(t * step)} y2={y(t * step)} className="stroke-rule" strokeDasharray={t === 0 ? undefined : "2 4"} />
                  {!isEmpty ? (
                    <text x={plotW + 10} y={y(t * step)} dy="0.32em" className="fill-ink-faint text-[12px] tabular-nums">
                      {compact(t * step)}
                    </text>
                  ) : null}
                </g>
              ))}
              {months.map((m, i) => {
                const cx = i * colW + colW / 2;
                let acc = 0;
                const segs = series.map((s, si) => {
                  const v = Number(values[si]![i]!) / UNIT;
                  const seg = { s, v, y0: acc };
                  acc += v;
                  return seg;
                });
                const topIdx = segs.reduce((last, sg, si) => (sg.v > 0 ? si : last), -1);
                return (
                  <g
                    key={m}
                    onMouseEnter={() => setHover(i)}
                    onFocus={() => setHover(i)}
                    onBlur={() => setHover(null)}
                    tabIndex={isEmpty ? undefined : 0}
                    aria-label={isEmpty ? undefined : `${monthShort(m, true)}: ${segs.map((sg) => `${sg.s.label} ${sg.v.toFixed(2)}`).join(", ")}`}
                    className="chart-col outline-none"
                  >
                    <rect x={i * colW + 2} y={padTop} width={colW - 4} height={plotH} rx={8} className={`col-bg ${hover === i && !isEmpty ? "fill-veil" : "fill-transparent"}`} />
                    {segs.map((sg, si) => {
                      if (sg.v <= 0) return null;
                      const yTop = y(sg.y0 + sg.v);
                      const h = Math.max(1, y(sg.y0) - yTop);
                      const x = cx - barW / 2;
                      return si === topIdx ? (
                        <path key={sg.s.key} d={topRounded(x, yTop, barW, h, 4)} className={`bar-grow ${FILL[sg.s.color]}`} style={{ animationDelay: `${i * 30}ms` }} />
                      ) : (
                        // A 2px gap above each lower segment keeps the two series apart.
                        <rect key={sg.s.key} x={x} y={h > 3 ? yTop + 2 : yTop} width={barW} height={h > 3 ? h - 2 : h} className={`bar-grow ${FILL[sg.s.color]}`} style={{ animationDelay: `${i * 30}ms` }} />
                      );
                    })}
                    <text x={cx} y={H - 6} textAnchor="middle" className={`text-[12px] ${hover === i && !isEmpty ? "fill-ink" : "fill-ink-faint"}`}>
                      {monthShort(m)}
                    </text>
                  </g>
                );
              })}
            </svg>
          )}
          {isEmpty ? (
            <div className="absolute inset-x-0 top-0 flex h-[182px] flex-col items-center justify-center gap-3 px-6 text-center">
              {empty}
            </div>
          ) : null}
          {hover !== null && !isEmpty && width > 0 ? (
            <div
              role="presentation"
              className="chart-tip pointer-events-none absolute z-10 w-48 rounded-lg border border-edge bg-lift-2 px-3 py-2.5 text-xs"
              style={{
                left: Math.min(Math.max(0, hover * colW + colW / 2 - 96), Math.max(0, width - 192)),
                top: Math.max(0, y(colTotals[hover]!) - 96),
              }}
            >
              <div className="mb-1.5 font-medium text-ink">{monthShort(months[hover]!, true)}</div>
              {series.map((s, si) => (
                <div key={s.key} className="flex items-center gap-2 py-0.5">
                  <span className={`size-2 rounded-[2px] ${BG[s.color]}`} aria-hidden />
                  <span className="flex-1 text-ink-soft">{s.label}</span>
                  <span className="text-ink tabular-nums">{formatAmount(values[si]![hover]!)}</span>
                </div>
              ))}
              <div className="mt-1 flex items-center gap-2 border-t border-rule pt-1.5">
                <span className="flex-1 text-ink-soft">Total</span>
                <span className="font-medium text-ink tabular-nums">{formatAmount(series.reduce((a, _s, si) => a + values[si]![hover]!, 0n))}</span>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* Muted categorical hues for spend categories, none of them yellow or the seal violet. */
const CATEGORY_BG = ["bg-series-2", "bg-cat-2", "bg-cat-3", "bg-cat-4", "bg-cat-5"];

/** One 8px stacked bar of spend by category, with a legend of amounts and shares underneath. */
export function CategoryBar({ data, empty, compact = false }: { data: Record<string, string>; empty: ReactNode; /** One legend column, for a narrow side panel. */ compact?: boolean }) {
  const rows = Object.entries(data)
    .map(([k, v]) => ({ k, v: BigInt(v) }))
    .filter((r) => r.v > 0n)
    .sort((a, b) => (b.v > a.v ? 1 : b.v < a.v ? -1 : 0));
  const total = rows.reduce((a, r) => a + r.v, 0n);
  if (total === 0n) {
    return (
      <div>
        <div className="h-2 rounded-full bg-veil" aria-hidden />
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">{empty}</div>
      </div>
    );
  }
  const share = (v: bigint) => Number((v * 10_000n) / total) / 100;
  return (
    <div>
      <div className="flex h-2 gap-0.5 overflow-hidden rounded-full" role="img" aria-label={rows.map((r) => `${sentence(r.k)} ${share(r.v).toFixed(0)}%`).join(", ")}>
        {rows.map((r, i) => (
          <span key={r.k} className={`bar-grow-x h-full ${CATEGORY_BG[i % CATEGORY_BG.length]}`} style={{ width: `${share(r.v)}%`, animationDelay: `${i * 30}ms` }} />
        ))}
      </div>
      <ul className={`m-0 mt-5 grid list-none grid-cols-1 gap-x-10 gap-y-0 p-0 ${compact ? "" : "sm:grid-cols-2 xl:grid-cols-3"}`}>
        {rows.map((r, i) => (
          <li key={r.k} className="flex min-h-10 items-center gap-2.5 border-t border-rule text-sm">
            <span className={`size-2 shrink-0 rounded-[2px] ${CATEGORY_BG[i % CATEGORY_BG.length]}`} aria-hidden />
            <span className="min-w-0 flex-1 truncate text-ink">{sentence(r.k)}</span>
            <span className="text-right text-xs text-ink-faint tabular-nums">{share(r.v).toFixed(0)}%</span>
            <span className="min-w-20 text-right font-medium text-ink tabular-nums">{formatAmount(r.v)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Counts a figure up from zero over 300ms when it first appears (skipped under reduced motion). */
export function useCountUp(target: bigint | null, duration = 300): bigint | null {
  const [v, setV] = useState<bigint | null>(target);
  const ran = useRef(false);
  useEffect(() => {
    if (target === null) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (ran.current || reduce || target === 0n) {
      setV(target);
      return;
    }
    ran.current = true;
    let finished = false;
    let raf = 0;
    const start = performance.now();
    const t = Number(target);
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / duration);
      const eased = 1 - (1 - p) ** 3;
      setV(p >= 1 ? target : BigInt(Math.floor(t * eased)));
      if (p < 1) raf = requestAnimationFrame(tick);
      else finished = true;
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      // Interrupted (React's dev double-run or a quick change): let the next run animate.
      if (!finished) ran.current = false;
    };
  }, [target, duration]);
  return v;
}
