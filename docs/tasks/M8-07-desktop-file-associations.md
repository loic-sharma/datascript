# M8-07 — Desktop: open `.dsnb` and `.ds` files from the OS

**Status:** todo
**Depends on:** M8-05
**Crates:** `datascript-desktop`, `web/`
**Diagnostic codes:** none

## Goal
Double-clicking a `.dsnb` or `.ds` file (or "Open with DataScript") opens it in the app: in the
window of the workspace that contains it if one is open, otherwise in a new workspace window for
the file's folder.

## Scope
- File associations in `tauri.conf.json` for `.dsnb` and `.ds` (icons can be placeholders until
  M8-10).
- **Single instance** (`tauri-plugin-single-instance`): a second launch hands its arguments to the
  running app and exits. macOS delivers files through the "opened" run event; handle both paths.
- **Picking the workspace:** the deepest open workspace that contains the file; else open the
  file's parent folder as a new workspace.
- **Opening the tab:** the UI needs a way to be told "open this file". Add it without a new
  desktop-only HTTP endpoint (guardrail 2): e.g. a `?open=<relative path>` launch parameter read
  once at start, plus a `runtime.host` event for windows already open.
- A file outside any folder the user could open (e.g. a home directory root) follows the same
  folder rules as `ds ui` and M8-05.

## Acceptance criteria
- [ ] Rust tests for the workspace-picking rule (nested workspaces, no match, path normalisation
      incl. Windows case-insensitivity and `\\?\` prefixes; see `strip_verbatim`).
- [ ] Manual check on macOS and Windows: cold start with a file, file while running, file in an
      open workspace.

## Follow-ups
