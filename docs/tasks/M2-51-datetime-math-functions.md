# M2-51 — Datetime and math functions

**Status:** todo
**Depends on:** M2-06
**Crates:** `datascript-compiler` (catalog, builtins, `arg_values.rs`), `datascript-diagnostics`, `datascript-datafusion` (UDFs), `datascript-tests`
**Diagnostic codes:** DS2290–DS2299 (types), DS4057–DS4059 (runtime) (D-018)

## Goal
Split from [M2-06](M2-06-function-library.md) (2026-12-11). Add the datetime and math functions an
analyst coming from SQL or DuckDB reaches for (D-083, 2026-12-12), using KQL's name where it fits.

Revised 2026-12-12: time zones are [M2-62](M2-62-time-zones.md)'s (D-087), and formats, `tick` and
the `timespan(d.hh:mm:ss)` literal are [M2-61](M2-61-time-formats-literals.md)'s (D-086). Epoch
numbers take a unit on the existing conversions instead of KQL's `unixtime_*` functions (D-086).

M2-50 also edits `builtins.rs` and `catalog.rs`. The two can run in parallel; whichever lands
second rebases.

## Scope
Golden cases may be grouped by function family (several statements in one `.dstest`), as long as
each function has its happy path, a null argument and a wrong-type argument.

One candidate needs a design decision of its own: `rand`. If deciding it does not fit in this
session, list it as not yet decided in LANGUAGE.md §7 and hand it to a new task file with an index
row (AGENTS.md), rather than leaving it here.

Candidate list, written at the split (2026-12-11) and revised by D-083 (2026-12-12). Decide each by
D-083: the name and behaviour an analyst coming from SQL or DuckDB expects, KQL's name where it
reads well under D-077, and the other names in `FOREIGN_NAMES` with a fix. Implement it or add it
to M2-06's unsupported table with a reason, and tick it off. All datetime functions work in UTC
(LANGUAGE.md §7); weeks start on Monday (D-084).

Datetime:
- [ ] `datetime_add(part, amount, dt)` (sharing `datetime_part`'s part names)
- [ ] `getyear`, `getmonth`, `dayofmonth`, `dayofyear`, `hourofday`, `monthofyear`, `week_of_year`
      (or decide that `datetime_part` covers them and give the KQL names a `FOREIGN_NAMES` fix to it)
- [ ] `make_datetime`, `make_timespan`
- [ ] Epoch numbers with a unit (D-086): `n.to_datetime(unit)` reads `n` units since 1970-01-01,
      and `ts.to_long(unit)` is the inverse, where `unit` is a positive `timespan` constant
      (`1s`, `1ms`, `1us`); a non-constant or non-positive unit is an error at check time. KQL's
      `unixtime_seconds_todatetime`, `unixtime_milliseconds_todatetime`,
      `unixtime_microseconds_todatetime` and `unixtime_nanoseconds_todatetime` become errors
      with a fix (`unixtime_milliseconds_todatetime(n)` → `n.to_datetime(1ms)`; nanoseconds have
      no unit, so give help instead of a fix). `FOREIGN_NAMES` (`&[(&str, &str)]`) only renames,
      so the fix that adds the unit argument is a custom one, like M2-06's `_if` fix. Update
      M2-20's help for `n.to_datetime()` without a unit to suggest this form, and its help for
      `datetime` → number to suggest `ts.to_long(1ms)`. Decide and test whether
      `n.to_datetime(unit)` takes a `real` (fractional seconds, as KQL's
      `unixtime_seconds_todatetime` does), and whether `ts.to_long(unit)` rounds a pre-1970
      value toward zero (like `/`, D-014) or down (like `bin`).
- [ ] `bin_at`
- [ ] DuckDB's `date_trunc('week', ts)` and `date_part`. Both are already in `FOREIGN_NAMES`
      (`catalog.rs`), and every entry there gets a machine-applicable rename. `date_part` →
      `datetime_part` is right. `date_trunc` → `bin` is not: `bin('week', ts)` does not type, and
      `bin` takes a `timespan`, not a calendar unit. Remove `date_trunc` from `FOREIGN_NAMES` and
      give it help instead (`ts.start_of_week()` and the other `start_of_*` for calendar units,
      `ts.bin(1h)` for fixed ones), or a custom fix for constant units; add a golden case

Math:
- [ ] `sign`, `log2`, `exp2`, `pi` (`exp10` is rarely asked for: add it only if it is free)
- [ ] `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `degrees`, `radians` (`cot` is rarely
      asked for: add it only if it is free)
- [ ] `isnan`, `isinf`, `isfinite`
- [ ] `max_of`, `min_of` (DuckDB's `greatest`, `least` in `FOREIGN_NAMES`)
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
- [ ] (from M2-57) If M2-57 has landed, `n.to_datetime(unit)` follows D-089: a result outside the
      `datetime` range is a runtime error, and add `try_to_datetime(unit)` with golden cases. If
      M2-57 has not landed, it does this.
- [ ] (from M2-70) Lower each new function by D-094: a DataFusion built-in when it cannot fail on
      any value and its results match LANGUAGE.md exactly (add it to `lower.rs::BUILTINS`, add edge
      cases to `tests/cases/functions/builtins/` on values DataFusion cannot fold, and a property in
      `builtin_props.rs`); otherwise a span-carrying UDF. Check DataFusion's source for
      Postgres-style errors first (`sqrt` and `power` fail where we return `NaN`/`inf`), and its
      plan rewrites (`simplify`, `preimage`, ordering rules: `ln` fails while planning a sorted
      filter, `starts_with` against a literal becomes `LIKE`); pin those in `plan_rewrites.dstest`. Once
      D-084's Monday weeks land, re-check whether `start_of_*` can be `date_trunc`: it fails outside
      chrono's range, so it is only a candidate if that range is rejected earlier.

## Follow-ups
