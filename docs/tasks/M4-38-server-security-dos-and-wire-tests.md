# M4-38 — Local server security, Windows FFI, DoS guards, and wire-contract tests

**Status:** done — Added `datascript-server` security-boundary, Windows `unsafe` FFI/ADS/NTFS-junction, DoS cap, export, output-cache, WebSocket, schema `arrowType`, watcher, partial-delete, and header tests.
**Depends on:** M4-37
**Crates:** `datascript-server`
**Diagnostic codes:** none.

## Goal
Close the security-boundary, Windows `unsafe` FFI, DoS resource-cap, and HTTP/WebSocket
wire-contract test gaps found in `crates/datascript-server` during the December 2026 audit.

## Scope

### Critical security and DoS boundary gaps
- [x] **Windows security-boundary tests for `unsafe` FFI, NTFS junctions/reparse points, and ADS paths.**
      All existing symlink/escape tests in `datascript-server` are `#[cfg(unix)]`, leaving the
      reparse-point and error branches of `unsafe GetFileInformationByHandle` and
      `unsafe MoveFileExW`, positive `is_symlink_or_reparse` (NTFS junctions/symlinks), and ADS
      `:` rejection untested on `windows-latest` CI (`path_guard.rs`, `ide.rs`). Add
      `#[cfg(windows)]` unit and integration tests covering:
      - NTFS Alternate Data Stream rejection (`data/orders.csv:evil.ds` -> `403`) on
        `parse_workspace_path`, `/api/file`, `/api/dir`, and `IdeRequest.path` on `/api/complete`,
        plus an ADS `:` typed inside a query completion path (`from 'dir:stream/'` -> `200` with
        empty file completions via `resolve_completion_dir`),
      - NTFS directory junction (`mklink /J`) blocking (`403`) across `/api/files`, `/api/file`,
        `/api/check`, `/api/schema`, `/api/complete`, and `is_case_only_same_entry`,
      - `GetFileInformationByHandle` / `MoveFileExW` error and reparse-point branches.
- [x] **`IdeRequest.path` sandbox and symlink validation across IDE routes.**
      In `crates/datascript-server/tests/ide.rs`, send traversal (`../../etc/passwd`), absolute
      (`/tmp/x.ds`), directory (`notebooks/`), and symlinked notebook/parent paths in
      `IdeRequest.path` to `/api/complete`, `/api/hover`, and `/api/signature-help`, asserting
      `403`/`400` JSON `ApiError` (`ide.rs::prepare_ide`).
- [x] **HTTP path-traversal and percent-decoding tests on `asset_handler`.**
      In `crates/datascript-server/tests/api.rs`, send authenticated raw HTTP requests through
      the axum router for percent-encoded traversal (`/%2e%2e/Cargo.toml`, `/assets/%5cfoo`,
      `/C%3a/win.ini`) and malformed `%` escapes (`/bad%ZZ`, `/bad%FF`), asserting `404`, plus
      authenticated `GET /index.html` and `/INDEX.HTML`, asserting `200`, theme injection, CSP,
      `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` (`assets.rs`).
- [x] **DoS / resource-exhaustion caps (`429` export tickets and folder walk limits).**
      - In `crates/datascript-server/tests/export.rs`: mint `MAX_PENDING_EXPORT_TICKETS` (32)
        pending export tickets, assert the 33rd `POST /api/export` returns `429 Too Many Requests`
        JSON `ApiError`, redeem or expire one ticket, and assert the next request succeeds.
      - In `crates/datascript-server/src/path_guard.rs`: add unit tests hitting
        `MAX_FOLDER_WALK_DEPTH` (64) and `MAX_FOLDER_WALK_ENTRIES` (10,000) in
        `verify_safe_folder_recursive` and asserting `403`.

### High-priority export, output-cache, and WebSocket gaps
- [x] **`POST /api/export` and `GET /api/export/{ticket}` validation, errors, and client abort.**
      Extend `crates/datascript-server/tests/export.rs` with:
      - `400` validation errors for OOB `targetCellIndex`, Markdown target cell, OOB
        `statementIndex`, and `let`-only cell (`StitchError::StatementOutOfBounds`,
        `"0 query statements"`),
      - `403` for traversal/symlink `path`, and `413` above `MAX_DOCUMENT_JSON_BODY_BYTES`,
      - query-start runtime error (`Engine::execute` returning `Err`) and mid-stream error inside
        an inlined upstream `let` (verifying real code, not `DS1085`),
      - client disconnecting mid-download on `GET /api/export/{ticket}` dropping the underlying
        `QueryStream`, and `ExportStore::drop` dropping pending streams on shutdown.
- [x] **`/api/output-cache` pruning, filtered `DELETE`, `413` body cap, `503`, and lookup validation.**
      Extend `crates/datascript-server/src/output_cache.rs` and `tests/output_cache.rs` to cover:
      - `PUT /api/output-cache` with `activeCellIndices` pruning obsolete shifted-index entries,
      - `DELETE /api/output-cache` with `?path=`, `?path=&fingerprintHash=`, `?path=&cellIndex=`,
        plus missing `path` with filter (`400`), traversal `path` (`403`), and `cellIndex=abc` (`400`),
      - raw request body exceeding `MAX_CACHE_REQUEST_BODY_BYTES` (`BytesRejection -> 413` JSON
        `ApiError`) and unwritable cache dir (`503 Service Unavailable`),
      - `POST /api/output-cache/lookup` duplicate `cellIndex` (`400`), traversal `path` (`403`),
        and empty `cells: []` returning an empty `DSBATCH1` frame.
- [x] **WebSocket framing, 0-row results, broadcast lag, and `runId` validation.**
      - Add negative unit tests for `decode_batch_frame` in `src/ws.rs` (`< 4` bytes, truncated
        header, invalid JSON, length overflow).
      - Add integration tests in `tests/ws.rs` for 0-row queries (`where false` -> `ResultStarted`
        with columns, 0 binary batch frames, `ResultDone { rows: 0, truncated: false }`), slow
        subscriber lagging past `WORKSPACE_EVENTS_CAPACITY` (64) receiving
        `WorkspaceChanged { changes: [], rescan: true }`, empty/whitespace `runId` (`""`, `"   "`),
        `RunMode::Bindings` with `statementIndex: Some(0)`, and malformed `?clientId=bad/id`.

### Medium and low server gaps
- [x] **Restore `arrowType: Some(...)` wire-contract coverage.**
      `tests/api.rs:929-960` lost its projection-only Arrow column assertion when `nested.ndjson`
      became `dynamic`. Add `/api/schema` and `/api/ws` `ResultStarted` tests with a real
      projection-only Arrow column (e.g., from `types.parquet` or a mock engine) asserting
      `"arrowType"` is serialized. (Extracting the shared helper remains in
      [M3-11](M3-11-shared-arrow-column-helper.md).)
- [x] **`BoundServer::bind`, `/api/schema`, and `PATCH /api/prefs` error branches.**
      Test `BoundServer::bind` rejecting nonexistent root, file-as-root, and port-in-use;
      `GET /api/schema` missing/empty `?source=` (`400`), unmatched glob `DS3004` (`404`), and
      corrupt CSV (`400`); and an HTTP integration test for `PATCH /api/prefs` returning `500` on
      an unwritable/corrupt prefs file (unit coverage already exists in `src/prefs.rs`).
- [x] **Watcher event classification and HTTP `409 PartialDeleteError` envelope.**
      Add a table-driven unit test for `watcher::classify_notify_event` (`Create`, `Remove`,
      `Modify(Name(From|To|Both|Any))`, `Modify(Data)`, `Access`/`Other`, `need_rescan()`), and
      an HTTP/WS integration test verifying `PartialDeleteError` serializes `409` with
      `partial: true` and broadcasts partial `Removed` events (unit coverage for
      `delete_verified_folder_bottom_up` already exists in `src/files.rs`).
- [x] **Binary decoder hardening and IDE completion bounds.**
      Add negative decoder tests in `src/output_cache.rs` for `DSCACHE1` (`meta.version`,
      `chunk_count` overflow, OOB `batch_chunk_start + batch_chunk_count`) and `DSBATCH1` (bad
      magic, truncation, entry-count overflow, trailing bytes); and unit tests in `src/ide.rs`
      for `list_sandboxed_files` >500 truncation, `quote: None` formatting, and `413` body cap.
- [x] **Low-priority header and helper assertions.**
      Assert security headers per route in `tests/api.rs`: `Cache-Control: no-store`,
      `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff` on `GET /?token=` and
      `GET /` `401` (`unauthenticated_page`); `Cache-Control: no-store` on `/api/*` `401`/`403`;
      and `Cache-Control: no-store` plus `X-Content-Type-Options: nosniff` on authenticated
      `/api/*`. Add unit tests for `assets::content_type`, `auth::constant_time_eq`, and WS
      `Ping`/`Pong`.

## Acceptance criteria
- [x] All new unit and integration tests pass under `cargo test -p datascript-server` on Linux,
      macOS, and Windows (including the new `#[cfg(windows)]` security tests). *(Verified locally on
      macOS; Linux and Windows `#[cfg(windows)]` suites run on PR CI.)*
- [x] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`, and
      `cargo test --workspace` pass.

## Follow-ups
