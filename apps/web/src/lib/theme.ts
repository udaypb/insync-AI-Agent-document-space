export type Theme = "light" | "dark";

const THEME_STORAGE_KEY = "insync_theme";

/** Light is the default theme; dark is an opt-in toggle. */
export function getStoredTheme(): Theme {
  if (typeof window === "undefined") return "light";
  return window.localStorage.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
}

export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute("data-theme", theme);
  window.localStorage.setItem(THEME_STORAGE_KEY, theme);
}

/** Flips the current theme, persists it, and returns the new value. */
export function toggleTheme(): Theme {
  const current = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
  const next: Theme = current === "light" ? "dark" : "light";
  applyTheme(next);
  return next;
}
