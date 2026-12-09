# M8-14 — Desktop: closing windows without losing unsaved work

**Status:** todo
**Depends on:** M8-05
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
  Scratchpad, to confirm with an in-app dialog; close the window and stop the server once the page
  answers or a timeout passes. This adds a close-requested event the page answers to `runtime.host`.
  M8-06 adds the rest of the bridge; whichever of the two lands first creates the `runtime.host`
  object and the other reuses it. Use what M8-01 found about `pagehide` and
  `beforeunload`.
- Quitting the app (Cmd+Q, the last window on Windows/Linux, OS shutdown where Tauri reports it)
  runs the same handshake for every open workspace window.
- The dirty-Scratchpad dialog is an in-app dialog built from M4-22's components and meets
  [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes.
- `ds ui` keeps its `pagehide`/`beforeunload` behaviour unchanged.

## Acceptance criteria
- [ ] Closing a window with a pending auto-save keeps the edit (test with a short debounce, or a
      manual check written up).
- [ ] Closing with a dirty Scratchpad asks first; Cancel keeps the window open, Discard closes it.
- [ ] A page that never answers is closed after the timeout, and its server stops.
- [ ] Unit tests in `web/` for the close hook, with and without `runtime.host`.

## Follow-ups
