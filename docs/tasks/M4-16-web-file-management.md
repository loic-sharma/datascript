# M4-16 — Web UI: safe file & folder management

**Status:** done — Added safe `POST /api/dir`, `PATCH /api/file`, and `DELETE /api/file` endpoints with atomic no-clobber rename, verify-then-delete folder safety, and own-change watcher suppression; wired file-tree dialogs, live tab retargeting/closing, parallel tree scans, and cold-start WS resync.
**Depends on:** M4-02, M4-10, M4-20
**Crates:** `datascript-server`, `web/`
**Diagnostic codes:** none

## Goal
Create folders and rename or delete `.dsnb`/`.ds` files and safe folders from the file tree, never
touching data files ([WEB_UI.md §4.1](../WEB_UI.md#41-left-pane--working-directory-tree--attached-tables)).
Split out of M4-05.

## Scope
- **Safe file/folder management** (`datascript-server` + `web/`): add `POST /api/dir`,
  `PATCH /api/file`, and `DELETE /api/file` following the symlink, atomic no-clobber rename (via
  `rustix` on Unix and `MoveFileExW` on Windows for files and folders, `hard_link` fallback for
  files only; a folder rename with no no-replace support is refused), OS
  clutter allow-list, and verify-then-delete folder rules in
  [WEB_UI.md §4.1](../WEB_UI.md#41-left-pane--working-directory-tree--attached-tables), reusing
  M4-20's symlink and extension checks.
- **Own changes are not external**: like M4-20's `PUT`, rename, delete, and new-folder requests
  record their own changes so M4-10's watcher does not broadcast them as external, and the UI
  moves an open notebook's view to its new path after a rename (or closes it after a delete)
  instead of showing the "changed on disk" banner.

## Acceptance criteria
- [x] Server API tests for `POST /api/dir`, `PATCH`, and `DELETE`: data-file and in-root symlink
      rejection (`notes.ds -> data/orders.csv`), folder-with-data-files/symlinks rejection, atomic
      no-clobber rename refusal on existing files (files and folders), verify-then-delete folder
      deletion with nested subfolders, a folder containing only notebooks and `.DS_Store` deleting
      cleanly, a folder with one hidden data file refused before anything is deleted (the error
      names the file), and a concurrent new file reported as a partial delete.
- [x] Playwright test of rename and delete from the file tree, including renaming the open
      notebook (the view follows the new path, no banner).

## Carried over
- [x] (from M4-02) Parallelize directory tree scans in `useWorkspaceTree.ts` (`runWorkspaceTreeScan` and `runPickerFolderScan`, which currently await `listFiles` one directory at a time) with a small concurrency cap (e.g. 6), or add a depth-limited recursive listing endpoint in `datascript-server`.
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.
- [x] (from M4-09) Close the cold-start race where a file created on disk after the initial `GET /api/files` tree scan completes but before `WS /api/ws` finishes opening is missed until another change happens in that folder — trigger a rescan only when the initial scan finished before the first WS open (avoiding a double tree scan on normal startup), with a unit test in `serverRuntime.test.ts` or `useWorkspaceSync`.

## Follow-ups
- Note: On case-insensitive filesystems (macOS APFS / Windows NTFS), a case-only rename such as `sales.dsnb` → `Sales.dsnb` is refused with `409 Conflict` by strict no-clobber (`verify_dest_absent` + `RENAME_EXCL` / `MoveFileExW` without replace). This is intentional under the no-clobber contract; users can rename via an intermediate name if changing only letter case.
