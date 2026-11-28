# M4-20 — Local server (`ds ui`): workspace files API

**Status:** done — Added reusable `path_guard` (sandbox, symlink/`O_NOFOLLOW`, extension checks) and workspace files API (`GET /api/files`, `GET`/`POST`/`PUT /api/file`) with atomic create/save, lossless `.dsnb` diffing, `428`/`409`/idempotent `200`, per-path locking, and last-written version tracking; flipped `ServerCapabilities::workspace_files` to `true`.
**Depends on:** M4-01, M4-13
**Crates:** `datascript-server`
**Diagnostic codes:** none

## Goal
Add the M4 v1 workspace files API to `datascript-server`: list the tree, read, create, and save
`.dsnb`/`.ds` files under the root, atomically and without ever losing bytes or touching data
files ([WEB_UI.md §4.1](../WEB_UI.md#41-left-pane--working-directory-tree--attached-tables),
[§6](../WEB_UI.md#server-auth-csp--api-contract-datascript-server-m4-01-m4-10-m4-14-m4-04--m4-16)).
Split out of M4-01, which builds the server, sign-in, `/api/info`, `/api/prefs`, `/api/schema`
and `/api/check`. Rename, delete, and folders are M4-16.

## Scope
- **Routes** (all behind M4-01's session cookie and `Origin` checks, confined to root per D-016;
  safety rules in [WEB_UI.md §4.1](../WEB_UI.md#41-left-pane--working-directory-tree--attached-tables)):
  - `GET /api/files?dir=&includeHidden=`: the directory tree under the root.
  - `GET /api/file`: returns parsed cells `{ kind, text }` via M4-13 for `.dsnb`, or raw text for
    `.ds`, plus `version`.
  - `POST /api/file`: create a new `.dsnb` or `.ds` file with `OpenOptions::create_new(true)`
    (`O_CREAT|O_EXCL`).
  - `PUT /api/file`: save under a per-path `tokio::sync::Mutex`.
- **Saving safely** (`PUT /api/file`):
  - Requires `expectedVersion` (`428 Precondition Required` without it) and answers `409` when it
    is stale.
  - Answers `200` with the current `version` (not `409`) when the version is stale but the file
    on disk already equals the request (normalized cells for `.dsnb`, LF text for `.ds`), so a
    resent save is harmless.
  - Diffs the content against the on-disk file via M4-13's lossless serializer, so untouched cells
    keep their exact bytes.
  - Writes atomically: temp file + `sync_all` + rename, keeping Unix permissions.
  - Returns `WriteResult { version }`, and records the `version` it wrote per path so M4-10's
    watcher can ignore the server's own writes.
- **Refusals**: `/api/file` refuses non-`.dsnb`/`.ds` paths, and every route that takes a path
  refuses any path with a symlink component under the root (`symlink_metadata` on each component + final
  `O_NOFOLLOW`). Keep these checks in one module so M4-16's rename, delete, and new-folder routes
  reuse them.

## Acceptance criteria
- [x] API integration tests covering:
  - `.csv`/`.parquet` write refusal;
  - in-root symlink refusal (`notes.ds -> data/orders.csv`);
  - atomic `O_CREAT|O_EXCL` create refusal on existing files;
  - atomic save and `409` conflicts;
  - lossless content-diff `PUT`s including **two consecutive saves** (edit cell A, save, use the
    returned `version`, edit cell B, save: cell A and untouched cells stay byte-identical);
  - a moved untouched cell keeping its bytes;
  - the same `PUT` sent twice (second one gets `200` with the current version, not `409`);
  - a `PUT` without `expectedVersion` getting `428`.

## Carried over
- [x] (from M4-01) Flip `ServerCapabilities::workspace_files` in `crates/datascript-server/src/api.rs` from `false` to `true` once `/api/files` and `/api/file` are wired up.

## Follow-ups
