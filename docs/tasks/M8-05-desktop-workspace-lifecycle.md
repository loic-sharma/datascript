# M8-05 — Desktop: welcome screen, folder picker and recent workspaces

**Status:** todo
**Depends on:** M8-03
**Crates:** `datascript-desktop`, `web/`
**Diagnostic codes:** none

## Goal
Let a user open the app without a terminal: pick a folder, reopen recent ones, and have several
workspaces open at once, each in its own window with its own server.

## Scope
- **Welcome window** shown when the app starts with no folder: "Open folder…" (native picker,
  `tauri-plugin-dialog`), a recent-workspaces list (name, path, last opened; remove from list), and
  a clear message for a recent folder that no longer exists. Build it as a small separate entry in
  `web/` that follows M4-22's design system, loaded from the app's bundled assets so its native
  calls do not need the `remote.urls` capability (M8-01 findings). Build it with its own script
  (e.g. `npm run build:welcome`) into the gitignored `web/dist-welcome/` that `build.frontendDist`
  points at, never into `web/dist` (the server already embeds the full SPA). M8-03's `build.rs`
  placeholder keeps workspace builds compiling when it hasn't been built.
- **Recent workspaces** stored as JSON in the OS config dir, next to the server prefs
  (`datascript-server/src/prefs.rs` picks that dir). Capped list, newest first. Honour
  `DATASCRIPT_CONFIG_DIR` as `ds ui` does (`crates/datascript-cli/src/main.rs`), so tests (M8-11)
  never touch a developer's real config.
- **Very large folders:** opening the home folder itself or a filesystem root (`/`, `C:\`) makes
  the file watcher scan everything. Show a plain warning that suggests a subfolder, and let the
  user continue.
- **One window and one server per workspace.** Opening a folder that is already open focuses its
  window. Closing a workspace window stops its server; closing the last one returns to the welcome
  window (Windows/Linux) or keeps the app running with no window (macOS convention). On macOS,
  handle `RunEvent::Reopen` (clicking the Dock icon) by showing the welcome window, so the user is
  never left with no window and, before M8-06, no menu to open one.
- Reopen the last workspaces on launch (on by default; a setting to turn it off can come later).
  Not when the app was launched to open a file (M8-07): then only that file's workspace opens.
- **Closing with unsaved work:** intercept `WindowEvent::CloseRequested` (and app quit) and don't
  stop the server straight away. Ask the page to flush its pending saves and, for a dirty
  Scratchpad, to confirm with an in-app dialog; close the window and stop the server once the page
  answers or a timeout passes. This adds the first `runtime.host` hook (a close-requested event the
  page answers); M8-06 adds the rest of the bridge. Use what M8-01 found about `pagehide` and
  `beforeunload`.
- **The welcome window closes** once a workspace window has opened from it. It comes back when the
  last workspace window closes (Windows/Linux), from the Dock (macOS, above), and later from
  File → Open Folder… (M8-06).
- Window title shows the workspace name.
- Build the welcome window from M4-22's tokens and components and meet
  [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes.
- Out of scope for now: a sample workspace or "New notebook…" on the welcome window (decided in
  planning, 2026-12-05; add a task if first-time users need it).

## Constraints
- M8-07 also routes files to workspace windows; run M8-05 first and keep the window registry in
  one module M8-07 can extend.

## Acceptance criteria
- [ ] Rust tests for the recent-workspaces store (add, dedupe, cap, missing folder) and the window
      registry (open, focus existing, close stops server).
- [ ] Closing a window with a pending auto-save keeps the edit, and closing with a dirty
      Scratchpad asks first (test with a short debounce, or a manual check written up).
- [ ] Screenshots of the welcome window in both themes attached to the PR.
- [ ] Any new use of origin-keyed browser storage in `web/` is listed in WEB_UI.md §6 with why it
      is safe to lose (D-080's storage rule).
- [ ] Manual check on macOS and Windows written up in the PR.

## Follow-ups
