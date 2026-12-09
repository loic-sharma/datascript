# M4-35 — Web UI & server: file management follow-ups

**Status:** done — Closed mid-scan cold-start sync gap with scoped folder catch-up, added per-client `clientId` WebSocket/HTTP watcher suppression for multi-window sync, improved case-only rename errors on case-insensitive filesystems, returned non-partial `409` errors when folder delete removes zero entries, and counted only newly discovered entries toward `MAX_REMAINING_REPORT_ENTRIES`.
**Depends on:** M4-16
**Crates:** `datascript-server`, `web/`
**Diagnostic codes:** none

## Goal
Address the five minor edge cases identified during the M4-16 PR #82 review across cold-start
startup sync, multi-window watcher broadcasting, case-only rename errors, and partial-delete
reporting.

## Scope
- **Mid-scan cold-start sync** (`web/src/workspace/useWorkspaceSync.ts`, `useWorkspaceTree.ts`):
  close the residual cold-start window where a file is created in a folder the initial scan has
  already listed and `WS /api/ws` opens while that scan is still running.
- **Per-client watcher suppression for multi-window sync** (`crates/datascript-server/src/watcher.rs`,
  `files.rs`, `docs/WEB_UI_WIRE.md`): broadcast rename/delete/mkdir changes to every connected client
  except the one that initiated the mutation so other open browser windows do not keep a stale file
  tree or hit `404` on their next save.
- **Clearer case-only rename error on case-insensitive filesystems** (`crates/datascript-server/src/path_guard.rs`):
  when a rename on macOS or Windows only changes letter case (e.g. `sales.dsnb` → `Sales.dsnb`),
  return a message explaining the case-only limitation and suggesting an intermediate name instead
  of the generic "destination already exists" error.
- **Zero-deleted folder delete errors** (`crates/datascript-server/src/files.rs`): when
  `delete_verified_folder_bottom_up` fails before removing any entry (`deleted.is_empty()`), return
  an ordinary error explaining that nothing was deleted and why rather than a `partial: true`
  response that hides the Delete button in the dialog.
- **Accurate partial-delete remaining-entry cap** (`crates/datascript-server/src/files.rs`): in
  `collect_remaining_dir_entries`, count only newly discovered entries toward
  `MAX_REMAINING_REPORT_ENTRIES` so a folder with over 1,000 verified files still names a newly
  appeared blocking file in `remaining`.

## Acceptance criteria
- [x] Unit tests in `web/` covering a WebSocket opening mid-initial-scan after a directory was
      already listed (verifying the catch-up rescan runs without regressing normal startup).
- [x] Server tests in `crates/datascript-server` covering:
  - [x] Two connected WebSocket clients where one renames/deletes a file and the other receives the
        `workspaceChanged` update (with `docs/WEB_UI_WIRE.md` updated).
  - [x] Case-only rename on case-insensitive filesystems returning a clear message suggesting an
        intermediate name.
  - [x] Folder delete failing before any unlink (`deleted.is_empty()`) returning a non-partial error
        rather than `partial: true`.
  - [x] Partial delete on a folder with >1,000 entries still reporting a newly appeared file in
        `remaining`.

## Carried over
- [x] (from M4-16) Close the mid-scan cold-start gap in `web/src/workspace/useWorkspaceSync.ts` (`handleInitialWsOpen`): if `WS /api/ws` opens while the initial scan is still running, trigger a catch-up rescan when the scan finishes (optionally scoped to folders listed before the socket opened).
- [x] (from M4-16) Broadcast server-initiated renames and deletes to every connected WebSocket client except the client that made the request (`crates/datascript-server/src/watcher.rs`), and update `docs/WEB_UI_WIRE.md`.
- [x] (from M4-16) Return a clearer error message for case-only renames on macOS/Windows (`crates/datascript-server/src/path_guard.rs`) that suggests renaming via an intermediate name.
- [x] (from M4-16) When `delete_verified_folder_bottom_up` fails with `deleted.is_empty()` (`crates/datascript-server/src/files.rs`), return a normal error explaining that nothing was deleted and why instead of a `partial: true` response.
- [x] (from M4-16) In `collect_remaining_dir_entries` (`crates/datascript-server/src/files.rs`), count only newly discovered entries toward `MAX_REMAINING_REPORT_ENTRIES` so folders with >1,000 files still include the newly appeared blocking file in `remaining`.

## Follow-ups
- Carried over to [M4-37](M4-37-web-multi-window-rename-sync.md): cross-window rename provenance so
  open tabs in other windows remap paths on file/folder rename instead of showing as deleted, and
  file-identity (`(dev, ino)` / Windows file index) comparison in `is_case_only_same_entry` for
  Linux casefold ext4 and APFS NFC/NFD normalization.
- *Design note (no follow-up required):* `runWorkspaceTreeScan` intentionally reports `""` only via
  `onDirListed("")` after the root `listFiles("")` resolves rather than via `onDirStarted("")` while
  in flight. On normal cold startup, `listFiles("")` and the `WS /api/ws` upgrade race concurrently,
  so reporting an in-flight root would trigger a redundant second root fetch on most normal startups.
  If `listFiles("")` finishes before WS opens, the root *is* caught up (Case 1 when there are no
  subdirectories, or Case 2 via `listedDirs = [""]` when subdirectories exist); only the
  sub-millisecond localhost transit window of the initial root response is left uncovered by design.
