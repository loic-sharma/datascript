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
- On window close: `serve_with_shutdown` finishes, the runtime stops, the process exits. No orphan
  server.
- **Startup errors** (folder missing, not a folder, cannot bind) show a native dialog in plain
  words with a fix, in the style of `report_ui_bind_error`, and the app exits non-zero. They are
  not DataScript diagnostics, so no DS codes.
- The SPA is the one the server already embeds; release builds need `web/dist` built first (same
  rule as M6-02's carried-over item). `build.rs` or a CI step checks `web/dist/index.html` exists.
- Apply what M8-01 found (port choice, capabilities, CSP) and the guardrails in
  [tasks/README.md § M8](README.md#m8--desktop-app).
- **Linux system libraries:** with the crate in the workspace, `cargo clippy --workspace` and
  `cargo test --workspace` need WebKitGTK on Linux. Install the package list from M8-01 in every
  Linux CI job that builds the workspace, and add the list to AGENTS.md "Commands" and README's
  build section so agents and contributors know to install it. macOS and Windows need nothing.
  Check that the wasm32 job (`cargo check -p … --target wasm32-unknown-unknown`) is unaffected.
- CI: build `datascript-desktop` on the existing `ubuntu`/`macos`/`windows` matrix.

## Acceptance criteria
- [ ] `cargo run -p datascript-desktop -- examples` opens a working workspace on macOS and Windows,
      and on Linux with the documented packages.
- [ ] A test that starting and stopping the app's server lifecycle (without a window) frees the port.
- [ ] CI is green on all three OSes with the new crate; AGENTS.md lists the Linux packages.
- [ ] WEB_UI.md §6 desktop row describes what landed.

## Follow-ups
