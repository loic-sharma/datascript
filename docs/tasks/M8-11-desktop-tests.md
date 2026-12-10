# M8-11 — Desktop tests

**Status:** todo
**Depends on:** M8-05, M8-07
**Crates:** `datascript-desktop`, CI
**Diagnostic codes:** none

## Goal
Cover the desktop app with automated tests beyond the unit tests each M8 task adds, so a change to
the server, `web/` or Tauri does not break the app silently.

## Scope
- **Smoke E2E:** launch the built app against a fixture workspace, wait for the UI, run one cell,
  check rows render, close, check the port is freed. `tauri-driver` (WebDriver) works on Linux and
  Windows only; run it there in CI. On macOS, run a lifecycle test without the webview plus the
  existing Playwright suite against the same embedded server setup. Linux CI needs `xvfb-run` and
  `webkit2gtk-driver`; Windows CI needs an `msedgedriver` matching the installed WebView2.
- Set M8-07's single-instance opt-out, so a test run never hands its folder to an open copy of the
  app (one test keeps single-instance on, with no other copy running, to cover it). Check which
  OSes the plugin enforces single-instance on (on macOS a bundled `.app` may rely on
  LaunchServices instead) and run that test only there.
- Point `DATASCRIPT_CONFIG_DIR` at a temporary folder so tests never read or write a developer's
  real recent workspaces, window state or prefs.
- Run the smoke test on every PR that touches `crates/datascript-desktop`, `crates/datascript-server`
  or `web/`.
- Document how to run the desktop tests in TESTING.md.

## Acceptance criteria
- [ ] Smoke E2E green in CI on Linux and Windows; macOS lifecycle test green.

## Carried over
- [ ] (from M8-01) `tauri-driver` does not support macOS (already noted in Scope above: lifecycle test + Playwright against the embedded server). Confirm whether that coverage is sufficient for macOS or add a lightweight `initialization_script` WKWebView smoke probe (as in `spikes/tauri-desktop --probe` / `--ui-probe`) for real macOS webview assertions.

## Follow-ups
