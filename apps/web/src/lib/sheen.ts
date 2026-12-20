/**
 * The pointer light on plates (.surface): one delegated pointermove listener for
 * the whole app, one rAF write of --sx/--sy on the plate under the pointer, no
 * React state. When the pointer leaves, the plate's light eases back to the
 * resting key light (top-left). Off for touch and for reduced motion.
 */
export function installSheen(): void {
  if (typeof window === "undefined") return;
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  let lit: HTMLElement | null = null;
  let frame = 0;
  let last: PointerEvent | null = null;

  const release = (el: HTMLElement) => {
    el.style.removeProperty("--sx");
    el.style.removeProperty("--sy");
    el.removeAttribute("data-lit");
  };
  const paint = () => {
    frame = 0;
    const e = last;
    if (!e) return;
    const t = e.target instanceof Element ? (e.target.closest(".surface") as HTMLElement | null) : null;
    if (lit && lit !== t) release(lit);
    lit = t;
    if (!t) return;
    const r = t.getBoundingClientRect();
    t.setAttribute("data-lit", "");
    t.style.setProperty("--sx", `${Math.round(e.clientX - r.left)}px`);
    t.style.setProperty("--sy", `${Math.round(e.clientY - r.top)}px`);
  };
  window.addEventListener(
    "pointermove",
    (e) => {
      if (reduce.matches || e.pointerType !== "mouse") return;
      last = e;
      if (!frame) frame = requestAnimationFrame(paint);
    },
    { passive: true },
  );
  document.addEventListener("pointerleave", () => {
    if (lit) release(lit);
    lit = null;
  });
}
