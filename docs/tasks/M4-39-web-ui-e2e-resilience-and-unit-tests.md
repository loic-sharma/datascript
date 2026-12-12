# M4-39 — Web UI E2E resilience, multi-window sync, grid, and hook test gaps

**Status:** todo
**Depends on:** M4-36, M4-37
**Crates:** `web/` (plus `.github/workflows/ci.yml` for `build:vscode` / browser smoke)
**Diagnostic codes:** none.

## Goal
Close the high- and medium-severity test coverage gaps in `web/` identified in the December 2026
audit: real two-tab multi-window sync E2E, mid-stream export failure and backend cancellation E2E,
connection/error-recovery banners, `useCellExecution` and `ArrowResultsGrid` interactive/boundary
coverage, `ConfirmDeleteDialog` partial-delete UI, accessibility sweeps, and editor/runtime unit
edge cases.

## Scope

### High-priority E2E and UI workflow gaps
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
- [ ] **Core `useCellExecution.ts` orchestration and cache-overflow unit tests.**
      Expand `web/src/workspace/__tests__/useCellExecution.test.ts` and
      `useCellExecution.hook.test.ts` to cover all `applyRunEvent` transitions, `runAll` /
      `runCellAndBelow` shared `nowMicros` clock (`D-015`) and stop-on-first-failure, re-running
      a running cell cancelling the prior run, `cancelTarget` batch behavior,
      `MAX_CACHE_ENTRY_BYTES` (`>8 MiB`) `tooLargeToCache` skipping `putCachedOutput`, early
      synchronous `onEvent` replay, and unmount cancellation.
- [ ] **`ArrowResultsGrid.tsx` and `arrowFormat.ts` interaction and edge-value tests.**
      Add component/unit tests and E2E assertions for 50+-column horizontal virtualization,
      pointer-drag column resize + double-click width reset, `Cmd/Ctrl+C` keyboard copy,
      `copy-table-button` sorted TSV clipboard output, 0-row and 0-column Web UI states
      (`"Query returned no columns."`), and `NaN` / `±Infinity` / `-0` / embedded `\t` / `\n` /
      `<script>` formatting, sorting, and TSV escaping.
- [ ] **`ConfirmDeleteDialog` partial-delete (`409 PartialDeleteError`) UI.**
      Add a jsdom component test (or Playwright route-mocked `409` test) for
      `web/src/workspace/Dialogs.tsx` verifying `confirm-delete-partial-details` renders both
      `Deleted (N)` and `Remaining (M)` lists, hides `confirm-delete-submit`, relabels Cancel to
      Close, and focuses Close.

### Medium and low frontend gaps
- [ ] **Broader `@axe-core/playwright` accessibility checks.**
      Extend `AxeBuilder` checks beyond the dark-theme File Explorer sidebar to cover both dark
      and light themes across `/__gallery` (`design-system.spec.ts`), the results grid &
      fullscreen overlay (`results-grid.spec.ts`), inspector (`inspector.spec.ts`), and
      modals/dialogs (`shortcuts-command-mode.spec.ts`).
- [ ] **CodeMirror IDE (`cmIde.ts`) resilience, sanitization, and inert-mode unit tests.**
      Add jsdom `EditorView` unit tests in `web/src/editor/__tests__/cmIde.test.ts` covering
      completion/hover/signatureHelp HTTP `500`/timeout/abort resilience, `retrigger` folder
      drilldown, LSP snippet tabstop insertion, hostile Markdown sanitization in tooltips, and
      `clearDsIdePopups` + inert-mode toggle when switching cell kind DataScript <-> Markdown.
- [ ] **`useCellExport.ts`, `IndexedDbOutputCache`, and `ServerRuntime` defensive edge cases.**
      - `useCellExport.test.ts`: superseded overlapping attempt (`attemptSeqRef`), non-diagnostic
        `RuntimeError` fallback (`429`/`500`), missing `exportSnapshot` no-op, unmount cleanup.
      - `outputCache.test.ts`: `openKeyCursor(null, "prev")`, `onblocked`, and `onversionchange`
        handling for `IndexedDbOutputCache`.
      - `serverRuntime.test.ts`: `Blob` and `Uint8Array` binary WS frames, export listener TTL
        pruning, `dispose()` terminating active runs with subsequent `run()` delivering
        `{ type: "error", error: "Runtime has been disposed" }` via `onEvent` (and
        `exportResult()` rejecting with `RuntimeError("disposed", ...)`), and `>8 MiB`
        `putCachedOutput` skip.
- [ ] **Playwright hygiene and CI checks.**
      Replace non-debounce fixed `page.waitForTimeout(...)` calls with deterministic assertions,
      add a fast `npm run build:vscode` check to the `web` CI job in `.github/workflows/ci.yml`,
      and evaluate/add a lightweight Firefox/WebKit smoke project for core flows (`smoke.spec.ts`,
      `results-grid.spec.ts`, `export.spec.ts`).
- [ ] **Low-priority component and helper unit tests.**
      - `ThemeProvider.tsx` / `theme.ts`: live `matchMedia` `"change"` switching when
        `preference === "system"`, `useTheme()` outside provider throwing, and `localStorage`
        `SecurityError` fallback.
      - New `DiagnosticCard.test.tsx`: Copy button feedback + clipboard rejection, `canJump`, and
        `computeSuggestionPreview` bounds.
      - `ChartResultsView.tsx` (`streaming={true}` placeholder), `KpiCardView.tsx` (NULL tile
        `aria-disabled` no-op + `execCommand("copy")` fallback), `clipboard.ts` focus preservation.
      - `sanitizeMarkdown.test.ts`: `mailto:` and `#anchor` stripping `target`/`rel`, and
        arbitrary non-`language-*` `class` stripping.

### Out of scope
- VS Code webview frontend tests (`web/src/vscode/`, owned by
  [M3-14](M3-14-vscode-webview-trust-and-grammar-tests.md)).
- `WasmRuntime` UI integration ([M5-03](M5-03-wasm-playground.md)).

## Acceptance criteria
- [ ] `npm run typecheck`, `npm run test:unit`, `npm run build:vscode`, and `npm run test:e2e`
      pass in `web/`.
- [ ] No new unconditional `test.skip` or flaky fixed sleeps are introduced.

## Follow-ups
