# Spike: Tauri 2 window over the in-process `ds ui` server (M8-01)

**Date:** 2026-12-09 · **Verdict:** **D-080 Phase 1 confirmed on macOS (WKWebView); Windows
(WebView2) and Linux (WebKitGTK) built and passed server-level probes in CI, with interactive
webview checks pending (owned by M8-03 / M8-09).** `datascript_server::BoundServer` runs cleanly on
Tauri's Tokio runtime (`tauri::async_runtime`), the existing `web/` SPA and `ServerRuntime` run
unchanged inside WKWebView with zero SPA/CodeMirror/ECharts/Arrow-grid CSP violations, a
120,000-row streaming grid scrolls smoothly at ~60 FPS (`17.0 ms` avg frame time, ≤ 30 DOM rows)
and renders ECharts `barchart`/`timechart` in 54–65 ms (on par with Chrome via `ds ui`, giving no
reason to switch to Electron), and the macOS `.dmg` installer is **28.64 MiB** (cold start
**317–370 ms** to `DOMContentLoaded` and **322–375 ms** to `#root` mounted, median **330 ms**
across 3 runs on one macOS arm64 machine; includes the first IPC call's CSP retry). Proceed to
M8-03…M8-07 with the concrete adjustments recorded below (CSP option for Tauri IPC, unprefixed
`allow-*` command permissions, WebSocket/export shutdown signal, `incognito(true)` workspace
windows, handling `target="_blank"` in both `on_navigation` and `on_new_window`, and M8-06's
pre-choose-destination export flow).

Code: [`spikes/tauri-desktop/`](../../spikes/tauri-desktop/). Throwaway, not a workspace member,
and not maintained after M8-01. Built and tested with **Tauri 2.13.0** (`tauri-build` 2.8.0, `wry`
0.58.2, `tao` 0.38.0, `tauri-plugin-dialog` 2.9.0, `@tauri-apps/cli` 2.13.0, DataFusion 55.3.0,
Rust 1.100.0).

## Pass/fail summary by OS

Status tags: **live** = verified in a real OS webview via `tauri-desktop-spike --probe` /
`--cold-start` / LaunchServices; **CI** = verified in `.github/workflows/tauri-spike.yml`
(`cargo test` + `@tauri-apps/cli build`); **code** = verified directly against pinned `tauri 2.13.0`
/ `wry 0.58.2` / `tauri-plugin-dialog 2.9.0` source; **manual** = requires human interaction on that
OS (see [Manual checklist](#manual-checklist)).

| Check | macOS (WKWebView) | Windows (WebView2) | Linux (WebKitGTK) | Notes / action |
|---|---|---|---|---|
| Tokio runtime (`BoundServer` on `tauri::async_runtime`) | ✅ live + CI | ✅ CI | ✅ CI | Works with no second Tokio runtime (`tauri_async_runtime_probe`). |
| Sign-in (`?token=` → `302` → `ds_session_<port>` cookie) | ✅ live | ⏳ manual | ⏳ manual | `HttpOnly; SameSite=Strict` cookie set (`document.cookie === ""`), `GET /api/info` returns 200, SPA mounts into `#root`. |
| CSP (SPA, CodeMirror, ECharts, Arrow grid — before IPC) | ✅ live (0 violations) | ⏳ manual | ⏳ manual | Full production `web/dist` bundle + 4 CodeMirror editors + 120,000-row virtualized Arrow grid + ECharts `barchart` & `timechart` all rendered with **0** `securitypolicyviolation` events before Tauri IPC ran (`--ui-probe`). |
| Origin checks (`POST /api/check`, `PATCH /api/prefs`) | ✅ live (200) | ⏳ manual | ⏳ manual | WKWebView sends `Origin: http://127.0.0.1:<port>`; mutating routes return `200`. |
| Streaming runs (`WS /api/ws` Arrow frames, 120k grid, cancel, watcher, ECharts) | ✅ live (`--probe` + `--ui-probe`) | ⏳ manual | ⏳ manual | 120,000-row grid: first rows **64 ms**, full result **84 ms**, 60-frame scroll **17.0 ms** avg (≤ 30 DOM rows); mid-stream Cancel of 2.25M-row self-join sort in **118 ms** (`Cancelled`); ECharts `barchart` (**65 ms**) & `timechart` (**54 ms**) painted 2× Retina canvases; `workspaceChanged` delivered. See [§10](#10-large-grid-echarts--cancel-wkwebview-vs-chrome) for Chrome comparison. |
| Browser storage & theme persistence | ✅ live | ⏳ manual | ⏳ manual | `data-theme-pref` survives relaunch via server prefs; origin-keyed `localStorage` resets per port. Keep random port (see below). |
| Native IPC from `http://127.0.0.1:<port>` under server CSP | ⚠️ live (**CSP violation**) | ⏳ manual | ⏳ manual | `connect-src 'self'` blocks `fetch('ipc://localhost/...')` / `http://ipc.localhost/...` (`tauri 2.13` `ipc-protocol.js` on all desktop OSes), firing 1 CSP violation + console warning before falling back to `postMessage`. **Fix in M8-03:** typed `ServerConfig` option adding Tauri IPC origin to `connect-src`. `script-src 'self'` does not break IPC callbacks. |
| Native IPC from bundled assets (`tauri://` / `http://tauri.localhost`) & ACL isolation | ✅ live | ⏳ manual | ⏳ manual | `AppManifest::new().commands(&[...])` generates **unprefixed** `allow-<cmd>` (not `app:allow-<cmd>`). Live on macOS (and shared Tauri 2 ACL logic): welcome cannot call workspace commands and vice versa. |
| Navigation & popup lockdown (`on_navigation`, `on_new_window`) | ✅ live | ⏳ manual | ⏳ manual | `about:blank` and `#fragment` allowed; off-origin blocked. **Surprising on WKWebView:** `<a target="_blank" rel="noopener noreferrer">` hits `on_navigation` first, while `window.open()` hits `on_new_window` and `mailto:` hits `on_navigation`. Handle external links in **both** hooks (M8-03, M8-06). |
| Real export download (`POST /api/export` + `<a download>`, `on_download`) | ✅ live (`238 B` CSV) | ⏳ manual | ⏳ manual | `wry 0.58` populates `destination` with the `Content-Disposition` filename (`result.csv` live on macOS; `ResultFilePath` / `decide-destination` in `wry` on Windows/Linux). WKWebView omits `Sec-Fetch-Site` (accepted by M4-14). **`DownloadEvent::Finished.path` is always `None` on macOS** (`wry` hardcodes `None`). |
| Blocking save dialog inside `on_download` | ❌ code (**deadlocks**) | ❌ code (**deadlocks**) | ❌ code (**deadlocks**) | `blocking_save_file()` dispatches via `run_on_main_thread` and waits on `sync_channel::recv()`; `on_download` runs on the main thread → guaranteed deadlock. **Use M8-06's pre-choose-destination reservation flow.** |
| Chart `blob:` PNG/SVG download (revoked after 1 s) | ✅ live (`41 B` SVG) | ⏳ manual | ⏳ manual | Arrives in `on_download` as `blob:http://127.0.0.1:<port>/...`; incompatible with M8-06's export-URL allowlist. Confirms routing charts via `onExportChartFile` → `runtime.host.saveChartFile`. |
| DNS rebinding (`Host: evil.example:<port>`, no token/cookie) | ✅ CI (`401` on all routes) | ✅ CI | ✅ CI | Raw HTTP probe against `BoundServer`: every route (`/`, `/?token=`, assets, `/api/*`, `/api/ws`) returns `401` (not tested from a real browser, where the auth model gives the same result). No `Host` check task required. |
| Shutdown with open `WS /api/ws` (query running) & active export | ⚠️ live + CI (**zombie WS + blocked export**) | ⚠️ CI (**zombie WS + blocked export**) | ⚠️ CI (**zombie WS + blocked export**) | `serve_with_shutdown` returns and frees the port + drops `_watcher`, **but** axum 0.8 detaches upgraded WS connections so an actively running query finishes and new queries still run on the zombie socket! A paused 12 MB HTTP export keeps `serve_with_shutdown` blocked until dropped. **Fix in M8-03:** shutdown signal into `handle_socket` (`ws.rs`) and export body stream (`export.rs`). |
| Cookies across two workspace windows (`incognito(true)`) | ✅ live | ⏳ manual | ⏳ manual | Default store leaks `ds_session_<port>` across ports on macOS (port 50749 sent port 50747's cookie). `incognito(true)` isolates per window on macOS & Linux (`wry`); WebView2 shares one InPrivate profile until all close (acceptable here — see §7; do **not** call `clear_all_browsing_data` on single-window close). |
| Clipboard & undo in CodeMirror (minimal Edit menu) | ⏳ manual | ⏳ manual | ⏳ manual | Edit menu built via `PredefinedMenuItem::{undo,redo,cut,copy,paste,select_all}`. Verify interactive CodeMirror Cmd/Ctrl+C/V/Z behavior in manual checklist (input for M8-16). |
| macOS cold-launch `RunEvent::Opened` vs `RunEvent::Ready` | ✅ live (`Opened` **before** `Ready`) | n/a | n/a | Cold `open -n -a ... test.dsnb`: `RunEvent::Opened` fired at `+75 ms`, `RunEvent::Ready` at `+179 ms`, with `file:///private/tmp/ds_spike_test.dsnb`. Buffer `Opened` before `Ready` and still handle late `Opened` (M8-05, M8-07). |
| Closing with unsaved edits (`beforeunload` / `pagehide`) | ❌ live (**neither fires**) | ⏳ manual | ⏳ manual | Neither `beforeunload` nor `pagehide` (`fetch(..., { keepalive: true })`) ran on `window.close()` or `window.destroy()`; `prefs.json` was untouched. Confirms M8-14's `CloseRequested` handshake is mandatory. |
| Build & installers | ✅ local + CI | ✅ CI | ✅ CI | Release sizes and CI numbers below. |

## Detailed findings

### 1. Server CSP and Tauri 2 IPC (`connect-src` vs `script-src`)
- Inspecting `tauri 2.13.0` (`scripts/ipc-protocol.js`, `scripts/core.js`): on all desktop OSes
  (`osName !== 'android'`), Tauri 2 first attempts custom-protocol IPC via `fetch()`:
  - macOS / Linux: `POST ipc://localhost/<cmd>`
  - Windows (WebView2): `POST http://ipc.localhost/<cmd>` (or `https://ipc.localhost/<cmd>` if
    `use_https_scheme` is enabled)
- With `datascript-server`'s unmodified `CONTENT_SECURITY_POLICY` (`connect-src 'self'`), the live
  macOS WKWebView probe recorded a real CSP violation on the very first IPC call:
  `violatedDirective: "connect-src"`, `blockedURI: "ipc://localhost/spike_report_probe"`.
  `ipc-protocol.js` catches the rejection, logs a console warning, sets
  `customProtocolIpcFailed = true`, and retries via `window.ipc.postMessage(...)`.
- **`script-src 'self'` (no `'unsafe-inline'`, no `'unsafe-eval'`) works cleanly:** Tauri 2's
  `core.js` invokes registered callback closures directly (`callbacks.get(id)(data)`) without
  `eval()` or inline `<script>` injection, producing zero `script-src` violations.
- **How the localhost page reaches IPC:**
  - Setting `app.withGlobalTauri: true` in `tauri.conf.json` exposes `window.__TAURI__.core.invoke`
    directly to the `http://127.0.0.1:<port>` page with zero npm dependencies required in `web/`
    (and `@tauri-apps/api` calls the same `window.__TAURI_INTERNALS__.invoke`). Using a tiny
    typed wrapper over `window.__TAURI_INTERNALS__` / `window.__TAURI__` keeps `web/` free of a
    Tauri npm version lockstep while still working identically in `ds ui` and WASM (where
    `window.__TAURI__` is absent).
  - Adding the per-window runtime capability (`app.add_capability(CapabilityBuilder::new(...)...)`)
    **before** `WebviewWindowBuilder::build()` made both `window.__TAURI_INTERNALS__` and
    `window.__TAURI__` available at document start (`hasInternalsAtDocStart: true`,
    `hasGlobalTauriAtDocStart: true`).
- **Recommendation for M8-03:** Add a typed boolean or enum field on `ServerConfig` (e.g.,
  `desktop_ipc: bool`, default `false` — never a free-form CSP string and never a Cargo feature,
  which workspace unification would leak into `ds ui`). When `true`, `serve_index` appends
  `ipc: http://ipc.localhost` (or `ipc://localhost` on Unix and `http://ipc.localhost` on Windows)
  to `connect-src`.

### 2. Command permissions (`build.rs` and `CapabilityBuilder`)
- **Important Tauri 2 correction for M8-03:** `tauri_build::AppManifest::new().commands(&[...])`
  generates **unprefixed** permission identifiers: `allow-<kebab-command-name>` and
  `deny-<kebab-command-name>` (e.g. `allow-spike-workspace-ping`), **not** `app:allow-*`. Using
  `app:allow-*` fails at compile time in `tauri-build`.
- Scoping workspace windows to `.local(false).remote(format!("http://127.0.0.1:{port}/*"))` with
  unique per-window labels (`ws-1`, `ws-2`, …) and scoping `capabilities/welcome.json` to
  `"windows": ["welcome"]` produced clean cross-window isolation:
  - `welcome` calling `spike_workspace_ping` → denied (`not allowed on window "welcome", webview "welcome", URL: local`).
  - `ws-1` / `ws-2` calling `spike_welcome_ping` → denied (`not allowed on window "ws-1", ..., URL: http://127.0.0.1:<port>/`).
- `tauri-plugin-dialog` is initialized on the Rust side only; granting `core:default` without any
  `dialog:*` permission keeps dialog access strictly behind Rust commands.

### 3. Navigation and popup lockdown (`on_navigation` vs `on_new_window`)
- On macOS WKWebView (`wry 0.58.2` `wkwebview/navigation.rs`):
  - Initial load (`http://127.0.0.1:<port>/?token=...` → `302` → `/`) and same-origin `#fragment`
    navigations hit `on_navigation` and are allowed.
  - Clicking `<a href="https://example.com/blank-link" target="_blank" rel="noopener noreferrer">`
    (the exact markup `sanitizeMarkdown.ts` produces for external Markdown links) fires
    **`on_navigation`**, **not** `on_new_window`, because WKWebView invokes
    `decidePolicyForNavigationAction` before `createWebViewWithConfiguration` and cancelling there
    stops popup creation.
  - `window.open("https://example.com/window-open")` fires **`on_new_window`**.
  - `<a href="mailto:test@example.com">` fires **`on_navigation`**.
- **Action for M8-03 and M8-06:** Keep the default-deny guard on **both** `on_navigation` and
  `on_new_window` (allowing only `about:blank` and the window's exact `http://127.0.0.1:<port>`
  origin). In M8-06, route denied `http:`/`https:`/`mailto:` URLs to `openExternal` from **both**
  hooks.

### 4. Downloads and exports (`POST /api/export`, `on_download`, `blob:`)
- **Blocking dialog inside `on_download` deadlocks on every OS:** `tauri-plugin-dialog 2.9.0`'s
  `blocking_save_file()` invokes `handle.run_on_main_thread(...)` and synchronously blocks on
  `sync_channel::recv()` (`src/lib.rs:85–94`, `src/desktop.rs:207–211`). Because `on_download`
  (`DownloadEvent::Requested`) runs synchronously on the UI/main thread in WKWebView, WebView2,
  and WebKitGTK, calling `blocking_save_file()` inside it deadlocks permanently. This confirms
  M8-06's pre-choose-destination reservation design (`chooseExportDestination` → `POST /api/export`
  → `bindExportReservation` → `<a download>`).
- **`Content-Disposition` filename:** All three `wry 0.58.2` backends populate `destination` in
  `DownloadEvent::Requested` with the filename from `Content-Disposition` (`result.csv` in our
  live macOS run, not the opaque ticket hex string): WKWebView via `suggestedFilename`, WebView2
  via `args.ResultFilePath()`, WebKitGTK via `connect_decide_destination`.
- **`DownloadEvent::Finished.path` is `None` on macOS:** `wry/src/wkwebview/download.rs:98,119`
  hardcodes `completed_fn(url, None, true/false)`. M8-06 must match `Finished` events by `url`
  (mapped to `reservationId` in Rust state), never assuming `path.is_some()`.
- **`Sec-Fetch-Site` on `<a download>`:** Live header capture on WKWebView showed **no**
  `Sec-Fetch-Site` header on same-origin `<a download>` requests (`GET /dl` sent `Host`, `Accept`,
  `Connection`, `Cookie`, `User-Agent`, `Accept-Language`, `Referer`, `Accept-Encoding`). M4-14's
  `verify_sec_fetch_site` accepts absent `Sec-Fetch-Site`, so `GET /api/export/<ticket>` succeeded
  cleanly (`238 B` CSV streamed straight to disk).
- **Chart `blob:` downloads:** Clicking `<a download="chart.svg" href="blob:...">` (revoked after
  1 s) worked on macOS WKWebView (`41 B` written), arriving in `on_download` with a `blob:` URL.
  Because M8-06's `on_download` refuses URLs not bound to an export reservation, routing charts
  through the existing `onExportChartFile` callback → `runtime.host.saveChartFile` is the right
  design.

### 5. DNS rebinding (`Host` header)
- Tested against a live `BoundServer` (`tests/server_probes.rs::dns_rebinding_probe`) by sending
  raw HTTP requests with `Host: evil.example:<port>` and `Origin: http://evil.example:<port>` and
  no token/cookie to `GET /`, `GET /?token=deadbeef`, `GET /theme-init.js`, `GET /api/info`,
  `POST /api/check`, and `GET /api/ws`.
- **Every route returned `401 Unauthorized`.** A DNS-rebinding page cannot obtain the 256-bit
  launch token, and the browser will not attach `127.0.0.1`'s `ds_session_<port>` cookie to
  `evil.example`. The only observable signal is the static `401` HTML page (`DataScript UI — Sign
  in required`), which allows local port fingerprinting but exposes no files, schemas, prefs, or
  queries. No `Host`-check task is required for Phase 1 security.

### 6. Shutdown with open WebSockets and exports
- Tested against `BoundServer::serve_with_shutdown` (`tests/server_probes.rs`, run in CI on all 3 OSes):
  - **Open `WS /api/ws` with a query running (`shutdown_with_open_websocket_probe`):** In axum 0.8,
    upgraded WebSocket connections are detached from hyper's graceful shutdown tracker. Signalling
    shutdown while a 250k-row `sort` query is actively running causes `serve_with_shutdown` to
    return promptly (closing the listening socket and dropping `_watcher`), **but `handle_socket`
    stays alive as a zombie task**: the in-flight query is **not** aborted and runs to completion
    after shutdown returned, and a brand-new query sent afterwards on the same socket still
    executes!
  - **In-flight HTTP export (`shutdown_with_in_flight_http_export_probe`):** Non-upgraded streaming
    responses stay tracked by hyper's graceful shutdown. When a client pauses reading a ~12 MB
    streaming CSV export (`GET /api/export/{ticket}`, exceeding socket buffers),
    `serve_with_shutdown` remains **blocked** until the client disconnects or drains the response.
- **Action for M8-03:** Thread a `tokio::sync::watch` (or `CancellationToken`) shutdown signal
  into `handle_socket` (selecting on it in both the inbound loop and `writer_task`, aborting active
  runs and sending a WS Close frame) and into `export.rs`'s `body_stream` (ending the stream so
  the download is marked failed and `serve_with_shutdown` finishes immediately). Test the M8-03 fix
  both while a WS query is actively running and while an HTTP export is actively streaming.

### 7. Cookies across multiple workspaces & browser storage
- **Default store leaks cookies across ports:** In the live macOS probe, a non-incognito window on
  port `50749` sent `Cookie: ds_session_50747=...` from `ws-1` (non-incognito on port `50747`),
  confirming stale cookies accumulate across launches on `127.0.0.1` (browsers ignore the port when
  sending cookies on a host; only the cookie *name* `ds_session_<port>` contains the port).
- **`incognito(true)` works well:** `ws-2` used `.incognito(true)` (`WKWebsiteDataStore::nonPersistentDataStore()`)
  and its `ds_session_50748` cookie did **not** appear in the default store. Per `wry 0.58.2`:
  - **macOS (WKWebView):** fresh `WKWebsiteDataStore::nonPersistentDataStore()` per window —
    complete per-window isolation, nothing persisted to disk.
  - **Linux (WebKitGTK):** fresh `WebContext::new_ephemeral()` per window — complete per-window
    isolation, nothing persisted to disk.
  - **Windows (WebView2):** `controller_opts.SetIsInPrivateModeEnabled(true)` on the default
    `ICoreWebView2Environment`. Open incognito windows share one in-memory InPrivate profile until
    all incognito windows close. Because browsers ignore the port when attaching cookies, two open
    WebView2 workspace windows **do** send each other's `ds_session_<port>` cookies on requests to
    `127.0.0.1`. That is acceptable here because: (a) both servers belong to the same DataScript
    process and trust boundary, (b) each server ignores any cookie whose name does not match its
    own `ds_session_<port>`, (c) nothing is written to disk, and (d) the InPrivate profile clears
    completely once all workspace windows close, preventing unbounded multi-day accumulation.
    **Caveat for M8-05:** do **not** call `clear_all_browsing_data()` when closing a single
    workspace window on Windows, or it will wipe cookies for other still-open workspace windows in
    the shared InPrivate profile.
- **Random port vs stable port:** Keep the OS-assigned random port (`port: 0`). Theme survives
  relaunch via server prefs (`data-theme-pref`), `incognito(true)` already discards browser storage
  by design, and a stable port would still need random fallback on collision and complicate
  multi-window workspaces.

### 8. macOS cold-launch `RunEvent::Opened` vs `RunEvent::Ready`
- Tested empirically on a single cold launch on one macOS machine by building `DataScript Spike.app`
  (with `.dsnb`/`.ds` `fileAssociations`) and launching via
  `open -n -a "DataScript Spike.app" /tmp/ds_spike_test.dsnb`:
  ```text
  [spike +75ms] RunEvent::Opened urls=["file:///private/tmp/ds_spike_test.dsnb"]
  [spike +179ms] RunEvent::Ready
  ```
- `tao 0.38.0` dispatches `Event::Opened` directly from `application:openURLs:` and `RunEvent::Ready`
  from `applicationDidFinishLaunching:`. On this cold launch `Opened` arrived **before** `Ready`
  (though under slower Apple Event delivery it can also arrive shortly after `Ready`).
- **Action for M8-05 and M8-07:** Record any `RunEvent::Opened` URLs arriving before `Ready` in a
  startup buffer; on `Ready`, if the buffer is non-empty, open those files and skip reopening last
  workspaces; if empty, consider waiting a brief grace window (e.g. ~100–200 ms — an unmeasured
  heuristic, not a tested bound) before reopening last workspaces so a late `Opened` can still win.

### 9. Closing with unsaved edits (`beforeunload` & `pagehide`)
- Tested empirically on macOS WKWebView: listeners for both `beforeunload` and `pagehide`
  (issuing `fetch("/api/prefs", { method: "PATCH", keepalive: true, ... })` and IPC probes) were
  registered on `ws-1` and `ws-2`. Closing `ws-2` with `window.close()` and `ws-1` with
  `window.destroy()` fired **neither** `beforeunload` nor `pagehide`, and `prefs.json` remained
  unchanged.
- **Confirms M8-14:** The desktop app cannot rely on `useSaveQueues.ts`'s `beforeunload`/`pagehide`
  handlers. Intercepting `WindowEvent::CloseRequested` and running the two-phase `runtime.host`
  flush/confirm handshake while keeping `BoundServer` alive is mandatory.

### 10. Large grid, ECharts & Cancel: WKWebView vs. Chrome
Tested the same 4-cell notebook (`spike_bench.dsnb`) over a 120,000-row CSV (`big.csv`) with
`rowLimit = 120000` in both the release Tauri 2 spike (`tauri-desktop-spike --ui-probe`, macOS
WKWebView) and Chrome 159 via release `ds ui` (Playwright Chromium, headed `1200×800`, same macOS
arm64 machine):

| Check (120k-row notebook, release build) | Tauri 2 (macOS WKWebView) | Chrome 159 (`ds ui`) | Notes |
|---|---|---|---|
| 120,000-row grid: first rows visible | **64 ms** | **36 ms** | Both imperceptibly fast (< 70 ms). |
| 120,000-row grid: full result done | **84 ms** (server `19 ms`) | **105 ms** (server `12 ms`) | WKWebView decoded all 120k Arrow rows slightly faster end-to-end. |
| 120,000-row grid: 60-frame scroll (`0` → `3,359,713 px` → mid) | **17.0 ms** avg · **25 ms** p95 · **44 ms** max (`maxDomRows: 30`, 1 frame > 33 ms) | **10.8 ms** avg · **8.9 ms** p95 · **165.7 ms** max (`maxDomRows: 30`, 1 frame > 33 ms) | WKWebView caps `rAF` at 60 Hz (`16.7 ms`); Chrome ran at 120 Hz ProMotion (`8.3 ms`, with one `165.7 ms` spike). Both stayed virtualized at ≤ 30 DOM rows. |
| Mid-stream Cancel (2.25M-row self-join sort) | **118 ms** (`Cancelled` shown) | **18 ms** (`Cancelled` shown) | Both cancelled cleanly mid-stream without freezing the UI. |
| ECharts `barchart` (4 regions) | **65 ms** (server `11 ms`), `1730×640` (2× Retina), `10,978` painted pixels | **63 ms** (server `8 ms`), `865×320` (1× viewport), `2,763` painted pixels | Equivalent speed (~63–65 ms); crisp Retina canvas in WKWebView. |
| ECharts `timechart` (6 months × 4 regions) | **54 ms** (server `16 ms`), `1730×640` (2× Retina), `2,492` painted pixels | **39 ms** (server `13 ms`), `865×320` (1× viewport), `716` painted pixels | Both sub-60 ms with non-empty painted canvases. |
| CSP violations (4 CodeMirror editors + 120k grid + 2 charts) | **0** (before first Tauri IPC) | **0** | No CSP violations in either runtime. |

**Assessment (Tauri vs. Electron):** On macOS WKWebView there is no performance or rendering
regression that would justify Electron's bundle/RAM overhead. The only measurable difference is
WebKit's standard 60 Hz `rAF` cadence (vs. Chrome's 120 Hz ProMotion) and slightly higher cancel
round-trip (`118 ms` vs. `18 ms`), neither of which degrades interactivity. Subjective visual
inspection (subtle chart/font styling and trackpad feel) remains in the manual checklist.

### 11. macOS end-to-end testing (`tauri-driver` gap)
- `tauri-driver` (WebDriver) supports Linux and Windows only, not macOS.
- [M8-11](../tasks/M8-11-desktop-tests.md) already accounts for this by running `tauri-driver` on
  Linux and Windows CI and using a non-webview lifecycle test plus the Playwright suite on macOS.
- If M8-11 later wants live WKWebView smoke assertions on macOS without `tauri-driver`, the spike's
  `--probe` / `--ui-probe` `initialization_script` pattern works headlessly in a normal macOS
  session (handed to M8-11 as a carried-over note).

## Linux system packages (Ubuntu 24.04)

Exact `apt` package list for `ubuntu-latest` (Ubuntu 24.04) verified in
`.github/workflows/tauri-spike.yml` (needed for compiling `datascript-desktop` in M8-03 and
bundling `.deb` / `.AppImage` in M8-09):

```bash
sudo apt-get update && sudo apt-get install -y \
  libwebkit2gtk-4.1-dev \
  libgtk-3-dev \
  libayatana-appindicator3-dev \
  librsvg2-dev \
  patchelf \
  libxdo-dev \
  libssl-dev
```

Notes for M8-03 / M8-09:
- For **compile/test only** (M8-03 workspace CI without AppImage bundling), `patchelf` is only
  needed for AppImage packaging (M8-09); M8-03 deliberately installs and documents the full list
  including `patchelf` so CI and `AGENTS.md` keep one shared list across M8-03 and M8-09.
- On Ubuntu 24.04, Tauri's bundled `linuxdeploy` `strip` fails on `DT_RELR` (`.relr.dyn`) sections;
  set `NO_STRIP=true` when building `.AppImage` on Ubuntu 24.04 (M8-09 targets Ubuntu 22.04 for
  glibc compatibility, where this also avoids surprises).
- Linux runner free disk (CI `ubuntu-latest`, run `48259016000`): **87 GB available** before setup
  (`58G / 145G`, 40% used) → **80 GB available** after apt packages, `cargo test`, and release
  `.deb`/`.AppImage` bundling (`65G / 145G`, 45% used; **~7 GB** total disk footprint).

## Size and cold-start measurements

Measured with default `[profile.release]` (full DataFusion 55.3 + embedded production `web/dist`
SPA, ~2.34 MB JS + 53 KB CSS; MB = 10⁶ bytes, MiB = 2²⁰ bytes):

| Platform | Release binary | Stripped binary | Installed / bundle | Installer | Cold start (to `DOMContentLoaded` / `#root` mount) | Source |
|---|---|---|---|---|---|---|
| macOS (arm64, local) | 110.68 MB (105.55 MiB) | 81.13 MB (77.38 MiB, `strip -x`) | `.app`: 105.55 MiB | `.dmg`: **28.65 MiB** (30.04 MB) | **317–370 ms** `DOMContentLoaded`, **322–375 ms** `#root` mounted (median 330 ms, 3 runs on one machine)* | local release build |
| macOS (`macos-latest`, arm64) | 110.65 MB (105.53 MiB) | — | `.app`: 105.53 MiB | `.dmg`: **28.64 MiB** (30.03 MB) | — | CI (`48259016000`) |
| Windows (`windows-latest`, x64) | 101.46 MB (96.76 MiB) | — | `.exe`: 101.46 MB | NSIS `.exe`: **18.29 MB** (17.44 MiB) · `.msi`: **29.54 MB** (28.17 MiB) | ⏳ manual | CI (`48259016000`) |
| Linux (`ubuntu-latest`, x64) | 131.28 MB (125.20 MiB) | — | binary: 131.28 MB | `.deb`: **33.86 MB** (32.29 MiB) · `.AppImage`: **112.95 MB** (107.72 MiB) | ⏳ manual | CI (`48259016000`) |

\*Cold-start timings are 3 runs on one macOS arm64 machine and are reported via the spike's first
IPC call (`spike_report_probe`), which currently hits the `connect-src` CSP violation and retries
over `postMessage`; timings will shift slightly once M8-03's CSP option lands.

Packaging notes:
- **macOS DMG in headless shells (M8-08):** Running `npx @tauri-apps/cli build` without `CI=true`
  fails in non-interactive shells (`bundle_dmg.sh` AppleScript timeout `-1712` talking to Finder).
  Setting `CI=true` skips the Finder AppleScript and succeeds cleanly.
- **Symbol stripping (M8-08):** Stripping symbols shrinks the macOS binary by ~29.5 MB (~27%);
  consider a dedicated desktop release profile with `strip = "symbols"` (keeping unwinding intact
  for `catch_unwind` / `DS9001`).

## Manual checklist

Run the automated live webview probes first (works on macOS, Windows, and Linux), then run the
interactive check for subjective visual / keyboard / clipboard items:

```bash
# 1. Build the embedded web UI once
(cd web && npm ci && npm run build)

# 2. Automated live webview probes (sign-in, CSP, IPC/ACL, WS, downloads, 120k grid, ECharts, cancel, cold start)
cargo run --release --manifest-path spikes/tauri-desktop/Cargo.toml -- --probe
cargo run --release --manifest-path spikes/tauri-desktop/Cargo.toml -- --ui-probe
cargo run --release --manifest-path spikes/tauri-desktop/Cargo.toml -- --cold-start

# 3. Interactive session: workspace + welcome window (+ optional --two-windows --incognito)
cargo run --manifest-path spikes/tauri-desktop/Cargo.toml -- examples --welcome --two-windows --incognito
```

On **macOS (WKWebView)**, **Windows (WebView2)**, and **Linux (WebKitGTK)**:

1. **Sign-in & SPA rendering:** Workspace window opens directly into the DataScript UI (no sign-in
   error page), loads files from `examples/`, and renders a query result in the virtualized Arrow
   grid and an ECharts chart (`| render barchart` / `timechart`) with zero console CSP errors
   (other than the expected first-IPC `connect-src` warning before M8-03 adds the `ServerConfig`
   option).
2. **Large result & cancel:** Run a multi-thousand-row query, scroll smoothly in the virtualized
   grid, and confirm Cancel stops an active query.
3. **Clipboard & undo in CodeMirror:** Inside a DataScript cell, test Copy (`Cmd/Ctrl+C`), Paste
   (`Cmd/Ctrl+V`), Cut (`Cmd/Ctrl+X`), Select All (`Cmd/Ctrl+A`), Undo (`Cmd/Ctrl+Z`), and Redo
   (`Cmd+Shift+Z` / `Ctrl+Y`). Note whether predefined Edit → Undo/Redo interferes with CodeMirror
   or notebook-level undo (input for M8-16).
4. **Native dialogs & ACL:** In the Welcome window, click `Call spike_welcome_ping` (succeeds),
   `Call spike_welcome_pick_folder` (opens native folder picker), and `Call spike_workspace_ping`
   (refused with ACL error).
5. **External links & `target="_blank"`:** In a Markdown cell, click an `https://...` link and a
   `mailto:...` link; confirm no popup window opens and the app stays on `127.0.0.1:<port>`.
6. **Downloads (Windows & Linux):** Export a query as CSV (`Export → CSV`) and a chart as PNG/SVG;
   confirm `DownloadEvent::Requested` logs the `Content-Disposition` filename (`*.csv`) and
   `DownloadEvent::Finished` reports `success=true`.
7. **Theme & relaunch:** Toggle the theme (Dark ↔ Light), close the app, relaunch it, and confirm
   the chosen theme persists (from server prefs) even though the port changed.
8. **Close with unsaved edits (Windows & Linux):** Edit a Scratchpad or pause auto-save, close the
   window with the titlebar close button, and note whether WebView2 / WebKitGTK fires `beforeunload`
   or `pagehide` (or closes silently like WKWebView).
9. **Clean exit:** Close all windows and verify no `tauri-desktop-spike` process remains in
   Activity Monitor / Task Manager / `ps`.

## Recommendation

**Keep D-080 Phase 1 unchanged in architecture** (Tauri 2 shell over in-process `BoundServer` on
`tauri::async_runtime`, reusing `ServerRuntime` and `web/`). Nothing in the spike blocks Phase 1 or
motivates jumping to Phase 2 (`TauriRuntime` over IPC, M8-12).

Apply the concrete adjustments discovered here in their owning tasks:
- **M8-03:** Typed `ServerConfig` option allowing Tauri's IPC origin in `connect-src`; unprefixed
  `allow-<cmd>` command permissions; shutdown signal into `ws.rs` (`handle_socket` + `writer_task`)
  and `export.rs` (streaming body); Linux `apt` package list in CI and `AGENTS.md`; run the
  Windows (WebView2) manual checklist before building M8-05…M8-07 on top of it.
- **M8-05:** `.incognito(true)` per workspace window (do not call `clear_all_browsing_data` on
  single-window close because of WebView2's shared InPrivate profile); buffer `RunEvent::Opened`
  received before `RunEvent::Ready` on macOS.
- **M8-06:** Pre-choose-destination export flow (required: `blocking_save_file` in `on_download`
  deadlocks); match `DownloadEvent::Finished` by URL/reservationId (macOS `Finished.path` is
  `None`); route external links to `openExternal` from **both** `on_navigation` and `on_new_window`;
  route chart PNG/SVG exports through `runtime.host.saveChartFile`.
- **M8-07:** Handle `RunEvent::Opened` both before and after `RunEvent::Ready`.
- **M8-08 / M8-09:** `CI=true` for macOS DMG builds; symbol stripping for release packaging;
  `NO_STRIP=true` when building AppImage on Ubuntu 24.04; run the Linux (WebKitGTK) manual
  checklist in M8-09.
- **M8-11:** Note `tauri-driver` lacks macOS support (already addressed via lifecycle test +
  Playwright; `--probe`/`--ui-probe` `initialization_script` pattern available if real WKWebView
  smoke checks are ever needed).
- **M8-14:** `WindowEvent::CloseRequested` handshake is mandatory (WKWebView skips `beforeunload`
  and `pagehide` on native close).
- **M8-16:** Run the interactive CodeMirror clipboard & undo/redo check with the native Edit menu.
