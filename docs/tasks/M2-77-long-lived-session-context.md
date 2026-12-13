# M2-77 — One long-lived DataFusion `SessionContext` per engine

**Status:** todo
**Depends on:** M2-74
**Crates:** `datascript-datafusion`
**Diagnostic codes:** none.

## Goal
`DataFusionEngine` builds a new `SessionContext` (state, function registry, runtime) for every
call. Build it once per engine and share it, so per-call setup goes away and DataFusion's caches can
work. A sandboxed run (D-016) gets a session derived from it with its own object-store registry.

Split from closed PR #115; reference implementation in `513fb8c` (`DataFusionEngine::base`,
`runtime()`, `context_with_store`, `forget_file_metadata` in `crates/datascript-datafusion/src/lib.rs`).
Its test `sandboxed_and_plain_runs_share_one_engine` failed on Windows because it quoted
`b.display()` in a DataScript string (backslashes are escapes, DS0005): use the file's `ds_path`.

## Known hazards (each needs a test)
- **List-files cache** never expires, and DataFusion falls back to a cached listing when a file
  is gone, so a deleted file could still read. Turn it off (`with_list_files_cache_limit(0)`); the
  engine lists files itself.
- **Parquet footer (metadata) cache** checks entries only by size and mtime, which a quick rewrite
  keeps. The reference empties it at the start of each call. Its test rewrites a file keeping size
  and mtime and reads `min`/`max` (answered from footer statistics); it fails without the fix.
- **The file statistics cache is not used** (`ListingTable::with_cache` is never called); don't
  claim otherwise in docs.
- **Shared memory pool:** runs now share one `memory_pool`. If a memory limit is configured, it
  becomes a limit across concurrent runs instead of per run. Not examined in the reference: decide
  and test (two concurrent runs near the limit).
- **Sandboxed sessions:** `SessionStateBuilder::new_from_existing` plus a `RuntimeEnv` sharing the
  memory pool, disk manager and cache manager, with its own `DefaultObjectStoreRegistry` holding
  the `SandboxedObjectStore`. Concurrent runs with different sandboxes must never see each other's
  store; a plain run must not be confined.
- **Per-call config:** anything set per call on the session (time zone, batch size, target
  partitions) must not leak between calls.

## Acceptance criteria
- [ ] Tests for every hazard above, including a concurrent sandboxed/plain test on Windows paths.
- [ ] The in-memory (wasm) engine keeps single-partition execution and no disk manager.
- [ ] A `TableProvider` per source was considered in the reference and not done (it moves the
      per-file union into physical-plan code without removing any); record that in the decision.
- [ ] Decision entry (next free `D-` number); ARCHITECTURE.md updated.
- [ ] `cargo fmt --all`, clippy, `cargo test --workspace`, the wasm32 checks pass.

## Follow-ups
