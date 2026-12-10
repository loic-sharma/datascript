# M8-01 — Spike: Tauri 2 window over the in-process `ds ui` server

**Status:** done — Tauri 2.13 spike over in-process `BoundServer` confirmed D-080 Phase 1 live on macOS WKWebView and Windows WebView2 (`docs/spikes/tauri-desktop.md`; Linux built and passed server probes in CI, interactive WebKitGTK checks owned by M8-09); installers 28.64 MiB macOS `.dmg` / 17.44 MiB Windows NSIS `.exe`, cold start 317–370 ms `DOMContentLoaded` / 322–375 ms `#root` mounted (median 330 ms) on macOS arm64 and 440–452 ms / 460–471 ms (median 463 ms) on Windows x64, 120k-row grid + ECharts parity with Chrome on both OSes, and all adjustments (including WebView2 `AutomaticDownloads` for concurrent exports and `mailto:` `beforeunload` quirk) handed to M8-03…M8-16.
**Depends on:** M4-09, M4-14
**Crates:** `spikes/tauri-desktop` (throwaway; not a workspace member)
**Diagnostic codes:** none

## Goal
Prove that D-080's first phase works before any real desktop code is written: a Tauri 2 app starts
`datascript_server::BoundServer` on Tauri's tokio runtime (`tauri::async_runtime`) and opens a window at `launch_url()`, and
the existing `web/` UI and `ServerRuntime` work in it unchanged on macOS (WKWebView), Windows
(WebView2) and Linux (WebKitGTK). Write the findings down so M8-03…M8-07 can rely on them.

## Scope
- A minimal Tauri 2 app under `spikes/tauri-desktop/` (like `spikes/datafusion-wasm/`), path-depending
  on `datascript-server`, `datascript-engine` and `datascript-datafusion` (the engine `ds ui`
  builds its `Session` with; `datascript-server` only has it as a dev-dependency). Hard-coded workspace folder is fine.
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
      some platforms. Say whether the CSP has to allow the IPC origin. If it does, pass it at
      runtime as a typed option on `ServerConfig` (e.g. a `desktop_ipc` flag or enum, not a free
      CSP string), not through a Cargo feature: workspace commands unify features, so a feature
      would relax `ds ui`'s CSP too.
    - How the localhost page reaches IPC: `@tauri-apps/api` vs `withGlobalTauri`; that a runtime
      capability added before the window is created makes IPC available from document start; and
      that `script-src 'self'` (no `'unsafe-inline'`/`'unsafe-eval'`) doesn't break IPC callbacks.
    - Command permissions: register the app's own commands in `build.rs`
      (`tauri_build::AppManifest::new().commands(&[...])`) so each needs an `app:allow-*`
      permission; otherwise any window with `core:default` can call any command. Show that the
      welcome window can't call workspace commands and vice versa.
    - Scope the capability to the window's exact origin (`http://127.0.0.1:<port>/*`) with Tauri's
      per-window runtime capabilities, not a static `http://127.0.0.1:*` wildcard, and add an
      `on_navigation` guard so a workspace window cannot navigate off its own origin (another local
      server on `127.0.0.1` would otherwise inherit native access). Also check `on_new_window`:
      rendered Markdown links have `target="_blank"` (`sanitizeMarkdown.ts`), which opens a new
      window (WebView2 pops one up) rather than navigating. Record what each webview does, and
      make sure the guard still allows the initial `about:blank` load and same-origin `#fragment`
      links.
  - **Downloads:** use the real export route (M4-14: `POST /api/export`, then `<a download>` of
    `/api/export/<ticket>`). Check whether it works in
    each webview, and whether `WebviewWindowBuilder::on_download` can show a native save dialog and
    set the destination, keeping the server streaming straight to disk. `on_download` is a synchronous
    callback that must set `destination` before it returns, so check whether a blocking save
    dialog inside `DownloadEvent::Requested` works on each OS without deadlocking the UI thread. If
    it doesn't, record the fallback (e.g. ask for the destination before starting the download and keep
    it in Rust state for `on_download` to use, never returning the path to the page, or have Rust
    stream the export to the chosen file). Check whether `<a download>` requests send
    `Sec-Fetch-Site` in each webview (M4-14 verifies it when present). Also check whether the `Content-Disposition` filename is available there
    (the URL itself is an opaque ticket). Also try chart PNG/SVG downloads, which are `blob:` URLs
    revoked after 1 s (`ChartResultsView.tsx`). Input for M8-06.
  - **DNS rebinding:** the server does not check the `Host` header. From a normal browser, show
    whether a rebinding page can do anything without the token and cookie. If it can, add a task
    for a `Host` check (owner: `datascript-server`).
  - **Shutdown:** closing the window stops the server and frees the port; no orphan process.
    Test it **with `WS /api/ws` open and a query running**: `serve_with_shutdown` uses axum's
    graceful shutdown, which waits for open connections, and `handle_socket` (`ws.rs`) has no
    shutdown signal, so it may hang with the watcher and the query still alive. Input for M8-03.
  - **Cookies across many workspaces:** every workspace sets `ds_session_<port>` on host
    `127.0.0.1` (cookies ignore the port), and on macOS the app keeps running with no window, so
    stale cookies pile up over days. Check whether each workspace window can use an ephemeral data
    store (Tauri's `incognito` window option), which would also enforce D-080's storage rule, or
    whether the cookie should be cleared on close. Test with **two** workspace windows open at once:
    on WebView2, `incognito` windows sharing the default data folder share one InPrivate profile
    (and its cookies) until all of them close. Input for M8-05.
  - **Clipboard and undo:** copy, paste and undo inside a CodeMirror cell work in each webview
    with a minimal Edit menu (input for M8-16).
  - **macOS file-open order:** on a cold launch from a double-clicked `.dsnb`, record whether
    `RunEvent::Opened` arrives before or after `RunEvent::Ready` (input for M8-05 and M8-07).
  - **Closing with unsaved edits:** the UI flushes debounced auto-saves on `pagehide` with
    `fetch(…, { keepalive: true })` and warns about any unsaved work (pending saves, conflicted or
    failed saves, a dirty Scratchpad) on `beforeunload`
    (`useSaveQueues.ts`). Check whether either runs when a native window closes, and whether a
    flush still reaches the server before it shuts down. Input for M8-14.
  - **Tokio runtime:** run `BoundServer` on Tauri's own runtime (`tauri::async_runtime`) rather
    than a second one, and confirm that works; say so if it doesn't.
  - **Size:** installer and installed size per OS, and cold start time to first paint.
- Linux needs `libwebkit2gtk-4.1-dev` and friends; write down the exact package list used, for M8-03.
- **Running the checks on three OSes:** an agent session usually has one OS (Linux). Build the
  spike on the macOS/Windows/Linux matrix in its own manually triggered workflow
  (`workflow_dispatch`, e.g. `.github/workflows/tauri-spike.yml`; not in `ci.yml`), also triggered
  on `pull_request` for `paths: ['spikes/tauri-desktop/**', '.github/workflows/tauri-spike.yml']`
  (a workflow can't be dispatched by hand until it exists on `main`) to get build results and installer sizes; for the
  interactive checks (WKWebView, WebView2) write a short manual checklist in the spike doc and ask
  the maintainer to run it. The table marks each result as CI, manual, or not yet run.
- If a check fails in a way that sinks Phase 1, say so plainly and propose the alternative (e.g.
  serve the SPA from bundled assets and only the API from localhost, or go straight to M8-12).

## Acceptance criteria
- [x] `docs/spikes/tauri-desktop.md` with a pass/fail table per OS for every check above, the Linux
      package list, sizes, and a recommendation.
- [x] D-080 updated with anything the spike changed (or a note that it confirmed it).
- [x] New task files (with index rows) for any problem found that no M8 task covers. (No new task
      needed: DNS rebinding without token/cookie returns `401` on every route, and every other
      finding maps to an existing M8 task's "Carried over" section.)

## Follow-ups
- All findings and remaining manual checks have been handed to owning tasks via their `## Carried over`
  sections:
  - `M8-03`: CSP `ServerConfig` option (`ipc: http://ipc.localhost`), unprefixed `allow-<cmd>`
    permissions, WS/export shutdown signal, Linux `apt` package list, and gitignoring `gen/` and
    `permissions/autogenerated/`.
  - `M8-05`: `.incognito(true)` per workspace window (confirmed live on WebView2: shared InPrivate
    profile across concurrent windows, zero persistent leak) and buffering macOS `RunEvent::Opened`
    before `RunEvent::Ready`.
  - `M8-06`: pre-choose-destination export flow, matching `DownloadEvent::Finished` by URL,
    granting WebView2 `AutomaticDownloads` for the workspace origin so concurrent exports after
    async save dialogs aren't throttled, and forwarding external links from both `on_navigation`
    and `on_new_window` (plus intercepting `mailto:` clicks or adding `target="_blank"` so WebView2
    doesn't fire a spurious `beforeunload` prompt).
  - `M8-07`: handling macOS `RunEvent::Opened` before and after `RunEvent::Ready`.
  - `M8-08`: `CI=true` for macOS DMG builds and symbol stripping in release packaging.
  - `M8-09`: `NO_STRIP=true` for Ubuntu 24.04 AppImage builds and Linux (WebKitGTK) interactive
    webview checks from `docs/spikes/tauri-desktop.md`.
  - `M8-11`: note on `tauri-driver` lacking macOS support and the spike's `initialization_script`
    probe pattern if live WKWebView smoke coverage is wanted on macOS.
  - `M8-14`: confirmed both macOS WKWebView and Windows WebView2 skip `beforeunload`/`pagehide` on
    native `close()`/`destroy()` (and noted WebView2's `mailto:` `beforeunload` interaction).
  - `M8-16`: Windows interactive check findings (avoid `muda` `PredefinedMenuItem` `SendInput` Edit
    accelerators causing overly aggressive `Ctrl+Z`, bind `Ctrl+Shift+Z` alongside `Ctrl+Y` for
    Windows redo in `CodeMirrorEditor.tsx`; fonts/DPI/charts/scrolling confirmed good on Windows)
    and remaining interactive CodeMirror clipboard/undo check on macOS.
