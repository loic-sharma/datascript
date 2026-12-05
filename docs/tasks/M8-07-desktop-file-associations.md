# M8-07 — Desktop: open `.dsnb` and `.ds` files from the OS

**Status:** todo
**Depends on:** M8-05, M8-06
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
- **Opening the tab:** the UI needs a way to be told "open this file", without a new desktop-only
  HTTP endpoint (guardrail 2). Do not use a query parameter on `launch_url()`: `auth.rs` answers
  `GET /?token=` with a `302` to a bare `/`, which drops it. Instead, on mount the page asks
  `runtime.host` for any pending file to open (the desktop side keeps it until asked), and windows
  already open get M8-06's open-file event.
- A file outside any folder the user could open (e.g. a home directory root) follows the same
  folder rules as `ds ui` and M8-05.

## Acceptance criteria
- [ ] Rust tests for the workspace-picking rule (nested workspaces, no match, path normalisation
      incl. Windows case-insensitivity and `\\?\` prefixes; `strip_verbatim` in
      `datascript-server/src/lib.rs` is `pub(crate)`; make it public with a doc comment (or move
      it to a shared helper) rather than copying it).
- [ ] Manual check on macOS and Windows: cold start with a file, file while running, file in an
      open workspace.

## Follow-ups
