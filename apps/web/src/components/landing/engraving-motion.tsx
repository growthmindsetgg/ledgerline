import { useEffect, useRef, useSyncExternalStore } from "react";
import { prefersReducedMotion } from "../ui";

/*
 * One clock for every moving engraving. A scene draws itself for a time `t` in seconds; the clock runs only while
 * a scene is on screen, the tab is visible and motion is allowed. Paused or under reduced motion a scene is
 * drawn once and stays put, so there is always a picture.
 */

export type Frame = {
  ctx: CanvasRenderingContext2D;
  /** Size in CSS pixels; the pixel ratio is already applied to `ctx`. */
  w: number;
  h: number;
  /** Seconds of motion so far. Stops while paused, so nothing jumps on resume. */
  t: number;
  /** The canvas's CSS `color`, and the gold of the light. Both follow the theme. */
  ink: string;
  light: string;
  glare: string;
};
type Draw = (frame: Frame) => void;
type Scene = { paint: () => void; visible: boolean };

const scenes = new Set<Scene>();
/** Starts part-way in, so the first frame, and the still one, already shows the pattern in use. */
let clock = 4;
let last = 0;
let raf = 0;
let paused = false;
const watchers = new Set<() => void>();

/** The same colour, fully clear. Canvas fades to `transparent` through grey, because it means clear black. */
export const clear = (colour: string) => (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(colour) ? `${colour.slice(0, 7)}00` : "transparent");

export const motionOff = () => paused || prefersReducedMotion();

function tick(now: number) {
  raf = 0;
  if (motionOff() || ![...scenes].some((s) => s.visible)) {
    last = 0;
    return;
  }
  // Fast displays would redraw up to 240 times a second for no visible gain.
  if (!last || now - last >= 12) {
    clock += last ? Math.min(now - last, 50) / 1000 : 0;
    last = now;
    for (const s of scenes) if (s.visible) s.paint();
  }
  raf = requestAnimationFrame(tick);
}
const wake = () => {
  if (!raf) raf = requestAnimationFrame(tick);
};

function setPaused(next: boolean) {
  paused = next;
  document.documentElement.toggleAttribute("data-motion-paused", next);
  watchers.forEach((w) => w());
  wake();
}
const watch = (w: () => void) => {
  watchers.add(w);
  return () => void watchers.delete(w);
};

/** A canvas that fills its box and redraws with the shared clock. `draw` must not change between renders. */
export function EngravedCanvas({ draw, className = "" }: { draw: Draw; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    let w = 0;
    let h = 0;
    let ink = "";
    let light = "";
    let glare = "";
    const scene: Scene = {
      visible: false,
      paint: () => {
        if (!w || !h) return;
        const dpr = canvas.width / w;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        draw({ ctx, w, h, t: clock, ink, light, glare });
      },
    };
    const readColours = () => {
      const css = getComputedStyle(canvas);
      ink = css.color;
      light = css.getPropertyValue("--engrave-light").trim() || ink;
      glare = css.getPropertyValue("--engrave-glare").trim() || "transparent";
      scene.paint();
    };
    const resize = new ResizeObserver(() => {
      w = canvas.clientWidth;
      h = canvas.clientHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      readColours();
    });
    const onScreen = new IntersectionObserver(([entry]) => {
      scene.visible = !!entry?.isIntersecting;
      wake();
    });
    const theme = new MutationObserver(readColours);
    const queries = ["(prefers-color-scheme: dark)", "(forced-colors: active)", "(prefers-reduced-motion: reduce)"].map((q) => window.matchMedia(q));
    const onQuery = () => {
      readColours();
      wake();
    };
    scenes.add(scene);
    resize.observe(canvas);
    onScreen.observe(canvas);
    theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    queries.forEach((q) => q.addEventListener("change", onQuery));
    return () => {
      scenes.delete(scene);
      resize.disconnect();
      onScreen.disconnect();
      theme.disconnect();
      queries.forEach((q) => q.removeEventListener("change", onQuery));
    };
  }, [draw]);
  return <canvas ref={ref} className={`engraved-canvas ${className}`} aria-hidden />;
}

/** Motion that never ends needs a way to stop it (WCAG 2.2.2). Hidden under reduced motion, where nothing moves. */
export function MotionToggle({ className = "" }: { className?: string }) {
  const stopped = useSyncExternalStore(watch, () => paused, () => false);
  const label = stopped ? "Play background motion" : "Pause background motion";
  return (
    <button type="button" onClick={() => setPaused(!stopped)} aria-label={label} title={label} className={`motion-toggle grid size-11 place-items-center rounded-full bg-paper/85 text-ink-soft hover:text-ink ${className}`}>
      <svg viewBox="0 0 16 16" className="size-4" fill="currentColor" aria-hidden focusable="false">
        {stopped ? <path d="M4.5 2.8v10.4L13 8z" /> : <path d="M4 3h2.6v10H4zM9.4 3H12v10H9.4z" />}
      </svg>
    </button>
  );
}
