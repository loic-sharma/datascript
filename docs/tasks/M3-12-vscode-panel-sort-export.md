# M3-12 — VS Code results panel: Sort in query and Export full result (D-066)

**Status:** todo
**Depends on:** M3-06, M4-14
**Crates / packages:** `datascript-lsp`, `editors/vscode`, `web`
**Diagnostic codes:** none

## Goal
[D-066](../DECISIONS.md) specifies that every interactive UI runtime whose results are capped at
`10,000` rows (`ds ui`, VS Code M3-06 results panel, and WASM M5) offers **Sort in query** on
column headers and **Export full result** in the grid footer when a result is truncated. M3-06
landed the core results panel (`ArrowResultsGrid`, `ChartResultsView`, `DS4060` truncation, and
the row-limit picker); this task wires up **Sort in query** and streaming **Export full result**
for the VS Code results panel.

## Scope
- **Sort in query (`onSortInQuery`):**
  - Pass `onSortInQuery` from `web/src/vscode/ResultsWebviewApp.tsx` to `CellResultsView` and post
    a `sortInQuery` message to the VS Code extension host.
  - Reuse the statement-level `| sort by <col> asc/desc` rewrite helper (`web/src/components/results/sortInQuery.ts`)
    or equivalent host edit to apply a `WorkspaceEdit` to the source `.ds`/`.dsnb` document and
    optionally re-run the statement.
- **Export full result:**
  - Add a streaming export path for `datascript-lsp` (or reuse `datascript_engine::writers` via a
    custom LSP request writing directly to a user-chosen path from `vscode.window.showSaveDialog`,
    using the immutable run-time document snapshot and `nowMicros` per D-015/D-066).
  - Support CSV and NDJSON (matching the streaming writers available in `datascript_engine::writers`,
    plus any additional formats landed by M2-26/M2-27/M2-28/M2-47).
  - Wire the export handler into `ResultsWebviewApp` and `CellResultsView` so truncated and
    non-truncated results can export full results without buffering in webview memory.
- **Tests:**
  - Vitest unit tests in `web/src/vscode/__tests__/ResultsWebviewApp.test.tsx` for `sortInQuery`
    and full-result export messages.
  - Rust integration tests in `crates/datascript-lsp/tests/lsp.rs` for streaming full export
    (including truncation-free export beyond `panelMaxRows`, cancellation, and `.dsnb` support).
  - VS Code E2E tests in `editors/vscode/test/e2e/suite/trusted.test.ts`.

## Acceptance criteria
- [ ] Truncated results in the VS Code results panel offer **Sort in query** on column headers,
      rewriting the query in the active `.ds` or `.dsnb` editor cleanly.
- [ ] Results in the VS Code results panel offer **Export full result** (CSV, NDJSON, and any
      other streaming writers available), streaming all rows directly to disk via VS Code's save
      dialog without applying the display row cap or buffering the full result in the webview.
- [ ] Export uses the run-time snapshot and `nowMicros` clock (D-015, D-066) and supports
      cancellation.

## Carried over
- [ ] (from M3-06) Add a VS Code E2E test in `editors/vscode/test/e2e/suite/trusted.test.ts` that
      exercises clicking a diagnostic card in the results panel and verifies the editor jumps to
      the diagnostic's file, line, and column (`jumpToSpan`).

## Follow-ups
