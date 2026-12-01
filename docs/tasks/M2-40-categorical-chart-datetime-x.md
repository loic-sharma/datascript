# M2-40 — Categorical charts fall back to a `datetime` x-axis

**Status:** todo
**Depends on:** M1-10
**Crates:** `datascript-compiler`, `datascript-tests`
**Diagnostic codes:** none new expected (reuses `DS5002`); DS5009–DS5049 if needed (D-018, M1-10 block)

## Goal
Make this common query chart without extra properties, as it does in KQL:

```
from '../tests/data/orders.parquet'
| summarize revenue = sum(amount) by month = startofmonth(timestamp)
| render columnchart
```

Today it fails with:

```
error[DS5002]: `columnchart` needs a `string` column for the x-axis, but the result has none
```

[LANGUAGE.md §6.2](../LANGUAGE.md) says `barchart`, `columnchart` and `piechart` **accept** any
typed column for x, but the **default** only picks the first `string` column. With
`month: datetime, revenue: real` no default exists, so the user has to write
`with (xcolumn = month)`. KQL takes the first column as x whatever its type, and
`summarize ... by bin(ts, 1d) | render columnchart` is a common KQL idiom. §6.2's
"Differences from KQL" list doesn't mention this, so it reads as a gap, not a decision.

## Scope
- **New default x** for `barchart`, `columnchart` and `piechart`: the first `string` column,
  else the first `datetime` column. Do **not** fall back to a numeric column: y defaults to
  all numeric columns (exactly one for `piechart`), so a numeric fallback would take a value
  column away from y or change which column y gets.
- Change the x default in `crates/datascript-compiler/src/binder/render.rs` (the `None` arm
  where x is resolved, around the `ChartKind::Barchart | ChartKind::Columnchart |
  ChartKind::Piechart` match) and the matching `fits` check in `missing_role`, so `DS5002`'s
  "every one already fills another role" / "the result has none" wording stays correct.
- `DS5002` for these kinds then says the kind needs "a `string` or `datetime` column". Keep
  the existing help (`name the x-axis column with \`xcolumn = ...\`; it can have any type`).
- **Spec:** update the §6.2 table row for `barchart`, `columnchart` (and `piechart`) to
  "any typed column / first `string`, else first `datetime`". Add a ≠ KQL note only if the
  result still differs from KQL in a way users will notice (KQL picks by position, so a result
  with a string column after the datetime still differs; that is already covered by the
  "chosen by type, not by position" note). Record the change in
  [DECISIONS.md](../DECISIONS.md) if it amends D-047's defaults.
- **Frontends:** check that the web chart builder (`web/src/components/results/chartOptions.ts`,
  `buildCategoryBarChart`) and the VS Code results panel show readable datetime category
  labels and keep row order. An explicit `xcolumn = <datetime>` already reaches this path, so
  no change is expected; if labels or order are wrong, fix them here or file a task.

## Acceptance criteria
- [ ] Golden `check` cases under `tests/cases/render/`:
      - `columnchart`, `barchart` and `piechart` over `datetime, real` resolve x to the
        datetime column (`explain` or RenderSpec output shows it);
      - a result with both a `string` and a `datetime` column still picks the string column;
      - a result with only numeric columns still gives `DS5002`, with the updated "needs"
        wording (update `ds5002_barchart_without_string.dstest`, which today uses
        `month: datetime, revenue: real` and will now succeed: move it to a numeric-only
        result and add a success case for the datetime one).
- [ ] A `run` case (or example) charts the orders query above without `xcolumn`.
- [ ] LANGUAGE.md §6.2 matches the new defaults.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and
      `cargo check -p datascript-syntax -p datascript-compiler --target wasm32-unknown-unknown`
      pass.

## Follow-ups
