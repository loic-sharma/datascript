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
  calls do not need the `remote.urls` capability (M8-01 findings). Build it to its own small
  output directory (e.g. `web/dist-welcome/`) that `build.frontendDist` points at, never to
  `web/dist` (the server already embeds the full SPA). Keep M8-03's committed placeholder in place
  so workspace builds without `npm run build` still compile.
- **Recent workspaces** stored as JSON in the OS config dir, next to the server prefs
  (`datascript-server/src/prefs.rs` picks that dir). Capped list, newest first.
- **One window and one server per workspace.** Opening a folder that is already open focuses its
  window. Closing a workspace window stops its server; closing the last one returns to the welcome
  window (Windows/Linux) or keeps the app running with no window (macOS convention). On macOS,
  handle `RunEvent::Reopen` (clicking the Dock icon) by showing the welcome window, so the user is
  never left with no window and, before M8-06, no menu to open one.
- Reopen the last workspaces on launch (on by default; a setting to turn it off can come later).
- **The welcome window closes** once a workspace window has opened from it. It comes back when the
  last workspace window closes (Windows/Linux), from the Dock (macOS, above), and later from
  File → Open Folder… (M8-06).
- Window title shows the workspace name.
- Out of scope for now: a sample workspace or "New notebook…" on the welcome window (decided in
  planning, 2026-12-05; add a task if first-time users need it).

## Constraints
- M8-07 also routes files to workspace windows; run M8-05 first and keep the window registry in
  one module M8-07 can extend.

## Acceptance criteria
- [ ] Rust tests for the recent-workspaces store (add, dedupe, cap, missing folder) and the window
      registry (open, focus existing, close stops server).
- [ ] Manual check on macOS and Windows written up in the PR.

## Follow-ups
