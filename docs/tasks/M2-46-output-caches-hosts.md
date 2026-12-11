# M2-46 — `output`: cache clearing and long-lived hosts

**Status:** todo
**Depends on:** M2-25
**Crates:** `datascript-engine`, `datascript-datafusion`, `datascript-cli` (REPL), `datascript-lsp`, `datascript-server`, `editors/vscode` (tests)
**Diagnostic codes:** none expected (I/O errors are M2-25's engine block; the sandbox reuses DS3007). If one turns out to be needed, stop and ask for a block (D-018).

## Goal
Split from [M2-25](M2-25-output-operator.md) (2026-12-11). M2-25 makes `output` write files from
`ds run`. This task makes it correct and safe in every host that keeps a session alive between
queries:

- a long-lived session never binds a query against a schema from before a file was rewritten;
- the language server's background work never writes;
- VS Code Run, the REPL and the in-memory engine (the wasm32 default) write as the CLI does.

## Scope

### Clearing caches
A written file may be what a cached schema describes, through a path, a glob, a reader call or a
host table. Rather than matching entries, clear **both** caches entirely after any run that wrote a
file: the session's schema cache (D-043) and `DataFusionEngine`'s `resolved` map. `RunStream`
holds no handle to the session's cache today (`crates/datascript-engine/src/session.rs`), so give
it one (or a callback), and add an `Engine` method to clear the backend's cache (default: do
nothing). Re-reading schemas on the next query is cheap. Remove M2-25's "known gap" note.

### Hosts
- **REPL:** writes relative to the base directory, like the CLI. REPL completion never writes.
- **VS Code:** the user-triggered Run (`datascript/run`, D-054, D-056, trusted workspaces only)
  executes `output` like the CLI. Background diagnostics, completion and hover never write.
- **`ds ui`:** M2-25 already applies the sandbox. Check that a run that writes clears the server
  session's caches, with a test.
- **In-memory engine (WASM):** `DataFusionEngine::new_in_memory` (`Storage::InMemory`, the default
  on wasm32) writes `output` into its file store (`InMemoryFiles`, the registered-file store) and
  reports its writable formats (see "Carried over"). Test it natively through `new_in_memory`:
  write, then read the file back in a later query.
- **JS API (M5-02):** reporting written files from `run` in the JS API (path, format, rows), so the
  UI can offer a download, is done by whichever of this task and M5-02 lands second. If M5-02 is
  done, do it here, with a Vitest test (and add `crates/datascript-wasm-engine` and `web` to this
  task's crates); otherwise M5-02's "Carried over" item covers it.
- **Python and C API (M7-03, M7-04):** no special handling; the summary row comes back as a result.

## Acceptance criteria
- [ ] In one session (REPL or an engine test), a query writes `x.csv` with a new schema, and the
      next query that reads `x.csv` binds against the new schema.
- [ ] A test that the LSP's diagnostics, completion and hover never create the file.
- [ ] A VS Code test (or an LSP test of `datascript/run`) that Run writes the file.
- [ ] A `datascript-server` test that a run that writes clears the server session's caches.
- [ ] On the in-memory engine, `output 'x.csv'` writes into the file store and a later query reads
      it back (native test through `new_in_memory`); M2-25's "cannot write" test is updated.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from M2-25) The in-memory engine (`new_in_memory`, the default on wasm32) reports no
      writable formats until this task. Make `output` write into its file store, report the
      formats, and update M2-25's in-memory capabilities test.

## Follow-ups
