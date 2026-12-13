# M2-71 — Read one large NDJSON file on several cores (D-094)

**Status:** todo
**Depends on:** M2-70, M2-34
**Crates:** `datascript-datafusion`, `datascript-tests`
**Diagnostic codes:** none expected (reuses `DS3008`)

## Goal
Split one large uncompressed NDJSON file into byte ranges so it is read on every core, with
error line numbers as exact as they are now.

After M2-70 a glob uses every core, but one file still gets one: `DataScriptJsonSource` returns
`supports_repartitioning() == false` (`crates/datascript-datafusion/src/json.rs`). In the
[JSON benchmark](../../spikes/json-bench/README.md), a 2.2 GB NDJSON file took 7.10s with 4
partitions, against 1.27s in DuckDB, which splits NDJSON files. The same rows in 8 files took
1.97s, so expect about 2s.

## Scope
- **Which files split:** uncompressed NDJSON only, whether explicit (`format = "ndjson"`,
  `.ndjson`, `.jsonl`) or a `.json` file detected as NDJSON. JSON arrays and compressed files are
  read whole (D-094). Planning must know a file's layout before splitting; schema inference
  already detects it per file.
- **Range reading:** a range that starts after byte 0 skips to the first `\n` at or after its
  start, then reads every record that *starts* before its end, even when that record runs past
  the end. Cover these edge cases:
  - `\r\n` line endings;
  - a BOM, which is only skipped at byte 0;
  - a last line with no newline;
  - blank lines;
  - a range that holds no record start;
  - a record longer than a range.
- **Exact line numbers:** each range counts its own lines. On an error, add the number of
  newlines before the range's start, counted only then, so the error reports the same line as a
  whole-file read. Records and DS3008 diagnostics from M2-34 must not change.
- **Order:** ranges are positions in M2-70's file-order merge, so `take` still returns the
  file's first rows.
- Update the module doc in `json.rs` and the "Files read whole" note in D-061/D-094 if the design
  differs.

## Acceptance criteria
- [ ] The 2.2 GB NDJSON file from the benchmark reads in about the 8-file glob's time (record
      the numbers), with CPU time well above wall time.
- [ ] Unit tests reading a file split at every byte offset of a small fixture produce the same
      rows as a whole-file read. Include `\r\n`, a BOM, blank lines and no final newline.
- [ ] Golden or integration tests: a syntax error and a type error deep in a split file report
      the same line number as a whole-file read.
- [ ] JSON arrays and `.gz`/`.zst` files are still read whole. Covered by a test.
- [ ] `from big.ndjson | take 5` returns the first five rows on every run.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and
      `cargo check -p datascript-syntax -p datascript-compiler --target wasm32-unknown-unknown`
      pass.

## Follow-ups
