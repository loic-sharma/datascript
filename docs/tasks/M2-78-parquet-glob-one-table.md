# M2-78 — Read Parquet globs with different schemas as one table

**Status:** todo
**Depends on:** M2-74
**Crates:** `datascript-datafusion`, `datascript-fixtures`, `datascript-tests`
**Diagnostic codes:** none.

## Goal
D-044 reads a glob whose files have different schemas as one table per file, combined with
`UNION ALL`. For Parquet, DataFusion can do this itself: one `ListingTable` over the merged, widened
schema, where its `PhysicalExprAdapter` maps each file's columns by name, fills missing ones with
nulls and casts the rest. Amend D-044 for Parquet; keep per-file tables for CSV (DataFusion's
`CsvSource` applies a table schema by position, not name).

Split from closed PR #115; reference implementation in `513fb8c`
(`sources.rs::Resolved::one_table_schema`, `lower.rs::scan`, fixture `parquet_widen/`, golden
`tests/cases/sources/glob_parquet_widen.dstest`). Review it as new code.

## Scope
1. One table when every file's schema is equal (today's path) or, for Parquet only, when no file
   has a column type the adapter would get wrong. The reference falls back to per-file tables for
   `UInt64` (the per-file check names the column, `DS4003`) and nested types (`Struct`, `List`,
   `LargeList`, `FixedSizeList`, `ListView`, `LargeListView`, `Map`; converted to `dynamic` until
   M2-63).
2. Per-file schema inference (still needed for `DS3005`) reads files concurrently (16 at a time,
   results in path order).
3. A fixture with files that differ by column order, a missing column and a widened integer.
   **Bless its golden case on the per-file reader first**; it must not change after the switch.

## Acceptance criteria
- [ ] The adapter casts with `safe: false`, so a failing cast is a runtime error. Test the widenings
      the reference did not: timestamps with different units and time zones, `Decimal` precisions,
      dictionary-encoded columns, `Utf8` vs `LargeUtf8` vs `Utf8View`, `Float32` vs `Float64`,
      `Int64` with `Float64`. Any that differ from the per-file reader go on the fallback list.
- [ ] Error attribution: a runtime error in one file named the file before (per-file tables); check
      what it says now and whether M2-12 (per-file error attribution) is affected.
- [ ] Integration test: a Parquet glob with different schemas is one scan (M2-74's
      `explain_engine`); a CSV glob with reordered headers is still a union.
- [ ] Hand to M2-63's "Carried over": once nested Parquet columns stay native, drop nested types
      from the fallback list and check the `parquet_nested` golden case.
- [ ] Decision entry (next free `D-` number) amending D-044; `tests/data/README.md` lists the fixture.
- [ ] `cargo fmt --all`, clippy, `cargo test --workspace`, the wasm32 checks pass.

## Follow-ups
