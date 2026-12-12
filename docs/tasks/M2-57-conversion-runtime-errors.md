# M2-57 — Conversions that fail on a value: runtime errors and `try_` versions

**Status:** todo
**Depends on:** M2-20, M2-54
**Crates:** `datascript-compiler` (catalog, builtins), `datascript-diagnostics`, `datascript-datafusion` (conversion UDFs: `udf.rs` for typed arguments, `dynamic.rs` for `dynamic` ones, D-074), `datascript-tests`
**Diagnostic codes:** DS2360–DS2364 (types), DS4075–DS4079 (runtime) (D-018)

## Goal
Carry out [D-089](../DECISIONS.md) (2026-12-12). Today a value that does not convert becomes null
(LANGUAGE.md §7, as in KQL), so one bad row quietly changes an answer:

```ds
from 'prices.csv'
| summarize total = sum(price.to_real()), items = count()   // "12,5" adds nothing to total
```

Make such a value a runtime error, as DuckDB's `CAST` does, and add `try_` versions that return
null, like `TRY_CAST`. M2-20 already makes type pairs that can never convert an error at check
time; this task covers values that fail at run time.

## Scope
- **Spec first.** LANGUAGE.md §7 (conversions): the error rule, marked ≠ KQL (D-089), and the
  `try_` functions. Write down exactly what fails for each conversion: strings that do not parse,
  `to_int` outside 32 bits, a real that is `NaN` or out of range for `to_long`, and what
  `dynamic` arguments do (D-075's conversion rules; a JSON value that does not convert follows the
  same rule).
- **Error.** A runtime error from this task's block naming the value (shortened if long), the
  conversion, and, where the engine knows them, the column and the file (see M2-12 for how
  runtime read errors name files). Help: "to turn values that do not convert into null, use
  `x.try_to_real()`". DataFusion reports runtime errors without a span today; check how `DS4003`
  finds its span and reuse that path.
- **`try_` versions.** `try_to_long`, `try_to_int`, `try_to_real`, `try_to_bool`,
  `try_to_datetime`, `try_to_timespan` with the method flag (D-077), catalog docs and examples.
  `to_string` cannot fail, so it gets none. If M2-10 has landed, also `try_to_decimal` and
  `try_to_guid`; otherwise hand them to M2-10's "Carried over".
- **Units.** If M2-51 has landed, `n.to_datetime(unit)` follows the same rule (a result outside
  the `datetime` range is an error), with `try_to_datetime(unit)`; otherwise M2-51 adds both
  (its "Carried over" says so). `ts.to_long(unit)` cannot fail:
  every `datetime` is a 64-bit count of µs and the unit is at least `1us`.
- **Existing tests.** Golden cases that expect null from a bad value (`tests/cases/functions/
  conversion/`) change to the error or move to the `try_` form; review each.

## Acceptance criteria
- [ ] Golden `run` cases: each conversion with a bad value (error, with the value and column in the
      message), the same with its `try_` version (null), and null in, null out.
- [ ] A golden case reading a CSV with one bad value shows the file in the error.
- [ ] If M2-45 (completion after `x.`) has landed, completion after `price.` on a string offers
      `to_real` and `try_to_real`; otherwise add that test to M2-45's "Carried over".
- [ ] LANGUAGE.md §7, DIAGNOSTICS.md (the new codes) and DECISIONS.md (anything decided beyond
      D-089) are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over

## Follow-ups
