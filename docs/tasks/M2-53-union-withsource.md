# M2-53 — `union withsource = <col>`

**Status:** todo
**Depends on:** M1-13, M2-13, M2-54
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-diagnostics`, `datascript-datafusion`, `editors/vscode` (TextMate grammar)
**Diagnostic codes:** DS1055–DS1059 (names) (D-018). A malformed `withsource =` clause is the
generic DS0101; if a targeted syntax error turns out to be needed, stop and ask for a block.

## Goal
Split from [M2-01](M2-01-tabular-operators.md) (2026-12-11). KQL's `union withsource = <col>`: a
column naming which input each row came from.

```ds
from 'logs/2024.parquet' | union withsource = source 'logs/2025.parquet'
from 'logs/*.parquet' | union withsource = file (from 'archive.parquet')
```

## Scope
- Decide what the column holds for each kind of input (a `let` name, a table name, a path, the
  file a glob matched) and record it in DECISIONS.md and LANGUAGE.md §3.
- Returning per-file glob names affects `Scan`/lowering in
  `crates/datascript-datafusion/src/lower.rs` (which merges uniform-schema globs into one
  multi-path `ListingTable`), not just `Union`.
- A `withsource` column name that collides with an input column is an error from this task's
  block (check what KQL does first).

## Acceptance criteria
- [ ] Golden `run` cases: two files, a `let`, a parenthesized pipeline, and a glob (one value per
      matched file, if that is the decision).
- [ ] Golden `check` cases for each new error.
- [ ] Completion offers `withsource` after `| union`, and the TextMate grammar highlights it (see
      "Carried over").
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from KQL review, 2026-11, via M2-01) Add `union withsource = <col>`: a column naming which input each row
      came from. For file sources, decide whether it holds the table name, the path, or the file a
      glob matched (useful for `from 'logs/*.parquet' | union …`), and record that in DECISIONS.md.
      Note that returning per-file glob names affects `Scan`/lowering in
      `crates/datascript-datafusion/src/lower.rs` (which merges uniform-schema globs into one
      multi-path `ListingTable`), not just `Union`. Also cover `withsource` in completion
      (`ide/complete.rs`) and the TextMate grammar (`datascript.tmLanguage.json`, alongside
      `kind(?=\s*=)`).

## Follow-ups
