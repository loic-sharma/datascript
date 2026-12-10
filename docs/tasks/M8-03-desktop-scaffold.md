# M8-03 — `datascript-desktop` scaffold

**Status:** todo
**Depends on:** M8-01
**Crates:** `datascript-desktop` (new), `datascript-server` (public prefs getter, shutdown of open
WebSocket connections, and a `ServerConfig` field if M8-01 says the CSP needs one), CI
**Diagnostic codes:** none

## Goal
Add the desktop app as a workspace member (D-080): a Tauri 2 crate that starts the in-process
server for one workspace folder, opens a window at its launch URL, and shuts down cleanly. Builds
in CI on macOS, Windows and Linux. No packaging yet (M8-08, M8-09).

## Scope
- `crates/datascript-desktop/` (picked up by `members = ["crates/*"]`), product name "DataScript",
  binary `datascript-desktop`. `tauri.conf.json` and `capabilities/` live in the crate. Pin Tauri 2
  in `[workspace.dependencies]`.
- Depends on `datascript-datafusion` as well as `datascript-server` and `datascript-engine`: `ds ui`
  builds its `Session` on a `DataFusionEngine`, and the server only has it as a dev-dependency.
- On start: build a `Session` and `BoundServer` the way `ds ui` does (`crates/datascript-cli/src/main.rs`,
  `ui`), on Tauri's tokio runtime (`tauri::async_runtime`; no second runtime), then open a window at `launch_url()`. For now the folder
  comes from the first command-line argument, or the current directory; the folder picker is M8-05.
- **No white flash:** set the window's background colour before the page loads, from the
  workspace's saved theme (`WorkspacePrefs.theme`; `system` follows the OS setting). The prefs
  module is private today, so add a small public getter to `datascript-server` rather than reading
  the prefs file directly. The welcome window (M8-05) follows the OS setting.
- On window close: `serve_with_shutdown` finishes and the process exits. No orphan server. Stop the
  server on `WindowEvent::Destroyed`, not `CloseRequested`, so M8-14 can keep it alive while the
  page flushes its saves.
- **Shutdown with open WebSockets:** axum's graceful shutdown waits for open connections, and
  `handle_socket` (`ws.rs`) only ends when the client closes the socket. Pass a shutdown signal into
  `handle_socket` so server shutdown cancels the connection's active runs, closes the socket and
  lets `serve_with_shutdown` return, which drops the watcher. The connection's `writer_task` also
  selects on the shutdown signal, so a client that stopped reading can't block shutdown. An
  export download in progress (`GET /api/export/{ticket}`, `export.rs`) holds the connection open
  the same way: end its body stream on the same shutdown signal (the download is marked failed),
  so a long export can't keep the server alive. Use what
  M8-01 found.
- **Navigation lockdown** (security; before any IPC is exposed): workspace windows deny by default,
  in `on_navigation` and `on_new_window`, anything that isn't the window's own
  `http://127.0.0.1:<port>` origin, so no other page (another local server, a link in a notebook)
  ever runs with the window's native access (the initial `about:blank` and same-origin `#fragment`
  links stay allowed). M8-06 later opens denied `http:`/`https:` links in the default browser.
- **Capability lockdown** (security; Tauri 2 ACL):
  - Register the app's commands in `build.rs` with
    `tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
    tauri_build::AppManifest::new().commands(&[...])))` (plain `tauri_build::build()` takes no
    manifest), so every command needs an explicit `app:allow-*` permission.
  - Static files in `capabilities/` name windows explicitly (the welcome window is `"welcome"`),
    never `"*"`.
  - Each workspace window gets a runtime capability (`CapabilityBuilder`, `.local(false)`,
    `.remote("http://127.0.0.1:<port>/*")`) added before the window is created, granting only the
    workspace commands. Tauri can add a runtime capability but not remove one, so **every workspace
    window gets a fresh label that is never reused** in the process (e.g. `ws-1`, `ws-2`, …), never
    one derived from the folder: a reopened workspace on a new port must not inherit the old
    port's capability.
  - Plugins (`dialog`, `opener`, …) are called from Rust only, never exposed to JS, so script
    injected by an untrusted `.dsnb` can't bypass the bridge's checks (M8-06).
- Add `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]` so Windows release
  builds don't open a console window.
- **Placeholder icons:** commit a placeholder icon set (`cargo tauri icon` output) in the crate's
  `icons/`. Tauri's build needs them from the first build (on Windows `tauri-build` fails without
  `icons/icon.ico`). M8-10 replaces them with the final set.
- **Startup errors** (folder missing, not a folder, cannot bind) show a native dialog in plain
  words with a fix, in the style of `report_ui_bind_error`, and the app exits non-zero. They are
  not DataScript diagnostics, so no DS codes.
- **The SPA is the one the server already embeds** (`rust-embed` in `datascript-server`, with
  `allow_missing` so workspace builds work without `npm run build`). Do not point Tauri's
  `build.frontendDist` at `web/dist`: that would embed the whole SPA a second time, and
  `tauri::generate_context!()` fails to compile when `frontendDist` is missing, which would break
  `cargo clippy/test --workspace` on a fresh checkout. Point it at a gitignored directory
  (`web/dist-welcome/`, filled by M8-05's build; add `/web/dist-welcome/` to `.gitignore`) and have
  `build.rs`, before calling `tauri_build::try_build`, write a minimal placeholder
  `web/dist-welcome/index.html` only when that file is missing, opening it with `create_new` so
  concurrent builds don't race and a real build is never overwritten. The placeholder carries a
  marker comment (e.g. `<!-- datascript-desktop placeholder -->`) that M8-08 checks for.
  `build.rs` emits `cargo::rerun-if-changed=` for both the directory and `index.html` (a directory
  alone only notices entries added or removed, not an overwritten file), so a later welcome build
  replaces the embedded placeholder. Never commit files into it: the Vite build empties it.
- Release builds need `web/dist` built first (same rule as M6-02's carried-over item). Check that in
  the packaging workflow (M8-08), not in `build.rs`, so ordinary workspace builds never fail on it.
- Apply what M8-01 found (port choice, capabilities, CSP) and the guardrails in
  [tasks/README.md § M8](README.md#m8--desktop-app).
- **Linux system libraries:** with the crate in the workspace, `cargo clippy --workspace` and
  `cargo test --workspace` need WebKitGTK on Linux. Install the package list from M8-01 in every
  Linux CI job that builds the workspace, and add the list to AGENTS.md "Commands" and README's
  build section so agents and contributors know to install it. macOS and Windows need nothing.
  Check that the wasm32 job (`cargo check -p … --target wasm32-unknown-unknown`) is unaffected.
  The Linux runner is already short of disk (`ci.yml` already sets `CARGO_PROFILE_DEV_DEBUG: 0`
  and `CARGO_PROFILE_TEST_DEBUG: 0`, so there is no debuginfo left to trim): record free disk
  before and after adding the crate, and free space another way (e.g. clean the runner's
  preinstalled toolchains) if it gets tight. Cloud agent environments need the same packages;
  document the one-line install in AGENTS.md so a session can add it to its setup script, and say
  that without them (e.g. no `apt` rights) workspace commands need `--exclude datascript-desktop`.
- CI: build `datascript-desktop` on the existing `ubuntu`/`macos`/`windows` matrix.

## Acceptance criteria
- [ ] `cargo run -p datascript-desktop -- examples` opens a working workspace on macOS and Windows,
      and on Linux with the documented packages.
- [ ] A test that starting and stopping the app's server lifecycle (without a window) frees the port,
      including while a WebSocket client is connected and a query is running.
- [ ] Navigation to another origin and `target="_blank"` popups are refused (test or manual check
      written up).
- [ ] A command not granted to a window is refused when that window calls it (test or manual check
      written up).
- [ ] CI is green on all three OSes with the new crate; AGENTS.md lists the Linux packages.
- [ ] WEB_UI.md §6 desktop row and ARCHITECTURE.md's Frontends row describe what landed, and the
      crate graph in ARCHITECTURE.md includes `datascript-desktop`.

## Carried over
- [ ] (from M8-01) Add a typed runtime option on `ServerConfig` that allows Tauri's custom-protocol IPC origin (`ipc://localhost` / `http://ipc.localhost`) in `connect-src`, eliminating the first-IPC CSP violation and `postMessage` fallback. Keep `script-src 'self'` unchanged. Make it shell-neutral: a list of extra `connect-src` origins (e.g. `extra_connect_origins: Vec<String>`, empty by default so `ds ui` stays strictly `connect-src 'self'`), not a Tauri-named flag like `desktop_ipc: bool`. `datascript-desktop` passes the Tauri origins. The server then doesn't need to know which shell hosts it, so a different shell (or `ds ui` as a sidecar) can reuse the option unchanged. Validate each entry as an origin so a stray `;` or `'unsafe-inline'` can't widen the policy.
- [ ] (from M8-01) Use **unprefixed** `allow-<kebab-command-name>` permission names (not `app:allow-*`) for commands registered via `tauri_build::AppManifest::new().commands(&[...])`; `tauri-build 2.8` rejects `app:allow-*`.
- [ ] (from M8-01) Thread a shutdown signal into `handle_socket` + `writer_task` (`ws.rs`) and `export.rs`'s streaming body: axum 0.8 detaches upgraded WebSockets from `serve_with_shutdown` (leaving actively running queries to finish and zombie sockets serving new queries after shutdown returns), while an in-flight large HTTP export blocks `serve_with_shutdown`. Test the fix both **while a WS query is actively running** (aborting active runs) and while a large HTTP export is streaming.
- [ ] (from M8-01) Install the verified Ubuntu 24.04 package list (`libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf libxdo-dev libssl-dev`) in Linux workspace CI jobs and document it in `AGENTS.md` and `README.md` (`patchelf` is only needed for AppImage bundling in M8-09, included deliberately so CI and `AGENTS.md` share one list).
- [ ] (from M8-01) Gitignore `crates/datascript-desktop/gen/` and `crates/datascript-desktop/permissions/autogenerated/` (`tauri-build` generates OS-specific schemas and autogenerated command permission TOMLs there on build).

## Follow-ups
