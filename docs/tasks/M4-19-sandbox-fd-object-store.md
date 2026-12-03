# M4-19 — Handle-based sandboxed `ObjectStore` (TOCTOU defense)

**Status:** done — Replaced DataFusion's `LocalFileSystem` with a handle-based read-only `SandboxedObjectStore` under `ExecContext::sandbox` (component-wise `openat` + `O_NOFOLLOW` on Unix; `FILE_FLAG_OPEN_REPARSE_POINT` + post-open identity verification on Windows), wired open-time escapes to `DS3007`, documented platform limits in D-016, and added unit/integration/TOCTOU tests.
**Depends on:** M4-12
**Crates:** `datascript-datafusion`
**Diagnostic codes:** none (reuses `DS3007`)

## Goal
Close the remaining time-of-check to time-of-use (TOCTOU) window in D-016's path sandbox by
replacing DataFusion's default `LocalFileSystem` reads under `ExecContext::sandbox` with a
sandboxed `ObjectStore` that opens files directly from verified handles (for example, component-wise
`openat` with `O_NOFOLLOW` on Unix or verifying the opened handle's real path) instead of handing a
path string to `LocalFileSystem` after checking it.

## Scope
- Wrap or replace `LocalFileSystem` in `DataFusionEngine` when `ctx.sandbox` is set so every open
  verifies the resolved handle stays inside the sandbox root (`DS3007` on escape).
- Keep the existing `wasm` feature build compiling cleanly (`#[cfg(not(target_arch = "wasm32"))]`).
- Document any platform-specific limitations (e.g., hard links cannot be detected by path or open
  handle alone).

## Acceptance criteria
- [x] Sandboxed reads go through the handle-verified `ObjectStore` rather than raw
      `LocalFileSystem`.
- [x] Unit/integration tests verify that a symlink race or symlinked leaf fails with `DS3007` at
      open time, and valid sandboxed CSV/TSV/Parquet/JSON reads continue to pass.
- [x] `cargo check -p datascript-datafusion --no-default-features --features wasm --target wasm32-unknown-unknown`
      passes.

## Follow-ups
- Tracked as [M4-34](M4-34-windows-sandbox-handle-opens.md): close the residual Windows-only
  intermediate-directory double-swap TOCTOU window (and avoid rejecting cloud-synced / dedup
  reparse points) using `GetFinalPathNameByHandleW` or `NtCreateFile` with `RootDirectory` via
  `windows-sys`.
