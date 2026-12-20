/**
 * Light / dark theme. The choice is "system" (follow the OS), "light" or "dark", kept in
 * localStorage. The resolved theme is written to <html data-theme="light|dark"> and to
 * color-scheme; index.css swaps its colour tokens on [data-theme="light"]. index.html runs
 * the same resolution inline before first paint, so there is no flash of the wrong theme.
 */
import { useEffect, useSyncExternalStore } from "react";

export type ThemeChoice = "system" | "light" | "dark";
export type Theme = "light" | "dark";

const KEY = "ll.theme";
const media = () => window.matchMedia("(prefers-color-scheme: light)");
const listeners = new Set<() => void>();

export function getThemeChoice(): ThemeChoice {
  const v = localStorage.getItem(KEY);
  return v === "light" || v === "dark" ? v : "system";
}

export function resolveTheme(choice: ThemeChoice = getThemeChoice()): Theme {
  if (choice !== "system") return choice;
  return media().matches ? "light" : "dark";
}

function apply(): void {
  const theme = resolveTheme();
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#EEF0F3" : "#0B0C0F");
  listeners.forEach((l) => l());
}

export function setThemeChoice(choice: ThemeChoice): void {
  if (choice === "system") localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, choice);
  apply();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  const m = media();
  m.addEventListener("change", apply);
  return () => {
    listeners.delete(l);
    m.removeEventListener("change", apply);
  };
}

/** The current choice and resolved theme; re-renders when either changes. */
export function useTheme(): { choice: ThemeChoice; theme: Theme; setChoice: (c: ThemeChoice) => void } {
  const choice = useSyncExternalStore(subscribe, getThemeChoice);
  const theme = useSyncExternalStore(subscribe, () => resolveTheme());
  useEffect(apply, []);
  return { choice, theme, setChoice: setThemeChoice };
}
