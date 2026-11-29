import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;
import type { Theme } from "../runtime/types.ts";
import {
  applyThemeToDocument,
  getSystemPrefersLight,
  readInitialThemePref,
  resolveTheme,
  type ResolvedTheme,
} from "./theme.ts";

export interface ThemeContextValue {
  /** User preference (`dark`, `light`, or `system`). */
  readonly preference: Theme;
  /** Concrete active palette (`dark` or `light`). */
  readonly resolved: ResolvedTheme;
  /** Updates the active theme immediately (callers persist via `runtime.updatePrefs`). */
  setTheme(theme: Theme): void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export interface ThemeProviderProps {
  /** Optional initial preference override (useful in the gallery or tests). */
  initialTheme?: Theme;
  /** When false, does not write to `localStorage` (e.g. gallery preview). */
  persistLocal?: boolean;
  children: ReactNode;
}

export function ThemeProvider({
  initialTheme,
  persistLocal = true,
  children,
}: ThemeProviderProps) {
  const [preference, setPreference] = useState<Theme>(
    () => initialTheme ?? readInitialThemePref(),
  );
  const [prefersLight, setPrefersLight] = useState<boolean>(() =>
    getSystemPrefersLight(),
  );

  const resolved = resolveTheme(preference, prefersLight);

  useIsomorphicLayoutEffect(() => {
    applyThemeToDocument(preference, { persistLocal });
  }, [preference, prefersLight, persistLocal]);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = (event: MediaQueryListEvent) => {
      setPrefersLight(event.matches);
    };
    setPrefersLight(mq.matches);
    mq.addEventListener("change", onChange);
    return () => {
      mq.removeEventListener("change", onChange);
    };
  }, []);

  const setTheme = useCallback((next: Theme) => {
    setPreference(next);
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ preference, resolved, setTheme }),
    [preference, resolved, setTheme],
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return ctx;
}
