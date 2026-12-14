# DataScript UI design system

Status: **approved by the user on 2026-11-28** (D-070); tokens, self-hosted fonts, zero-flash
theming, base components, and dev-only `/__gallery` are implemented in `web/` (M4-22). The static
mock that shows every value in use is [mock/index.html](mock/index.html); screenshots are in
[mock/screenshots/](mock/screenshots/). Where this file and [WEB_UI.md](../WEB_UI.md) disagree,
WEB_UI.md wins. Reference images and what to take from them are in [refs/README.md](refs/README.md).

## 1. Direction

A terminal-quality code tool, not a SaaS dashboard. The mock follows four rules:

1. **Steps of value, not shadows.** Four warm-neutral surfaces set panes and cells apart, plus 1px
   hairlines. Only floating overlays (menus, tooltips, hover cards, toasts) get a shadow.
2. **Contrast does the hierarchy.** Code and data use `--text-primary`. Line numbers, timings, row
   counts, type glyphs, extension labels and shortcut hints use `--text-tertiary`. Disabled and
   decorative text uses `--text-disabled`.
3. **Accent is a signal.** The indigo accent appears only on focus rings, the focused cell's left bar
   and Run button, the active file's tree marker, the sorted column header, the selected profiler
   column, and the primary button (dialogs only). No main screen has a solid accent area.
4. **Mono for machine text, sans for human text.** Code, grid cells, types, timings, paths in
   tables and diagnostics use mono. Prose, labels, buttons and headings use sans.

## 2. Color

All colors are CSS custom properties on `[data-theme="dark"]` (default) and `[data-theme="light"]`.
Tailwind gets them through `theme.extend.colors` (for example `surface.base: "var(--surface-base)"`),
so no class names carry raw hex values.

### 2.1 Tokens

| Token | Dark | Light |
|---|---|---|
| `--surface-sunken` | `#181817` | `#f3f2ef` |
| `--surface-base` | `#1e1e1d` | `#fafaf8` |
| `--surface-raised` | `#242423` | `#ffffff` |
| `--surface-overlay` | `#2b2b2a` | `#ffffff` |
| `--surface-grid-header` | `#2b2b2a` | `#f3f2ef` |
| `--surface-banner` | `#242423` | `#f3f2ef` |
| `--fill-hover` | `rgba(255, 255, 255, 0.05)` | `rgba(0, 0, 0, 0.045)` |
| `--fill-selected` | `rgba(255, 255, 255, 0.09)` | `rgba(0, 0, 0, 0.08)` |
| `--fill-pressed` | `rgba(255, 255, 255, 0.13)` | `rgba(0, 0, 0, 0.11)` |
| `--border-subtle` | `#2a2a29` | `#ebe9e5` |
| `--border-default` | `#353533` | `#dcd9d3` |
| `--border-strong` | `#4b4b48` | `#bcb8b0` |
| `--text-primary` | `#e6e4df` | `#1c1b19` |
| `--text-secondary` | `#b4b1ab` | `#55524c` |
| `--text-tertiary` | `#9c9993` | `#68655f` |
| `--text-disabled` | `#5f5d59` | `#a9a59e` |
| `--text-on-accent` | `#ffffff` | `#ffffff` |
| `--accent` | `#7d7cf0` | `#4f4cc9` |
| `--accent-hover` | `#6765dd` | `#403db0` |
| `--accent-strong` | `#5b59d6` | `#4f4cc9` |
| `--accent-fill` | `rgba(125, 124, 240, 0.16)` | `rgba(79, 76, 201, 0.10)` |
| `--accent-fill-strong` | `rgba(125, 124, 240, 0.26)` | `rgba(79, 76, 201, 0.17)` |
| `--error` | `#f89189` | `#ad2c23` |
| `--error-fill` | `rgba(248, 145, 137, 0.10)` | `rgba(173, 44, 35, 0.07)` |
| `--error-border` | `rgba(248, 145, 137, 0.38)` | `rgba(173, 44, 35, 0.32)` |
| `--warning` | `#e0a94f` | `#825600` |
| `--warning-fill` | `rgba(224, 169, 79, 0.10)` | `rgba(176, 118, 0, 0.09)` |
| `--warning-border` | `rgba(224, 169, 79, 0.38)` | `rgba(176, 118, 0, 0.36)` |
| `--success` | `#6dc287` | `#2a7942` |
| `--success-fill` | `rgba(109, 194, 135, 0.10)` | `rgba(42, 121, 66, 0.07)` |
| `--success-border` | `rgba(109, 194, 135, 0.38)` | `rgba(42, 121, 66, 0.32)` |
| `--info` | `#63b9c6` | `#157385` |
| `--info-fill` | `rgba(99, 185, 198, 0.10)` | `rgba(21, 115, 133, 0.07)` |
| `--info-border` | `rgba(99, 185, 198, 0.38)` | `rgba(21, 115, 133, 0.32)` |
| `--syn-keyword` | `#93b4ea` | `#2a5fb5` |
| `--syn-function` | `#dcc48f` | `#865e00` |
| `--syn-string` | `#a8d09e` | `#3a7630` |
| `--syn-number` | `#e8a780` | `#ad501c` |
| `--syn-type` | `#8ac5cd` | `#1d717d` |
| `--syn-operator` | `#b4b1ab` | `#55524c` |
| `--syn-comment` | `#9c9993` | `#68655f` |
| `--viz-1` | `#5b8ff0` | `#2c62c9` |
| `--viz-2` | `#e3a640` | `#b87500` |
| `--viz-3` | `#4cb5a3` | `#13806f` |
| `--viz-4` | `#e27a92` | `#c2456a` |
| `--viz-5` | `#a28ce6` | `#6e55c7` |
| `--viz-6` | `#96c160` | `#5a8a1f` |
| `--viz-7` | `#e08b55` | `#c25e1f` |
| `--viz-8` | `#70b4de` | `#2a83b5` |
| `--shadow-overlay` | `0 8px 24px -6px rgba(0, 0, 0, 0.55)` | `0 8px 24px -6px rgba(30, 28, 24, 0.16)` |
| `--scrim` | `rgba(0, 0, 0, 0.45)` | `rgba(28, 27, 25, 0.20)` |

What each group is for:

| Group | Use |
|---|---|
| `--surface-sunken` | Left file tree, right inspector, diagnostic cards (one step below the canvas) |
| `--surface-base` | Notebook canvas, inputs, the component sheet |
| `--surface-raised` | DataScript cells, secondary buttons, keycaps |
| `--surface-overlay` | Menus, tooltips, hover cards, completion, toasts |
| `--surface-banner` | Banner background: neutral grey in both themes (raised in dark, sunken in light) |
| `--surface-grid-header` | Sticky header rows over scrolling content (result grid header and row-number corner). Opaque, and a visible band in both themes: lighter than cells in dark, darker in light |
| `--fill-hover / -selected / -pressed` | Translucent fills that work on any surface: hovered row, selected row, pressed button |
| `--border-subtle` | Grid lines, separators inside a pane, unfocused cell outline |
| `--border-default` | Pane splitters, control outlines, hovered cell |
| `--border-strong` | Focused cell outline, hovered input |
| `--accent` | Focus rings, focus bars, selection outlines (lines and icons only, never body text on dark) |
| `--accent-strong` | Primary button fill; `--text-on-accent` sits on it |
| `--accent-fill(-strong)` | 10–26% fills for a focused Run button, a selected grid cell, a "Running" pill |
| `--error / --warning / --success / --info` | Text and icons for that severity. `info` is teal, so it never reads as the accent |
| `--*-fill / --*-border` | Pill backgrounds (Stale, `2 errors`) and the error cell outline for that severity. Banners don't use them |
| `--syn-*` | CodeMirror highlighting. Low saturation; keywords are soft blue, never the indigo accent hue |
| `--scrim` | Flat dimming layer behind modal overlays (Quick Open, Command Palette). No blur, no gradient |
| `--viz-1…8` | Categorical series colors for ECharts, in this order. Profiler sparkbars stay neutral grey (`--text-tertiary`) and use `--accent` only for the selected column |

### 2.2 Contrast

WCAG 2.1 ratios, computed from the token values above (script: composite translucent fills over
their surface, then the relative-luminance formula). Body text needs 4.5:1. The accent and
data-viz series are non-text graphics and need 3:1. Disabled text is exempt.

**Dark**

| Foreground | Background | Ratio | Target | |
|---|---|---|---|---|
| `--text-primary` | `--surface-base` | 13.13 | 4.5:1 | pass |
| `--text-primary` | `--surface-sunken` | 13.98 | 4.5:1 | pass |
| `--text-primary` | `--surface-raised` | 12.23 | 4.5:1 | pass |
| `--text-primary` | `--surface-overlay` | 11.15 | 4.5:1 | pass |
| `--text-primary` | `--fill-selected over --surface-sunken` | 10.88 | 4.5:1 | pass |
| `--text-secondary` | `--surface-base` | 7.80 | 4.5:1 | pass |
| `--text-secondary` | `--surface-sunken` | 8.31 | 4.5:1 | pass |
| `--text-secondary` | `--surface-raised` | 7.26 | 4.5:1 | pass |
| `--text-secondary` | `--surface-overlay` | 6.63 | 4.5:1 | pass |
| `--text-tertiary` | `--surface-base` | 5.87 | 4.5:1 | pass |
| `--text-tertiary` | `--surface-sunken` | 6.25 | 4.5:1 | pass |
| `--text-tertiary` | `--surface-raised` | 5.47 | 4.5:1 | pass |
| `--text-tertiary` | `--surface-overlay` | 4.99 | 4.5:1 | pass |
| `--text-tertiary` | `--fill-hover over --surface-raised` | 4.72 | 4.5:1 | pass |
| `--text-primary` | `--surface-grid-header` | 11.15 | 4.5:1 | pass |
| `--text-primary` | `--surface-banner` | 12.23 | 4.5:1 | pass |
| `--text-secondary` | `--surface-banner` | 7.26 | 4.5:1 | pass |
| `--warning` | `--surface-banner` | 7.37 | 3:1 | pass |
| `--error` | `--surface-banner` | 6.96 | 3:1 | pass |
| `--info` | `--surface-banner` | 6.87 | 3:1 | pass |
| `--success` | `--surface-banner` | 7.19 | 3:1 | pass |
| `--text-tertiary` | `--surface-grid-header` | 4.99 | 4.5:1 | pass |
| `--text-secondary` | `--fill-selected over --surface-raised` | 5.51 | 4.5:1 | pass |
| `--text-secondary` | `--fill-selected over --surface-overlay` | 5.00 | 4.5:1 | pass |
| `--text-secondary` | `--fill-selected over --surface-sunken` | 6.46 | 4.5:1 | pass |
| `--text-on-accent` | `--accent-strong` | 5.46 | 4.5:1 | pass |
| `--text-on-accent` | `--accent-hover` | 4.69 | 4.5:1 | pass |
| `--error` | `--surface-raised` | 6.96 | 4.5:1 | pass |
| `--error` | `--error-fill over --surface-raised` | 5.81 | 4.5:1 | pass |
| `--error` | `--surface-sunken` | 7.96 | 4.5:1 | pass |
| `--error` | `--fill-pressed over --surface-base` | 5.00 | 4.5:1 | pass |
| `--error` | `--fill-pressed over --surface-banner` | 4.61 | 4.5:1 | pass |
| `--warning` | `--surface-base` | 7.91 | 4.5:1 | pass |
| `--warning` | `--warning-fill over --surface-base` | 6.57 | 4.5:1 | pass |
| `--success` | `--surface-raised` | 7.19 | 4.5:1 | pass |
| `--info` | `--surface-sunken` | 7.86 | 4.5:1 | pass |
| `--info` | `--info-fill over --surface-base` | 6.19 | 4.5:1 | pass |
| `--syn-keyword` | `--surface-raised` | 7.37 | 4.5:1 | pass |
| `--syn-function` | `--surface-raised` | 9.13 | 4.5:1 | pass |
| `--syn-string` | `--surface-raised` | 9.01 | 4.5:1 | pass |
| `--syn-number` | `--surface-raised` | 7.60 | 4.5:1 | pass |
| `--syn-type` | `--surface-raised` | 8.10 | 4.5:1 | pass |
| `--syn-operator` | `--surface-raised` | 7.26 | 4.5:1 | pass |
| `--syn-comment` | `--surface-raised` | 5.47 | 4.5:1 | pass |
| `--accent` | `--surface-base` | 4.78 | 3:1 | pass |
| `--accent` | `--surface-raised` | 4.45 | 3:1 | pass |
| `--accent` | `--surface-sunken` | 5.09 | 3:1 | pass |
| `--border-strong` | `--surface-raised` | 1.78 | — | exempt |
| `--viz-1` | `--surface-raised` | 4.91 | 3:1 | pass |
| `--viz-2` | `--surface-raised` | 7.25 | 3:1 | pass |
| `--viz-3` | `--surface-raised` | 6.25 | 3:1 | pass |
| `--viz-4` | `--surface-raised` | 5.50 | 3:1 | pass |
| `--viz-5` | `--surface-raised` | 5.50 | 3:1 | pass |
| `--viz-6` | `--surface-raised` | 7.47 | 3:1 | pass |
| `--viz-7` | `--surface-raised` | 5.91 | 3:1 | pass |
| `--viz-8` | `--surface-raised` | 6.86 | 3:1 | pass |
| `--text-disabled` | `--surface-base` | 2.54 | — | exempt |

**Light**

| Foreground | Background | Ratio | Target | |
|---|---|---|---|---|
| `--text-primary` | `--surface-base` | 16.47 | 4.5:1 | pass |
| `--text-primary` | `--surface-sunken` | 15.37 | 4.5:1 | pass |
| `--text-primary` | `--surface-raised` | 17.21 | 4.5:1 | pass |
| `--text-primary` | `--surface-overlay` | 17.21 | 4.5:1 | pass |
| `--text-primary` | `--fill-selected over --surface-sunken` | 12.87 | 4.5:1 | pass |
| `--text-secondary` | `--surface-base` | 7.45 | 4.5:1 | pass |
| `--text-secondary` | `--surface-sunken` | 6.95 | 4.5:1 | pass |
| `--text-secondary` | `--surface-raised` | 7.78 | 4.5:1 | pass |
| `--text-secondary` | `--surface-overlay` | 7.78 | 4.5:1 | pass |
| `--text-tertiary` | `--surface-base` | 5.56 | 4.5:1 | pass |
| `--text-tertiary` | `--surface-sunken` | 5.19 | 4.5:1 | pass |
| `--text-tertiary` | `--surface-raised` | 5.81 | 4.5:1 | pass |
| `--text-tertiary` | `--surface-overlay` | 5.81 | 4.5:1 | pass |
| `--text-tertiary` | `--fill-hover over --surface-sunken` | 4.70 | 4.5:1 | pass |
| `--text-primary` | `--surface-grid-header` | 15.37 | 4.5:1 | pass |
| `--text-primary` | `--surface-banner` | 15.37 | 4.5:1 | pass |
| `--text-secondary` | `--surface-banner` | 6.95 | 4.5:1 | pass |
| `--warning` | `--surface-banner` | 5.72 | 3:1 | pass |
| `--error` | `--surface-banner` | 5.93 | 3:1 | pass |
| `--info` | `--surface-banner` | 4.91 | 3:1 | pass |
| `--success` | `--surface-banner` | 4.79 | 3:1 | pass |
| `--text-tertiary` | `--surface-grid-header` | 5.19 | 4.5:1 | pass |
| `--text-secondary` | `--fill-selected over --surface-raised` | 6.51 | 4.5:1 | pass |
| `--text-secondary` | `--fill-selected over --surface-overlay` | 6.51 | 4.5:1 | pass |
| `--text-secondary` | `--fill-selected over --surface-sunken` | 5.82 | 4.5:1 | pass |
| `--text-on-accent` | `--accent-strong` | 6.54 | 4.5:1 | pass |
| `--text-on-accent` | `--accent-hover` | 8.36 | 4.5:1 | pass |
| `--error` | `--surface-raised` | 6.64 | 4.5:1 | pass |
| `--error` | `--error-fill over --surface-raised` | 5.94 | 4.5:1 | pass |
| `--error` | `--surface-sunken` | 5.93 | 4.5:1 | pass |
| `--error` | `--fill-pressed over --surface-base` | 4.95 | 4.5:1 | pass |
| `--error` | `--fill-pressed over --surface-banner` | 4.63 | 4.5:1 | pass |
| `--warning` | `--surface-base` | 6.13 | 4.5:1 | pass |
| `--warning` | `--warning-fill over --surface-base` | 5.54 | 4.5:1 | pass |
| `--warning` | `--fill-selected over --surface-sunken` | 4.79 | 4.5:1 | pass |
| `--success` | `--surface-raised` | 5.37 | 4.5:1 | pass |
| `--info` | `--surface-sunken` | 4.91 | 4.5:1 | pass |
| `--info` | `--info-fill over --surface-base` | 4.78 | 4.5:1 | pass |
| `--syn-keyword` | `--surface-raised` | 6.17 | 4.5:1 | pass |
| `--syn-function` | `--surface-raised` | 5.81 | 4.5:1 | pass |
| `--syn-string` | `--surface-raised` | 5.51 | 4.5:1 | pass |
| `--syn-number` | `--surface-raised` | 5.33 | 4.5:1 | pass |
| `--syn-type` | `--surface-raised` | 5.66 | 4.5:1 | pass |
| `--syn-operator` | `--surface-raised` | 7.78 | 4.5:1 | pass |
| `--syn-comment` | `--surface-raised` | 5.81 | 4.5:1 | pass |
| `--accent` | `--surface-base` | 6.26 | 3:1 | pass |
| `--accent` | `--surface-raised` | 6.54 | 3:1 | pass |
| `--accent` | `--surface-sunken` | 5.84 | 3:1 | pass |
| `--border-strong` | `--surface-raised` | 1.98 | — | exempt |
| `--viz-1` | `--surface-raised` | 5.68 | 3:1 | pass |
| `--viz-2` | `--surface-raised` | 3.76 | 3:1 | pass |
| `--viz-3` | `--surface-raised` | 4.83 | 3:1 | pass |
| `--viz-4` | `--surface-raised` | 4.82 | 3:1 | pass |
| `--viz-5` | `--surface-raised` | 5.55 | 3:1 | pass |
| `--viz-6` | `--surface-raised` | 4.13 | 3:1 | pass |
| `--viz-7` | `--surface-raised` | 4.27 | 3:1 | pass |
| `--viz-8` | `--surface-raised` | 4.19 | 3:1 | pass |
| `--text-disabled` | `--surface-base` | 2.35 | — | exempt |

### 2.3 Contrast rules the tokens rely on

- `--text-tertiary` passes on every surface, but **not** on `--fill-selected` over a raised surface
  (4.15:1 in dark). Dim text inside a selected row (extension label, null %, shortcut in a
  highlighted menu item) steps up to `--text-secondary`. The mock does this with one CSS rule.
- The accent is 4.1–5.1:1 in dark and 5.8–6.5:1 in light. That is enough for rings, bars and
  icons; it is still not used for text, so links use `--text-primary` with an underline in
  `--border-strong`, and the accent stays a signal rather than a text color.
- `--text-on-accent` (white) on `--accent-strong` is 5.5:1 dark / 6.5:1 light. Primary hover
  lightens slightly to `--accent-hover` in dark (white on it is 4.7:1) and darkens in light (8.4:1).

## 3. Typography

| Role | Font | License |
|---|---|---|
| Sans (UI, prose) | **Inter**, variable (100–900), 7 script subsets, 219 KB in all (Latin 48 KB) | SIL OFL 1.1 |
| Mono (code, data) | **JetBrains Mono**, variable (100–800), 6 script subsets, 86 KB in all (Latin 40 KB) | SIL OFL 1.1 |

The files in [mock/fonts/](mock/fonts/) come from `@fontsource-variable/inter` and
`@fontsource-variable/jetbrains-mono` 5.3.0 on npm, with their license files. There is one file per
script: Latin, Latin Ext, Cyrillic, Cyrillic Ext, Greek, Greek Ext (Inter only) and Vietnamese.
Each has its own `@font-face` with the subset's `unicode-range`, so the browser downloads a subset
only when the page contains one of its characters. An English-only notebook loads the two Latin
files (88 KB). The app serves the same files from `web/dist/fonts/`, so they satisfy
`default-src 'self'`; together they add about 305 KB to the `ds` binary. CJK has no subset in
either font and always uses the system font. Fallbacks:
`-apple-system, "Segoe UI", system-ui, sans-serif` and `ui-monospace, "SF Mono", Menlo, Consolas,
monospace`. CJK and other scripts fall through to the system font. Inter features: `cv11`
(single-storey a) and `ss01` (open digits); JetBrains Mono ligatures (`calt`) are **off** so `!=`,
`>=` and `|` stay as typed.

| Role | Size / line-height | Weight | Font | Notes |
|---|---|---|---|---|
| heading-1 (Markdown `#`) | 22 / 28 | 600 | sans | letter-spacing −0.01em |
| heading-2 (Markdown `##`) | 16 / 24 | 600 | sans | |
| heading-3 / pane title | 13 / 20 | 600 | sans | |
| prose (Markdown body) | 14 / 24 | 400 | sans | `--text-secondary`, max width 760px |
| ui (buttons, tree, labels) | 13 / 20 | 400–500 | sans | buttons 500 |
| ui-small | 12 / 16 | 400 | sans | small buttons, footers, hints |
| label-caps | 11 / 16 | 600 | sans | uppercase, +0.06em, `--text-tertiary` |
| micro | 11 / 16 | 500 | sans | column headers in the profiler, keycaps |
| code (editor) | 13 / 20 | 400 | mono | |
| data (grid cells, profiler) | 12 / 16 | 400 | mono | tabular numerals |
| meta (cell status line) | 12 / 16 | 400 | mono | `--text-tertiary`, row count in `--text-secondary` |
| extension label | 10 / 16 | 500 | sans | uppercase, +0.04em |

**`font-variant-numeric: tabular-nums`** applies to: every grid cell, the row-number gutter, editor
line numbers, the cell status line, profiler counts and stats, row counts in headers and footers,
file sizes, and toasts that mention counts. Numbers are right-aligned in grids; text is left-aligned.

## 4. Space, size and shape

**Spacing** is a 4px grid: `--sp-1` 4 · `--sp-2` 8 · `--sp-3` 12 · `--sp-4` 16 · `--sp-5` 20 ·
`--sp-6` 24 · `--sp-8` 32 · `--sp-10` 40 · `--sp-12` 48. Every padding, gap and fixed height in the
mock is a multiple of 4 (the only exceptions are 1px borders, 2px focus bars and 6px icon/text
gaps inside a control).

| Fixed size | Value |
|---|---|
| Pane header (left, center tab bar, right) | 40px |
| Tree row | 24px; indent 12px per level; indent guides 1px `--border-subtle` |
| Tab | 40px, the same as pane headers: the tab bar is the center pane's header |
| Cell header (Run, status, toolbar) | 32px |
| Grid header / grid row | 32px / 28px; row-number gutter 48px |
| Grid footer, pane footer | 32px |
| Button / input / select | 28px (small 24px) |
| Icon button | 24px (28px in pane headers when needed) |
| Keycap | 18px high, min 18px wide |
| Left pane / right pane | 256px / 320px default, drag-resizable |
| Cell gutter (drag handle) | 28px |
| Canvas padding | 24px top, 32px right, 16px left (+28px gutter); content max width 1120px |

| Shape | Value |
|---|---|
| Radius | `--r-sm` 4px (controls, pills, keycaps, tree rows) · `--r-md` 6px (cells, cards, banners) · `--r-lg` 8px (overlays) |
| Border | 1px everywhere; keycaps have a 2px bottom border |
| Focus ring | `outline: 2px solid var(--accent); outline-offset: 1px` on `:focus-visible` only. Inputs use a 1px accent border plus a 1px accent box-shadow (2px total, no offset). Tree rows use an inset 1px accent ring |
| Focused cell | `--border-strong` outline + 2px `--accent` bar on the left edge |
| Elevation | One level: `--shadow-overlay` (dark `0 8px 24px -6px rgb(0 0 0 / .55)`, light `… rgb(30 28 24 / .16)`) on overlays only. Cells, cards and panes have no shadow |

**Motion.** `--dur-fast` 100ms (hover fills, toolbar fade-in), `--dur-base` 160ms (sidebar
collapse, banner enter), `--dur-slow` 240ms (inspector open). Easing `cubic-bezier(0.2, 0, 0, 1)`.
No bounce, no motion on scroll. Under `prefers-reduced-motion: reduce`, transitions are removed and
the saving spinner stops.

## 5. Icons

**Lucide** (ISC license), inline SVG via a sprite or `lucide-react` with tree-shaking.
One size and stroke: **16px, stroke-width 1.5**, round caps and joins, `currentColor`, no fill.
12px icons (stroke 1.75) only inside 24px buttons and status lines. Icons are always monochrome;
color comes from the parent's text color (tertiary by default, severity color for diagnostics).

File types are told apart by shape plus a dim extension label, never by color:
`notebook` → `.dsnb`, `file-code` → `.ds`, `table` → data files (`.parquet .csv .tsv .json .jsonl
.ndjson .xlsx`), `folder` / `folder-open`, `file` → other files (dimmed), `database` → attached
tables. Type glyphs in grid headers and the profiler are text, not icons: `T # dt ts b id {}`.

**Headless components:** dialogs, menus, popovers and tooltips are built on **Radix Primitives**
(MIT, D-070), unstyled and themed with the tokens above, so every overlay shares focus handling,
keyboard behaviour and dismissal.

## 6. Components (as mocked)

- **Cells.** Unfocused: `--border-subtle` outline on `--surface-raised`. Hovered: `--border-default`,
  gutter drag handle and toolbar fade in. Focused: `--border-strong` + accent bar, Run button turns
  accent. Markdown cells have no outline or fill until hovered; their toolbar floats as a small
  raised pill on the top-right edge (pencil, more). Error: outline in `--error-border`.
- **Run button.** Always visible. Idle: tertiary icon, no border. Hover: primary icon + border.
  Focused cell: accent icon, accent border, `--accent-fill`. Running: stop icon in the same style.
  Hovering it (after ~400ms) or focusing it with the keyboard shows a tooltip above it:
  `Run cell ⌘↵` (`Ctrl+↵` off macOS). This tooltip is the only place a cell shows the run shortcut:
  there is no keycap hint in the cell's top-right toolbar, which keeps only expand and the overflow menu.
- **Shortcuts live in tooltips.** Every button that has a shortcut shows it in its own tooltip, on
  hover (after ~400ms) or keyboard focus, never as keycaps inside the button: `Run cell ⌘↵`,
  `Run all ⌘⇧↵`, `Save ⌘S`, `Toggle files ⌘B`, `Toggle inspector ⇧⌘B`, `New Scratchpad Alt+N`.
  Header tooltips open below the button, aligned to its outer edge; cell tooltips open above.
  Visible keycaps are kept only where there is no button to hover: menu items, the footer hints of
  Quick Open and of an empty Scratchpad cell, a dialog's default action (`Save ↵`), and the
  filter box's `⌘P`.
- **Status line.** `4,589 rows · 105ms · 3 sources` in mono meta style. Let-only cells:
  `✓ validated · 3 bindings · 4ms`. Stale is a warning pill. Errors: `⊘ 1 error · not run`.
- **Grid.** Sticky header on `--surface-grid-header`, glyph + name +
  a dim `∅` when the column has nulls. Hairline row and column lines, no zebra. `NULL` is italic
  mono 11px in `--text-tertiary` on a `--fill-hover` pill. Long values truncate with an ellipsis.
  Sorted column: 2px accent underline and an arrow. Selected cell (proposal): 1px accent inset
  ring + `--accent-fill`.
- **Diagnostic card.** Sits on `--surface-sunken` inside the cell. First line: `error[DS1001]` in
  the severity color (mono, 600), message at full contrast, location dim on the right. Then the
  rustc-style snippet in mono 12/20: gutter in `--text-disabled`, carets and label in severity
  color, `help:` label in `--info`, `note:` in secondary. Action row under a hairline: **Apply fix**
  (secondary button) with an inline `amout → amount` diff, Copy on the right. The hover tooltip on
  the squiggle (component sheet) repeats the message and code with "Change to …" and "Quick fix… ⌘."
- **Blocked cell (`DS1085`).** One line under the editor: error icon, code dim, plain sentence, and a
  jump link to the cell that has the error.
- **Banners.** Neutral: `--surface-banner` fill and a `--border-default` hairline. Severity shows
  only as a 3px left edge and the icon, both in the severity color. The edge is clipped by the
  banner's rounded corners, so it reads as one straight bar. Text stays primary/secondary. A
  banner with no severity (for example "Too many series to chart") has no edge and a dim icon.
  Destructive action (Overwrite disk) is a secondary button with `--error` text.
- **Save state.** Shown as an icon in the open file's tab (see Center header): nothing extra when
  saved, a spinner while saving, an amber warning while auto-save is paused because the file
  changed on disk, and a dot for an unsaved Scratchpad. Hovering the tab says it in words
  (`notebooks/sales.dsnb · Saved`, `Saving…`, `Auto-save paused: changed on disk`); the component
  sheet shows those text forms. A Scratchpad also gets a `Save…` ghost button on the right.
- **Insert divider.** Hairline with `+ DataScript` / `+ Markdown` small buttons; accent line on hover.
- **Quick Open (`⌘P`, M4-05; mock screen g).** A 640px modal, 88px from the top, on `--scrim`, with
  `--surface-overlay`, `--r-lg` and `--shadow-overlay`. It has three parts:
  - **Input**: 44px, 15px sans, dim search icon, and a `6 of 214` match count in mono on the right.
  - **Results**: 32px rows with a monochrome file-type icon and the file name. Fuzzy-matched
    characters are 600-weight `--text-primary`; the rest of the name is `--text-secondary`. The
    folder path is dim mono on the right. The highlighted row gets `--fill-selected` with no
    outline, and the list starts on the best match.
  - **Footer**: keycap hints. `↵` opens a notebook or script; on a data file it selects the file
    and shows its Source Schema, the same as a single click in the tree. `⇧↵` on a data file
    inserts `from '<rel>'` into the active cell, with `<rel>` relative to the active notebook's
    folder (as in WEB_UI.md §4.1), and the footer shows that exact path.

  With an empty query it lists **Recent** files, and the open file is tagged `open`. With no
  matches it shows one plain sentence and notes that hidden files are not searched.
- **Center header: open-file tabs (M4 v1, D-069).** The center pane's 40px header is a tab bar;
  there is no path breadcrumb.
  - The row is `--surface-sunken`. The active tab is `--surface-base` with a 2px accent top line,
    so it joins the canvas below. Inactive tabs are `--text-tertiary` with hairline separators.
  - Each tab shows the file-type icon and name; its tooltip gives the full path and the save state.
    Same-name tabs get a dim folder hint (`sales.dsnb …/archive`), which drops before the name
    does when space runs out.
  - Save state sits in the tab's 20px trailing slot. The close button shows on the active or
    hovered tab, a spinner while saving, a warning icon while changed on disk (the banner still
    explains it), and a dot when unsaved (Scratchpads).
  - Tabs shrink to 120px at most. The active tab never shrinks; beyond that the row clips and
    scrolls. `+` opens a new Scratchpad (its `Alt+N` chord arrives with M4-05). Run all, Save…
    and the inspector toggle stay on the right.
  - Switching tabs keeps each file's editor state, scroll position and undo history, and, once
    cells run (M4-09), its outputs. Pinning stays in M4-17.
- **Profiler rows.** One 36px row per column, so a typical result fits the 320px pane without
  scrolling: type glyph, name, distinct count, null % (amber when above 0), and a 64px distribution:
  - **Number, date and timespan:** a histogram of up to 13 bins in neutral grey (`--text-tertiary`),
    indigo only on the selected column. Expanding the row shows min, max, mean, p50, sum and σ.
  - **Text and bool:** a stacked share bar with one segment per top value, fading from strongest to
    weakest. Expanding the row shows the ranked top values with share bars and an "N others" line.
  - **Edge cases use a word instead of a chart:** `≈ unique` when distinct values are at least 95%
    of non-null rows (IDs, emails), `all "EUR"` when there is exactly one value, and `all NULL` when
    there are none.

  Screen b shows the profiler in use; the component sheet shows every row type.
- **Dialogs and the primary button.** Dialogs (Save Scratchpad, confirm delete in M4-16, and
  later Export) are 460px on `--surface-overlay` over `--scrim`, with a 15/600 title, a 13px body,
  and a footer of right-aligned buttons under a hairline. The **primary button appears only in
  dialogs**: at most one per dialog, on the action `↵` triggers, showing a `↵` keycap. Never use it
  on the workspace (panes, cells, banners, the header), and never on a destructive confirm. A
  delete dialog defaults to Cancel, and its delete action is a secondary button with `--error`
  text, so a reflexive `↵` can't delete anything. The component sheet shows both cases.
- **Tree.** Selected = `--fill-selected`; active (open) file adds a 2px accent marker at the pane edge;
  focused = inset accent ring; hover = `--fill-hover`. Other files and their icons are dimmed. Long
  names are **cut at the end** with `…`, as in VS Code and Obsidian. The extension label sits outside
  the name and always stays visible, and hovering the row shows the full name. The same applies to
  file paths in the Scratchpad quick-preview list and to tab names.

## 7. Do / don't

| Do | Don't | WEB_UI.md §1 principle |
|---|---|---|
| Separate panes with a 1px border and one surface step | Use drop shadows on cells, cards or panes | Dark-first, hairline borders |
| Use `#1e1e1d`-range charcoal for dark surfaces | Use `#000`, pure greys, or Tailwind's default slate/zinc/blue | Deep charcoal, not pure black |
| Use the accent for focus, the focused cell, running state, selection, primary button | Color links, keywords, info banners or large areas with the accent | Restrained accent |
| Draw icons from one set at 16px / 1.5 stroke in `currentColor` | Use colored file icons or color emoji anywhere in chrome | Monochrome SVG icons |
| Put code, data, types, timings, paths in mono; prose and controls in sans | Set grid numbers in a proportional font or without tabular numerals | Typography-led hierarchy |
| Show cell toolbars, drag handles and close buttons on hover or focus | Show every action on every cell all the time | Low chrome, progressive disclosure |
| Show a shortcut in the tooltip of the button it triggers (`Run cell ⌘↵`, `Run all ⌘⇧↵`), or as a keycap hint where there is no button (menus, empty Scratchpad cell, Quick Open footer) | Put keycaps inside buttons, or as loose text in a toolbar next to unrelated icons | Subtle inline keyboard hints |
| Show diagnostics twice: squiggle + tooltip inline, rustc card below the cell | Show a bare error string, or a toast for a compile error | Diagnostics as a first-class surface |
| Reserve red/amber/green for error/warning/success and destructive items | Use status colors for decoration or categories | Restrained accent colors |
| Use a primary button only for a dialog's `↵` action, one per dialog | Put a solid primary button on the workspace, or on a destructive confirm | Restrained accent colors |
| Step dim text up to secondary on selected fills | Let tertiary text sit on a selected fill below 4.5:1 | Paired high-contrast light theme |

## 8. Decisions

| Date | Decision | Alternatives considered | Consequence |
|---|---|---|---|
| 2026-11-28 | **Accent: indigo** (`#7d7cf0` dark / `#4f4cc9` light). This replaces the medium blue suggested in [refs/README.md](refs/README.md) | Blue, teal, mono (no hue) | `--syn-keyword` moves from violet to soft blue (`#93b4ea` / `#2a5fb5`) so keywords never share the accent hue. `--info` stays teal |
| 2026-11-28 | **Fonts: Inter + JetBrains Mono** | Geist + Geist Mono, IBM Plex Sans + Plex Mono | Best legibility at 12–13px; the tall mono lowercase suits dense grids. All three monos have the same character width, so this choice doesn't change grid layout |
| 2026-11-28 | **Ship every script subset of both fonts** (Latin Ext, Cyrillic, Greek, Vietnamese), each behind `unicode-range` | Latin only; mono subsets only | +216 KB in the binary, nothing extra downloaded for Latin-only pages. File names, column names and grid values in European and Vietnamese text render in the product fonts. CJK still falls back |
| 2026-11-28 | **Grid header gets its own token**, `--surface-grid-header` (`#2b2b2a` dark / `#f3f2ef` light) | Per-theme override in component CSS; no band, border only | Same look as before, with no theme check in component code. Must stay opaque because rows scroll under it |
| 2026-11-28 | **Primary button only in dialogs**, one per dialog, on the `↵` action, never destructive | Drop it; use it on the workspace too | Dialogs get an obvious default. The accent stays off workspace surfaces. Delete confirms default to Cancel |
| 2026-11-28 | **DataScript cells keep a fill**: `--surface-raised` with a faint `--border-subtle` outline, stronger on hover and focus | Outline only on the canvas color (always `--border-default`) | Cells read as distinct blocks with hairline outlines. The difference shows mostly in dark; in light, white cells on `#fafaf8` look almost the same either way. Markdown cells stay unfilled |
| 2026-11-28 | **Hovered Markdown cells keep a faint outline** (`--border-subtle`) alongside the floating toolbar and drag handle | Toolbar only | The outline anchors the toolbar to its cell and shows the area a click (edit) or drag (reorder) acts on. Rendered Markdown has no other visible bounds |
| 2026-11-28 | **Profiler text columns: compact share bar, ranked list on expand**, plus word labels for ≈ unique / single value / all NULL | Ranked list always shown; top value as text | Every column stays one 36px row, so 9+ columns fit the pane. The bar still shows at a glance whether one value dominates |
| 2026-11-28 | **Header buttons show shortcuts in tooltips** (`Run all ⌘⇧↵`, `Save ⌘S`); Save… loses its inline keycaps | Inline keycaps in both buttons | The same rule as the Run button everywhere: the header stays word-only, and shortcuts appear where the pointer or focus already is |
| 2026-11-28 | **Long file names are cut at the end**, with the full name on hover and the extension label always visible | Middle truncation with a fixed tail; middle truncation keeping whole last words | Matches VS Code and Obsidian, and is the simplest to build. Dated exports that differ only at the end look alike until hovered |
| 2026-11-28 | **Light theme stays warm**: canvas `#fafaf8`, sidebars `#f3f2ef`, warm grey borders and text | Neutral greys with a white `#ffffff` canvas | Light and dark read as one product, since dark is warm charcoal too, and there are no large pure-white areas to glare. The difference is subtle either way |
| 2026-11-28 | **Quick Open on a data file: `↵` shows its schema, `⇧↵` inserts `from '<rel>'`**, mirroring single and double click in the tree (WEB_UI.md §4.1) | `↵` creates and runs a `take 100` preview cell; leave data files out of Quick Open | `↵` stays a safe navigation action for every file type: it never edits the notebook or starts a query. The footer shows the exact relative path `⇧↵` inserts |
| 2026-11-28 | **Open-file tabs replace the breadcrumb, in M4 v1** (D-069) | Breadcrumb in v1 with tabs in M4-17; breadcrumb and tabs as two rows | Every open file and its save state are visible at a glance, in the same 40px row. The folder path moves to the tab tooltip and Quick Open. The tab bar moves from M4-17 into M4-02; pinning stays in M4-17 |
| 2026-11-28 | **Banners are grey with a colored left edge**: `--surface-banner` fill, neutral border, 3px severity edge, colored icon | Tinted fill with a tinted border (previous); grey with a full colored border | Least color of the three while severity still scans at a glance. Banners match the rest of the system: neutral surfaces with hairlines |

The side-by-side comparisons used for these decisions (accent, fonts, cell fill, Markdown hover, light-theme warmth, header, banners) are kept in
[mock/screenshots/decide/](mock/screenshots/decide/).

## 9. Open questions

None open. Every question raised during review has a decision in §8. New questions go here.
