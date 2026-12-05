# M8-01 — Spike: Tauri 2 window over the in-process `ds ui` server

**Status:** todo
**Depends on:** M4-09
**Crates:** `spikes/tauri-desktop` (throwaway; not a workspace member)
**Diagnostic codes:** none

## Goal
Prove that D-078's first phase works before any real desktop code is written: a Tauri 2 app starts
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
  - **Browser storage:** confirm that `localStorage` (today only the theme, `web/src/theme/theme.ts`)
    is lost between launches because the random port changes the origin. Try a stable port per
    workspace (derived from the workspace path, falling back when taken) and say whether it keeps
    storage. Input for M8-04.
  - **Native calls from a localhost page:** expose one trivial Tauri command (e.g. open a folder
    picker) to the `http://127.0.0.1:*` page through a capability with `remote.urls`, and one from a
    page loaded from the app's own bundled assets (`tauri://`/`https://tauri.localhost`). Record
    what each needs and which Tauri warns about. Input for M8-05 and M8-06.
  - **DNS rebinding:** the server does not check the `Host` header. From a normal browser, show
    whether a rebinding page can do anything without the token and cookie. If it can, add a task
    for a `Host` check (owner: `datascript-server`).
  - **Shutdown:** closing the window stops the server and frees the port; no orphan process.
  - **Size:** installer and installed size per OS, and cold start time to first paint.
- Linux needs `libwebkit2gtk-4.1-dev` and friends; write down the exact package list used, for M8-03.
- If a check fails in a way that sinks Phase 1, say so plainly and propose the alternative (e.g.
  serve the SPA from bundled assets and only the API from localhost, or go straight to M8-12).

## Acceptance criteria
- [ ] `docs/spikes/tauri-desktop.md` with a pass/fail table per OS for every check above, the Linux
      package list, sizes, and a recommendation.
- [ ] D-078 updated with anything the spike changed (or a note that it confirmed it).
- [ ] New task files (with index rows) for any problem found that no M8 task covers.

## Follow-ups
