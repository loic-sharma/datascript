# M3-14 — VS Code extension security, webview bridge, unit suite, and grammar tests

**Status:** done — hardened `resolveServerPath`/server `cwd` in Restricted Mode, fixed `Runner.statementAt` same-line offsets, `datascript-notebook.tmLanguage.json` 6+-fence closing, and corrupt Arrow IPC decoding, and added VS Code unit, metadata, grammar, webview bridge, and trusted/untrusted E2E tests.
**Depends on:** M3-06, M3-10
**Crates:** `editors/vscode`, `web/` (`web/src/vscode/` only)
**Diagnostic codes:** none.

## Goal
Close the critical security and zero-coverage gaps in the VS Code extension and its webview
bridge uncovered by the December 2026 audit: `exportFile` path-traversal sanitization and
webview→host handlers, Restricted Mode trust elevation and `resolveServerPath`, a dedicated unit
test suite for `editors/vscode/src/*.ts`, frontend webview bridge tests in `web/src/vscode/`,
and a TextMate 6+-fence closing bug.

## Scope

### Critical security and webview-bridge gaps
- [x] **VS Code webview-to-host bridge (`resultsPanel.ts` and `run.ts`).**
      Add unit tests (mocked `vscode`) for `ResultsPanelManager` (`editors/vscode/src/resultsPanel.ts`)
      and `Runner` (`editors/vscode/src/run.ts`) covering all untested message types:
      - `exportFile` / `saveExportedFile`: path-traversal sanitization (`../../etc/passwd`,
        `..\\a.svg`, `.`, `..`), SVG/PNG dialog filters, base64 decoding, user-cancelled save
        dialog, and `fs.writeFile` error toast,
      - `cancel` button forwarding to active run cancellation,
      - `changeRowLimit`: valid Global config update, invalid payload rejection (`0`, `1_000_001`,
        `1.5`), and error rollback,
      - `jumpToSpan`: revealing the target span, preserving `currentDocumentUri` while a newer
        run is in flight, rejecting `NaN`/`Infinity` in `resultsPanel.ts`, and clamping
        negative/zero spans to line/column `0` in `Runner.jumpToSpan`,
      - malformed / unknown message rejection.
      Add an E2E check in `editors/vscode/test/e2e/suite/trusted.test.ts` verifying
      config-to-webview row-limit sync (`datascript.run.panelMaxRows` -> `rowLimitChanged`), or
      full `changeRowLimit` round-trip if a `DataScriptApi` test hook is added (`jumpToSpan` E2E
      is tracked in [M3-12](M3-12-vscode-panel-sort-export.md)).
- [x] **Restricted Mode trust elevation (`onDidGrantWorkspaceTrust`) and `resolveServerPath`.**
      In `editors/vscode/src/extension.ts`:
      - Verify and harden `resolveServerPath`: cover `~`, `~/...`, `~\...`, bare `'ds'`, and
        relative paths with/without a workspace folder — ensure a relative user-level
        `datascript.server.path` does not silently resolve into an untrusted `workspaceFolders[0]`
        in Restricted Mode.
      - Add a unit test firing `onDidGrantWorkspaceTrust` asserting `stop()` followed by `start()`
        with `{ syntaxOnly: false }`.

### High-priority extension and webview frontend gaps
- [x] **`Runner` and extension lifecycle edge flows (`editors/vscode/src/run.ts`, `extension.ts`).**
      Add unit tests (and targeted `trusted.test.ts` E2E checks where appropriate) for:
      - `outcome: 'refused'` (`showRunRefused` in panel, red `error:` in terminal),
      - cross-document panel run superseding (`activePanelRunId` ensuring stale `runCancelled`
        from doc A does not clobber doc B),
      - `runFile` / `runStatement` invoked on a non-DataScript active editor (e.g., `.md`) or
        with no active editor,
      - `restartServer` / `deactivate` calling `stop() -> runner.cancelAll()` on in-flight runs,
      - `datascript.cancelRun` in terminal output mode,
      - `configuredPanelMaxRows` fallback to `DEFAULT_PANEL_MAX_ROWS` (`10_000`) for `0`, `-1`,
        and non-integers, plus upper clamping to `1_000_000` for values `> 1_000_000`,
      - non-`ENOENT` server start error toast with `'Open Settings'` / `'Show Log'` actions,
      - fix `Runner.statementAt` (`editors/vscode/src/run.ts`) to compare character offsets as
        well as line numbers when two query statements share a single line, and add a regression
        test covering a cursor inside the second statement.
- [x] **VS Code webview frontend bridge (`web/src/vscode/`).**
      Expand `web/src/vscode/__tests__/ResultsWebviewApp.test.tsx` to cover:
      - outbound `postMessage({ type: "changeRowLimit", ... })` when changing row limit,
      - outbound `postMessage({ type: "exportFile", ... })` when triggering PNG/SVG chart export,
      - graceful `status: "error"` + `transportError` (`web/src/vscode/convert.ts`) on invalid
        base64 or truncated/corrupt Arrow IPC bytes,
      - `MutationObserver` updating `<html data-theme>` when `document.body.className` toggles
        between `vscode-dark`, `vscode-light`, and `vscode-high-contrast-light`.

### Medium and low extension and grammar gaps
- [x] **Dedicated VS Code unit suite and broader E2E provider smoke coverage.**
      - Add `editors/vscode/test/unit/*.test.ts` wired into `npm run test:unit` (today `test:unit`
        only runs `runTests.test.ts`).
      - Add a `trusted.test.ts` smoke test invoking VS Code's `definition`, `references`,
        `rename`, `codeAction`, `documentSymbol`, `signatureHelp`, and `semanticTokens` providers
        on a `.ds` document, and an `untrusted.test.ts` check verifying syntax-only completion/
        hover/quick-fixes work in Restricted Mode.
- [x] **Fix and test TextMate notebook 4+-tilde / 5+-backtick fences.**
      In `editors/vscode/syntaxes/datascript-notebook.tmLanguage.json` (`fenced_ds_backtick_5plus`,
      `fenced_ds_tilde_5plus`), restructure the nested rules (both the inner `begin` and `while`
      patterns hardcode `{5,}`, and TextMate cannot backreference a parent rule's `\2` inside a
      child rule) so a 5-backtick/tilde line inside a 6+-backtick/tilde fence does not
      prematurely terminate embedded DataScript scopes while the outer fence remains open. Add
      cases in `editors/vscode/test/grammar/grammar.test.ts` for 4-tilde, 5-backtick/tilde, and
      6-backtick/tilde fences containing a 5-char line.
- [x] **Static JSON metadata validation.**
      Add a Mocha test validating JSON syntax and required fields for
      `editors/vscode/snippets/datascript.code-snippets` and
      `editors/vscode/*language-configuration.json`.

### Out of scope
- Running Electron VS Code E2E on macOS/Windows CI.
- Sort-in-query, full-result CSV/NDJSON export, and the `jumpToSpan` diagnostic-card E2E test in
  `trusted.test.ts` ([M3-12](M3-12-vscode-panel-sort-export.md)).

## Acceptance criteria
- [x] `npm run typecheck`, `npm run test:grammar`, `npm run test:unit`, and `npm run test:e2e`
      pass in `editors/vscode/`.
- [x] `npm run test:unit` passes in `web/`.
- [x] The 6+-fence TextMate test fails before the grammar fix and passes after.

## Follow-ups
