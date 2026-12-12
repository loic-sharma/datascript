# M2-65 — Integer and float columns keep their width

**Status:** blocked: on [Q-012](../DECISIONS.md#q-012--keep-integer-and-float-widths-as-read)
(type names and edge cases for numeric widths). Do not start until Q-012 is decided; this file is
then rewritten from the decision.
**Depends on:** M1-13, M2-13, M2-54
**Crates:** `datascript-compiler` (types, binder, catalog, `arrow.rs`), `datascript-diagnostics`, `datascript-datafusion` (scan, lowering), `datascript-engine` (formatting, writers), `datascript-tests`, `web`
**Diagnostic codes:** DS2395–DS2399 (types) (D-018)

## Goal
Split from M2-60 (2026-12-12). Integer and float columns keep their width and signedness as read,
instead of widening to `long` and `real` at the scan (D-021), so a file read and written back
keeps its schema and `uint64` columns no longer fail at the scan. Arithmetic still returns `long`
(or `real`), so D-021's guarantee against overflow at 2³¹ holds.

## Scope
Written when Q-012 is decided. Expect: the type names chosen there, in `Type`, `getschema`,
`describe`, typed nulls and conversions; the scan keeping each width; the typing rules for mixed
widths and signedness, `uint64` against literals, and aggregates; output keeping widths if
`output` has landed; re-blessed golden files that show `long` or `real` for narrower columns.

## Acceptance criteria
- [ ] Written when Q-012 is decided.

## Carried over

## Follow-ups
