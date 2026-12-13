# M2-35 — `dynamic` functions

**Status:** todo
**Depends on:** M2-03, M2-54, M2-63
**Crates:** `datascript-compiler` (catalog), `datascript-datafusion`, `datascript-tests`
**Diagnostic codes:** DS2240–DS2244 (types), DS4070–DS4074 (runtime) (D-018)

## Goal
The functions that make and inspect `dynamic` values: `parse_json`, `todynamic`, `bag_keys`,
`array_length`, `split`, and the aggregates `make_list` and `make_set`.

Split from the original M2-03 (2026-11-28). [M2-06](M2-06-function-library.md) does not add
these; `make-series` ([M2-04](M2-04-make-series.md)) builds on `make_list`'s array output.

## Scope
Write each function's behaviour in LANGUAGE.md §7 before implementing it, and record anything that
differs from KQL in DECISIONS.md:
- **`parse_json(s)` / `todynamic(s)`.** Aliases (as in KQL) or one name plus a tailored error for
  the other (as `todouble` → `toreal`, D-014)? What invalid JSON returns: null, a runtime error,
  or the input as a `dynamic` string (KQL's behaviour)? What a `dynamic` argument returns
  (unchanged). Duplicate keys: last wins, as D-061 does at the top level.
- **`bag_keys(d)`.** Returns a `dynamic` array of strings. Key order: as written, or sorted? What
  a non-object returns (KQL: null).
- **`array_length(d)`.** Returns `long`. What a non-array returns (KQL: null).
- **`split(s, sep [, index])`.** Returns a `dynamic` array of strings. Empty separator, empty input,
  and whether the optional `index` argument is supported.
- **`make_list(x [, max])` / `make_set(x [, max])`.** Returns a `dynamic` array. Whether nulls are
  skipped (KQL skips them), the optional size cap and its default, and how `make_set` compares
  `dynamic` elements (the canonical equality from M2-03). **Element order:** DataFusion's
  partial aggregation does not keep input order across partitions, so either specify an order
  (input order within a single partition, sorted, or "unspecified") and make golden cases
  deterministic (sort the array, or use one partition in tests), or say in the spec that order is
  unspecified.

Each function gets a catalog entry with docs and an example, so hover, completion and signature
help pick it up.

## Acceptance criteria
- [ ] Every rule above is in LANGUAGE.md §7.
- [ ] Each function has a catalog entry and golden cases for its happy path, a null argument, and
      a wrong-kind argument (e.g. `array_length` of an object).
- [ ] Wrong argument types give a type error suggesting the right conversion (e.g. `split` of a
      `long` suggests `tostring`).
- [ ] `make_list` and `make_set` golden cases are deterministic across runs.
- [ ] If `parse_json` reports invalid input as an error, the error names the column and row the way
      other runtime errors do, with a golden case.

## Carried over
- [ ] (from M2-06 split, via M2-50) The KQL string functions that return `dynamic`
      (`extract_all`, `parse_url`, `parse_csv`, …): add the commonly used ones once `split` and
      the `dynamic` array representation exist, or, if they do not fit in this session, create a
      new task file with an index row for them (AGENTS.md).
- [ ] (from M2-03 split) If M2-03 did not already do it, add `x.to_dynamic()` and `x.parse_json()` (D-077 names, method form) to the `DS2012` help (`needs_dynamic` in `crates/datascript-compiler/src/binder.rs`) and to its line in DIAGNOSTICS.md.
- [ ] (from M2-03) Consider deduplicating the RFC 8259 JSON validator/compactor shared between `crates/datascript-engine/src/writers.rs` (`is_valid_json`, `write_compact_json`) and `crates/datascript-datafusion/src/dynamic.rs` into one shared helper in `datascript-engine` (which `datascript-datafusion` already depends on).
- [ ] (from D-077) Name new functions by D-077: `parse_json`, `to_dynamic` (not `todynamic`),
      `bag_keys`, `array_length`, `split`, `make_list`, `make_set`. Set the method flag on
      `parse_json`, `to_dynamic`, `bag_keys`, `array_length` and `split`, and add `todynamic` to the
      old-name table (`FOREIGN_NAMES`).
- [ ] (from D-091) Native `list`, `struct` and `map` types (M2-59, M2-63) land first. Decide for
      each function whether it returns a native type or `dynamic`: `split` and
      `make_list`/`make_set` over a typed column are the obvious candidates for `list<T>`, while
      `parse_json` stays `dynamic`. `array_length` (and `bag_keys` for `map`) should accept both.
      Record the choice in DECISIONS.md.
- [ ] (from D-089) For invalid JSON, D-083 and D-089 favour a runtime error plus `try_parse_json`
      (null) over KQL's behaviour; weigh this when deciding what `parse_json` returns.
- [ ] (from PR #115) For functions over native `list`/`map` values (`split`, `make_list`,
      `array_length`, …), lower to DataFusion's `nested_expressions` functions where M2-75's rule
      (cannot fail, results match, also after plan rewrites) allows, and enable the feature if
      M2-63 has not (size cost in M2-63's carried-over item).

## Follow-ups
