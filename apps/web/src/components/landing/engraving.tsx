import { useEffect, useId, useMemo, useRef } from "react";
import { clear, EngravedCanvas, motionOff, type Frame } from "./engraving-motion";

/*
 * Line engraving, the way security printers draw banknotes: one waved line, repeated out of phase.
 * All of it is decorative (aria-hidden) and keeps moving; engraving-motion.tsx owns the clock and the pause.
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

/** Rings of the rosette: radius, wave height, waves around, copies turned out of phase, and degrees turned a second. */
const RINGS = [
  { r: 452, a: 46, waves: 36, copies: 6, speed: 2.4 },
  { r: 330, a: 84, waves: 18, copies: 9, speed: -3.8 },
  { r: 178, a: 74, waves: 12, copies: 9, speed: 6 },
  { r: 66, a: 40, waves: 8, copies: 6, speed: -10 },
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
const RAD = Math.PI / 180;
const LIGHT_R = 352;

/**
 * The engraving behind a page's opening. Rings turn against each other, and inside a ring every other line turns
 * the opposite way, so the petals keep opening and closing. With `lit`, a pool of gold light circles the print and
 * goes to the pointer while there is one.
 */
export function EngravedGround({ className = "", lit = false }: { className?: string; lit?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const pointer = useRef<Pt | null>(null);
  useEffect(() => {
    const area = box.current?.parentElement;
    if (!lit || !area) return;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const r = area.getBoundingClientRect();
      pointer.current = [e.clientX - r.left, e.clientY - r.top];
    };
    const onLeave = () => {
      pointer.current = null;
    };
    area.addEventListener("pointermove", onMove, { passive: true });
    area.addEventListener("pointerleave", onLeave);
    return () => {
      area.removeEventListener("pointermove", onMove);
      area.removeEventListener("pointerleave", onLeave);
    };
  }, [lit]);

  const draw = useMemo(() => {
    const paths = typeof Path2D === "undefined" ? [] : RINGS.map((ring) => new Path2D(ring.d));
    let at: Pt | null = null;
    let before = 0;
    return ({ ctx, w, h, t, ink, light, glare }: Frame) => {
      const size = Math.min(1120, Math.max(608, window.innerWidth * 0.78));
      const cx = w * 0.74;
      const cy = h * 0.66;
      ctx.strokeStyle = ink;
      let glow: Pt | null = null;
      if (lit) {
        const orbit: Pt = [cx + Math.cos(t * 0.35 - 4) * size * 0.3, cy + Math.sin(t * 0.35 - 4) * size * 0.26];
        const goal = pointer.current ?? orbit;
        // Close most of the gap each frame, by time and not by frame, so it feels the same at any refresh rate.
        const k = 1 - Math.exp(-(t - before) * (pointer.current ? 14 : 3));
        at = at ? [at[0] + (goal[0] - at[0]) * k, at[1] + (goal[1] - at[1]) * k] : goal;
        before = t;
        glow = at;
        const pool = ctx.createRadialGradient(at[0], at[1], 0, at[0], at[1], LIGHT_R);
        pool.addColorStop(0, glare);
        pool.addColorStop(0.7, clear(glare));
        ctx.fillStyle = pool;
        ctx.fillRect(0, 0, w, h);
      }
      const scale = size / 1000;
      ctx.lineWidth = 0.8 / scale;
      RINGS.forEach((ring, i) => {
        const step = 360 / ring.waves / ring.copies;
        for (let k = 0; k < ring.copies; k++) {
          const turn = (k * step + t * ring.speed * (k % 2 ? -0.45 : 1)) * RAD;
          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate(turn);
          ctx.scale(scale, scale);
          if (glow) {
            // The light stays still while the line turns, so its place is worked out in the line's own frame.
            const dx = (glow[0] - cx) / scale;
            const dy = (glow[1] - cy) / scale;
            const lx = dx * Math.cos(turn) + dy * Math.sin(turn);
            const ly = dy * Math.cos(turn) - dx * Math.sin(turn);
            const gold = ctx.createRadialGradient(lx, ly, 0, lx, ly, LIGHT_R / scale);
            gold.addColorStop(0, light);
            gold.addColorStop(0.72, ink);
            ctx.strokeStyle = gold;
          }
          ctx.stroke(paths[i]!);
          ctx.restore();
        }
      });
    };
  }, [lit]);

  return (
    <div ref={box} className={`engraved-ground ${className}`} aria-hidden>
      <EngravedCanvas draw={draw} className="engraved-print" />
    </div>
  );
}

/* ---------- Payroll: one run, many people ---------- */

const PEOPLE = 8;
const LINES = 5;
const FAN = { w: 1152, h: 440, from: 300, to: 1000, trunkY: 330 };
const personY = (i: number) => 34 + i * ((FAN.h - 68) / (PEOPLE - 1));
/** A pay run leaves every RUN seconds, reaches the people after TRAVEL, and people are paid GAP apart. */
const RUN = 7;
const TRAVEL = 3.2;
const GAP = 0.22;
const SAMPLES = range(93).map((i) => {
  const x = (i / 92) * (FAN.to + 12) - 12;
  const u = Math.min(1, Math.max(0, (x - FAN.from) / (FAN.to - FAN.from)));
  const ease = u * u * (3 - 2 * u);
  return { x, ease, braid: (30 * (1 - ease) + 9 * ease) * Math.min(1, (FAN.to - x) / 90) };
});

/** One line of money leaves the treasury and parts into a sealed amount for each person, run after run. */
export function PayrollFan({ className = "" }: { className?: string }) {
  const people = useRef<SVGSVGElement>(null);
  const draw = useMemo(() => {
    const paid = new Array<number>(PEOPLE).fill(-1);
    return ({ ctx, w, h, t, ink, light }: Frame) => {
      // The same fit as the SVG on top: cover the box, keep the right edge.
      const scale = Math.max(w / FAN.w, h / FAN.h);
      ctx.translate(w - FAN.w * scale, (h - FAN.h * scale) / 2);
      ctx.scale(scale, scale);
      ctx.lineWidth = 0.8;
      for (let p = 0; p < PEOPLE; p++) {
        const since = t - p * GAP;
        const run = Math.floor(since / RUN);
        const head = ((since - run * RUN) / TRAVEL) * FAN.to;
        const strands = range(LINES).map((k) => {
          const line = new Path2D();
          let px = 0;
          let py = 0;
          SAMPLES.forEach(({ x, ease, braid }, i) => {
            // One thick braid that unwinds into a thin one per person, then closes on their mark.
            const phase = ((p * LINES + k) / (PEOPLE * LINES)) * Math.PI * 2 * (1 - ease) + (k / LINES) * Math.PI * 2 * ease;
            const y = FAN.trunkY + (personY(p) - FAN.trunkY) * ease + braid * Math.sin(x / 34 + phase - t * 1.3);
            if (i === 0) line.moveTo(x, y);
            else line.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2);
            px = x;
            py = y;
          });
          line.lineTo(px, py);
          return line;
        });
        ctx.strokeStyle = ink;
        ctx.lineWidth = 0.8;
        strands.forEach((s) => ctx.stroke(s));
        // The payment itself: a length of the same thread, lit as it passes.
        if (head < FAN.to + 150) {
          const packet = ctx.createLinearGradient(head - 150, 0, head, 0);
          packet.addColorStop(0, clear(light));
          packet.addColorStop(0.85, light);
          packet.addColorStop(1, clear(light));
          ctx.strokeStyle = packet;
          ctx.lineWidth = 1.3;
          strands.forEach((s) => ctx.stroke(s));
        }
        if (head >= FAN.to && paid[p] !== run) {
          const first = paid[p] === -1;
          paid[p] = run;
          if (!first && !motionOff()) {
            people.current?.children[p]?.querySelector(".engrave-seal-glow")?.animate([{ opacity: 0 }, { opacity: 1, offset: 0.15 }, { opacity: 0 }], { duration: 1400, easing: "ease-out" });
          }
        }
      }
    };
  }, []);
  return (
    <div className={`relative ${className}`} aria-hidden>
      <EngravedCanvas draw={draw} className="engraved-strands" />
      <svg ref={people} viewBox={`0 0 ${FAN.w} ${FAN.h}`} preserveAspectRatio="xMaxYMid slice" className="absolute inset-0 size-full" fill="none" focusable="false">
        {range(PEOPLE).map((p) => (
          <g key={p} transform={`translate(${FAN.to + 16} ${f(personY(p))})`}>
            <circle r="16" className="engrave-plate" />
            <circle cy="-4" r="4.5" className="engrave-line-strong" />
            <path d="M-8.5 9.5a8.5 7.5 0 0 1 17 0" className="engrave-line-strong" />
            <rect x="28" y="-11" width="64" height="22" rx="11" className="engrave-seal" />
            <rect x="28" y="-11" width="64" height="22" rx="11" className="engrave-seal-glow" />
            {range(4).map((k) => <circle key={k} cx={46.5 + k * 9} r="2.2" className="engrave-seal-dot" />)}
          </g>
        ))}
      </svg>
    </div>
  );
}

/* ---------- Expenses: receipts against a limit ---------- */

const RECEIPT_W = 104;
const BASE = 300;
const LIMIT_Y = 112;

/** A receipt outline with a torn top edge. It runs on below the panel's floor, so it can rise without showing its end. */
const receipt = (x: number, top: number) =>
  `M${x} ${BASE + 40}V${top}${range(8).map((i) => `l${RECEIPT_W / 16} ${i % 2 ? 7 : -7}l${RECEIPT_W / 16} ${i % 2 ? -7 : 7}`).join("")}V${BASE + 40}`;

/** What makes it read as a receipt: item lines with a price each, then a heavier total. */
const print = (x: number, top: number) =>
  `${[26, 40, 54].map((y, i) => `M${x + 14} ${top + y}h${[38, 28, 34][i]}M${x + RECEIPT_W - 32} ${top + y}h18`).join("")}M${x + 14} ${top + 74}h${RECEIPT_W - 28}`;

/** Waved lines, one wavelength longer than the receipt, so sliding them by a wavelength loops without a seam. */
const hatch = (x: number, top: number, wave: number) =>
  range(Math.ceil((BASE + 20 - top) / 6) + 3).map((row) =>
    smooth(range(27 + wave * 7).map((i): Pt => [x + i * 4, top - 8 + row * 6 + 3.2 * Math.sin((i / wave) * 1.0472 + row * 0.55)])),
  );

const RECEIPTS = [
  { x: 28, top: 206, wave: 2 },
  { x: 168, top: 150, wave: 3 },
].map((r) => ({ d: receipt(r.x, r.top), print: print(r.x, r.top), plate: [r.x + 8, r.top + 15] as const, lines: hatch(r.x, r.top, r.wave), slide: r.wave === 2 ? "engrave-slide" : "engrave-slide engrave-slide-long" }));
const OVER = { x: 308, top: 48 };

/** Two receipts feed out under the limit and are paid; the third keeps running over it and waits. */
export function ReceiptsAtLimit({ className = "" }: { className?: string }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  return (
    <svg viewBox="0 0 440 300" preserveAspectRatio="xMidYMax meet" className={className} fill="none" aria-hidden focusable="false">
      {RECEIPTS.map((r, i) => (
        <g key={i} className={`engrave-feed engrave-feed-${i}`}>
          <clipPath id={`${id}r${i}`}><path d={`${r.d}Z`} /></clipPath>
          <g className="engrave-line" clipPath={`url(#${id}r${i})`}><g className={r.slide}>{r.lines.map((d, k) => <path key={k} d={d} />)}</g></g>
          <rect x={r.plate[0]} y={r.plate[1]} width={RECEIPT_W - 16} height="70" rx="3" className="engrave-blank" />
          <path d={r.print} className="engrave-line-strong" />
          <path d={r.d} className="engrave-line-strong" />
        </g>
      ))}
      <g className="engrave-feed engrave-feed-over">
        <path d={print(OVER.x, OVER.top + 70)} className="engrave-line-strong" />
        <path d={receipt(OVER.x, OVER.top)} className="engrave-line-strong engrave-waiting" strokeDasharray="4 5" />
      </g>
      <path d={`M0 ${LIMIT_Y}H440`} className="engrave-limit" />
      <text x="0" y={LIMIT_Y - 12} className="engrave-label">Your limit</text>
    </svg>
  );
}

/* ---------- Auditor: a sealed figure ---------- */

/** A sealed amount as an engraved band that keeps turning: it takes the room of a figure and says nothing about it. */
const drawBand = ({ ctx, w, h, t, ink }: Frame) => {
  ctx.scale(w / 144, h / 32);
  ctx.strokeStyle = ink;
  ctx.lineWidth = 0.9;
  for (let k = 0; k < 7; k++) {
    ctx.beginPath();
    for (let x = 0; x <= 144; x += 2) {
      const y = 16 + 11 * Math.sin(x / 10.2 + (k / 7) * Math.PI * 2 - t * 1.1) * Math.cos(x / 45 - t * 0.35);
      if (x) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    ctx.stroke();
  }
};

export function SealedBand({ className = "" }: { className?: string }) {
  return <span className={`relative ${className}`}><EngravedCanvas draw={drawBand} className="engraved-band" /></span>;
}
