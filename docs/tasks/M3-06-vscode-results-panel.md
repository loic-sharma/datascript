# M3-06 — VS Code: results panel

**Status:** done
**Depends on:** M3-05, M4-09, M4-03, M2-13
**Crates:** `datascript-lsp`, `datascript-engine` (Arrow output per result), `editors/vscode`, `web/`
**Summary:** Added `LimitedQueryStream::collect_arrow_ipc` in `datascript-engine`, `format: "arrow"` on `datascript/run` in `datascript-lsp` (10,000-row cap, D-066, no `DS5001`), opt-in `showSingleResultStatus` + `fillHeight` + `focusFailingSubTab` + `onExportChartFile` on `CellResultsView`, a Vite-built VS Code webview panel reusing `web/src/components/results/` and `DiagnosticCard`, `datascript.run.output` (`panel`/`terminal`) and `datascript.run.panelMaxRows` settings, and full Rust, Vitest, and VS Code E2E test coverage (D-078).

## Goal
Show Run results in a webview panel: a virtualized grid and, for `render`, the chart, reusing the
`web/src/components/results/` components from M4-09 and M4-03. The terminal output from M3-05 stays
available (D-054).

## Scope
- `datascript/run` gains a way to ask for data instead of text, e.g. `format: "arrow"`, returning
  each result as Arrow IPC with its `RenderSpec`. Follow the 10,000-row UI display limit decided in
  D-066 (closed Q-007).
- A setting chooses where results go: the terminal (M3-05) or the panel.
- The panel shows several results as compact sub-tabs as the web UI does (D-065, closed Q-004), and
  runtime errors as the web UI does.

## Acceptance criteria
- [x] Run shows the grid in the panel, and a chart for `render`.
- [x] Large results are truncated with a message, not buffered whole.
- [x] Cancellation and runtime errors work as in M3-05.
- [x] Still no Run in an untrusted workspace.

## Carried over
- [x] (from M3-05) In the editor, `datascript/run`'s text is word for word what `ds run` prints, so a cut table says `show them with --max-rows N` and `DS5001` says charts are not drawn "on the command line". When the panel adds a setting for where results go, decide whether the terminal output should name the `datascript.run.maxRows` setting and the panel instead (a `Frontend` variant in `datascript_engine::printer`, and a `DS5001` wording per frontend), and record it in DECISIONS.md.
- [x] (from M4-09) In the web UI, single-result cells render their `rows · duration · N sources` status line in `NotebookCanvas`'s cell header while `CellResultsView` only renders a status bar for multi-statement sub-tabs. Expose the single-result status bar from `web/src/components/results/` (e.g. an opt-in `showSingleResultStatus` prop on `CellResultsView` or a shared exported status component) so the standalone VS Code results webview shows row count, duration, and source count for single-result runs without changing the web UI cell-header layout, with a Vitest test asserting `result-source-count` is rendered.

## Follow-ups
- Shared Arrow schema column-mapping helper (`columns_from_arrow_schema` duplicated between `datascript-lsp` and `datascript-server`, plus `base64` crate consolidation): tracked in [M3-11](M3-11-shared-arrow-column-helper.md).
- D-066 **Sort in query** and streaming **Export full result** for the VS Code results panel (plus `jumpToSpan` panel E2E test): tracked in [M3-12](M3-12-vscode-panel-sort-export.md).
