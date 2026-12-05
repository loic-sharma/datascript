# M8-02 — Server: separate workspace logic from the HTTP layer

**Status:** todo
**Depends on:** M4-16
**Crates:** `datascript-server`
**Diagnostic codes:** none

## Goal
Pull the logic of `datascript-server` out of its axum handlers into a layer that does not know
about HTTP, so the same functions can later back Tauri IPC commands (M8-12) as well as the HTTP and
WebSocket routes. This is a refactor with no change in behaviour: every existing server test,
`web/` E2E test and the HTTP wire format (WEB_UI_WIRE.md) stay as they are. It is optional for the
desktop app's first phase (D-078) but makes a later switch to IPC a single task.

## Scope
- Today the handlers mix logic with axum types: `files.rs` (`get_file`, `put_file`, `patch_file`,
  `delete_file`, …) builds `Response`s inline (`read_only_response`, `file_too_large_response`,
  `join_error_response`), and `api.rs` and `ide.rs` do the same. Move the logic into plain
  functions on a service type (e.g. `WorkspaceService` holding what `AppState` holds minus HTTP
  concerns) that take typed requests and return `Result<T, ServiceError>`.
- `ServiceError` carries what the HTTP layer needs to pick a status code (not found, conflict with
  current version, too large, read-only with reason, invalid content, …) plus the plain-words
  message. The axum layer maps it to today's status codes and `ApiError` bodies. A unit test pins
  that mapping.
- **Runs:** `ws.rs::execute_run` writes `Message::Text`/`Message::Binary` straight to the socket's
  sender. Make it send `WsServerMessage`s and batch frames through a small sink trait (or channel of
  an enum), with the WebSocket loop as one implementation. `encode_batch_frame` stays the frame
  format.
- **Run registry:** today `active_runs` (the per-run cancellation handles that also enforce
  `MAX_CONCURRENT_RUNS`) is a local `HashMap` inside the WebSocket connection loop
  (`handle_socket`). Move it into a transport-neutral run registry on the service (start, cancel,
  drop all on disconnect), so an IPC transport (M8-12) gets the same limits and cancellation
  without reimplementing them. Keep the per-connection scope: closing a connection still cancels
  its runs.
- Watcher events (`WorkspaceChangedEvent`) are already transport-free; expose a subscribe method
  on the service.
- Auth, CSP, cookies, origin checks and static assets stay in the HTTP layer; they are not part of
  the service.
- Public API: export the service type and its request/response types from `lib.rs` with doc
  comments, so `datascript-desktop` can call them later. Keep the existing `pub use`s.
- Add a short note to ARCHITECTURE.md (local server section) describing the two layers.

## Constraints
- Do not run in parallel with other tasks that edit `datascript-server` handlers (M4-14, M4-35).
- No behaviour change. If a test has to change, explain why in the PR.

## Acceptance criteria
- [ ] No module outside the HTTP layer imports `axum`.
- [ ] `cargo test -p datascript-server` and the `web/` E2E suite pass unchanged.
- [ ] Unit tests call the service directly for at least: list, read, save with version conflict,
      rename, delete, check, and a run that streams two batches and is cancelled.

## Follow-ups
