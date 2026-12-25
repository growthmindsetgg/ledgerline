/**
 * Theme switch: one button that flips light/dark. Shows the theme it will switch TO.
 * API (used by the app shell and the landing header):
 *   <ThemeToggle />           icon-only key, 36px
 *   <ThemeToggle labelled />  icon + "Light mode" / "Dark mode" text, for menus and wide sidebars
 */
import { useTheme } from "../lib/theme";

function Sun({ className = "size-4" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

function Moon({ className = "size-4" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a7 7 0 0 0 11 11Z" />
    </svg>
  );
}

/** Colours ease for 200ms on a switch (index.css, html.theme-switching), never under reduced motion. */
let switchTimer = 0;
function easeSwitch() {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const root = document.documentElement;
  root.classList.add("theme-switching");
  window.clearTimeout(switchTimer);
  switchTimer = window.setTimeout(() => root.classList.remove("theme-switching"), 220);
}

export function ThemeToggle({ labelled = false, className = "" }: { labelled?: boolean; className?: string }) {
  const { theme, setChoice } = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  const label = next === "light" ? "Light mode" : "Dark mode";
  return (
    <button
      type="button"
      onClick={() => {
        easeSwitch();
        setChoice(next);
      }}
      aria-label={labelled ? undefined : `Switch to ${label.toLowerCase()}`}
      title={labelled ? undefined : `Switch to ${label.toLowerCase()}`}
      className={`theme-toggle inline-flex min-h-11 min-w-11 shrink-0 sm:min-h-9 sm:min-w-9 cursor-pointer items-center justify-center gap-2 rounded-full text-sm text-ink-soft hover:text-ink ${labelled ? "px-3" : "px-0"} ${className}`}
    >
      {next === "light" ? <Sun /> : <Moon />}
      {labelled ? <span>{label}</span> : null}
    </button>
  );
}
