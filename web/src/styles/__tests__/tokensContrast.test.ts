import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TOKENS_CSS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../tokens.css",
);

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(raw: string): Rgba {
  const trimmed = raw.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (hex) {
    const h = hex[1]!;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const rgba =
    /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(
      trimmed,
    );
  if (rgba) {
    return {
      r: Number(rgba[1]!),
      g: Number(rgba[2]!),
      b: Number(rgba[3]!),
      a: rgba[4] !== undefined ? Number(rgba[4]) : 1,
    };
  }
  throw new Error(`Unsupported color format in tokens.css: ${raw}`);
}

function compositeOver(fg: Rgba, bg: Rgba, quantizeAlpha = false): Rgba {
  const a = quantizeAlpha ? Math.round(fg.a * 255) / 255 : fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function relativeLuminance({ r, g, b }: Rgba): number {
  const linearize = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function contrastRatio(fg: Rgba, bg: Rgba): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseThemeTokens(): Record<"dark" | "light", Map<string, string>> {
  const css = fs.readFileSync(TOKENS_CSS_PATH, "utf8");
  const darkStart = css.indexOf('[data-theme="dark"] {');
  const lightStart = css.indexOf('[data-theme="light"] {');
  expect(darkStart).toBeGreaterThan(-1);
  expect(lightStart).toBeGreaterThan(darkStart);

  const parseVars = (block: string) => {
    const map = new Map<string, string>();
    for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
      map.set(match[1]!, match[2]!.trim());
    }
    return map;
  };

  return {
    dark: parseVars(css.slice(darkStart, lightStart)),
    light: parseVars(css.slice(lightStart)),
  };
}

interface ContrastPair {
  label: string;
  fg: string;
  bg: string;
  /** Optional translucent overlay token composited over `bg`. */
  overlay?: string;
  minRatio: number;
}

const SHARED_PAIRS: readonly ContrastPair[] = [
  // Primary, secondary, and tertiary text on core surfaces
  {
    label: "text-primary on surface-base",
    fg: "--text-primary",
    bg: "--surface-base",
    minRatio: 4.5,
  },
  {
    label: "text-secondary on surface-overlay",
    fg: "--text-secondary",
    bg: "--surface-overlay",
    minRatio: 4.5,
  },
  {
    label: "text-secondary on fill-selected over surface-sunken",
    fg: "--text-secondary",
    bg: "--surface-sunken",
    overlay: "--fill-selected",
    minRatio: 4.5,
  },
  {
    label: "text-secondary on fill-selected over surface-overlay",
    fg: "--text-secondary",
    bg: "--surface-overlay",
    overlay: "--fill-selected",
    minRatio: 4.5,
  },
  {
    label: "text-tertiary on surface-sunken",
    fg: "--text-tertiary",
    bg: "--surface-sunken",
    minRatio: 4.5,
  },
  {
    label: "text-tertiary on surface-overlay",
    fg: "--text-tertiary",
    bg: "--surface-overlay",
    minRatio: 4.5,
  },
  {
    label: "text-tertiary on surface-grid-header",
    fg: "--text-tertiary",
    bg: "--surface-grid-header",
    minRatio: 4.5,
  },
  // M4-41: NullBadge (`--text-tertiary` on `--fill-hover` over grid surface `--surface-raised`)
  {
    label: "NullBadge (text-tertiary on fill-hover over surface-raised)",
    fg: "--text-tertiary",
    bg: "--surface-raised",
    overlay: "--fill-hover",
    minRatio: 4.5,
  },
  // M4-41: Dim text on hovered tree/inspector rows (`--fill-hover` over `--surface-sunken`)
  {
    label: "text-tertiary on fill-hover over surface-sunken",
    fg: "--text-tertiary",
    bg: "--surface-sunken",
    overlay: "--fill-hover",
    minRatio: 4.5,
  },
  // M4-41: Warning null % on selected inspector rows (`--fill-selected` over `--surface-sunken`)
  {
    label: "warning on fill-selected over surface-sunken",
    fg: "--warning",
    bg: "--surface-sunken",
    overlay: "--fill-selected",
    minRatio: 4.5,
  },
  // M4-41: Danger button active state (`--error` on `--fill-pressed` over base and banner surfaces)
  {
    label: "error on fill-pressed over surface-base",
    fg: "--error",
    bg: "--surface-base",
    overlay: "--fill-pressed",
    minRatio: 4.5,
  },
  {
    label: "error on fill-pressed over surface-banner",
    fg: "--error",
    bg: "--surface-banner",
    overlay: "--fill-pressed",
    minRatio: 4.5,
  },
  // Status pills & syntax comments
  {
    label: "error on error-fill over surface-raised",
    fg: "--error",
    bg: "--surface-raised",
    overlay: "--error-fill",
    minRatio: 4.5,
  },
  {
    label: "warning on warning-fill over surface-base",
    fg: "--warning",
    bg: "--surface-base",
    overlay: "--warning-fill",
    minRatio: 4.5,
  },
  {
    label: "info on info-fill over surface-base",
    fg: "--info",
    bg: "--surface-base",
    overlay: "--info-fill",
    minRatio: 4.5,
  },
  {
    label: "text-on-accent on accent-strong",
    fg: "--text-on-accent",
    bg: "--accent-strong",
    minRatio: 4.5,
  },
  {
    label: "text-on-accent on accent-hover",
    fg: "--text-on-accent",
    bg: "--accent-hover",
    minRatio: 4.5,
  },
  {
    label: "syn-comment on surface-raised",
    fg: "--syn-comment",
    bg: "--surface-raised",
    minRatio: 4.5,
  },
];

describe("design tokens WCAG 2 AA contrast (M4-41)", () => {
  const themes = parseThemeTokens();

  for (const theme of ["dark", "light"] as const) {
    it(`meets >= 4.5:1 across all audited text and interactive pairs in ${theme} theme`, () => {
      const vars = themes[theme];
      for (const pair of SHARED_PAIRS) {
        const fgRaw = vars.get(pair.fg);
        const bgRaw = vars.get(pair.bg);
        expect(fgRaw, `${theme} missing ${pair.fg}`).toBeDefined();
        expect(bgRaw, `${theme} missing ${pair.bg}`).toBeDefined();
        const fg = parseColor(fgRaw!);
        const baseBg = parseColor(bgRaw!);

        if (pair.overlay) {
          const overlayRaw = vars.get(pair.overlay);
          expect(overlayRaw, `${theme} missing ${pair.overlay}`).toBeDefined();
          const overlay = parseColor(overlayRaw!);
          for (const quantize of [false, true]) {
            const bg = compositeOver(overlay, baseBg, quantize);
            const ratio = contrastRatio(fg, bg);
            expect(
              ratio,
              `${theme} ${pair.label} (quantize=${quantize}) was ${ratio.toFixed(2)}:1`,
            ).toBeGreaterThanOrEqual(pair.minRatio);
          }
        } else {
          const ratio = contrastRatio(fg, baseBg);
          expect(
            ratio,
            `${theme} ${pair.label} was ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(pair.minRatio);
        }
      }
    });
  }
});
