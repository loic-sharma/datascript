# M4-09 — Web UI: cell execution, virtualized Arrow results grid & multi-result tabs

**Status:** done — Wired `WS /api/ws` cell execution, cancellation, and live workspace sync in `ServerRuntime`, built the decoupled `web/src/components/results/` virtualized Arrow grid with multi-statement sub-tabs and truncation-aware Sort-in-query, and completed all 8 carried-over items from M2-03, M4-02, M4-22, and M4-32.
**Depends on:** M4-32, M4-10
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Wire cell execution over M4-10's WebSocket (`ServerRuntime.run`) and build the decoupled
`web/src/components/results/` package (reused directly by VS Code's M3-06 results webview)
implementing the virtualized Arrow grid, multi-statement sub-tabs (D-065),
and truncation-aware sorting + **Sort in query** (D-066; export is M4-14,
[WEB_UI.md §3–§4.2](../WEB_UI.md#42-center-pane--notebook-canvas)).

## Scope
- **Execution & staleness** (moved from M4-02 so M4-02 and M4-10 can run in parallel):
  `ServerRuntime.run`/cancel over `WS /api/ws`; Run cell (`Cmd/Ctrl+Enter`), Run & advance
  (`Shift+Enter`), Run statement at cursor (`Cmd/Ctrl+Alt+Enter` / gutter button), Run cell &
  below / Run all (one shared `nowMicros`, stopping at the first failing cell), Cancel
  (`Cmd/Ctrl+.` / Stop button), per-result status line (`rows · duration · N sources`),
  upstream-`let` Stale badge (own source plus every upstream `let`, the same `let`s a run compiles), `let`-only validation line (`DS0004` suppressed), and `DS1085`
  cards whose secondary label jumps to the upstream cell.
- **Live workspace sync** (needs M4-10's watcher): implement `Runtime.subscribeWorkspace` in
  `ServerRuntime` over `WS /api/ws` file-change events; refresh the file tree on additions,
  renames, and deletions; and show the "changed on disk" banner as soon as the open file changes
  externally, ignoring the server's own saves
  ([WEB_UI.md §4.1](../WEB_UI.md#41-left-pane--working-directory-tree--attached-tables)).
- **Virtualized Arrow grid** (`apache-arrow` + `@tanstack/react-virtual`):
  - Row index gutter, compact monochrome column headers (type glyph + subtle null indicator whose
    click opens the right-hand profiler), italic `NULL` cell styling, column resizing, click-to-copy
    cell/row, and fullscreen expand.
- **Multi-statement sub-tabs** (D-065):
  - Compact output sub-tabs (`Result 1`, `Result 2`, …, or `render` title) whenever a cell run
    produces more than one result.
- **Truncation UX & "Sort in query"** (D-066):
  - `DS4060` truncation notice and client-side sort label using the run's actual `rowLimit`
    (`"Showing first {N} rows"` / `"sorted first {N} rows"`).
  - Column-header **Sort in query** action that inserts `| sort by <col> desc` (or `asc`, always
    explicit so `DS2103` never fires, D-005) **before any trailing `| render ...`** or updates an
    existing `sort` in place, then re-runs over all rows.

## Acceptance criteria
- [x] Vitest unit tests for upstream-`let` staleness fingerprinting, Run-statement-at-cursor
      selection, Arrow cell formatting, "Sort in query" rewrites (including a query
      ending in `| render timechart`, updating an existing `sort`, and explicit `asc`/`desc`),
      and dynamic truncation labels with a non-default `rowLimit`.
- [x] Playwright test against `ds ui` verifying Run / Run all / Cancel, `let`-only cell showing no
      `DS0004` warning, `DS1085` jump, virtualized scrolling, multi-statement sub-tabs (each with
      its own source count), truncation banner + "Sort in query", live tree refresh after a file is added and
      deleted on disk, the "changed on disk" banner appearing without a save after an external
      edit, and **no** banner after the server's own auto-save.

## Carried over
- [x] (from M2-03) If M2-03 is done, `dynamic` values exist: show them in the grid as JSON text,
      collapsed when long, with a Vitest test. (If M2-03 lands after this task, M2-03 does it.)
- [x] (from M4-02) The Scratchpad quick-preview strip's **Preview** action only inserts `from '<relpath>' | take 100` in M4-02; make it also run the cell immediately (WEB_UI.md §2).
- [x] (from M4-02) Add the UI for changing the per-workspace `row_limit` preference (persisted with `Runtime.updatePrefs`, WEB_UI.md §3 "Result size limits") next to where truncated results are shown.
- [x] (from M4-02) Support an optional `keepalive` flag on `Runtime.writeFile` / `FileSaveQueue.flush` and pass it from `pagehide` unload flushes so browsers do not cancel in-flight saves during unload; fall back to a regular request when the serialized body exceeds the 64 KB `fetch(..., { keepalive: true })` limit.
- [x] (from M4-22) Tabs land in M4-02 (D-069). Keep each tab's cell outputs alive when switching tabs, with a Playwright test: run a cell in one notebook, switch to another tab and back, and the output is still there.
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.
- [x] (from M4-32) Track the last `diagnostics` array pushed into each `CodeMirrorEditor` (e.g. a `Map<editorId, readonly CellDiagnostic[]>` alongside `stateCache`) so switching tabs and back after a failed `/api/check` skips re-dispatching stale raw offsets over CodeMirror's transaction-mapped lint ranges, with a Playwright regression test.
- [x] (from M4-32) When an **Apply fix** suggestion spans multiple cells (`handleApplyFix`), compute the focus target once (the diagnostic's own cell, or the first edited cell) and pass `{ focus: false }` to `applyEdits` on other cells so focus stays on the originating cell rather than jumping to the last edited cell, with a unit or Playwright test.

## Follow-ups
- Informational: `web/src/components/results/` and `web/src/components/diagnostics/` have zero imports from `workspace/` or `editor/` / `@codemirror/*` so VS Code's M3-06 results webview can import them directly.
- Informational: Clicking a column's null indicator (`∅`) opens the right-hand Inspector pane with the selected column summary; full distribution profiling is already scoped to M4-04.
- Informational: `keepalive: true` on `beforeunload`/`pagehide` unload flushes applies to writes initiated by the unload flush (within the cumulative 64 KiB budget); a regular `PUT` already in flight before unload is intentionally not re-sent concurrently to preserve `FileSaveQueue`'s single-`PUT`-in-flight invariant.
- Handed to **M4-16**: close the cold-start race between the initial `GET /api/files` tree scan and the first `WS /api/ws` open without double-scanning on normal startup.
- Handed to **M3-06**: expose the single-result status bar (`rows · duration · N sources`) from `web/src/components/results/` for standalone VS Code webview reuse (keeping the web UI's cell-header layout unchanged).
