# M4-39 — Web UI Playwright E2E, accessibility, and CI test gaps

**Status:** todo
**Depends on:** M4-36, M4-37
**Crates:** `web/` (`web/e2e/`), `.github/workflows/ci.yml`
**Diagnostic codes:** none.

## Goal
Close the Playwright E2E, accessibility, and CI test gaps in `web/` identified in the December
2026 audit: real two-tab multi-window sync, mid-stream export failure, session/connection error
recovery, real backend query cancellation, grid E2E interactions, broader `@axe-core/playwright`
sweeps, and CI/flake hygiene.

## Scope

### High-priority E2E workflow gaps
- [ ] **Multi-window live sync and rename remapping E2E (`web/e2e/`).**
      Add a Playwright test with two `context.newPage()` tabs signed into the *same* `ds ui`
      server verifying: saving in Window A produces no self-echo conflict banner in A while
      Window B updates its file tree and shows a conflict banner on concurrent edits; renaming an
      open notebook or parent folder in A remaps the open tab in B; deleting in A reflects in B
      (`serverRuntime.ts`, `useWorkspaceSync.ts`).
- [ ] **Mid-stream export failure (`WS exportFailed`) E2E (`web/e2e/export.spec.ts`).**
      Run a query that streams initial rows (`200 OK`) and hits `DS4003` past `row_limit`, click
      Export CSV, and assert download failure + `export-error-footer` showing the `DS4003`
      `DiagnosticCard` with working dismiss (`useCellExport.ts`, `CellResultsView.tsx`).
- [ ] **Session/connection error banners and WS disconnect recovery (`WorkspaceShell.tsx`, `FileTreePane.tsx`).**
      Add Playwright tests (using `page.route` / server stop) covering `/api/info` `401`/`500`
      error banner + Retry recovery, `/api/files` `500` `treeError` banner + Retry recovery,
      `/api/prefs` failure toast, and WS disconnect mid-run surfacing
      `"Connection to ds ui closed before query finished"` in `cell-run-error` and recovering on
      the next run.
- [ ] **Real backend query cancellation and `Cmd/Ctrl+.` shortcut E2E (`web/e2e/results-grid.spec.ts`).**
      Supplement the existing mocked-WS cancel test with a real `ds ui` cancellation test over WS
      exercising both the Stop button and `Cmd/Ctrl+.`, plus cancelling mid-`Run all` batch and
      asserting subsequent cells do not execute (`useCellExecution.ts`, `useGlobalShortcuts.ts`).
- [ ] **`ArrowResultsGrid` E2E assertions for wide tables and table TSV copy (`web/e2e/results-grid.spec.ts`).**
      Add E2E assertions covering horizontal scrolling over a wide 50+-column result table and
      clicking `copy-table-button` to verify sorted TSV clipboard output.

### Medium accessibility, hygiene, and CI gaps
- [ ] **Broader `@axe-core/playwright` accessibility checks.**
      Extend `AxeBuilder` checks beyond the dark-theme File Explorer sidebar to cover both dark
      and light themes across `/__gallery` (`design-system.spec.ts`), the results grid &
      fullscreen overlay (`results-grid.spec.ts`), inspector (`inspector.spec.ts`), and
      modals/dialogs (`shortcuts-command-mode.spec.ts`).
- [ ] **Playwright hygiene and CI checks.**
      Replace non-debounce fixed `page.waitForTimeout(...)` calls with deterministic assertions,
      add a fast `npm run build:vscode` check to the `web` CI job in `.github/workflows/ci.yml`,
      and evaluate/add a lightweight Firefox/WebKit smoke project for core flows (`smoke.spec.ts`,
      `results-grid.spec.ts`, `export.spec.ts`).

### Out of scope
- Web UI Vitest unit and component tests ([M4-40](M4-40-web-ui-unit-and-component-tests.md)).
- VS Code webview frontend tests (`web/src/vscode/`, owned by
  [M3-14](M3-14-vscode-webview-trust-and-grammar-tests.md)).
- `WasmRuntime` UI integration ([M5-03](M5-03-wasm-playground.md)).

## Acceptance criteria
- [ ] `npm run typecheck`, `npm run build:vscode`, and `npm run test:e2e` pass in `web/`.
- [ ] No new unconditional `test.skip` or flaky fixed sleeps are introduced.

## Follow-ups
