# M2-70 — Follow DataFusion where it already does what we need (D-094)

**Status:** done — Catalog functions that cannot fail (also while DataFusion plans them) and match LANGUAGE.md lower to DataFusion built-ins (`lower.rs::BUILTINS`, pinned by `tests/cases/functions/builtins/` and `builtin_props.rs`); the UI row limit is a `LIMIT row_limit + 1` in the DataFusion plan (TopK); Parquet globs with different schemas are one `ListingTable`; the engine keeps one long-lived `SessionContext`; `ds explain --engine` prints DataFusion's plans; nested-type and Parquet-output follow-ups handed to M2-26, M2-27, M2-35, M2-59, M2-63 and the function tasks M2-50, M2-51, M2-62.
**Depends on:** M1-09, M2-33
**Crates:** `datascript-datafusion`, `datascript-engine`, `datascript-cli`, `datascript-fixtures`, `datascript-tests`
**Diagnostic codes:** none.

## Goal
An architectural review of the DataFusion backend found it reimplementing things DataFusion
already provides, while D-083 had moved DataScript's semantics towards what DataFusion does.
Use DataFusion where it matches, with tests that catch a DataFusion upgrade changing behaviour,
and hand the rest to the tasks that own it. D-094 records the decisions.

## Scope
1. **Built-in functions** for catalog functions that cannot fail on any value and whose results
   match exactly, also after DataFusion's plan rewrites: `tolower`, `toupper`, `strlen`, `floor`,
   `ceiling`, `exp`, the string operators `contains`/`endswith` (with `_cs` and `!`), and the
   lowercasing in `=~`/`!~`/`in~`/`!in~`. Remove the kernels they replace. `log`, `log10` and
   `startswith` were switched first and moved back after review (D-094): DataFusion fails while
   planning them in some queries.
2. **Nested types** (enable `nested_expressions`, lower access/`unnest`/array functions to
   DataFusion's): measured, handed to M2-59, M2-63 and M2-35.
3. **Parquet globs with different schemas** read as one table; per-file schema inference
   concurrent.
4. **Row limit** in the DataFusion plan.
5. **Long-lived `SessionContext`**, and `ds explain --engine`. A `TableProvider` per source was
   considered and not done (D-094).
6. **Parquet output** through DataFusion's sink: handed to M2-27 and M2-26.

## Acceptance criteria
- [x] Golden cases pinning every built-in on edge cases DataFusion cannot fold at plan time
      (`tests/cases/functions/builtins/pinned_edges.dstest`), blessed against the old kernels and
      unchanged after the switch; every existing golden case unchanged.
- [x] Property tests comparing each built-in with the Rust standard library behaviour of the old
      kernels, against columns and literals (`crates/datascript-datafusion/src/builtin_props.rs`).
- [x] `tests/cases/functions/builtins/plan_rewrites.dstest` pins plan-time behaviour: `log` over
      sorted input in a filter, `startswith` against `LIKE` metacharacters, `floor` comparisons.
- [x] A lowering test checking that each function in `BUILTINS` lowers without our UDFs and every
      other scalar function (except plain `CASE`/`IS NULL`/`coalesce` expressions) with one.
- [x] wasm engine size measured: +0.3 KB for the scalar function sets (already compiled in);
      +1.06 MB raw / +0.21 MB gzipped for `nested_expressions` (not enabled here).
- [x] Integration tests: a row limit gives `TopK(fetch=limit+1)`, the same rows as `take`, and
      `truncated`; a limit equal to the row count is not truncated; a Parquet glob with different
      schemas is one scan (a CSV glob with different headers is still a union); sandboxed and
      plain runs share one engine; a rewritten Parquet file is read afresh after invalidation, also
      when the rewrite keeps its size and modification time (the footer cache is emptied per call).
- [x] Golden case `tests/cases/sources/glob_parquet_widen.dstest` over the new
      `tests/data/parquet_widen/` fixture, blessed on the per-file reader and unchanged on the
      one-table reader.
- [x] CLI test for `ds explain --engine`.
- [x] D-094 written; D-044 and D-045 marked amended; ARCHITECTURE.md and README updated.
- [x] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Follow-ups
- Handed over (each in the owning task's "Carried over"): enabling `nested_expressions` and
  lowering nested access to it (M2-59, M2-63, M2-35); dropping nested types from
  `Resolved::one_table_schema`'s fallback once they stay native (M2-63); applying D-094's rule to
  new functions (M2-50, M2-51, M2-62); Parquet output through DataFusion's sink (M2-27, M2-26).
