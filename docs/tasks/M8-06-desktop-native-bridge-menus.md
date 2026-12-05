# M8-06 — Desktop: native bridge, menus and dialogs

**Status:** todo
**Depends on:** M8-05, M4-05, M4-14
**Crates:** `datascript-desktop`, `web/`
**Diagnostic codes:** none

## Goal
Give the desktop app the native touches a user expects (menus with shortcuts, native save dialogs,
reveal in Finder/Explorer, links opening in the default browser) without changing how the UI talks
to the engine.

## Scope
- **`runtime.host`**: an optional object on the runtime (absent in `ds ui` and the WASM
  playground) with `openFolder()`, `revealInFileManager(path)`, `openExternal(url)` and
  `pickSavePath(suggestedName)`. Components check for it and hide or fall back when it is missing.
  It is separate from the engine-facing `Runtime` methods (guardrail 2, README § M8).
- **Menus** (Tauri menu API), mapped to existing UI commands from M4-05's command registry: File
  (New notebook, Open folder…, Open recent, Save, Close window), Edit (standard), View (theme,
  toggle panes), Run (Run cell, Run all, Cancel), Help (docs link, About). Platform conventions for
  the app menu on macOS. Accelerators must not clash with the editor's shortcuts (WEB_UI.md §5).
- **Export** (M4-14): use `pickSavePath` for the destination when `runtime.host` exists.
- **External links** in Markdown cells and docs open in the default browser, never in the app
  window.
- Document the bridge in WEB_UI.md §6.

## Acceptance criteria
- [ ] Unit tests in `web/` that components work with and without `runtime.host`.
- [ ] Every menu item triggers its command; manual check on macOS and Windows in the PR.

## Follow-ups
