# M2-60 — `date` type

**Status:** todo
**Depends on:** M1-13, M2-13, M2-54
**Crates:** `datascript-syntax` (lexer: `date(...)` literal), `datascript-compiler` (types, catalog, binder, `arrow.rs`, render), `datascript-diagnostics`, `datascript-datafusion` (scan, lowering), `datascript-engine` (formatting, writers), `datascript-tests`, `web` (grid formatting, charts), `editors/vscode` (results panel charts)
**Diagnostic codes:** DS0020–DS0024 (lexical), DS2390–DS2394 (types) (D-018)

## Goal
Carry out [D-092](../DECISIONS.md) (2026-12-12): date columns read as `date`, not as `datetime` at
midnight UTC, so that once `output` lands (M2-25) a file read and written back keeps its schema.

```ds
from 'orders.parquet'                                  // order_date: date
| where order_date between (date(2026-12-01) .. date(2026-12-31))
| extend due = order_date + 30d
```

Integer and float widths were split out on 2026-12-12: they wait for
[Q-012](../DECISIONS.md#q-012--keep-integer-and-float-widths-as-read) and
[M2-65](M2-65-numeric-widths.md).

## Scope
- **Spec first.** LANGUAGE.md §1 (the `date(...)` literal), §4.1 (operator typing), §5 and §5.1
  (`Date32`/`Date64` read as `date`), §7 (functions), each change marked ≠ KQL. Record what this
  task decides in DECISIONS.md, amending D-092.
- **`date`**, stored as Arrow `Date32`:
  - Parquet `Date32` and `Date64` read as `date`; CSV columns that hold only `yyyy-mm-dd` read as
    `date`. DataFusion's CSV inference already gives `Date32` for them (`arrow.rs` maps it to
    `datetime` today), so this is a mapping change; M2-22's sniffer does not infer types.
  - Literal `date(2026-12-11)` (bad literals are `DS0003`, as for `datetime(...)`), `date(null)`,
    `ts.to_date()`, `s.to_date()`, and `d.to_datetime()` (midnight UTC). A string that does not
    parse follows D-089: if M2-57 has landed, a runtime error plus `try_to_date()`; otherwise null
    as for the other conversions today, and add `to_date`/`try_to_date` to M2-57's "Carried over".
  - The literal in both editor grammars (`editors/vscode/syntaxes/datascript.tmLanguage.json`,
    the web grammar) and in semantic tokens (`semantic_tokens.rs`), as for `datetime(...)` and
    `timespan(...)`, and a `DATE` arm beside `DATETIME` and `TIMESPAN` in the parser's
    `dynamic_val` (the tailored `DS0230`).
  - `dynamic`: decide how a `date` becomes JSON (`to_dynamic()`, `dynamic.rs`, which formats
    `Date32`/`Date64` as a midnight `datetime` today); `"2026-12-11"` is the natural choice.
  - Arithmetic: `date - date` is a `timespan`. Decide `date + timespan` and `date - timespan`
    together: DuckDB makes
    `date + integer` a date and `date + interval` a timestamp; a rule that depends on whether the
    timespan is whole days is not checkable for computed values.
  - `start_of_*`/`end_of_*`, `day_of_week`, `datetime_part` and `bin` accept dates; decide which
    return `date`.
  - Comparing a `date` with a `datetime` widens the date to midnight UTC. Settle whether
    `Type::common(date, datetime)` is `datetime` (recommended): it decides glob schema merging
    (`DS3005`), `iff`/`coalesce`/`union`, and whether functions taking a `datetime` accept a
    `date`.
- **Charts.** `render` accepts a `date` column wherever it accepts a `datetime` one (LANGUAGE.md
  §6.2: the x-axis of `timechart`, `linechart`, `areachart` and `scatterchart`, and D-073's
  categorical fallback), so a CSV with `yyyy-mm-dd` dates still draws with `render timechart`.
  Check `RenderSpec` resolution in the compiler, the web charts (`visualizeQuery.ts`, `chartOptions.ts`
  and its "does not contain datetime values" message), the grid's formatting (`arrowFormat.ts`),
  the column profiler (`arrowProfiler.ts`) and the VS Code panel, and update
  the "needs a `datetime` column" messages.
- **Output.** CLI tables, JSON output, the WASM API and the web grid show dates without a time. If
  `output` (M2-25) has landed, writers keep `date`; otherwise add the round trip to M2-27's
  "Carried over".

## Acceptance criteria
- [ ] Golden cases: a Parquet `Date32` column in `getschema` and in a result, the literal and a bad
      literal, each arithmetic rule, `to_date()`, a date/datetime comparison, a CSV date
      column, and `render timechart` with a `date` x-axis.
- [ ] Existing golden cases that show dates as `datetime` are re-blessed and reviewed.
- [ ] LANGUAGE.md, DIAGNOSTICS.md and DECISIONS.md are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, the wasm32 check for the core crates, and the web test suite pass.

## Carried over
- [ ] (from the DuckDB review, via M2-07) If the formatter (M2-07) has landed, format `date(...)` literals with formatter golden
      cases; otherwise M2-07's "Carried over" covers it.
- [ ] (from M2-58) If window functions (M2-58) have landed, `range <size> preceding` frames take a
      `timespan` size on a `date` sort key, as on `datetime`, with a golden case. Otherwise
      M2-58 does it.

## Follow-ups
