# M4-04 — Web UI: Contextual Inspector — Result Profiler & Source Schema

**Status:** done — implemented collapsible Contextual Inspector with client-side Arrow Result Profiler (histograms, stacked shares, stats, search/sort, dynamic `rowLimit` truncation label) and Source Schema viewer (`Insert from '<rel>'`, `New preview cell`, `Describe`, host tables, live sync) plus Vitest, Playwright E2E, and Linux visual baselines.
**Depends on:** M4-09
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Populate the on-demand right-hand **Contextual Inspector** (DuckDB-style live Result Profiler and
Source Schema viewer, starting collapsed by default per
[WEB_UI.md §4.3](../WEB_UI.md#43-right-pane--contextual-inspector-collapsed-by-default)).
*(IDE completion, hover, signature help, server IDE endpoints, and host-table completion were split
out into [M4-33](M4-33-web-ide-completion.md) on 2026-11-30; Outline and Scope tabs follow in
M4-17. `/api/schema` already exists from M4-01, and `describe` landed in M2-23.)*

## Scope
- **Collapsible right-hand Contextual Inspector** (`web/`, starts collapsed per
  [WEB_UI.md §4.3](../WEB_UI.md#43-right-pane--contextual-inspector-collapsed-by-default); opens
  via `Cmd/Ctrl+Shift+B`, top-bar icon, file click, or grid column-header stats click).
- **Live Result Profile**: client-side profiling over loaded Arrow batches (distinct count, null %,
  distributions/histograms, search/sort, labelling `"of first {N} rows"` using the run's actual
  `rowLimit` when truncated per D-066).
- **Source Schema**: file and `--table` host-table columns & types plus **Insert `from '<rel>'`**
  (relative to the active notebook's parent directory), **New preview cell**, and **Describe**
  (`from <file> | describe`, since M2-23 is `done`).

## Acceptance criteria
- [x] Vitest unit tests for the client-side Arrow column profiler (including dynamic truncation
      labelling with both default and non-default `rowLimit`) and subfolder-relative `Insert from`
      paths.
- [x] Playwright tests verifying the right pane starts collapsed, opens on demand for Result
      Profile / Source Schema, updates across cells, and runs `Describe`.

## Carried over
- [x] (from planning, 2026-11-24) Add a **Describe** action to the schema browser that runs `from <file> | describe`, with a Playwright or Vitest test. *(M2-23 is `done`, so this is in scope here.)*
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Linux Playwright visual-regression baselines to the PR.
- [x] (from M4-28 planning, 2026-11-29) If M4-28 has landed, single-clicking a data file opens a data file tab as well as selecting it: keep showing the Source Schema for the data file behind the active data file tab (and for attached tables when selected), and update WEB_UI.md §4.1/§4.3 to match. Either way, keep the **Insert `from '<rel>'`** quick action: M4-28 removes double-click and the plus icon for data files, which leaves it as the only way to put a data file into a notebook. *(M4-28 has not landed yet; `Insert from '<rel>'` is present in Source Schema and M4-28 will handle data file tabs when it lands.)*

## Follow-ups
- (verified) Linux Playwright visual baselines generated via `update-web-snapshots.yml` (runs `46580386009` and `46589144534`) and inspected in both dark and light themes at 1280px and 1440px.
