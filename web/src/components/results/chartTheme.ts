/**
 * Semantic design tokens resolved for Apache ECharts canvases and SVG exports
 * (`docs/design/DESIGN.md §2.1`, `web/src/styles/tokens.css`, D-070).
 *
 * In the browser, tokens are read directly from `getComputedStyle(document.documentElement)` so
 * `tokens.css` remains the single source of truth. Static fallbacks match `DESIGN.md §2.1` for
 * headless / Node unit tests and environments without computed styles.
 */

export type ChartResolvedTheme = "dark" | "light";

export interface ChartThemePalette {
  readonly theme: ChartResolvedTheme;
  readonly vizColors: readonly string[];
  readonly surfaceBase: string;
  readonly surfaceRaised: string;
  readonly surfaceOverlay: string;
  readonly borderSubtle: string;
  readonly borderDefault: string;
  readonly borderStrong: string;
  readonly textPrimary: string;
  readonly textSecondary: string;
  readonly textTertiary: string;
  readonly textDisabled: string;
  readonly accent: string;
  readonly accentFill: string;
  readonly fontSans: string;
  readonly fontMono: string;
}

const DEFAULT_FONT_SANS =
  '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
const DEFAULT_FONT_MONO =
  '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';

export const DARK_CHART_PALETTE: ChartThemePalette = {
  theme: "dark",
  vizColors: [
    "#5b8ff0",
    "#e3a640",
    "#4cb5a3",
    "#e27a92",
    "#a28ce6",
    "#96c160",
    "#e08b55",
    "#70b4de",
  ],
  surfaceBase: "#1e1e1d",
  surfaceRaised: "#242423",
  surfaceOverlay: "#2b2b2a",
  borderSubtle: "#2a2a29",
  borderDefault: "#353533",
  borderStrong: "#4b4b48",
  textPrimary: "#e6e4df",
  textSecondary: "#b4b1ab",
  textTertiary: "#96938d",
  textDisabled: "#5f5d59",
  accent: "#7d7cf0",
  accentFill: "rgba(125, 124, 240, 0.16)",
  fontSans: DEFAULT_FONT_SANS,
  fontMono: DEFAULT_FONT_MONO,
};

export const LIGHT_CHART_PALETTE: ChartThemePalette = {
  theme: "light",
  vizColors: [
    "#2c62c9",
    "#b87500",
    "#13806f",
    "#c2456a",
    "#6e55c7",
    "#5a8a1f",
    "#c25e1f",
    "#2a83b5",
  ],
  surfaceBase: "#fafaf8",
  surfaceRaised: "#ffffff",
  surfaceOverlay: "#ffffff",
  borderSubtle: "#ebe9e5",
  borderDefault: "#dcd9d3",
  borderStrong: "#bcb8b0",
  textPrimary: "#1c1b19",
  textSecondary: "#55524c",
  textTertiary: "#6c6963",
  textDisabled: "#a9a59e",
  accent: "#4f4cc9",
  accentFill: "rgba(79, 76, 201, 0.1)",
  fontSans: DEFAULT_FONT_SANS,
  fontMono: DEFAULT_FONT_MONO,
};

export function detectDocumentTheme(): ChartResolvedTheme {
  if (typeof document !== "undefined") {
    return document.documentElement.dataset.theme === "light" ? "light" : "dark";
  }
  return "dark";
}

/**
 * Resolves the active ECharts palette from CSS custom properties on `<html>` (falling back to
 * `DARK_CHART_PALETTE` / `LIGHT_CHART_PALETTE` in non-DOM environments or when an explicit theme
 * differs from the document attribute).
 */
export function readChartThemePalette(
  themeOverride?: ChartResolvedTheme,
): ChartThemePalette {
  const docTheme = detectDocumentTheme();
  const resolvedTheme = themeOverride ?? docTheme;
  const fallback =
    resolvedTheme === "light" ? LIGHT_CHART_PALETTE : DARK_CHART_PALETTE;

  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    typeof window.getComputedStyle !== "function" ||
    resolvedTheme !== docTheme
  ) {
    return fallback;
  }

  const cs = window.getComputedStyle(document.documentElement);
  const readVar = (name: string, fb: string): string => {
    const val = cs.getPropertyValue(name).trim();
    return val.length > 0 ? val : fb;
  };

  return {
    theme: resolvedTheme,
    vizColors: [
      readVar("--viz-1", fallback.vizColors[0]!),
      readVar("--viz-2", fallback.vizColors[1]!),
      readVar("--viz-3", fallback.vizColors[2]!),
      readVar("--viz-4", fallback.vizColors[3]!),
      readVar("--viz-5", fallback.vizColors[4]!),
      readVar("--viz-6", fallback.vizColors[5]!),
      readVar("--viz-7", fallback.vizColors[6]!),
      readVar("--viz-8", fallback.vizColors[7]!),
    ],
    surfaceBase: readVar("--surface-base", fallback.surfaceBase),
    surfaceRaised: readVar("--surface-raised", fallback.surfaceRaised),
    surfaceOverlay: readVar("--surface-overlay", fallback.surfaceOverlay),
    borderSubtle: readVar("--border-subtle", fallback.borderSubtle),
    borderDefault: readVar("--border-default", fallback.borderDefault),
    borderStrong: readVar("--border-strong", fallback.borderStrong),
    textPrimary: readVar("--text-primary", fallback.textPrimary),
    textSecondary: readVar("--text-secondary", fallback.textSecondary),
    textTertiary: readVar("--text-tertiary", fallback.textTertiary),
    textDisabled: readVar("--text-disabled", fallback.textDisabled),
    accent: readVar("--accent", fallback.accent),
    accentFill: readVar("--accent-fill", fallback.accentFill),
    fontSans: readVar("--ds-font-sans", fallback.fontSans),
    fontMono: readVar("--ds-font-mono", fallback.fontMono),
  };
}
