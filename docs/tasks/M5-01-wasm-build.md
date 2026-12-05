# M5-01 — Build the engine for wasm32

**Status:** todo
**Depends on:** M1-13, M2-13
**Crates:** `datascript-wasm-compiler`, `datascript-wasm-engine`, `datascript-datafusion`, `datascript-engine` (and `datascript-diagnostics` for the shared `DS9001` panic-diagnostic helper)
**Diagnostic codes:** none new (uses `DS3007`, `DS3008`, `DS9001`)

## Goal
Compile `datascript-datafusion` (with a wasm feature set) and the core crates to
`wasm32-unknown-unknown`, with files served from an in-memory `ObjectStore`. Build **two modules**
(ARCHITECTURE.md § WASM constraints): a small compiler module (diagnostics, syntax, compiler) and
the engine module (DataFusion), so the editor works before the engine has downloaded.

Start from the [M0-05 spike](../spikes/datafusion-wasm.md): feature set, wasm32 workarounds,
size baseline (5.8 MB gzipped for DataFusion alone), and the open points (headless Chrome in CI,
disable the disk manager on wasm, keep `target_partitions = 1`).

## Scope
1. **Two-module crate layout:**
   - Add two top-level workspace `cdylib` crates under `crates/` (matching root `Cargo.toml`'s
     `members = ["crates/*"]`):
     - `crates/datascript-wasm-compiler`: depends only on `datascript-diagnostics`,
       `datascript-syntax`, and `datascript-compiler` (never `datascript-engine` or
       `datascript-datafusion`), keeping a hard dependency firewall on bundle size.
     - `crates/datascript-wasm-engine`: depends on `datascript-engine`, `datascript-datafusion`,
       and the core crates; configures `target_partitions = 1` and disables DataFusion's disk
       manager (`DiskManagerMode::Disabled`) on `wasm32`.
   - Add `datascript-engine` to CI's `wasm` (`wasm32-unknown-unknown`) check job alongside the
     core crates.
2. **`DS9001` panic hook contract (`datascript-engine` + both WASM crates):**
   - On `wasm32` (`panic = "abort"`), `catch_unwind` catches nothing: a panic always traps
     (`RuntimeError: unreachable`), and the JS host (`M5-02`'s Web Worker) must discard and
     recreate the trapped Wasm instance.
   - Track the active operation context (`what`, optional `file`) in a `wasm32` scope guard inside
     `datascript-engine`'s `catch_panic` / `catch_panic_async` (and in `datascript-wasm-compiler`
     entry points), backed by a shared `DS9001` diagnostic builder (e.g. in
     `datascript-diagnostics`, so `datascript-wasm-compiler` does not depend on
     `datascript-engine`).
   - Both WASM crates install a panic hook once and expose `set_panic_handler(callback)` (falling
     back to `console.error` when unset). Inside the hook, before aborting, format the v1 JSON
     `DS9001` diagnostic (`datascript_diagnostics::render_json`) and invoke `callback(json)`
     synchronously so the JS host records the structured diagnostic before catching the trap.
3. **In-memory file store & virtual path resolution (`datascript-datafusion`):**
   - Add a cross-platform in-memory storage mode on `DataFusionEngine`:
     `DataFusionEngine::new_in_memory(config)` backed by `object_store::memory::InMemory`
     registered at `memory://`. Make it the default for `DataFusionEngine::new` on `wasm32` while
     keeping the filesystem default on native. Supporting it on native lets normal
     `cargo test -p datascript-datafusion` unit tests cover virtual paths, globs, nearby-file
     suggestions, cache invalidation, and file-gone checks.
   - Expose interior-mutable `&self` registration methods on `DataFusionEngine` (invalidating
     `self.resolved` on every mutation; callers invalidate `Session`'s schema cache):
     - `register_file(&self, path: &str, bytes: impl Into<Bytes>)` (replaces if present)
     - `remove_file(&self, path: &str) -> bool`
     - `registered_files(&self) -> Vec<String>` (sorted normalized virtual keys)
     - `register_table(&self, name: impl Into<String>, source: SourceRef)` and
       `remove_table(&self, name: &str) -> bool` (keeping `with_table` for builder callers)
   - Normalize virtual paths to canonical forward-slash POSIX keys relative to the virtual root
     (no leading `/`, `.` collapsed, `..` lexically resolved against `ExecContext::base_dir`, e.g.
     `../data/orders.csv` from `notebooks` → `data/orders.csv` → percent-encoded
     `memory:///data/orders.csv`). Escaping above the virtual root fails with
     `SourceError::OutsideSandbox` (`DS3007`) when `ctx.sandbox` is set, and
     `SourceError::NotFound` otherwise.
   - Match globs against sorted registered keys with `glob::Pattern`, and in
     `DataFusionEngine::execute` check presence against the in-memory store (never `std::fs`) so a
     file removed after checking still reports `DS3008`.
4. **Minimal `#[wasm_bindgen]` surface (leaving the full JS/TS API to `M5-02`):**
   - `datascript-wasm-compiler`: `set_panic_handler(cb)` and `check(text: &str) -> String`
     (returns v1 JSON diagnostics using an empty `SchemaProvider`).
   - `datascript-wasm-engine`: `set_panic_handler(cb)` and a `WasmEngine` handle exposing `new()`,
     `register_file(path, bytes)`, `remove_file(path)`, `list_files()`, and async
     `run(text, now_micros)` returning v1 JSON diagnostics plus per-query results carrying Arrow
     IPC bytes (`Uint8Array`), optional `render` spec JSON, and `truncated`.
   - Leave `@datascript/wasm` TS packaging, Web Worker lifecycle & lazy loading, notebooks
     (`parseNotebook`/`serializeNotebook`/`checkNotebook`/`runCell`), IDE
     (`complete`/`hover`/`signatureHelp`), `schema`, `explain`, `AbortSignal`, and `.d.ts`
     polishing to `M5-02`.
5. **CI headless Chrome, size tracking, and compression:**
   - Run `wasm-pack build --release` (with `opt-level = "z"`, `lto = true`, `codegen-units = 1`,
     `panic = "abort"`, `strip = true`, and `wasm-opt -Oz`) and
     `wasm-pack test --headless --chrome` for **both** WASM crates in CI on `ubuntu-latest`, using
     a matched Chrome + `chromedriver` install (e.g. `browser-actions/setup-chrome` with
     `install-chromedriver: true`).
   - Print a Markdown table of raw, `wasm-opt -Oz`, `gzip -9`, and `brotli` sizes for both modules
     to `$GITHUB_STEP_SUMMARY`, enforce upper-bound gzipped budgets in CI
     (`datascript-wasm-compiler` ≤ 1 MB, `datascript-wasm-engine` ≤ 10 MB), and record the initial
     measured baseline in `docs/ARCHITECTURE.md` § WASM constraints.
   - Test enabling `compression` on `wasm32` (`.csv.gz`, `.ndjson.gz`, `.csv.zst` in headless
     Chrome). Keep `compression` on in `datascript-datafusion`'s `wasm` feature if decoding passes
     cleanly (~+0.1 MB gzipped, avoiding `M5-04` parity divergence); only fall back to keeping it
     off (and testing `DS3008` on `wasm32`) if a codec fails to build or decode at runtime, and
     record the decision in `docs/DECISIONS.md`.

## Acceptance criteria
- [ ] `wasm-pack build --release` succeeds in CI for both `datascript-wasm-compiler` and
      `datascript-wasm-engine`. Sizes (raw, `wasm-opt -Oz`, `gzip -9`, `brotli`) are printed to
      `$GITHUB_STEP_SUMMARY`, stay within CI budgets (≤ 1 MB / ≤ 10 MB gzipped), and the baseline
      is recorded in `docs/ARCHITECTURE.md`.
- [ ] `wasm-pack test --headless --chrome` runs in CI for both modules:
      - compiler crate: valid query, syntax error, and semantic error via `check()`, plus panic
        hook `DS9001` callback delivery.
      - engine crate: queries over in-memory CSV, Parquet, JSON, NDJSON, and globs (including
        relative `base_dir` / `../` paths and removed-file `DS3008`), returning Arrow IPC bytes +
        v1 JSON diagnostics.
- [ ] Native `cargo test -p datascript-datafusion` unit tests cover `DataFusionEngine::new_in_memory`
      virtual path normalization, `base_dir` + `../`, sandbox root-escape (`DS3007`), globs,
      `register_file`/`remove_file`/`registered_files`, `register_table`/`remove_table`, cache
      invalidation, and `execute()` missing-file `DS3008`.
- [ ] Compressed text files on `wasm32` are exercised in headless Chrome: either `compression` is
      enabled on `wasm32` with passing `.csv.gz`/`.ndjson.gz`/`.csv.zst` tests, or (if a codec
      fails on `wasm32`) kept off with a passing `DS3008` test and the reason recorded in
      `docs/DECISIONS.md`.
- [ ] CI's `wasm` check job includes `datascript-engine`.

## Carried over
- [ ] (from M1-07) `catch_panic` / `catch_panic_async` in `datascript-engine` use `catch_unwind`, which catches nothing on wasm32 (panics abort). Install a panic hook that reports DS9001 to the JS side instead (ARCHITECTURE.md § Engine abstraction).
- [ ] (from M1-08) `datascript-datafusion` builds for wasm32 (`--no-default-features --features wasm`, CI job `wasm-datafusion`), but source resolution uses `std::fs` and the `glob` crate: on wasm32, resolve paths and globs against the registered files (an `InMemory` object store at `memory://`, docs/spikes/datafusion-wasm.md) instead. Compressed files are off there (`compression` is a native default); decide whether to turn it on after testing decoding on wasm32.
- [ ] (from M0-05) Set up headless Chrome in CI for `wasm-pack test --headless --chrome` (the spike ran its tests under Node only), disable DataFusion's disk manager on wasm32, and keep `target_partitions = 1` (docs/spikes/datafusion-wasm.md).
- [ ] (from M2-13) Test JSON, NDJSON and globs on wasm32, not only CSV and Parquet (`is_json_array` was removed in M2-33; layout detection and sampling now read through `ObjectStore`).

## Follow-ups
