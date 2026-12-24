import { useId, type ReactNode } from "react";

/*
 * Line engraving, the way security printers draw banknotes: one waved line, repeated out of phase.
 * Everything here is computed once at module load, is decorative (aria-hidden) and never animates.
 * Colours come from the --engrave-* tokens in index.css, so both themes are covered.
 */

type Pt = readonly [number, number];
const f = (n: number) => Math.round(n * 10) / 10;

/** A smooth path through the points' midpoints. */
function smooth(pts: Pt[], closed = false): string {
  const mid = (a: Pt, b: Pt): Pt => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  if (closed) {
    const start = mid(pts[pts.length - 1]!, pts[0]!);
    return `M${f(start[0])} ${f(start[1])}${pts
      .map((p, i) => {
        const m = mid(p, pts[(i + 1) % pts.length]!);
        return `Q${f(p[0])} ${f(p[1])} ${f(m[0])} ${f(m[1])}`;
      })
      .join("")}Z`;
  }
  const last = pts[pts.length - 1]!;
  let d = `M${f(pts[0]![0])} ${f(pts[0]![1])}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const m = mid(pts[i]!, pts[i + 1]!);
    d += `Q${f(pts[i]![0])} ${f(pts[i]![1])} ${f(m[0])} ${f(m[1])}`;
  }
  return `${d}L${f(last[0])} ${f(last[1])}`;
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

/* ---------- Rosette ---------- */

/** Rings of the rosette: radius, wave height, waves around, and how many copies are turned out of phase. */
const RINGS = [
  { r: 452, a: 46, waves: 36, copies: 6 },
  { r: 330, a: 84, waves: 18, copies: 9 },
  { r: 178, a: 74, waves: 12, copies: 9 },
  { r: 66, a: 40, waves: 8, copies: 6 },
].map((ring) => ({
  ...ring,
  d: smooth(
    range(ring.waves * 8).map((i): Pt => {
      const t = (i / (ring.waves * 8)) * Math.PI * 2;
      const r = ring.r + ring.a * Math.sin(ring.waves * t);
      return [r * Math.cos(t), r * Math.sin(t)];
    }),
    true,
  ),
}));

export function Rosette({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="-500 -500 1000 1000" className={className} fill="none" stroke="currentColor" aria-hidden focusable="false">
      {RINGS.map((ring) =>
        range(ring.copies).map((k) => (
          <path key={`${ring.r}-${k}`} d={ring.d} transform={`rotate(${f(((k / ring.copies) * 3600) / ring.waves) / 10})`} vectorEffect="non-scaling-stroke" />
        )),
      )}
    </svg>
  );
}

/* ---------- Payroll: one run, many people ---------- */

const PEOPLE = 8;
const FAN = { w: 1152, h: 440, from: 300, to: 1000, trunkY: 330 };
const personY = (i: number) => 34 + i * ((FAN.h - 68) / (PEOPLE - 1));

const STRANDS = range(PEOPLE).flatMap((p) =>
  range(5).map((k) =>
    smooth(
      range(93).map((i): Pt => {
        const x = (i / 92) * (FAN.to + 12) - 12;
        const t = Math.min(1, Math.max(0, (x - FAN.from) / (FAN.to - FAN.from)));
        const ease = t * t * (3 - 2 * t);
        // One thick braid that unwinds into a thin one per person, then closes on their mark.
        const braid = 30 * (1 - ease) + 9 * ease;
        const close = Math.min(1, (FAN.to - x) / 90);
        const phase = ((p * 5 + k) / (PEOPLE * 5)) * Math.PI * 2 * (1 - ease) + (k / 5) * Math.PI * 2 * ease;
        return [x, FAN.trunkY + (personY(p) - FAN.trunkY) * ease + braid * close * Math.sin(x / 34 + phase)];
      }),
    ),
  ),
);

/** One line of money leaves the treasury and parts into a sealed amount for each person. */
export function PayrollFan({ className = "" }: { className?: string }) {
  return (
    <svg viewBox={`0 0 ${FAN.w} ${FAN.h}`} preserveAspectRatio="xMaxYMid slice" className={className} fill="none" aria-hidden focusable="false">
      <g className="engrave-line">
        {STRANDS.map((d, i) => <path key={i} d={d} />)}
      </g>
      {range(PEOPLE).map((p) => (
        <g key={p} transform={`translate(${FAN.to + 16} ${f(personY(p))})`}>
          <circle r="16" className="engrave-plate" />
          <circle cy="-4" r="4.5" className="engrave-line-strong" />
          <path d="M-8.5 9.5a8.5 7.5 0 0 1 17 0" className="engrave-line-strong" />
          <rect x="28" y="-11" width="64" height="22" rx="11" className="engrave-seal" />
          {range(4).map((k) => <circle key={k} cx={46.5 + k * 9} r="2.2" className="engrave-seal-dot" />)}
        </g>
      ))}
    </svg>
  );
}

/* ---------- Expenses: receipts against a limit ---------- */

const RECEIPT_W = 104;
const BASE = 300;
const LIMIT_Y = 112;

/** A receipt outline with a torn top edge, standing on the panel's floor. */
const receipt = (x: number, top: number) =>
  `M${x} ${BASE + 4}V${top}${range(8).map((i) => `l${RECEIPT_W / 16} ${i % 2 ? 7 : -7}l${RECEIPT_W / 16} ${i % 2 ? -7 : 7}`).join("")}V${BASE + 4}`;

/** What makes it read as a receipt: item lines with a price each, then a heavier total. */
const print = (x: number, top: number) =>
  `${[26, 40, 54].map((y, i) => `M${x + 14} ${top + y}h${[38, 28, 34][i]}M${x + RECEIPT_W - 32} ${top + y}h18`).join("")}M${x + 14} ${top + 74}h${RECEIPT_W - 28}`;

const hatch = (x: number, top: number, wave: number) =>
  range(Math.ceil((BASE - top) / 6) + 3).map((row) =>
    smooth(range(27).map((i): Pt => [x + i * 4, top - 8 + row * 6 + 3.2 * Math.sin(i / wave + row * 0.55)])),
  );

const RECEIPTS = [
  { x: 28, top: 206, wave: 2.1 },
  { x: 168, top: 150, wave: 3.1 },
].map((r) => ({ d: receipt(r.x, r.top), print: print(r.x, r.top), plate: [r.x + 8, r.top + 15] as const, lines: hatch(r.x, r.top, r.wave) }));
const OVER = { x: 308, top: 48 };

/** Two receipts fit under the limit and are paid; the third stands above it and waits. */
export function ReceiptsAtLimit({ className = "" }: { className?: string }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  return (
    <svg viewBox="0 0 440 300" preserveAspectRatio="xMidYMax meet" className={className} fill="none" aria-hidden focusable="false">
      {RECEIPTS.map((r, i) => (
        <g key={i}>
          <clipPath id={`${id}r${i}`}><path d={`${r.d}Z`} /></clipPath>
          <g className="engrave-line" clipPath={`url(#${id}r${i})`}>{r.lines.map((d, k) => <path key={k} d={d} />)}</g>
          <rect x={r.plate[0]} y={r.plate[1]} width={RECEIPT_W - 16} height="70" rx="3" className="engrave-blank" />
          <path d={r.print} className="engrave-line-strong" />
          <path d={r.d} className="engrave-line-strong" />
        </g>
      ))}
      <path d={print(OVER.x, OVER.top + 70)} className="engrave-line-strong" />
      <path d={receipt(OVER.x, OVER.top)} className="engrave-line-strong" strokeDasharray="4 5" />
      <path d={`M0 ${LIMIT_Y}H440`} className="engrave-limit" />
      <text x="0" y={LIMIT_Y - 12} className="engrave-label">Your limit</text>
    </svg>
  );
}

/* ---------- Auditor: a sealed figure ---------- */

const BAND = range(7).map((k) => smooth(range(49).map((i): Pt => [i * 3, 16 + 11 * Math.sin(i / 3.4 + (k / 7) * Math.PI * 2) * Math.cos(i / 15)])));

/** A sealed amount as an engraved band: it takes the room of a figure and says nothing about it. */
export function SealedBand({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 144 32" className={className} fill="none" aria-hidden focusable="false">
      <g className="engrave-band">{BAND.map((d, k) => <path key={k} d={d} />)}</g>
    </svg>
  );
}

/** The engraving behind a page's opening: a faint print, and the same print in gold where the light falls. */
export function EngravedGround({ className = "", lit = false }: { className?: string; lit?: boolean }): ReactNode {
  return (
    <div className={`engraved-ground ${className}`} aria-hidden>
      <Rosette className="engraved-rosette" />
      {lit ? (
        <div className="engraved-light">
          <div className="engraved-light-pool">
            <div className="engraved-light-print"><Rosette className="engraved-rosette" /></div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
