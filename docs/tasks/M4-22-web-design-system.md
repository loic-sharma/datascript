# M4-22 — Web UI: design direction & design system (M4 v1)

**Status:** done — implemented design tokens, self-hosted fonts, zero-flash theming, base UI components, dev-only `/__gallery`, and Playwright visual baselines in `web/`.
**Depends on:** M4-21
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Set the visual language of the web UI before any feature screens get built, and turn it into
tokens and components every later UI task reuses
([WEB_UI.md §1](../WEB_UI.md#1-product-vision--aesthetic-direction), D-063). WEB_UI.md §1 gives
the principles (dark-first, hairline borders, monochrome icons, typography-led hierarchy); this
task turns them into exact values, gets them approved by a human, and builds them. Split out of
M4-02.

The task has a hard gate in the middle: **no React components are written until the user has
approved the mock and `docs/design/DESIGN.md`.** Steps 1–2 touch no code in `web/`, so the user may
assign them before M4-21 is done; steps 3–4 need M4-21's scaffold.

## Scope
1. **Design direction (`docs/design/DESIGN.md`)**: propose exact values, not adjectives:
   - colors as hex values for every surface, border, text and accent level, in both dark and
     light themes, named after the semantic CSS custom properties in WEB_UI.md §6 (`--surface-*`,
     `--border-*`, `--text-*`, `--accent-*`), plus colors for diagnostics (error, warning, info)
     and execution state (running, stale, done, failed);
   - fonts (one sans for UI and prose, one mono for code, grids and numbers), self-hosted under
     `web/` because the CSP blocks external fonts, with their licenses checked;
   - a type scale (sizes, weights and line heights for every text role), a 4px spacing grid,
     row heights (tree rows, grid rows, toolbar), corner radii, border widths, the focus ring, and
     animation durations and easing;
   - one icon set with a fixed size and stroke (for example Lucide at 16px and 1.5px stroke), and
     one headless component library for menus, dialogs and tooltips (Radix Primitives, D-070), so later
     tasks don't each pick their own;
   - for each inspiration in WEB_UI.md §1 (DuckDB UI, Obsidian, VS Code, ADX, Claude Code), one
     line on what we take from it. If `docs/design/refs/` has reference screenshots, use them.
2. **Static mock for approval**: a single self-contained HTML file (`docs/design/mock/index.html`, no
   build step) showing the three-pane workspace from WEB_UI.md §4 with realistic content: a nested
   file tree with long names, a notebook with a Markdown cell, a DataScript cell, a diagnostic
   card, a timing line and a placeholder result grid; the Scratchpad empty state; and the
   "changed on disk" banner. Show it in both themes at 1280px and 1440px widths. **Stop here and
   ask the user to review the mock and `docs/design/DESIGN.md`.** Iterate until they approve, then record
   the chosen fonts, icon set and component library in DECISIONS.md.
3. **Tokens & theming in `web/`**: CSS custom properties for both themes, wired into the Tailwind
   config so components use semantic names (`bg-surface-1`, `text-muted`) instead of Tailwind's
   default palette. The theme comes from preferences (`GET /api/info`) and applies before first
   paint, with no flash of the wrong theme.
4. **Base components and a gallery**: `Button`, `IconButton`, `Kbd` (keycap hints such as `⌘↵`),
   `Splitter` (drag-resizable, keyboard accessible), `TreeRow`, `Banner`, `Toast`, `EmptyState`,
   `Tooltip`, `Menu`, `Dialog`, `TextInput`, `Badge`, and file-kind icons (notebook, script, data,
   folder, other). Each shows every state it has: default, hover, focus, active, disabled, plus
   loading and error where they apply. A dev-only gallery route (`/__gallery`, left out of the
   production build) shows every component in every state, in both themes.

## Design checklist
M4-02 and every later UI task (M4-15, M4-32, M4-09, M4-03, M4-04, M4-33, M4-14, M4-05, M4-16, M4-17) must also
meet this checklist; their task files point here.
- Only token colors: no default Tailwind palette (`blue-500`, `gray-*`) in components.
- Text and icons meet WCAG AA contrast in both themes.
- Icons all come from the chosen set, at the chosen size and stroke. No color emoji in UI chrome.
- Spacing and sizes fall on the 4px grid. Numbers in grids, counts and timings use tabular
  numerals.
- Every interactive element has hover, focus-visible, active and disabled states, and keyboard
  focus is always visible.
- Empty, loading and error states are designed, not left blank.
- Long names truncate at the end with an ellipsis (keeping file extension labels visible, D-070)
  and show the full name in a tooltip.
- Nothing shifts layout when sidebars open or close, or when content loads.
- Quiet chrome: cell action bars, drag handles and insert dividers appear on hover or focus only
  (WEB_UI.md §1).

## Acceptance criteria
- [x] `docs/design/DESIGN.md` and `docs/design/mock/index.html` exist, and the user has approved both (say so,
      with the date, in this file when marking the task done). Fonts, icon set and component
      library are recorded in DECISIONS.md. *Approved by the user on 2026-11-28; recorded as
      D-070 (Inter + JetBrains Mono, Lucide, Radix Primitives).*
- [x] The gallery shows every component above in every state, in both themes.
- [x] Playwright visual-regression baselines for the gallery in dark and light, using M4-21's
      harness.
- [x] Screenshots of the gallery and of the mock, in both themes at 1280px and 1440px, are attached
      to the PR description.
- [x] Design review: someone other than the agent that built it (the user, or a fresh agent
      session given only `docs/design/DESIGN.md`, the checklist and the screenshots) reviews the
      screenshots against the design checklist, and every finding is fixed or written under
      "Follow-ups". *Reviewed by a fresh independent design-review subagent; Tailwind cascade bugs
      (danger button `--error` text, disabled `ExtLabel`, 20px input clear button), loading button
      contrast, `rgba` swatch formatting, and full `DESIGN.md §3` type scale rows were fixed and
      re-verified.*
- [x] No CSP violations: fonts and icons load from `'self'`.

## Follow-ups
- (verified) `DATASCRIPT_CONFIG_DIR` isolation in `web/e2e/harness.ts` landed here to support
  zero-flash theme-persistence E2E tests (resolving M4-02's carried-over item from M4-21).
- Carried over to `M4-02`: `Select` component (first consumer: Save Scratchpad folder picker; also
  reused by M4-04's profiler sort).
- Carried over to `M4-03`: `SegmentedControl` component (first consumer: joined Chart | Table
  toggle).
