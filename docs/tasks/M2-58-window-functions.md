# M2-58 — Window functions

**Status:** todo
**Depends on:** M2-06, M2-54
**Crates:** `datascript-syntax` (parser), `datascript-compiler` (binder, IR, catalog, `ide/`), `datascript-diagnostics`, `datascript-datafusion` (lowering), `datascript-tests`, `editors/vscode` and `web` (grammars)
**Diagnostic codes:** DS0320–DS0329 (syntax), DS1090–DS1094 (names), DS2365–DS2379 (types), DS2106 (the frame warning, in the lint range) (D-018)

## Goal
Carry out [D-090](../DECISIONS.md) (2026-12-12): window functions in the SQL style, where each call
says its own groups, order and frame, instead of KQL's `serialize`, `prev`, `next` and
`row_cumsum`.

```ds
from orders
| extend
    running = sum(amount) over (by customer_id sort by timestamp asc),
    change  = amount - lag(amount) over (by customer_id sort by timestamp asc),
    rank    = row_number() over (by customer_id sort by amount desc),
    avg_3   = avg(amount) over (by customer_id sort by timestamp asc rows 2 preceding),
    share   = amount / sum(amount) over (by customer_id)
| where rank <= 3
```

## Scope
- **Spec first.** A LANGUAGE.md subsection (in §4, with a grammar line in §8): the `over` clause,
  the window functions, frames and their defaults, where window calls are allowed, and what is
  ≠ KQL.
- **Syntax.** `<call> over ([by <exprs>] [sort by <keys>] [<frame>])`, with `sort by` keys as in
  `sort` (direction, `nulls first|last`) and trailing commas (D-059). Frames:
  `rows N preceding`, `rows between N preceding and M following` (also `unbounded`,
  `current row`), and `range <size> preceding` on a single sort key: a `timespan` for a
  `datetime` key, a number for a numeric key. Check whether DataFusion wants the bound as an
  Arrow `Interval` rather than a `Duration` for a timestamp key, and convert in lowering if so.
  The default frame with `sort by` is SQL's: `range between unbounded preceding and current
  row`, so rows tied with the current row on the sort keys are included (a running total gives
  tied rows the same value, which keeps results stable despite ties); without `sort by`, the
  whole group.
  `over` becomes a keyword only after a call; check that it breaks no column named `over`.
- **Functions.** `row_number`, `rank`, `dense_rank`, `ntile`, `percent_rank`, `lag`, `lead`
  (with offset and default), `first_value`, `last_value`, and every aggregate in the catalog.
  All are top-level, like aggregates (D-077): the method flag is off for `lag`, `lead`,
  `first_value` and `last_value` too, so `amount.lag()` gets M2-54's "not a method" error.
  Decide whether `ignore nulls` is in scope (useful for carrying a value forward).
- **Where.** Allowed in `extend` and `project`. In `where`, `summarize` or a `sort` key it is an
  error from this task's block whose help shows `extend` then `where`. A window-only function
  without `over` (`row_number()`, `lag(x)`) is an error with help showing an `over` clause.
- **Checks.** Unknown columns in `by`/`sort by` with did-you-mean; an order-dependent function
  without `sort by`; a `dynamic` key in `by` or `sort by` (as in `summarize` and `sort`); a frame
  on a function that ignores frames (warning `DS2106`, a row of `lints::LINTS`); a `range` frame
  whose size does not match the sort key's type; a window call nested inside another window
  call (`sum(lag(x) over (…)) over (…)`); a window call in a scalar `let` (it has no rows); a
  missing sort direction (`DS2103`).
- **IR and lowering.** A window expression in the logical plan, shown by `explain`, lowered to
  DataFusion's window operator.
- **KQL's row functions.** M2-06's unsupported table lists `prev`, `next`, `row_cumsum`,
  `row_rank_dense`, `row_rank_min` and `row_window_session`; update their help to show the
  rewrite (`prev(amount)` → `lag(amount) over (sort by …)`), and give `| serialize` an error
  (from this task's block) explaining that each window call says its own order.
- **IDE.** Completion inside `over (…)` (`by`, `sort by`, columns, frame keywords), hover for the
  window functions, and both editor grammars.

## Acceptance criteria
- [ ] Golden `run` cases for each function, each frame kind, the default frames with and without
      `sort by`, groups that must not leak (`lag` on a customer's first row is null), ties, and
      `explain` output.
- [ ] Golden `check` cases for each new diagnostic, `prev(x)`, `row_cumsum(x)` and `| serialize`.
- [ ] LANGUAGE.md, DIAGNOSTICS.md and the editor grammars are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, the wasm32 check for the core crates, and the web and VS Code test
      suites pass.

## Carried over
- [ ] (from Q-011) Window functions are one of the triggers for deciding gap filling. When this
      lands, add a note under Q-011 in DECISIONS.md on what they make easy (moving averages,
      comparisons with earlier buckets) so the maintainer can revisit it.
- [ ] (from D-088) Aggregate filters (`sum(x) where p`, M2-06) may combine with `over`, as SQL's
      `sum(x) FILTER (WHERE p) OVER (…)` does. `over` is not an infix word, so an expression
      stops before it, and SQL's order `sum(x) where region == "east" over (by customer_id)`
      parses without parentheses. Confirm that, add `over` to the predicate's stop list (D-088),
      or choose not to support the combination at first, and write it down.
- [ ] (from the DuckDB review, via M2-07) If the formatter (M2-07) has landed, format `over (...)` with formatter golden
      cases; otherwise M2-07's "Carried over" covers it.
- [ ] (from M2-60) If the `date` type (M2-60) has landed, `range <size> preceding` frames take a
      `timespan` size on a `date` sort key, as on `datetime`, with a golden case. Otherwise
      M2-60 does it.

## Follow-ups
