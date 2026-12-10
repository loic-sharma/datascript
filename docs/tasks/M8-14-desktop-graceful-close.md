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
- **Await, then re-check.** `flushPendingSaveQueues()` (`useSaveQueues.ts`) starts flushes
  without awaiting them. The close handshake awaits every flush it starts *and* any save already
  in `saving`, then re-checks every queue: a file that was dirty when Close was clicked can end in
  `conflict` (`409`) or `error`, and must then be listed in the dialog rather than dropped.
- **No double prompt:** in the desktop app the in-app dialog replaces `beforeunload`'s browser
  prompt. Skip `preventDefault()` in `beforeunload` only once the close handshake has approved the
  close, and close the window with `destroy()`, so WebView2/WebKitGTK never show a second
  "Leave site?" dialog. Until then `beforeunload` still guards a reload (`Cmd/Ctrl+R`, `F5`);
  alternatively disable reload in the desktop webview and say so.
- **Quitting the app** goes through one shared `request_quit()` flow: run the handshake for every
  workspace window (focusing any window that shows a dialog); if none is cancelled, set an
  `approved_exit` flag and call `app.exit(0)`. Callers: M8-16's custom Quit menu item (Tauri's
  predefined Quit calls the native terminate and can skip the handshake), and, on Windows/Linux,
  `RunEvent::ExitRequested` while workspace windows remain (prevent it, then call
  `request_quit()`).
- **`ExitRequested` rules**, so this doesn't fight M8-05's macOS keep-alive or loop on itself:
  - let it through whenever `approved_exit` is set (the `app.exit(0)` above raises it again with
    `code: Some(0)`);
  - on macOS with `code: None` (the last window closed), only keep the app alive, as M8-05 does;
    never call `app.exit` from there.
  - Note in the task file what M8-01 or manual testing finds for macOS Dock-menu Quit and OS
    shutdown (`applicationShouldTerminate:`), which don't always reach `ExitRequested` in Tauri 2.
- The dirty-Scratchpad dialog is an in-app dialog built from M4-22's components and meets
  [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes.
- `ds ui` keeps its `pagehide`/`beforeunload` behaviour unchanged.

## Acceptance criteria
- [ ] Closing a window with a pending auto-save keeps the edit (test with a short debounce, or a
      manual check written up).
- [ ] Closing with a dirty Scratchpad, or with a file in `conflict` or `error`, asks first; Cancel
      keeps the window open, Discard closes it. Only one dialog appears.
- [ ] On macOS, closing the last window keeps the app running; Quit with no unsaved work exits
      once, without a loop.
- [ ] A page that never answers is closed after the timeout, and its server stops; a page showing
      the confirmation dialog is never closed by the timeout.
- [ ] Unit tests in `web/` for the close hook, with and without `runtime.host`.

## Carried over
- [ ] (from M8-01) Confirmed empirically on both macOS WKWebView and Windows WebView2: neither `beforeunload` nor `pagehide` (`fetch(..., { keepalive: true })`) fires when a native window closes via `close()` or `destroy()`, so the two-phase `WindowEvent::CloseRequested` + `runtime.host` handshake is required. Note also that on WebView2, clicking a `mailto:` link without `target="_blank"` fires `beforeunload` before `on_navigation` denies it (M8-06 intercepts `mailto:` clicks / adds `target="_blank"` so keeping `beforeunload` active to guard reloads won't show a spurious prompt).

## Follow-ups
