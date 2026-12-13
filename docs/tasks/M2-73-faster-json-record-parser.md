# M2-73 — Faster JSON record parser (D-094)

**Status:** todo
**Depends on:** M2-72
**Crates:** `datascript-datafusion`
**Diagnostic codes:** none expected

## Goal
Bring the JSON reader's speed per core close to DuckDB's.

On one thread, DuckDB runs the benchmark's NDJSON group by in 4.16s against DataScript's 7.42s,
and `count` in 2.24s against 7.00s ([spikes/json-bench](../../spikes/json-bench/README.md)).
DataScript parses at about 420 MB/s; DuckDB's single-thread `count` implies about 1 GB/s.

Stage timings at 1M NDJSON rows:
- parsing takes 0.38s;
- key lookup, type checks and building one column take another 0.19s.

## Scope
Targeted fixes in `crates/datascript-datafusion/src/json.rs`, measured one at a time:
- **Strings:** `JsonParser::validate_string` checks one byte at a time. Jump to the next `"`, `\`
  or control character with a word-at-a-time or SIMD search. Strings are most of the bytes in
  typical JSON.
- **Per-record allocation:** `BatchDecoder::push_record` allocates `vec![None; ncols]` per record.
  Reuse one buffer, for example of offsets into the record rather than borrowed values.
- **Key lookup:** each key goes through `HashMap<String, usize>` with the default SipHash. Keys
  usually arrive in the same order, so first check whether the key is the next expected column,
  then fall back to a fast hash.
- **Numbers:** `scan_number` scans the digits, then `str::parse` reads them again. Build integers
  while scanning, and keep `str::parse` for floats.
- UTF-8 validation costs only 0.017s per 1M rows. Leave it.

Keep the parser pure Rust, free of `unsafe`, and building for `wasm32-unknown-unknown`. A SIMD
parser crate (simd-json, sonic-rs) is out of scope: it would bring `unsafe`, uncertain WASM
support and coarser error positions than D-061's diagnostics need. If a large gap remains after
these fixes, write it up as a follow-up with numbers.

## Acceptance criteria
- [ ] Stage timings and benchmark results before and after each fix recorded here. Target:
      NDJSON parsing above 700 MB/s, and a single-thread group by on the 10M-row NDJSON file
      within 1.3× of DuckDB's single-thread 4.16s.
- [ ] RFC 8259 conformance, error message and line number tests pass unchanged. Add tests for
      strings with escapes at chunk and word boundaries, and for integers at the `i64` limits.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and
      `cargo check -p datascript-syntax -p datascript-compiler --target wasm32-unknown-unknown`
      pass.

## Follow-ups
