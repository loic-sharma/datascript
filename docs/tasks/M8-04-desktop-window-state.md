# M8-04 — Desktop: remember window size and position

**Status:** todo
**Depends on:** M8-05
**Crates:** `datascript-desktop`
**Diagnostic codes:** none

## Goal
Reopen each workspace window where the user left it: size, position, maximised or full-screen
state. Desktop users expect this, and `ds ui` has no equivalent.

## Scope
- Store window state per workspace in the OS config dir, next to M8-05's recent-workspaces file,
  not in browser storage (D-080: the page's origin changes with the port). Consider
  `tauri-plugin-window-state`; if it can't key state by workspace, write a small store instead.
  Honour `DATASCRIPT_CONFIG_DIR` like M8-05's store.
- Restore on open, clamped to a monitor that still exists (a window saved on a disconnected
  second display must open on screen).
- Out of scope: in-page UI state (open tabs, pane sizes). Those belong to `web/` tasks and must
  follow D-080's storage rule if they persist anything.

*Note:* this task was rescoped during planning review. The theme already persists through the
server (`assets.rs` stamps `data-theme-pref` on `index.html`, `web/public/theme-init.js` prefers it,
and `WorkspaceShell.tsx` saves through `runtime.updatePrefs`), and M4-07 already stores its cache in
the OS cache dir to survive `ds ui`'s random port, so neither needs desktop work.

## Acceptance criteria
- [ ] Rust tests for the store and the off-screen clamp.
- [ ] Manual check on macOS and Windows: resize, quit, relaunch; unplug a display.

## Follow-ups
