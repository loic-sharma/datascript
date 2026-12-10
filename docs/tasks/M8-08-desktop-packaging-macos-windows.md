# M8-08 — Desktop packaging: macOS and Windows (unsigned)

**Status:** todo
**Depends on:** M8-05
**Crates:** `datascript-desktop`, CI / release tooling
**Diagnostic codes:** none

## Goal
Produce installable desktop builds for macOS and Windows from CI, unsigned for now (signing is
M8-10), so the app can be tried outside a dev checkout.

## Scope
- CI workflow (`tauri-apps/tauri-action` or `cargo tauri build`) that runs `npm run build` and the
  welcome screen's build (M8-05) in `web/`, checks that both `web/dist/index.html` and
  `web/dist-welcome/index.html` exist and that the welcome page doesn't contain M8-03's
  placeholder marker (an existence check alone passes if `build.rs` ran earlier), then
  builds:
  - macOS: universal (or separate arm64 and x86_64) `.app` in a `.dmg`.
  - Windows: NSIS `.exe` installer and/or `.msi` (pick one primary and say why). Keep Tauri's
    default WebView2 install mode (download it during install if missing); choosing the final mode
    is M8-13.
- Run on manual dispatch and on release tags; upload artifacts to the workflow run. Nothing is
  published (same maintainer-approval rule as M6-02).
- App metadata: version from the workspace (it is `0.0.0` today; dry runs may set a numeric test
  version, since `.msi` rejects non-numeric pre-release tags), identifier, product name, M8-03's placeholder icon set.
- Document in README how to open an unsigned build (macOS right-click → Open; Windows SmartScreen
  "More info → Run anyway").
- Coordinate with M6-02: if M6-02 has landed, add these artifacts to its release dry run; if not,
  add a "Carried over" item to M6-02 to include them.

## Acceptance criteria
- [ ] A manual CI run produces a `.dmg` and a Windows installer that install and open a workspace.
- [ ] Installed size and cold start recorded in the task file, compared with M8-01's numbers.

## Carried over
- [ ] (from M8-01) Ensure `CI=true` is set when bundling macOS `.dmg` in headless/non-interactive environments (`bundle_dmg.sh` otherwise times out running Finder AppleScript with error `-1712`).
- [ ] (from M8-01) Consider stripping symbols (`strip = "symbols"`, keeping unwind tables for `catch_unwind`/`DS9001`) in desktop release packaging: `strip -x` reduced the macOS spike binary from 110.7 MB to 81.1 MB (~27%).

## Follow-ups
