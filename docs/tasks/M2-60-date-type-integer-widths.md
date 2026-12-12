# M2-60 — `date` type, and integer columns keep their width

**Status:** todo
**Depends on:** M1-13, M2-13, M2-54
**Crates:** `datascript-syntax` (lexer: `date(...)` literal), `datascript-compiler` (types, catalog, binder, `arrow.rs`), `datascript-diagnostics`, `datascript-datafusion` (scan, lowering), `datascript-engine` (formatting, writers), `datascript-tests`, `web` (grid formatting)
**Diagnostic codes:** DS0020–DS0024 (lexical), DS2390–DS2399 (types) (D-018)

## Goal
Carry out [D-092](../DECISIONS.md) (2026-12-12): reading a file keeps its columns' types, so that
once `output` lands (M2-25) a file read and written back keeps its schema.

```ds
from 'orders.parquet'                                  // order_date: date, qty: int32
| where order_date between (date(2026-12-01) .. date(2026-12-31))
| extend due = order_date + 30d, line_total = qty * price_cents   // line_total: long
```

## Scope
- **Spec first.** LANGUAGE.md §1 (the `date(...)` literal), §4.1 (operator typing), §5 and §5.1
  (types read from files), §7 (functions), each change marked ≠ KQL. Amend D-021 and D-092 in
  DECISIONS.md with what this task decides.
- **`date`**, stored as Arrow `Date32`:
  - Parquet `Date32` and `Date64` read as `date`; CSV columns that hold only `yyyy-mm-dd` read as
    `date` (in the CSV reader, or in M2-22's sniffing if that has landed).
  - Literal `date(2026-12-11)` (bad literals are `DS0003`, as for `datetime(...)`), `date(null)`,
    `ts.to_date()`, `s.to_date()`.
  - Arithmetic: `date - date` is a `timespan`. Decide `date + timespan`: DuckDB makes
    `date + integer` a date and `date + interval` a timestamp; a rule that depends on whether the
    timespan is whole days is not checkable for computed values.
  - `start_of_*`/`end_of_*`, `day_of_week`, `datetime_part` and `bin` accept dates; decide which
    return `date`.
  - Comparing a `date` with a `datetime` widens the date to midnight UTC.
- **Integer widths.** Integer columns keep their Arrow width and signedness instead of widening at
  the scan (D-021); arithmetic and `sum` still return `long`. Decide how the types show in
  `getschema` (the Arrow type, or `int`/`long` classes) and in errors. `uint64` values above
  `i64::MAX` no longer fail at the scan: decide what arithmetic on them does (an error on
  overflow, as today, is acceptable if written down).
- **Output.** CLI tables, JSON output, the WASM API and the web grid show dates without a time. If
  `output` (M2-25) has landed, writers keep `date` and integer widths; otherwise add the round
  trip to M2-27's "Carried over".

## Acceptance criteria
- [ ] Golden cases: a Parquet `Date32` column in `getschema` and in a result, the literal and a bad
      literal, each arithmetic rule, `to_date()`, a date/datetime comparison, a CSV date column,
      `int32` and `uint64` columns in `getschema`, and `qty * price_cents` on two `int32` columns
      returning `long`.
- [ ] Existing golden cases that show dates as `datetime` or integers as `long` are re-blessed and
      reviewed.
- [ ] LANGUAGE.md, DIAGNOSTICS.md and DECISIONS.md are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, the wasm32 check for the core crates, and the web test suite pass.

## Carried over

## Follow-ups
