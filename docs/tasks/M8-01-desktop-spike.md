# M8-01 — Spike: Tauri 2 window over the in-process `ds ui` server

**Status:** todo
**Depends on:** M4-09
**Crates:** `spikes/tauri-desktop` (throwaway; not a workspace member)
**Diagnostic codes:** none

## Goal
Prove that D-080's first phase works before any real desktop code is written: a Tauri 2 app starts
`datascript_server::BoundServer` on its own tokio runtime and opens a window at `launch_url()`, and
the existing `web/` UI and `ServerRuntime` work in it unchanged on macOS (WKWebView), Windows
(WebView2) and Linux (WebKitGTK). Write the findings down so M8-03…M8-07 can rely on them.

## Scope
- A minimal Tauri 2 app under `spikes/tauri-desktop/` (like `spikes/datafusion-wasm/`), path-depending
  on `datascript-server` and `datascript-engine`. Hard-coded workspace folder is fine.
- Check, on each OS, and record pass/fail with notes:
  - **Sign-in:** the `?token=` exchange sets the `HttpOnly; SameSite=Strict` `ds_session_<port>`
    cookie and later requests carry it.
  - **CSP:** the server's `CONTENT_SECURITY_POLICY` loads the SPA, CodeMirror, ECharts and the
    Arrow grid with no violations in the webview console.
  - **Origin checks:** mutating routes accept the webview's `Origin` (`http://127.0.0.1:<port>`).
  - **Streaming runs:** `WS /api/ws` Arrow batch frames arrive; a large result scrolls in the grid;
    cancel works; file-change events reach the UI.
  - **Browser storage:** confirm that the theme still survives a relaunch (it comes from server
    prefs via `data-theme-pref`; `localStorage` is only a fallback) and that origin-keyed storage
    is otherwise lost when the port changes. A stable port would still need a random fallback on
    collision, so it can't be relied on; note whether it's worth having anyway.
  - **Native calls from a localhost page:** expose one trivial Tauri command (e.g. open a folder
    picker) to the `http://127.0.0.1:<port>` page, and one to a page loaded from the app's own
    bundled assets (`tauri://`/`http://tauri.localhost`). Record what each needs and which Tauri
    warns about. Input for M8-05 and M8-06. In particular:
    - Invoke the command **with the server's `CONTENT_SECURITY_POLICY` active** (`connect-src
      'self'`). Tauri only rewrites CSP for its own asset protocol, not for responses from axum,
      and its IPC uses custom-protocol requests (`ipc://localhost` / `http://ipc.localhost`) on
      some platforms. Say whether the CSP has to allow the IPC origin, and add it in the desktop
      build only if so.
    - Scope the capability to the window's exact origin (`http://127.0.0.1:<port>/*`) with Tauri's
      per-window runtime capabilities, not a static `http://127.0.0.1:*` wildcard, and add an
      `on_navigation` guard so a workspace window cannot navigate off its own origin (another local
      server on `127.0.0.1` would otherwise inherit native access).
  - **Downloads:** check whether `<a download>` of `/api/export/<ticket>`-style URLs (M4-14) works in
    each webview, and whether `WebviewWindowBuilder::on_download` can show a native save dialog and
    set the destination, keeping the server streaming straight to disk. Input for M8-06.
  - **DNS rebinding:** the server does not check the `Host` header. From a normal browser, show
    whether a rebinding page can do anything without the token and cookie. If it can, add a task
    for a `Host` check (owner: `datascript-server`).
  - **Shutdown:** closing the window stops the server and frees the port; no orphan process.
  - **Size:** installer and installed size per OS, and cold start time to first paint.
- Linux needs `libwebkit2gtk-4.1-dev` and friends; write down the exact package list used, for M8-03.
- **Running the checks on three OSes:** an agent session usually has one OS (Linux). Build the
  spike in CI on the macOS/Windows/Linux matrix to get build results and installer sizes; for the
  interactive checks (WKWebView, WebView2) write a short manual checklist in the spike doc and ask
  the maintainer to run it. The table marks each result as CI, manual, or not yet run.
- If a check fails in a way that sinks Phase 1, say so plainly and propose the alternative (e.g.
  serve the SPA from bundled assets and only the API from localhost, or go straight to M8-12).

## Acceptance criteria
- [ ] `docs/spikes/tauri-desktop.md` with a pass/fail table per OS for every check above, the Linux
      package list, sizes, and a recommendation.
- [ ] D-080 updated with anything the spike changed (or a note that it confirmed it).
- [ ] New task files (with index rows) for any problem found that no M8 task covers.

## Follow-ups
