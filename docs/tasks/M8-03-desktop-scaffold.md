# M8-03 — `datascript-desktop` scaffold

**Status:** todo
**Depends on:** M8-01
**Crates:** `datascript-desktop` (new), CI
**Diagnostic codes:** none

## Goal
Add the desktop app as a workspace member (D-078): a Tauri 2 crate that starts the in-process
server for one workspace folder, opens a window at its launch URL, and shuts down cleanly. Builds
in CI on macOS, Windows and Linux. No packaging yet (M8-08, M8-09).

## Scope
- `crates/datascript-desktop/` (picked up by `members = ["crates/*"]`), product name "DataScript",
  binary `datascript-desktop`. `tauri.conf.json` and `capabilities/` live in the crate. Pin Tauri 2
  in `[workspace.dependencies]`.
- On start: build a `Session` and `BoundServer` the way `ds ui` does (`crates/datascript-cli/src/main.rs`,
  `ui`), on a tokio runtime the app owns, then open a window at `launch_url()`. For now the folder
  comes from the first command-line argument, or the current directory; the folder picker is M8-05.
- **No white flash:** set the window's background colour before the page loads, from the
  workspace's saved theme (`WorkspacePrefs.theme`; `system` follows the OS setting). The prefs
  module is private today, so add a small public getter to `datascript-server` rather than reading
  the prefs file directly. The welcome window (M8-05) follows the OS setting.
- On window close: `serve_with_shutdown` finishes, the runtime stops, the process exits. No orphan
  server.
- **Startup errors** (folder missing, not a folder, cannot bind) show a native dialog in plain
  words with a fix, in the style of `report_ui_bind_error`, and the app exits non-zero. They are
  not DataScript diagnostics, so no DS codes.
- **The SPA is the one the server already embeds** (`rust-embed` in `datascript-server`, with
  `allow_missing` so workspace builds work without `npm run build`). Do not point Tauri's
  `build.frontendDist` at `web/dist`: that would embed the whole SPA a second time, and
  `tauri::generate_context!()` fails to compile when `frontendDist` is missing, which would break
  `cargo clippy/test --workspace` on a fresh checkout. Point it at a small directory that always
  exists (a committed placeholder page until M8-05 adds the welcome screen).
- Release builds need `web/dist` built first (same rule as M6-02's carried-over item). Check that in
  the packaging workflow (M8-08), not in `build.rs`, so ordinary workspace builds never fail on it.
- Apply what M8-01 found (port choice, capabilities, CSP) and the guardrails in
  [tasks/README.md § M8](README.md#m8--desktop-app).
- **Linux system libraries:** with the crate in the workspace, `cargo clippy --workspace` and
  `cargo test --workspace` need WebKitGTK on Linux. Install the package list from M8-01 in every
  Linux CI job that builds the workspace, and add the list to AGENTS.md "Commands" and README's
  build section so agents and contributors know to install it. macOS and Windows need nothing.
  Check that the wasm32 job (`cargo check -p … --target wasm32-unknown-unknown`) is unaffected.
  The Linux runner is already short of disk (`ci.yml` strips debuginfo for that reason): record
  free disk before and after adding the crate, and trim (e.g. `debug = 0` for the GTK graph) if it
  gets tight. Cloud agent environments need the same packages; document the one-line install in
  AGENTS.md so a session can add it to its setup script.
- CI: build `datascript-desktop` on the existing `ubuntu`/`macos`/`windows` matrix.

## Acceptance criteria
- [ ] `cargo run -p datascript-desktop -- examples` opens a working workspace on macOS and Windows,
      and on Linux with the documented packages.
- [ ] A test that starting and stopping the app's server lifecycle (without a window) frees the port.
- [ ] CI is green on all three OSes with the new crate; AGENTS.md lists the Linux packages.
- [ ] WEB_UI.md §6 desktop row and ARCHITECTURE.md's Frontends row describe what landed, and the
      crate graph in ARCHITECTURE.md includes `datascript-desktop`.
- [ ] Any new use of origin-keyed browser storage in `web/` is listed in WEB_UI.md §6 with why it
      is safe to lose (D-078's storage rule).

## Follow-ups
