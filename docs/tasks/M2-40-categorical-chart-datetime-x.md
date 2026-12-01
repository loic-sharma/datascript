# M2-40 — Categorical charts fall back to a `datetime` x-axis

**Status:** done — Categorical charts (`barchart`, `columnchart`, `piechart`) fall back to any unused typed column for x (`string` → other non-numeric typed column → numeric, broadened from `datetime`-only during review to match KQL's support for `bool`, `int`/`long`, `decimal`, `guid`, `timespan`, etc.), with updated `DS5002` checks, web Visualize menu support, shortened datetime category labels with full UTC tooltips, golden/unit tests, and spec/decision updates (D-073).
**Depends on:** M1-10, M4-03
**Crates:** `datascript-compiler`, `datascript-tests`; `web/`
**Diagnostic codes:** none new; reuses `DS5002`. If a new code ever turns out to be needed, reserve
a block for this task in [DIAGNOSTICS.md](../DIAGNOSTICS.md) first (D-018).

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
`with (xcolumn = month)` (the existing `DS5002` help already says so). KQL takes the first column
as x whatever its type, and `summarize ... by bin(ts, 1d) | render columnchart` is a common KQL
idiom. §6.2's "Differences from KQL" list doesn't mention this, so it reads as a gap, not a
decision.

## Scope
- **New default x** for `barchart`, `columnchart` and `piechart`: the first `string` column,
  else the first `datetime` column. Do **not** fall back to a numeric column: y defaults to
  all numeric columns (exactly one for `piechart`), so a numeric fallback would take a value
  column away from y or change which column y gets.
- **Compiler:** change the x default in `crates/datascript-compiler/src/binder/render.rs` (the
  `None` arm where x is resolved, around the `ChartKind::Barchart | ChartKind::Columnchart |
  ChartKind::Piechart` match) and the matching `fits` check in `missing_role`, so `DS5002`'s
  "every one already fills another role" / "the result has none" wording stays correct.
  `DS5002` for these kinds then says the kind needs "a `string` or `datetime` column". Keep the
  existing help (`name the x-axis column with \`xcolumn = ...\`; it can have any type`).
- **Web Visualize menu:** `web/src/components/results/visualizeQuery.ts` copies the §6.2 rules
  to decide which `| render` kinds to offer. Change `canBarOrColumn` and `canPie` from
  `hasString && numCount >= 1` to `(hasString || hasDatetime) && numCount >= 1` and update the
  comments. Otherwise the menu won't offer these charts for the motivating query.
- **Web chart labels:** `buildCategoryBarChart` and `buildPieChart` in
  `web/src/components/results/chartOptions.ts` already handle a datetime x (an explicit
  `xcolumn = <datetime>` reaches them today) through `extractCategoryWithKey` →
  `formatStoreCell`. That path formats timestamps as full ISO strings
  (`2024-01-01T00:00:00Z`, 20 characters), and the category axis labels are capped at
  `width: 96` (`columnchart`) / `120` (`barchart`), so they will probably be clipped. Once
  datetime x becomes the default this matters more: shorten datetime category labels (for
  example, drop the time part when every value is at midnight UTC, as
  `formatUtcTimestampTooltip` already does), keep the full value in the tooltip, and keep row
  order.
- **Spec:** update the §6.2 table row for `barchart`, `columnchart` (and `piechart`) to
  "any typed column / first `string`, else first `datetime`". KQL picks by position, so a
  result with a string column after the datetime still differs from KQL; the existing
  "chosen by type, not by position" note covers that. D-047 defers to §6.2 for defaults, so
  add a short decision entry in [DECISIONS.md](../DECISIONS.md) (or an amendment line under
  D-047) recording the new fallback and why there is no numeric fallback.
- The VS Code results panel ([M3-06](M3-06-vscode-results-panel.md)) is not built yet and will
  reuse `web/src/components/results/`, so it needs no separate change.

## Acceptance criteria
- [x] Golden cases under `tests/cases/render/` (`mode: explain` or `mode: run` for resolved
      specs, which print `render: ...` lines; `mode: check` for `DS5002`):
      - `columnchart`, `barchart` and `piechart` over `datetime, real` resolve x to the
        datetime column;
      - a result with both a `string` and a `datetime` column still picks the string column;
      - `(customer_id: string, month: datetime, revenue: real)` with `series = customer_id`
        falls back to `x = month`, because `customer_id` already fills series;
      - `(customer_id: string, revenue: real)` with `series = customer_id` gives `DS5002` with
        "every one already fills another role" and the new "a `string` or `datetime` column"
        wording;
      - a result with only numeric columns still gives `DS5002` with the new wording. Update
        `ds5002_barchart_without_string.dstest`, which today uses
        `month: datetime, revenue: real` and will now succeed: move it to a numeric-only result
        and cover the datetime one as a success case. *(Broadened during review to allow numeric
        fallback when ≥2 numeric columns exist; replaced by `ds5002_barchart_single_numeric.dstest`,
        see D-073 / Follow-ups.)*
- [x] A `mode: run` case charts the orders query above without `xcolumn` (golden cases under
      `tests/cases/render/` reach the fixture as `'../../data/orders.parquet'`).
- [x] `visualizeQuery.test.ts` covers a `datetime, real` result offering `columnchart`,
      `barchart` and `piechart`, and a numeric-only result still not offering them. *(Broadened
      during review: 2+ numeric columns offer categorical charts; single-numeric and arrow-only
      schemas still do not, see D-073 / Follow-ups.)*
- [x] `chartOptions.test.ts` covers datetime category labels for `columnchart`, `barchart` and
      `piechart` (short label on the axis, full value in the tooltip).
- [x] LANGUAGE.md §6.2 matches the new defaults, and DECISIONS.md records the change.
- [x] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and
      `cargo check -p datascript-syntax -p datascript-compiler --target wasm32-unknown-unknown`
      pass, and `npm run test:unit` in `web/` passes.

## Follow-ups
- Broadened from `datetime`-only to full type-first fallback (`string` → other non-numeric typed
  column → numeric) during PR #71 review (recorded in D-073); `ds5002_barchart_without_string.dstest`
  was replaced by `ds5002_barchart_single_numeric.dstest`, and `categorical_fallback_types.dstest`
  covers `bool`, `timespan`, `int`, `long`, `real`, and `decimal` (`guid` and `dynamic` are
  arrow-only until M2-10 / M2-03 and will automatically be picked up by the same rule).
