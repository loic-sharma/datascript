# M2-63 — Nested types, part 2: native scan, field access and indexing

**Status:** todo
**Depends on:** M2-59
**Crates:** `datascript-compiler` (binder, `ide/`), `datascript-diagnostics`, `datascript-datafusion` (scan, access lowering), `datascript-engine` (result formatting, JSON output), `datascript-tests`, `web` (grid formatting)
**Diagnostic codes:** DS1095–DS1099 (names), DS2382–DS2386 (types) (D-018)

## Goal
Part 2 of 3 of [D-091](../DECISIONS.md) (see [M2-59](M2-59-native-nested-types.md) for the split).
Parquet `Struct`, `List`/`LargeList` and `Map` columns read as typed values instead of JSON text,
and field access is typed and checked:

```ds
from 'orders.parquet'                 // items: list<struct{sku: string, qty: long, price: real}>
| extend first_sku = items[0].sku
| where items[0].qtty > 1             // error: `items[0]` has no field `qtty`; did you mean `qty`?
```

The scan change and field access land together, so queries that use `item.qty` on nested Parquet
today keep working.

## Scope
- **Spec first.** LANGUAGE.md §5 (a row per nested type and a subsection), §5.1 (nested Arrow
  types read natively, replacing the `arrow.json` row), and §4 (field access and indexing on
  nested types). Record what differs from D-074 in DECISIONS.md.
- **Scan.** Nested Parquet columns keep their nesting at the scan; drop the conversion to
  `arrow.json` for them. Leaves still widen to DataScript's canonical Arrow types as §5.1 says
  (`Int32` → `Int64`, `Float32` → `Float64`, timestamps to µs UTC), and `LargeList` becomes the
  canonical `List`, so the physical arrays match the `Type` (integer widths may change with
  M2-65, Q-012).
- **Type spelling.** Decide how a user writes a nested type, if anywhere (schema overrides,
  typed nulls), add the spelling to `NAMED`/the type parser, and record it in DECISIONS.md. If
  M2-09 (schema overrides) has landed, accept nested types there; otherwise the handoff in M2-09's
  "Carried over" covers it.
- **Access.** `s.field` on a struct (an unknown field is an error from this task's block with a
  did-you-mean and the list of fields), `l[i]` on a list (0-based; negative counts from the end,
  as for `dynamic`; out of range is null), `m[key]` on a map. A name followed by `(` is a method
  call (D-077), so `.` keeps both meanings. Lower to DataFusion's field and index expressions.
- **Conversions.** `to_dynamic()` on a nested value gives its JSON (D-074's leaf rules), so code
  that wants `dynamic` can still have it; `to_string()` prints the same JSON. Build it on
  `datascript-datafusion/src/dynamic.rs` (`arrow_to_dynamic_udf`, D-074's isolation boundary),
  not by writing `arrow.json` text in `lower.rs` or `udf.rs`, so a move to Arrow Variant changes
  one module.
- **Keys and comparisons.** Until M2-64, reject nested types in `==`, `sort`, `summarize … by`,
  `distinct` and `join` keys, as for `dynamic` (§5.2), with an error naming M2-64's rule as not
  yet available.
- **Every other `dynamic` check.** Code that tests `ty == Type::Dynamic` (or `!=`) to keep a type
  out of somewhere must cover the nested types too, or Parquet nested columns slip through once
  they stop being `dynamic`. Search for every use; known ones: `TypeClass::Scalar` in `types.rs`
  (`dcount`), `render` axes and series in `binder/render.rs`, `top` in `binder/ops.rs`, `in`/`!in`
  in `binder.rs`, and `describe` statistics and `strcat` in `datascript-datafusion/src/lower.rs`.
  Add a golden case for each (for example `| describe` on a Parquet file with a struct column).
  A helper such as `Type::is_nested_or_dynamic()` keeps them from drifting.
- **Output.** CLI tables, JSON output, the WASM API and the web grid show nested values (as
  compact JSON text). Writers that cannot write a nested type yet give a clear error.
- **IDE.** If M2-45 (completion after `x.`) has landed, completion after `s.` on a struct lists
  its fields (beside the methods); otherwise add that to M2-45's "Carried over". Hover shows
  the nested type.
- **Golden files.** Re-bless the cases that read nested Parquet as `dynamic` and review each change.

## Acceptance criteria
- [ ] Golden cases over a Parquet fixture with a struct, a list of structs and a map column:
      `getschema`, field access, indexing (in range, out of range, negative), a misspelled field,
      a nested type used as a `sort` key, `to_dynamic()` and `to_string()`.
- [ ] LANGUAGE.md, DIAGNOSTICS.md and DECISIONS.md are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, the wasm32 check for the core crates, and the web test suite pass.

## Carried over
- [ ] (from M2-70) Enable DataFusion's `nested_expressions` feature in the workspace `Cargo.toml`
      when this task first lowers to one of its functions (D-094): it adds 1.06 MB raw / 0.21 MB
      gzipped to the wasm engine (6.23 → 6.44 MB gzipped, 10 MB budget). Report the measured size in
      the PR.
- [ ] (from M2-70) Lower field access, list indexing and map lookup to DataFusion's `get_field`,
      `array_element` and map access from `nested_expressions` (D-094), not to new kernels; pin
      their edge cases (out-of-range and negative indexes, missing keys, nulls) in
      `tests/cases/functions/builtins/`.
- [ ] (from M2-70) Once nested Parquet columns stay native, `sources.rs::Resolved::one_table_schema`
      no longer needs to send Parquet globs with nested columns to per-file tables: drop the nested
      types from its fallback list and check the `parquet_nested/*.parquet` golden case.

## Follow-ups
