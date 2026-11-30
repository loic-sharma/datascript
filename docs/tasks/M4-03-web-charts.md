# M4-03 — Web UI: charts from `RenderSpec` (Apache ECharts)

**Status:** done — Tree-shaken Apache ECharts renderer for all 9 `RenderSpec` kinds, custom KPI `card` view, `SegmentedControl` Chart/Table toggle, PNG/SVG export, fullscreen modal, quiet `Visualize` helper, graceful degradation for >500 series / empty / invalid data, and Linux visual-regression baselines.
**Depends on:** M4-09, M1-10
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Draw every render kind from [LANGUAGE.md §6](../LANGUAGE.md#6-render) from a `RenderSpec` using
tree-shaken **Apache ECharts** (D-063) plus a custom KPI component for `card`, with a Chart/Table
toggle and reusable exports in `web/src/components/results/` for VS Code's M3-06 results panel
([WEB_UI.md §4.2](../WEB_UI.md#42-center-pane--notebook-canvas)).

## Scope
- Implement `RenderSpec` → ECharts mapping for all 9 kinds (`table`, `timechart`, `linechart`,
  `areachart`, `barchart` horizontal, `columnchart` vertical, `piechart`, `scatterchart`, `card`),
  honoring `x`, `y`, multi-column `series`, `title`, `xtitle`, `ytitle`, `legend`, `ymin`, `ymax`,
  and `stacking`.
- Default `| render` queries to Chart view with a Chart/Table toggle, fullscreen expand, zoom/hover
  tooltips, PNG export (Canvas) and SVG export (off-screen `SVGRenderer` re-render), and matching dark/light themes; keep plain table queries in Table view
  with a quiet **Visualize (`| render`)** helper that appends a starter `| render ...` line (D-064).
- Gracefully degrade unrenderable inputs (e.g. >500 distinct series, empty or all-null series) with
  a clear message and one-click switch to Table view.

## Acceptance criteria
- [x] Unit tests for `RenderSpec` → ECharts option generation and series-limit / empty-data guards.
- [x] Playwright visual regression tests (dark & light themes) for every render kind using fixture
      queries.
- [x] A spec that is valid but unrenderable (e.g. 10k series) degrades immediately with a message,
      not a hang.

## Carried over
- [x] (from M4-22) Add a `SegmentedControl` component (matching the mock's joined Chart | Table
      toggle) to `web/src/components/ui/` and `/__gallery`.
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.

## Follow-ups
- Informational: Reusable chart/KPI/option/theme/visualize exports live in `web/src/components/results/` with zero imports from `workspace/`, `editor/`, or `@codemirror/*` (enforced by unit test) for M3-06 reuse.
- Informational: Linux Playwright visual baselines for all 9 render kinds, dark/light workspace screens (1280px and 1440px), and the updated `/__gallery` (`SegmentedControl`) were generated via `update-web-snapshots.yml` (run `46370698456`).
