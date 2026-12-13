# M2-68 — Engine, DataFusion sources, sandbox, and printer test gaps

**Status:** done — Added Unix FIFO non-blocking rejection, `SandboxedGlob` cycle/post-wildcard, `InMemoryFiles`, compression (`bzip2`/`xz`/`zstd`/`gzip` & `escape`), JSON scanner, `ResolvedCache`, `Merged::Arrow`/host-table, `printer`/`Sink::lazy`/`chart_not_drawn`, `Session::start_cell`/`invalidate_source`/`LimitedBatchStream`, `is_valid_json`, 0-column N-row parity, and escaped ASCII header tests; removed dead `GlobSegment::CurDir` and escaped control characters in ASCII table headers.
**Depends on:** M2-29, M4-19
**Crates:** `datascript-engine`, `datascript-datafusion`, `datascript-fixtures`
**Diagnostic codes:** none (tests for existing codes only; D-018).

## Goal
Close the storage, sandbox security, compression, streaming-printer, JSON scanner, and `Session`
lifecycle test gaps found in the December 2026 audit across `datascript-engine` and
`datascript-datafusion`.

## Scope

### Critical sandbox security gap
- [x] **Unix FIFO (named pipe) non-blocking rejection in `SandboxedObjectStore`.**
      `sandbox_store.rs`'s existing Unix-socket test fails in `openat` (`EOPNOTSUPP` on macOS/BSD,
      `ENXIO` on Linux) and never reaches the `OFlags::NONBLOCK` + `!metadata.is_file()`
      regular-file check. Add a `#[cfg(unix)]` test in
      `crates/datascript-datafusion/src/sandbox_store.rs` using `mkfifo` verifying `open_path`
      returns `OpenError::NotRegularFile` immediately without blocking, `ObjectStore::get` and
      `head` return `object_store::Error::Generic` wrapping `"not a regular file"`, and
      `list`/`list_with_delimiter` skip FIFOs. Add an integration test in
      `crates/datascript-datafusion/tests/integration.rs` replacing a checked CSV file with a
      directory or FIFO under a sandbox and asserting `DS3008` (not a hang or `DS9001`).

### High-priority source, storage, and printer gaps
- [x] **`InMemoryFiles` / WASM storage mode beyond plain CSV.**
      Add tests on `DataFusionEngine::new_in_memory` covering Parquet (including nested `dynamic`
      and `UInt64` `DS4003`), NDJSON and JSON arrays (including BOM, late `DS3008`, and
      `GetResultPayload::Stream`), `.csv.gz`/`.ndjson.gz`/`.tsv.zst` under
      `#[cfg(feature = "compression")]`, multi-file glob schema widening/reordered columns/
      conflicts (`DS3005`), and `ResolvedCache` concurrent invalidation (`lib.rs`).
- [x] **Compression codecs (`bzip2`, `xz`) and reader options (`escape`, `read_json` compression).**
      Add runtime tests in `integration.rs` (or fixtures + `.dstest`, gated on
      `#[cfg(feature = "compression")]` where needed) for `.csv.bz2`, `.csv.xz`,
      `read_csv(..., compression = 'bzip2'|'xz'|'zstd', escape = '\\')`,
      `read_json(..., compression = 'gzip'|'zstd', format = 'array')`, and compressed JSON arrays
      (`.json.gz`/`.json.zst`).
- [x] **`printer::stream_results`, `Sink::lazy`, and `chart_not_drawn` tests in `datascript-engine`.**
      Add unit/integration tests in `crates/datascript-engine/src/printer.rs` or
      `tests/output_parity.rs` exercising `Sink::lazy` (not opening on error/0-query runs,
      propagating open errors), multi-query headers (`== query N (line L) ==` and `line = None`),
      `Frontend::Repl` `.max-rows` footer and multi-query CSV headers, `Frontend::Run` stopping
      after query 1 on `Csv`/`Ndjson`/`Arrow`, the formatted `… at least N more rows` footer via
      `stream_results`, mid-stream errors per format (`Csv`/`Ndjson`/`Json` omitting `]\n`/
      `Arrow`), and `chart_not_drawn` (`DS5001` across 0, 1 table vs chart with/without span, and
      multiple charts).
- [x] **`SandboxedGlob` directory symlink cycles and post-wildcard segments.**
      Add a `#[cfg(unix)]` test in `crates/datascript-datafusion/tests/integration.rs` verifying
      `from '**/*.csv'` terminates cleanly with an internal directory symlink cycle
      (`root/sub/loop -> root/sub`), plus cross-platform tests for valid non-escaping sandboxed
      globs `from '*/sub/a.csv'` and `from 'sub/*/../*.csv'` (note: `Path::components()` in
      `split_glob_pattern` normalizes away non-leading `.` segments, so `GlobSegment::CurDir` is
      unreachable dead code and may be removed).

### Medium and low engine/source gaps
- [x] **`json.rs` scanner `ArraySubState::InString` and >64 KiB chunk compaction.**
      Add unit tests in `crates/datascript-datafusion/src/json.rs` for JSON arrays with non-object
      string/array elements (`["not an object"]`, `["escaped \" quote"]`, `["unterminated`,
      `[[1]]` in 1-byte chunks) and ~150 KiB NDJSON/JSON-array inputs streamed in 64 KiB chunks.
- [x] **`Session::start_cell`, `invalidate_source` multi-context isolation, and `LimitedBatchStream`.**
      Add unit tests in `crates/datascript-engine/src/tests.rs` and `limit.rs` covering
      `start_cell` panic boundaries (`PanicIn::SchemaOf`/`Execute`/`Stream`), runtime error
      preserving `StitchedProgram::FILE_ID`, target-cell warnings with upstream warnings dropped,
      `CellMode::Statement` and `CellMode::Bindings`, `invalidate_source` across multiple
      `base_dir`/`sandbox` keys leaving unrelated sources cached, `LimitedBatchStream::poll_next`
      over an async stream returning `Poll::Pending`, and `collect_arrow_ipc` with interspersed
      0-row batches and `row_limit: None`.
- [x] **`sources.rs` `Merged::Arrow`, chained host tables, and unknown-format host tables.**
      Add unit tests covering Parquet multi-file globs with matching vs conflicting unsupported
      Arrow types (`Merged::Arrow` / `DS3005`), a host table registered pointing to another
      `SourceRef::Table`, and a host table with an unknown extension path.
- [x] **`writers.rs::is_valid_json` negative matrix and 0-column N-row output parity.**
      Add a parameterized invalid-JSON test in `crates/datascript-engine/src/writers.rs` (leading
      zeros `01`, trailing dot `1.`, incomplete exponent `1e+`, unescaped control chars, invalid
      escapes `\x`, bad keywords `tru`, malformed objects `{1:2}` / `{"a":1,}`, trailing tokens
      `{} 1`), and a 0-column 2-row parity test in `tests/output_parity.rs` (constructing the
      0-column batch with `RecordBatch::try_new_with_options` + `with_row_count` so row count is
      preserved).
- [x] **Low-priority edge cases.**
      Add unit tests for control characters (`\n`, `\t`, `\x1b`) in ASCII table column headers
      (`crates/datascript-engine/src/table.rs`, escaping if needed), `SystemClock::now_micros`
      smoke check (`datascript-engine/src/lib.rs`), and `sandbox_store.rs` inverted `get_ranges`
      (`5..2`) and `GetOptions` `if_match` precondition errors.

## Acceptance criteria
- [x] All new tests pass under `cargo test --workspace` on Linux, macOS, and Windows, and under
      `cargo test -p datascript-datafusion --no-default-features`.
- [x] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`, and
      `cargo check -p datascript-engine --target wasm32-unknown-unknown` pass.

## Follow-ups
