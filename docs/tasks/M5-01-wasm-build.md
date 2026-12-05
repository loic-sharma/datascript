# M5-01 — Build the engine for wasm32

**Status:** done — built `datascript-wasm-compiler` (0.39 MB gz) and `datascript-wasm-engine` (6.37 MB gz) with cross-platform in-memory `DataFusionEngine`, `DS9001` panic hook, all 4 compression codecs on `wasm32`, and CI headless Chrome tests + size budgets.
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
1. **Two-module crate layout & build profile:**
   - Add two top-level workspace `cdylib` crates under `crates/` (matching root `Cargo.toml`'s
     `members = ["crates/*"]`):
     - `crates/datascript-wasm-compiler`: depends only on `datascript-diagnostics`,
       `datascript-syntax`, and `datascript-compiler` (never `datascript-engine` or
       `datascript-datafusion`), keeping a hard dependency firewall on bundle size.
     - `crates/datascript-wasm-engine`: depends on `datascript-engine`, `datascript-datafusion`,
       `arrow-ipc`, `serde`/`serde_json`, `wasm-bindgen`, `wasm-bindgen-futures`, `js-sys`, and
       the core crates (never `datafusion` directly, preserving ARCHITECTURE.md's layering).
   - Override `[workspace.lints.rust] unsafe_code = "forbid"` in both `datascript-wasm-*` crates
     (with a comment explaining that `#[wasm_bindgen]` emits `unsafe` FFI shims in Rust 2024, per
     `AGENTS.md`), and keep both crates warning-free under native
     `cargo clippy --workspace --all-targets -- -D warnings` and `cargo test --workspace`.
   - Define a dedicated `[profile.wasm-release]` in root `Cargo.toml` (`inherits = "release"`,
     `opt-level = "z"`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`) and
     build with `wasm-pack build --profile wasm-release`. Do **not** set `panic = "abort"` or
     `opt-level = "z"` in root `[profile.release]`, which would break native `catch_unwind`
     (`DS9001`) in `ds lsp` / `ds ui` and regress native DataFusion performance.
   - Add `datascript-engine` to CI's `wasm` (`wasm32-unknown-unknown`) check job alongside the
     core crates.
2. **`DS9001` panic hook contract (`datascript-engine` + both WASM crates):**
   - On `wasm32` (`panic = "abort"`), `catch_unwind` catches nothing: a panic always traps
     (`RuntimeError: unreachable`), and the JS host (`M5-02`'s Web Worker) must discard and
     recreate the trapped Wasm instance.
   - Track the active operation description (`what`) in a `wasm32` scope guard inside
     `datascript-engine`'s `catch_panic`, `catch_panic_async`, and `guard_panics` (and in
     `datascript-wasm-compiler` entry points), backed by a shared `DS9001` diagnostic builder
     (e.g. in `datascript-diagnostics`, so `datascript-wasm-compiler` does not depend on
     `datascript-engine`). For `catch_panic_async` and `guard_panics`, wrap `Future::poll` /
     `Stream::poll_next` so the guard is scoped to each poll rather than held across `.await`.
   - Both WASM crates install a panic hook once (chaining the previous hook so
     `wasm-bindgen-test`'s hook is not clobbered) and expose `set_panic_handler(callback)`
     (falling back to `console.error` when unset). Inside the hook, before aborting, build the
     `DS9001` diagnostic with `file: None` (avoiding `"<unknown file>"` from missing `SourceMap`
     entries), format it via `datascript_diagnostics::render_json(&[diag], &SourceMap::new())`,
     and invoke `callback(json)` synchronously — ignoring any JS error returned by `call1` so a
     throwing callback cannot double-panic.
3. **In-memory file store, disk manager & virtual path resolution (`datascript-datafusion`):**
   - In `DataFusionEngine::context_with_store()` on `wasm32` (and in-memory mode), keep
     `target_partitions = 1` and disable DataFusion's disk manager via
     `RuntimeEnvBuilder::new().with_disk_manager_builder(DiskManagerBuilder::default().with_mode(DiskManagerMode::Disabled))`
     + `SessionContext::new_with_config_rt(...)`.
   - Add a cross-platform in-memory storage mode on `DataFusionEngine`:
     `DataFusionEngine::new_in_memory(config)` backed by `object_store::memory::InMemory`
     registered at `memory://`. Make it the default for `DataFusionEngine::new` on `wasm32` while
     keeping the filesystem default on native. Supporting it on native lets normal
     `cargo test -p datascript-datafusion` unit tests cover virtual paths, globs, nearby-file
     suggestions, sandbox checks, cache invalidation, and file-gone checks.
   - Move `bytes = "1"` out of `[target.'cfg(not(target_arch = "wasm32"))'.dependencies]` to
     unconditional `[dependencies]` in `crates/datascript-datafusion/Cargo.toml`. Because
     `object_store::memory::InMemory` only exposes `async` `ObjectStore` trait methods, maintain a
     synchronized key index alongside `InMemory` (or synchronously poll its never-yielding
     futures) so the file registration API stays synchronous.
   - Expose interior-mutable `&self` registration methods on `DataFusionEngine` (invalidating
     `self.resolved` on every mutation; callers invalidate `Session`'s schema cache, and
     `WasmEngine` holds `Arc<DataFusionEngine>` alongside `Session` — noting the seam with
     `M7-05`, which later generalizes host table registration onto `Engine` and `Session`):
     - `register_file(&self, path: &str, bytes: impl Into<Bytes>) -> Result<(), ...>` (replaces if
       present; returns an error instead of panicking on invalid paths such as `""`, `"/"`, `"."`,
       `"../..."` or when called on a filesystem-mode engine)
     - `remove_file(&self, path: &str) -> bool`
     - `registered_files(&self) -> Vec<String>` (sorted normalized virtual keys)
     - `register_table(&self, name: impl Into<String>, source: SourceRef)` and
       `remove_table(&self, name: &str) -> bool` (keeping `with_table` for builder callers; update
       `DataFusionEngine::tables(&self)` from borrowing `impl Iterator<Item = (&str, &SourceRef)>`
       to returning owned `Vec<(String, SourceRef)>`, as no external crate calls it today)
   - Normalize virtual paths to canonical forward-slash POSIX keys relative to the virtual root
     (no leading `/`, `.` collapsed, `..` lexically resolved against `ExecContext::base_dir`, e.g.
     `../data/orders.csv` from `notebooks` → `data/orders.csv` → percent-encoded
     `memory:///data/orders.csv`). Enforce `ctx.sandbox` for both virtual-root escapes and
     non-root virtual subdirectories (including globs and unknown-extension paths before
     `DS3002`/`DS3004`), without calling `std::fs::canonicalize()` or `std::env::current_dir()` in
     `outside_sandbox_root_display` under in-memory mode. Escaping above the virtual root when
     unsandboxed fails with `SourceError::NotFound`.
   - Match globs against sorted registered keys with `glob::Pattern::matches_with(..., GLOB_OPTIONS)`
     (`require_literal_separator: true`), lexically resolving and `glob::Pattern::escape`-ing any
     non-wildcard prefix against `base_dir`, and in `DataFusionEngine::execute` check presence
     against the in-memory store (never `std::fs`) so a file removed after checking still reports
     `DS3008`.
4. **Minimal `#[wasm_bindgen]` surface (leaving the full JS/TS API to `M5-02`):**
   - `datascript-wasm-compiler`: `set_panic_handler(cb)` and `check(text: &str) -> String`
     (returns v1 JSON diagnostics using an empty `SchemaProvider`).
   - `datascript-wasm-engine`: `set_panic_handler(cb)` and a `WasmEngine` handle exposing `new()`,
     `register_file(path, bytes)` (returning `Result`), `remove_file(path)`, `list_files()`, and
     async `run(text: &str, now_micros: f64, base_dir: Option<String>)` (`now_micros` as JS
     `number`, matching `WEB_UI_WIRE.md`) returning v1 JSON diagnostics plus per-query results
     carrying Arrow IPC **Stream** bytes (`arrow_ipc::writer::StreamWriter`, as `Uint8Array`),
     optional `render` spec JSON, and `truncated`.
   - Leave `@datascript/wasm` TS packaging, Web Worker lifecycle & lazy loading, notebooks
     (`parseNotebook`/`serializeNotebook`/`checkNotebook`/`runCell`), IDE
     (`complete`/`hover`/`signatureHelp`), `schema`, `explain`, `AbortSignal`, and `.d.ts`
     polishing to `M5-02`.
5. **CI headless Chrome, size tracking, and compression:**
   - Run `wasm-pack build --profile wasm-release` (and `wasm-opt -Oz`, passing the feature flags
     from `spikes/datafusion-wasm/scripts/size.sh` when invoking `wasm-opt` standalone) and
     `wasm-pack test --headless --chrome` for **both** WASM crates in CI on `ubuntu-latest`, using
     a matched Chrome + `chromedriver` install (e.g. `browser-actions/setup-chrome` with
     `install-chromedriver: true`). Because CI's top-level `RUSTFLAGS: -D warnings` overrides
     `.cargo/config.toml`, repeat `CC_wasm32_unknown_unknown=clang`,
     `AR_wasm32_unknown_unknown=llvm-ar`, and
     `RUSTFLAGS="-D warnings --cfg getrandom_backend=\"wasm_js\""`, and install `clang`, `llvm`,
     `binaryen`, and `brotli`.
   - Print a Markdown table of raw, `wasm-opt -Oz`, `gzip -9`, and `brotli` sizes for both modules
     to `$GITHUB_STEP_SUMMARY`, enforce upper-bound gzipped budgets in CI
     (`datascript-wasm-compiler` ≤ 1 MB, `datascript-wasm-engine` ≤ 10 MB), and record the initial
     measured baseline in `docs/ARCHITECTURE.md` § WASM constraints.
   - Test enabling `compression` on `wasm32` across all four advertised codecs (`.gz`, `.bz2`,
     `.xz` — which pulls in C `liblzma-sys` — and `.zst`, e.g. `.csv.gz`, `.ndjson.gz`,
     `.csv.bz2`, `.csv.xz`, `.csv.zst`) in headless Chrome. Keep `compression` on in
     `datascript-datafusion`'s `wasm` feature only if all four build and decode cleanly (~+0.1 MB
     gzipped, avoiding `M5-04` parity divergence); if any codec fails to build or decode at
     runtime on `wasm32`, keep `compression` off, test `DS3008` on `wasm32`, and record the
     decision in `docs/DECISIONS.md`.

## Acceptance criteria
- [x] `wasm-pack build --profile wasm-release` succeeds in CI for both `datascript-wasm-compiler`
      and `datascript-wasm-engine`. Sizes (raw, `wasm-opt -Oz`, `gzip -9`, `brotli`) are printed
      to `$GITHUB_STEP_SUMMARY`, stay within CI budgets (≤ 1 MB / ≤ 10 MB gzipped), and the
      baseline is recorded in `docs/ARCHITECTURE.md`.
- [x] `wasm-pack test --headless --chrome` runs in CI for both modules:
      - compiler crate: valid query, syntax error, and semantic error via `check()`, plus panic
        hook `DS9001` callback delivery (v1 JSON with `"file": null`).
      - engine crate: queries over in-memory CSV, Parquet, JSON, NDJSON, and globs (including
        relative `base_dir` / `../` paths via `WasmEngine::run`, post-removal `DS3001` via
        `WasmEngine::remove_file` + `run`, and mid-run removed-file `DS3008` via `Session::start`
        + `engine.remove_file` without invalidating `Session`'s schema cache + `next_query()`),
        returning Arrow IPC Stream bytes + v1 JSON diagnostics.
- [x] Native `cargo test -p datascript-datafusion` unit tests cover `DataFusionEngine::new_in_memory`
      virtual path normalization, `base_dir` + `../`, sandbox root & subdirectory escapes
      (`DS3007`, without host cwd leakage), globs with `require_literal_separator: true`,
      `register_file` (including invalid-path error) / `remove_file` / `registered_files`,
      `register_table` / `remove_table` / `tables`, cache invalidation, and `execute()`
      missing-file `DS3008`.
- [x] Compressed text files on `wasm32` are exercised in headless Chrome: either `compression` is
      enabled on `wasm32` with passing `.gz`, `.bz2`, `.xz`, and `.zst` decode tests, or (if any
      codec fails on `wasm32`) kept off with a passing `DS3008` test and the reason recorded in
      `docs/DECISIONS.md`.
- [x] CI's `wasm` check job includes `datascript-engine`, and native
      `cargo clippy --workspace --all-targets -- -D warnings` + `cargo test --workspace` pass
      with the new workspace crates.

## Carried over
- [x] (from M1-07) `catch_panic` / `catch_panic_async` in `datascript-engine` use `catch_unwind`, which catches nothing on wasm32 (panics abort). Install a panic hook that reports DS9001 to the JS side instead (ARCHITECTURE.md § Engine abstraction).
- [x] (from M1-08) `datascript-datafusion` builds for wasm32 (`--no-default-features --features wasm`, CI job `wasm-datafusion`), but source resolution uses `std::fs` and the `glob` crate: on wasm32, resolve paths and globs against the registered files (an `InMemory` object store at `memory://`, docs/spikes/datafusion-wasm.md) instead. Compressed files are off there (`compression` is a native default); decide whether to turn it on after testing decoding on wasm32.
- [x] (from M0-05) Set up headless Chrome in CI for `wasm-pack test --headless --chrome` (the spike ran its tests under Node only), disable DataFusion's disk manager on wasm32, and keep `target_partitions = 1` (docs/spikes/datafusion-wasm.md).
- [x] (from M2-13) Test JSON, NDJSON and globs on wasm32, not only CSV and Parquet (`is_json_array` was removed in M2-33; layout detection and sampling now read through `ObjectStore`).

## Follow-ups
- All four compression codecs (`.gz`, `.bz2`, `.xz`, `.zst`) build and decode cleanly on `wasm32` in headless Chrome, so `datascript-datafusion`'s `wasm` feature enables `compression` (~6.37 MB gzipped / 4.14 MB brotli total for `datascript-wasm-engine`, well within the 10 MB CI budget). No follow-up owner needed.
