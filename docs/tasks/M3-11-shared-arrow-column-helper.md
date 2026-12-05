# M3-11 — Shared Arrow schema column-mapping helper across LSP and server

**Status:** todo
**Depends on:** M3-06, M4-10
**Crates:** `datascript-engine` (or `datascript-compiler`), `datascript-lsp`, `datascript-server`
**Diagnostic codes:** none

## Goal
`crates/datascript-lsp/src/run.rs` (`columns_from_arrow_schema`) duplicates the Arrow-to-DataScript
wire column mapping in `crates/datascript-server/src/ws.rs` (`columns_from_arrow_schema`). Extract
a single shared helper so type-name mapping rules cannot drift between the LSP Arrow runner and the
local web UI streaming server.

## Scope
- Move the Arrow `Schema` → `(name, ds_type, arrow_type)` column-mapping helper to a shared crate
  both `datascript-lsp` and `datascript-server` already depend on (`datascript-engine` or
  `datascript-compiler::arrow`, keeping `datascript-compiler` free of DataFusion/tokio/fs and
  `wasm32-unknown-unknown`-clean per [ARCHITECTURE.md](../ARCHITECTURE.md)).
- Update `crates/datascript-lsp/src/run.rs` and `crates/datascript-server/src/ws.rs` to call the
  shared helper instead of keeping duplicate copies.
- If a `base64` crate has joined the workspace by the time this task runs, also replace the
  hand-written `base64_encode` in `crates/datascript-lsp/src/run.rs` with it (do not add a new
  dependency solely for this task unless already warranted).
- Add unit tests on the shared helper covering scalar types, timestamps/durations, decimals, and
  unmapped Arrow types falling back to `dynamic` with `arrow_type` preserved.

## Acceptance criteria
- [ ] One shared `columns_from_arrow_schema` helper is used by both `datascript-lsp` and
      `datascript-server`, with neither crate keeping its own copy.
- [ ] Unit tests cover the shared mapping helper, and all existing `datascript-lsp` and
      `datascript-server` tests pass without wire-format regressions.
- [ ] Core crates still build for `wasm32-unknown-unknown`.

## Follow-ups
