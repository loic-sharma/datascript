# M2-04 — `make-series`

**Status:** blocked: on [Q-011](../DECISIONS.md#q-011--gap-filling-make-series-densify-or-both)
(gap filling: `make-series`, `densify`, or both). Do not start until Q-011 is decided; if it
picks `densify` only, this task is rewritten for that operator.
**Depends on:** M2-03, M2-35, M2-13, M2-54
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-datafusion`
**Diagnostic codes:** DS0240–DS0249 (syntax), DS2250–DS2259 (types), DS5050–DS5054 (render) (D-018)

## Goal
`make-series agg on ts [from .. to ..] step span [by keys]` with gap filling (`default=`).

Split 2026-12-11: drawing make-series output in the web UI and the VS Code panel (TypeScript, with
a screenshot test) is [M2-55](M2-55-make-series-charts.md)'s. This task stays in Rust: the
operator, its output, and the render semantics (`RenderSpec`) that let `timechart` accept it.
Until M2-55 lands, the web UI and VS Code panel cannot draw it: check what they do with a
`RenderSpec` they cannot draw today (fall back to the table, or a message) and say so in
LANGUAGE.md §6.2. Do not edit TypeScript here; if either crashes, add a carried-over item to
M2-55 to fix it first.

## Acceptance criteria
- [ ] Output shape matches KQL (arrays per series, as dynamic). `render timechart` over it checks
      and produces a `RenderSpec` that M2-55 can draw (decide the shape and write it in LANGUAGE.md
      §6.2), with golden cases.
- [ ] Golden cases including empty ranges and missing buckets.

## Carried over
- [ ] (from M1-02) `make-series` is in `LATER_OPERATORS` (`crates/datascript-syntax/src/parser/grammar.rs`), so it parses as an unknown-operator error with a "planned" note. Replace that with real parsing and remove it from the list.
- [ ] (from M2-19) Accept optional trailing commas in `make-series` aggregate lists (before `on`, like `summarize` before `by`) and `by` grouping key lists by parsing them with `list()` (or matching terminator logic).
- [ ] (from D-077, amended by D-079) The operator stays `make-series` (D-079). M2-43 gives the
      underscore spelling `make_series` an error whose fix follows `LATER_OPERATORS`, so removing
      `make-series` from that list adds the fix on its own; re-bless the `make_series` golden case
      and check that it now has the fix. Name any new functions it needs by D-077 and set the
      method flag.

## Follow-ups
