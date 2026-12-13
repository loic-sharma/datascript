# M2-67 — DataFusion UDF/UDAF bug fixes and runtime execution test gaps

**Status:** done — Fixed `k_indexof` saturating length, `k_round` `i64::MIN`/`±inf`, `format_datetime` negative-year `y`, and `ArrowError::ParquetError -> DS3008` mapping; removed unreachable `real % real` lowering; and closed UDAF, `describe`, error-mapping, conversion, calendar, and `dynamic` test gaps.
**Depends on:** M2-29
**Crates:** `datascript-datafusion`, `datascript-tests`
**Diagnostic codes:** none (fixes and tests for existing codes only; D-018).

## Goal
Fix two critical UDF bugs (`k_indexof` release OOB slice panic and `k_round` `i64::MIN` panic /
`round(inf, -400) == 0.0`), add missing multi-partition UDAF `state()`/`merge_batch()` coverage,
and close the runtime execution, `describe`, calendar, conversion, and error-mapping test gaps in
`datascript-datafusion`.

## Scope

### Critical bug fixes and zero-coverage UDAF paths
- [x] **Fix release-mode OOB slice panic and debug overflow in `k_indexof`.**
      In `crates/datascript-datafusion/src/udf.rs` (`k_indexof`), `(start + length).min(n)`
      overflows `i64` in debug builds and wraps negative in release builds when `0 < start <= n`
      and `length = i64::MAX`, turning `end` into a huge `usize` and panicking in
      `chars[p..p + needle.len()]`. Use saturating arithmetic (`start.saturating_add(length)`).
      Add unit and `.dstest` cases for `indexof('abc', 'x', 1, 9223372036854775807)`,
      `indexof('abc', 'a', -9223372036854775808, 10)`, `indexof('abc', 'a', 99)`,
      `indexof('abc', 'a', 0, -2)` (null), and `indexof('abc', '', 1, 2)`.
- [x] **Fix panic on `round(int, i64::MIN)` and silent wrong result on `round(inf, -400)`.**
      In `crates/datascript-datafusion/src/udf.rs` (`k_round`), guard `-digits` against
      `i64::MIN` overflow (`digits.unsigned_abs()` / `checked_neg()`), and guard the
      `factor == 0.0` branch with `x.is_finite()` so `round(±inf, -400)` returns `±inf` instead
      of `0.0`. Add unit and `.dstest` cases for `round(42, -9223372036854775808)`,
      `round(±inf, -400)`, `round(NaN, -400)` (regression check; already returns `NaN`),
      `round(9223372036854775807, -1)` (`DS4003`), `round(123, -20)`, and `round(7, 2)`.
- [x] **Multi-partition UDAF `state()` / `merge_batch()` coverage (`CheckedSum` and `Percentile`).**
      In `crates/datascript-datafusion/src/udaf.rs`, add direct unit tests exercising `state()`
      and `merge_batch()` for `CheckedSum` (integer and `DurationMicrosecond` `sum`/`sumif`,
      including cross-partition overflow) and `Percentile` (`int`/`long`/`real`/`datetime`/
      `timespan`, empty partial state with `p = None`, and `DS4004` across partitions). Expand
      `crates/datascript-datafusion/tests/integration.rs::several_partitions_give_the_same_results_as_one`
      (`target_partitions = 1` vs `4`) to include `sum(long)`, `sumif(timespan, ...)`,
      `percentile(...)`, `dcount(...)`, `avg(timespan)`, `stdev(...)`, `variance(...)`, and
      `take_any(...)`.

### High-priority runtime test gaps
- [x] **`describe` on 0-column inputs and `NaN`/`±inf` floats.**
      - `integration.rs::describe_handles_negative_zero_and_zero_column_and_single_column_inputs`
        currently only tests a single-column CSV. Add 0-column `from 'empty.csv' | describe` (and
        empty JSON `[]`) exercising `lower.rs`'s `fields.is_empty()` branch.
      - Add unit tests in `udaf.rs` (`DescribeQuantileAccumulator`) and `udf.rs` (`k_f64_hll_key`,
        `f64_micros` out-of-range fallback) plus an integration test in `integration.rs` running
        `describe` on `Float64` columns containing `NaN` (multiple NaN bit patterns), `+inf`,
        `-inf`, and `f64::MAX`/`f64::MIN` in both exact (`<= 2048`) and spilled t-digest
        (`> 2048`) modes.
- [x] **Runtime error mapping coverage (`errors.rs`, `lib.rs`, and corrupt Parquet data pages).**
      - Add unit tests in `crates/datascript-datafusion/src/errors.rs` for `ErrorContext::diagnostic`
        covering multi-scan `DS3008` (`"cannot read one of the query's sources"`), multi-scan
        `ValueOutOfRange` (`DS4003`), runtime `DataFusionError::ParquetError` (`DS3008`), and
        generic `DataFusionError::Execution` (`DS4002`); and add unit tests in
        `crates/datascript-datafusion/src/lib.rs` for private `conform` error handling.
      - Add an integration test in `integration.rs` joining two files where one fails late with
        `DS3008` and reading a Parquet file with a valid footer but corrupted data page so
        execution hits `ParquetError -> DS3008`. (Naming the failing file in multi-source errors
        remains in [M2-12](M2-12-runtime-source-errors.md); structured JSON error wording remains
        in [M2-34](M2-34-json-read-diagnostics.md).)

### Medium runtime edge-case gaps
- [x] **`bin` and scalar conversion boundary/NaN/Inf cases, plus unreachable `real % real` cleanup.**
      Add `.dstest` cases for `bin(-9223372036854775808, 10)` (`DS4003`), negative bin size
      (`null`), `bin` on `NaN`/`inf`,
      `tobool(0.0/0.0)` / `tobool(1.0/0.0)` / `tobool(-0.0)` / `tobool(datetime(...))`,
      `tolong`/`toint` at `±9223372036854775808.0` and `NaN`/`inf`, and
      `toreal('NaN')`/`toreal('inf')`. Remove the unreachable `BinaryOp::Mod if reals` arm in
      `crates/datascript-datafusion/src/lower.rs` (`%` is integer-only per `docs/LANGUAGE.md` §4.1
      and fails compilation with `DS2003`).
- [x] **`datetime_diff` and `format_datetime` specifier coverage and negative-year consistency.**
      Expand `crates/datascript-datafusion/src/calendar.rs` unit tests and `.dstest` cases to
      cover `minute`, `dayofyear`, `microsecond` (happy + `DS4003` overflow), and `nanosecond`
      happy path in `datetime_diff`; and `y`, `H`, `hh`, `m`, `f`/`fffffff`, midnight/noon
      `12 AM`/`12 PM`, and negative years in `format_datetime` (reconciling `y` vs `yy` negative
      remainder handling in `calendar.rs`).
- [x] **`dynamic.rs` deep equality and Arrow nested child type coverage.**
      Add unit tests in `crates/datascript-datafusion/src/dynamic.rs` covering `write_arrow_value`
      and `arrow_map_key_to_string` across `Date32`, `Date64`, `Float16`, `Float32`,
      `Decimal32`/`64`/`256`, `Timestamp`/`Duration` (`Second`/`Millisecond`/`Nanosecond`),
      `Int8`/`16` (plus `Int32` in `arrow_map_key_to_string`, since `write_arrow_value` already
      tests `Int32`), `UInt8`/`16`/`32`, and supported untested dictionary variants
      (`Dictionary(_, LargeUtf8)`, `Dictionary(_, Utf8View)`, and non-`Int32` key widths such as
      `Int8`/`UInt16`), plus a test pinning down >256-depth `dyn_dyn_cmp` behavior.

### Out of scope
- Per-file attribution in multi-source `DS3008` errors ([M2-12](M2-12-runtime-source-errors.md)).
- Structured JSON/NDJSON error diagnostics ([M2-34](M2-34-json-read-diagnostics.md)).
- Storage, sandbox, compression, and printer tests ([M2-68](M2-68-engine-sources-sandbox-and-printer-tests.md)).

## Acceptance criteria
- [x] Every bug fix above has a regression test that fails before the fix and passes after.
- [x] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`, and
      `cargo test --workspace` pass on all CI platforms.

## Carried over
- [ ] (from M2-66) Lower `PlanNode::Distinct` over a 0-column input (`from t | project-away * | distinct *`) cleanly in `crates/datascript-datafusion/src/lower.rs` instead of failing with `DS9001` (`Invalid argument error: must either specify a row count or at least one column`), and add a `run` case to `tests/cases/operators/project_away/zero_columns_run.dstest`.

## Follow-ups
