# M8-15 — Server: transport-neutral streaming runs and exports

**Status:** todo
**Depends on:** M8-02
**Crates:** `datascript-server`
**Diagnostic codes:** none

## Goal
Finish M8-02's split for the streaming parts of the server: make running, streaming and
cancelling a query, and streaming a full-result export, independent of the WebSocket and of
axum, so an IPC transport (M8-12) can reuse them. No change in behaviour: the `WS /api/ws` and
`/api/export` wire formats (WEB_UI_WIRE.md) and every existing test stay as they are. Optional for
the desktop app's first phase (D-080), like M8-02.

## Scope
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
- **Exports** (`export.rs`, M4-14): it mixes axum types (`Response`, `StatusCode`, `Json`, `Body`,
  `HeaderMap`, `ExportStore::too_many_pending_response`) with logic that doesn't need them
  (stitching, starting the uncapped `QueryStream`, deriving the filename, the CSV/NDJSON
  writers). Move that logic behind the service: start an export (returns the derived filename and
  a stream), and write the stream to any `AsyncWrite`. The ticket store, the 60 s TTL and the
  HTTP responses stay in the HTTP layer. M8-12 uses the same writer to stream to a file.
- Put these on M8-02's service type and export them from `lib.rs` with doc comments.

## Constraints
- Do not run in parallel with other tasks that edit `datascript-server` handlers or `ws.rs`
  (today M4-07, M4-37 and M3-11, and M8-03, M8-06, M8-07, which also change it).
- No behaviour change. If a test has to change, explain why in the PR.

## Acceptance criteria
- [ ] No module outside the HTTP layer imports `axum` (`ws.rs` and `export.rs` included).
- [ ] `cargo test -p datascript-server` and the `web/` E2E suite pass unchanged.
- [ ] A unit test writes an export to an in-memory writer without the HTTP layer, for CSV and NDJSON.
- [ ] Unit tests drive the run registry directly through a test sink: a run that streams two
      batches, a cancelled run, the `MAX_CONCURRENT_RUNS` limit, and a disconnect that cancels
      every run of that connection.

## Follow-ups
