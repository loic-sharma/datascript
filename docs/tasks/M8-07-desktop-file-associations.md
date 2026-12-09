# M8-07 — Desktop: open `.dsnb` and `.ds` files from the OS

**Status:** todo
**Depends on:** M8-05, M8-06
**Crates:** `datascript-desktop`, `datascript-server` (makes `strip_verbatim` public), `web/`
**Diagnostic codes:** none

## Goal
Double-clicking a `.dsnb` or `.ds` file (or "Open with DataScript") opens it in the app: in the
window of the workspace that contains it if one is open, otherwise in a new workspace window for
the file's folder.

## Scope
- File associations in `tauri.conf.json` for `.dsnb` and `.ds` (M8-03's placeholder icons until
  M8-10).
- **Single instance** (`tauri-plugin-single-instance`, registered **first**, before every other
  plugin on `tauri::Builder`; its callback gets `(app, argv, cwd)`, so resolve relative paths in
  `argv` against that `cwd`, not the running app's): a second
  launch hands its arguments to the running app and exits. macOS delivers files through the "opened" run event; handle both paths.
  On Windows and Linux a cold start from a double-click passes a *file* path (not a folder) in
  `std::env::args()`, so M8-03's "first argument is the folder" rule must tell the two apart. On
  macOS, `RunEvent::Opened` delivers percent-encoded `file://` URLs; convert with
  `Url::to_file_path()`.
- **Test opt-out:** the single-instance lock is OS-wide and ignores `DATASCRIPT_CONFIG_DIR`, so a
  test run would hand its folder to a developer's open DataScript and exit. Add an opt-out env var
  (e.g. `DATASCRIPT_DESKTOP_NO_SINGLE_INSTANCE=1`) that M8-11 sets, kept separate from
  `DATASCRIPT_CONFIG_DIR` so single-instance itself stays testable.
- **Picking the workspace:** resolve the file's real path first (a double-clicked symlink points
  somewhere else, and the workspace sandbox refuses symlinks inside it). Then pick the deepest open
  workspace that contains it; else open its parent folder as a new workspace, with M8-05's warning
  if that folder is the home folder or a filesystem root.
- **Cold start from a file:** only that file's workspace opens; M8-05's "reopen the last
  workspaces" is skipped.
- **Opening the tab:** the UI needs a way to be told "open this file", without a new desktop-only
  HTTP endpoint (guardrail 2). Do not use a query parameter on `launch_url()`: `auth.rs` answers
  `GET /?token=` with a `302` to a bare `/`, which drops it. Instead, the desktop side keeps a
  **queue** of pending files per window, and on mount the page drains it with
  `runtime.host.takePendingOpenFiles()`. A second file opened while a new window is still loading
  joins the queue instead of being lost. Once the page has mounted, further files arrive through
  M8-06's open-file event.

## Acceptance criteria
- [ ] Rust tests for the workspace-picking rule (nested workspaces, no match, path normalisation
      incl. Windows case-insensitivity and `\\?\` prefixes; `strip_verbatim` in
      `datascript-server/src/lib.rs` is `pub(crate)`; make it public with a doc comment (or move
      it to a shared helper) rather than copying it).
- [ ] Manual check on macOS and Windows: cold start with a file, file while running, file in an
      open workspace.

## Carried over
- [ ] (from M8-01) Handle macOS `RunEvent::Opened` both before and after `RunEvent::Ready` (on a single cold LaunchServices launch, `Opened` arrived at `+75 ms` with `file:///private/tmp/...` before `Ready` at `+179 ms`; any post-`Ready` grace window such as ~100–200 ms is an unmeasured heuristic, not a tested value).

## Follow-ups
