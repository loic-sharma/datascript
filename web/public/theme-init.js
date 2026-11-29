// Synchronous pre-paint theme initializer (served from 'self' to satisfy strict CSP).
// Resolves server-injected `data-theme-pref`, URL overrides for dev `/__gallery`,
// cached localStorage preference, and `prefers-color-scheme` for `"system"` before first paint.
(() => {
  const root = document.documentElement;
  const params = new URLSearchParams(window.location.search);
  const queryTheme = params.get("theme");
  const isGallery = window.location.pathname === "/__gallery";

  let pref = root.dataset.themePref;
  if (isGallery && (queryTheme === "dark" || queryTheme === "light")) {
    pref = queryTheme;
  } else if (pref !== "dark" && pref !== "light" && pref !== "system") {
    try {
      const stored = window.localStorage.getItem("datascript.theme");
      if (stored === "dark" || stored === "light" || stored === "system") {
        pref = stored;
      }
    } catch {
      // Ignore storage access errors in restricted contexts.
    }
  }

  if (pref !== "dark" && pref !== "light" && pref !== "system") {
    pref = "dark";
  }

  const prefersLight =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: light)").matches;
  const resolved = pref === "system" ? (prefersLight ? "light" : "dark") : pref;

  root.dataset.theme = resolved;
  root.dataset.themePref = pref;
})();
