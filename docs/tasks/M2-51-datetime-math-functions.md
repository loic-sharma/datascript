# M2-51 — Datetime and math functions

**Status:** todo
**Depends on:** M2-06
**Crates:** `datascript-compiler` (catalog, builtins, `arg_values.rs`), `datascript-diagnostics`, `datascript-datafusion` (UDFs), `datascript-tests`
**Diagnostic codes:** DS2290–DS2299 (types), DS4057–DS4059 (runtime) (D-018)

## Goal
Split from [M2-06](M2-06-function-library.md) (2026-12-11). Add the commonly used KQL datetime and
math functions DataScript does not have yet.

M2-50 also edits `builtins.rs` and `catalog.rs`. The two can run in parallel; whichever lands
second rebases.

## Scope
Golden cases may be grouped by function family (several statements in one `.dstest`), as long as
each function has its happy path, a null argument and a wrong-type argument.

Two candidates need a design decision of their own: time zones (`datetime_utc_to_local`,
`datetime_local_to_utc`) and `rand`. If deciding them does not fit in this session, list them as
not yet decided in LANGUAGE.md §7 and hand them to a new task file with an index row (AGENTS.md),
rather than leaving them here.

Candidate list, written at the split (2026-12-11). Confirm each against KQL's current
documentation, implement it or add it to M2-06's unsupported table with a reason, and tick it off.
All datetime functions work in UTC (LANGUAGE.md §7).

Datetime:
- [ ] `datetime_add(part, amount, dt)` (sharing `datetime_part`'s part names)
- [ ] `getyear`, `getmonth`, `dayofmonth`, `dayofyear`, `hourofday`, `monthofyear`, `week_of_year`
      (or decide that `datetime_part` covers them and give the KQL names a `FOREIGN_NAMES` fix to it)
- [ ] `make_datetime`, `make_timespan`
- [ ] `unixtime_seconds_todatetime`, `unixtime_milliseconds_todatetime`,
      `unixtime_microseconds_todatetime`, `unixtime_nanoseconds_todatetime`
- [ ] `format_timespan`
- [ ] `bin_at`
- [ ] `datetime_utc_to_local`, `datetime_local_to_utc`: time zones need a zone database; decide
      whether to support them (and how on wasm32) or list them as unsupported

Math:
- [ ] `sign`, `log2`, `exp2`, `exp10`, `pi`
- [ ] `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `cot`, `degrees`, `radians`
- [ ] `isnan`, `isinf`, `isfinite`
- [ ] `max_of`, `min_of`
- [ ] `rand`: not deterministic, which golden tests and D-015 care about; decide (seeded per run
      from the host, or unsupported)
- [ ] the `floor(x, size)` hint (see "Carried over")

## Acceptance criteria
- [ ] Every function added has catalog docs, an example, and golden cases for its happy path, a
      null argument and a wrong-type argument.
- [ ] Every candidate is either implemented or in the unsupported table with a reason.
- [ ] LANGUAGE.md §7 lists each new function, marking any ≠ KQL behaviour.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from KQL review, 2026-11) `x.floor(size)` (KQL's `floor(x, size)`) with an extra argument
      (KQL's alias for `bin`): give a tailored `DS2002` help suggesting `x.bin(size)` in
      `ArityError::diagnostic` (`crates/datascript-compiler/src/catalog.rs`, matching the existing
      `count(x)` pattern) instead of a bare arity error.
- [ ] (from D-077, via M2-06) Name new functions by D-077 (snake_case; for example KQL's
      `isnan` → `is_nan`, `dayofmonth` → `day_of_month`), set the method flag by its rule, and add each
      KQL name that differs to the old-name table (`FOREIGN_NAMES`, functions only). Write calls in
      method form where the flag is set.

## Follow-ups
