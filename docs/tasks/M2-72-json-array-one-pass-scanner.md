# M2-72 — Find JSON array elements in one pass, without copying (D-094)

**Status:** todo
**Depends on:** M2-33
**Crates:** `datascript-datafusion`
**Diagnostic codes:** none expected

## Goal
Make reading JSON-array files about as fast per core as reading NDJSON.

Finding element boundaries takes half the read time of a JSON array file:

| 1M rows, one core | NDJSON | JSON array |
|---|---|---|
| Find record boundaries | 0.12s | 0.61s |
| Full read | 0.91s | 1.30s |

Source: [spikes/json-bench](../../spikes/json-bench/README.md). On 10M-row arrays DataScript took
12.47s for a group by, against DuckDB's 6.29s; DuckDB also reads arrays on one core.

`RecordScanner::next_array_record` (`crates/datascript-datafusion/src/json.rs`) works like this:
- walks each element one byte at a time through a bracket-and-string state machine;
- copies every byte into `record_buf`;
- allocates a new bracket stack (`vec![b'}']`) per element;
- then `BatchDecoder::push_record` parses the copy a second time.

## Scope
- Find each element's end without copying it. Two options:
  - parse it in place in the scanner's buffer and hand that slice to the decoder. If the buffer
    ends mid-element and the file has not, return `NeedMore` and retry from the element's start;
    elements are small next to the 64 KB read chunks;
  - or keep a separate boundary scan, but skip string contents with a fast search for `"` and
    `\` instead of byte by byte, and reuse one bracket stack.
- Keep line counting, record numbers and every array-specific error message. Examples: "trailing
  comma before `]`", "mismatched closing bracket", "unexpected end of input after `,`". The
  existing scanner tests cover most of them.
- Keep streaming: peak memory must not grow with file size.
- Profile with a sampling profiler (`perf`, `samply`) if available. The spike could not.

## Acceptance criteria
- [ ] JSON array read time at 1M rows within about 1.3× of NDJSON on the same data (record the
      stage timings as in the spike README).
- [ ] Existing scanner and RFC 8259 tests pass unchanged, plus tests for elements split across
      read chunks at every offset of a small fixture.
- [ ] Peak memory on the 2.2 GB array file stays near today's 41–45 MB.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and
      `cargo check -p datascript-syntax -p datascript-compiler --target wasm32-unknown-unknown`
      pass.

## Follow-ups
