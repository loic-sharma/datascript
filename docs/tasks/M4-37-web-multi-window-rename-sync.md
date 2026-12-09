# M4-37 — Web UI & server: multi-window rename tab remapping & file-identity case check

**Status:** todo
**Depends on:** M4-35
**Crates:** `datascript-server`, `web/`
**Diagnostic codes:** none

## Goal
Preserve open tab paths across browser windows when another window renames a file or folder (instead of marking those tabs as deleted on disk), and tighten case-only rename detection to compare on-disk file identity rather than canonical path strings.

## Scope
- **Cross-window rename metadata (`crates/datascript-server/src/watcher.rs`, `files.rs`, `docs/WEB_UI_WIRE.md`, `web/src/runtime/types.ts`, `web/src/workspace/useWorkspaceSync.ts`):**
  - Extend `WorkspaceFileChange` with optional rename provenance (e.g. `renamedFrom` or `{ from, to }` pairs) emitted by server-initiated `PATCH /api/file` file and folder renames.
  - Update `useWorkspaceSync` so receiving windows remap matching open tabs (and nested tabs under a renamed folder) the same way local `handleFileRenamed` / `handleFolderRenamed` do, preserving clean/dirty state and save queue targets rather than showing the deleted-on-disk conflict banner.
  - Document the wire extension in `docs/WEB_UI_WIRE.md`.
- **File-identity check for case-only renames (`crates/datascript-server/src/path_guard.rs`):**
  - Compare on-disk file identity (`(dev, ino)` via `std::os::unix::fs::MetadataExt` on Unix; volume serial + file index or `same-file` on Windows) in `is_case_only_same_entry` instead of relying on `fs::canonicalize` returning the on-disk dirent casing, so Linux ext4 casefold (`+F`) directories and macOS APFS Unicode normalization (NFC vs NFD) return the clearer case-only rename message too.

## Acceptance criteria
- [ ] `PATCH /api/file` on a file or folder emits rename provenance in the `workspaceChanged` WebSocket event (documented in `docs/WEB_UI_WIRE.md`), and a server integration test verifies the payload.
- [ ] Hook/unit tests in `web/` verify that when another window renames a file or folder containing open tabs, `useWorkspaceSync` remaps those tabs' paths without flagging them as deleted.
- [ ] Unit tests in `crates/datascript-server` verify `is_case_only_same_entry` uses file identity while preserving the case-sensitive distinct-file behavior.

## Carried over
- [ ] (from M4-35) Broadcast rename provenance (`renamedFrom` or `{ from, to }` pairs) in `WorkspaceFileChange` for server `PATCH /api/file` renames and remap open tabs in `useWorkspaceSync.ts` instead of treating renamed ancestor folders as deleted.
- [ ] (from M4-35) Replace `fs::canonicalize` path equality in `is_case_only_same_entry` (`crates/datascript-server/src/path_guard.rs`) with on-disk file-identity comparison (`(dev, ino)` on Unix, volume serial + file index on Windows) so Linux casefold ext4 (`+F`) directories and APFS NFC/NFD normalization are detected accurately.

## Follow-ups
None.
