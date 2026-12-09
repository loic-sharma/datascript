# M8-14 — Desktop: closing windows without losing unsaved work

**Status:** todo
**Depends on:** M8-06
**Crates:** `datascript-desktop`, `web/`
**Diagnostic codes:** none

## Goal
Closing a workspace window or quitting the app must never drop an edit. In a browser, `ds ui`
relies on `pagehide` (flushing debounced auto-saves with `fetch(…, { keepalive: true })`) and
`beforeunload` (warning about a dirty Scratchpad) in `web/src/workspace/useSaveQueues.ts`. A native
window that closes and stops its server straight away can skip both.

## Scope
- **Closing with unsaved work:** intercept `WindowEvent::CloseRequested` (and app quit) and don't
  stop the server straight away. Ask the page to flush its pending saves and, for a dirty
  Scratchpad, to confirm with an in-app dialog. **Two phases:** a short timeout waits only for the
  page to acknowledge and flush; if the page answers that a confirmation dialog is open, the timeout
  is cancelled and Rust waits for the user's Cancel or Discard however long it takes. Only a page
  that never acknowledges (hung or crashed) is closed by the timeout. Then close the window and
  stop the server. This adds a close-requested event the page answers to `runtime.host`.
  It extends M8-06's `runtime.host` object. Use what M8-01 found about `pagehide` and
  `beforeunload`.
- **Files that can't be flushed:** `flushPendingSaveQueues` (`useSaveQueues.ts`) skips files in
  `conflict` or `error` and only reports that something is unsaved. The close dialog lists those
  files as well as a dirty Scratchpad, so closing never silently drops a conflicted or failed save.
- **No double prompt:** in the desktop app the in-app dialog replaces `beforeunload`'s browser
  prompt. Don't call `preventDefault()` in `beforeunload` when `runtime.host` exists, and close the
  window with `destroy()` once the user has confirmed, so WebView2/WebKitGTK never show a second
  "Leave site?" dialog.
- **Quitting the app** (Cmd+Q, the last window on Windows/Linux, OS shutdown where Tauri reports
  it): intercept `RunEvent::ExitRequested` with `api.prevent_exit()`, run the handshake for every
  workspace window (focusing any window that shows a dialog), and call `app.exit(0)` only if none
  was cancelled. M8-16 uses a custom Quit menu item for this, because Tauri's predefined Quit
  calls the native terminate and can skip the handshake.
- The dirty-Scratchpad dialog is an in-app dialog built from M4-22's components and meets
  [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes.
- `ds ui` keeps its `pagehide`/`beforeunload` behaviour unchanged.

## Acceptance criteria
- [ ] Closing a window with a pending auto-save keeps the edit (test with a short debounce, or a
      manual check written up).
- [ ] Closing with a dirty Scratchpad, or with a file in `conflict` or `error`, asks first; Cancel
      keeps the window open, Discard closes it. Only one dialog appears.
- [ ] A page that never answers is closed after the timeout, and its server stops; a page showing
      the confirmation dialog is never closed by the timeout.
- [ ] Unit tests in `web/` for the close hook, with and without `runtime.host`.

## Follow-ups
