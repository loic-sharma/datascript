# M8-02 — Server: request/response service layer

**Status:** todo
**Depends on:** M4-16
**Crates:** `datascript-server`
**Diagnostic codes:** none

## Goal
Pull the logic of `datascript-server` out of its axum handlers into a layer that does not know
about HTTP, so the same functions can later back Tauri IPC commands (M8-12) as well as the HTTP and
WebSocket routes. This is a refactor with no change in behaviour: every existing server test,
`web/` E2E test and the HTTP wire format (WEB_UI_WIRE.md) stay as they are. It is optional for the
desktop app's first phase (D-080) but keeps a later switch to IPC (M8-12) small. Streaming runs and
exports are split out to M8-15, which builds on this task.

## Scope
- Today the handlers mix logic with axum types: `files.rs` (`get_file`, `put_file`, `patch_file`,
  `delete_file`, …) builds `Response`s inline (`read_only_response`, `file_too_large_response`,
  `join_error_response`), and `api.rs` and `ide.rs` do the same. `path_guard.rs` also imports axum,
  for `PathError`'s `IntoResponse`; move that mapping into the HTTP layer. Move the logic into plain
  functions on a service type (e.g. `WorkspaceService` holding what `AppState` holds minus HTTP
  concerns) that take typed requests and return `Result<T, ServiceError>`.
- `ServiceError` carries what the HTTP layer needs to pick a status code (not found, conflict with
  current version, too large, read-only with reason, invalid content, …) plus the plain-words
  message. The axum layer maps it to today's status codes and `ApiError` bodies. A unit test pins
  that mapping.
- Watcher events (`WorkspaceChangedEvent`) are transport-free, but since M4-35 `watcher.rs` imports
  `axum::http::HeaderMap` for `extract_client_id()` (the `x-datascript-client-id` header). Move the
  header reading into the HTTP layer and pass `origin_client_id: Option<String>` to the service.
  Expose a subscribe method on the service.
- Auth, CSP, cookies, origin checks and static assets stay in the HTTP layer; they are not part of
  the service.
- Public API: export the service type and its request/response types from `lib.rs` with doc
  comments, so `datascript-desktop` can call them later. Keep the existing `pub use`s.
- Describe the two layers in ARCHITECTURE.md (the local web UI row under "Frontends", or a short
  new subsection there).

## Constraints
- Do not run in parallel with other tasks that edit `datascript-server` handlers or `ws.rs`
  (today M4-07, M4-37 and M3-11, and M8-03, M8-06, M8-07, which also change it).
- If this turns out too large for one session, split it at the start (e.g. `files.rs` first, then
  `api.rs` and `ide.rs`) and add the new task to the index.
- No behaviour change. If a test has to change, explain why in the PR.

## Acceptance criteria
- [ ] No module outside the HTTP layer imports `axum`, apart from `ws.rs` and `export.rs` (M8-15).
- [ ] `cargo test -p datascript-server` and the `web/` E2E suite pass unchanged.
- [ ] Unit tests call the service directly for at least: list, read, save with version conflict,
      rename, delete, check, completion, schema lookup and a watcher subscription.

## Follow-ups
