# M5-05 — WASM compiler/engine JS-boundary, parity, and release-bundle test gaps

**Status:** done — added JS-facing `WasmQueryResult::ipc()`/`WasmRunOutput::results()` getter tests, runtime error / schema-overwrite / multi-query / 0-row IPC / path-matrix / operator-parity / `now_micros` boundary `wasm32` tests, real UTF-16 surrogate-pair & panic-fallback compiler tests, and a headless Chrome smoke test (`scripts/wasm-release-smoke.mjs`) executing the `wasm-release` + `wasm-opt -Oz` bundles in CI.
**Depends on:** M5-01
**Crates:** `datascript-wasm-compiler`, `datascript-wasm-engine`, `.github/workflows/ci.yml`
**Diagnostic codes:** none.

## Goal
Close the WASM module test gaps uncovered by the December 2026 audit for the already-shipped
M5-01 crates: testing the actual JS-facing `#[wasm_bindgen(getter)]` boundary, covering runtime
errors / overwrite cache invalidation / multi-query & 0-row IPC / invalid paths / operator parity
on `wasm32`, verifying real non-BMP UTF-16 diagnostic offsets, and executing the optimized
`wasm-release` + `wasm-opt -Oz` (`panic = "abort"`) bundles in CI.

## Scope

### High-priority WASM contract and CI gaps
- [x] **Test JS-facing `WasmQueryResult::ipc()` and `WasmRunOutput::results()` getters.**
      `crates/datascript-wasm-engine/tests/wasm.rs` currently calls only Rust-only helpers
      (`.query_results()` and `.ipc_bytes()`), leaving the actual `#[wasm_bindgen(getter)]`
      `Uint8Array` conversion untested. Add `wasm_bindgen_test` assertions calling `out.results()`
      and `res.ipc().to_vec()` and verifying byte equality and valid Arrow IPC decoding.
- [x] **Expand `datascript-wasm-engine` `wasm32` coverage (`crates/datascript-wasm-engine/tests/wasm.rs`).**
      Add `wasm_bindgen_test` cases covering:
      - runtime errors via `WasmEngine::run` (`DS4003` division-by-zero / checked overflow,
        corrupt CSV / Parquet / gzip `DS3008`, compile error and empty input `DS0004` yielding
        empty `results`),
      - overwriting an existing registered file with a different schema via `register_file`
        (verifying `invalidate_schemas()` picks up the new schema),
      - multi-query programs (`q1; q2` -> 2 `WasmQueryResult`s, plus partial failure) and 0-row
        results (valid schema-only Arrow IPC stream),
      - `register_file` path validation and normalization matrix: rejected paths (`""`, `"dir/"`,
        `"."`, `".."`, `"/"`, `"../escape.csv"` — currently only `.is_err()`, `"a/../../b.csv"`,
        `"a\0b.csv"`) asserting `js_sys::Error`, normalized paths (`"/abs.csv"` -> `"abs.csv"`,
        `"a\\b.csv"` -> `"a/b.csv"` verified via `list_files()`), plus `run` virtual-root escapes
        (`from '../secret.csv'`, `base_dir: Some("../outside")`),
      - core semantics parity on `wasm32`: joins, `dynamic`/JSON nested access with
        `ARROW:extension:name` = `"arrow.json"` Arrow IPC metadata round-trip,
        `datetime`/`timespan` arithmetic, `union`, `distinct`, `top`, and string/regex functions.
- [x] **Execute optimized `wasm-release` + `wasm-opt -Oz` bundles in CI.**
      `.github/workflows/ci.yml` currently runs `wasm-pack test --headless --chrome` only in the
      dev profile while building `[profile.wasm-release]` + `wasm-opt -Oz` (`opt-level = "z"`,
      `lto = true`, `panic = "abort"`, `strip = true`) solely for size reporting. Add a headless
      Chrome/Playwright smoke test in the `wasm-modules` CI job that loads and executes the
      actual `wasm-release` + `wasm-opt -Oz` artifacts built into `target/wasm-size/` (note:
      `wasm-pack test --release` uses `[profile.release]` with `panic = "unwind"` and no
      `wasm-opt`, so it does not cover the shipped bundles).

### Medium WASM edge-case gaps
- [x] **Real UTF-16 surrogate-pair offsets and panic-fallback tests in `datascript-wasm-compiler`.**
      `crates/datascript-wasm-compiler/tests/wasm.rs::check_reports_syntax_error_with_utf16_span`
      currently passes pure ASCII and checks only `d.primary.is_some()`. Update it to assert exact
      UTF-16 `start`/`end`/`line`/`column` offsets after non-BMP characters (`'🎉'`), and add
      tests for empty input (empty `diagnostics: []`), multi-error recovery,
      `set_panic_handler(None)` fallback, and `simulate_panic_for_test(None, None)`.
- [x] **`WasmEngine::run` `now_micros` exact `f64` boundary tests.**
      In `crates/datascript-wasm-engine/tests/wasm.rs`, test exact boundary timestamps
      (`i64::MIN as f64`, `9_223_372_036_854_775_808.0`, negative pre-1970, and fractional
      microseconds).

### Out of scope
- Full `@datascript/wasm` TypeScript package and Web Worker wrapper ([M5-02](M5-02-wasm-js-api.md)).
- Full golden-corpus CLI ↔ WASM parity suite ([M5-04](M5-04-parity-tests.md)).

## Acceptance criteria
- [x] All new `wasm_bindgen_test` cases pass under `wasm-pack test --headless --chrome` (and the
      optimized release smoke test passes in CI).
- [x] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`, and
      `cargo test --workspace` pass.

## Follow-ups
