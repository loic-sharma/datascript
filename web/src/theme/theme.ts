import type { Theme } from "../runtime/types.ts";

export type ResolvedTheme = "dark" | "light";

export const THEME_STORAGE_KEY = "datascript.theme";

/**
 * Type guard for persisted theme preferences.
 */
export function isTheme(value: unknown): value is Theme {
  return value === "dark" || value === "light" || value === "system";
}

/**
 * Resolves a theme preference (`dark`, `light`, or `system`) into a concrete palette.
 */
export function resolveTheme(
  preference: Theme,
  prefersLight: boolean,
): ResolvedTheme {
  if (preference === "system") {
    return prefersLight ? "light" : "dark";
  }
  return preference;
}

/**
 * Returns whether the host prefers a light color scheme.
 */
export function getSystemPrefersLight(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(prefers-color-scheme: light)").matches;
}

/**
 * Reads the theme preference already initialized on `<html>` by the server or `/theme-init.js`.
 */
export function readInitialThemePref(): Theme {
  if (typeof document !== "undefined") {
    const pref = document.documentElement.dataset.themePref;
    if (isTheme(pref)) {
      return pref;
    }
    const attr = document.documentElement.dataset.theme;
    if (attr === "dark" || attr === "light") {
      return attr;
    }
  }
  return "dark";
}

/**
 * Applies `preference` to `document.documentElement` (`data-theme` and `data-theme-pref`) and
 * optionally caches it in `localStorage` for dev/WASM reloads.
 */
export function applyThemeToDocument(
  preference: Theme,
  options: { persistLocal?: boolean } = {},
): ResolvedTheme {
  const resolved = resolveTheme(preference, getSystemPrefersLight());
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themePref = preference;
  }
  if (options.persistLocal !== false && typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }
  return resolved;
}
