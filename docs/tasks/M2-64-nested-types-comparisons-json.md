# M2-64 — Nested types, part 3: comparisons, write-back and JSON inference

**Status:** todo
**Depends on:** M2-63
**Crates:** `datascript-compiler` (binder), `datascript-diagnostics`, `datascript-datafusion` (JSON reader, lowering), `datascript-engine` (writers), `datascript-tests`
**Diagnostic codes:** DS2387–DS2389 (types) (D-018)

## Goal
Part 3 of 3 of [D-091](../DECISIONS.md) (see [M2-59](M2-59-native-nested-types.md) for the split):
the rules M2-63 left out, each of which needs its own decision.

## Scope
- **Comparisons and keys.** Decide equality, ordering and grouping on nested types (DuckDB allows
  all three: structs compare field by field, lists element by element), and whether nested types
  may be `join`, `distinct`, `sort` and `summarize … by` keys. Write the rules in LANGUAGE.md and
  DECISIONS.md, implement them, and replace M2-63's "not yet available" errors.
  The rule may differ per type: check what Arrow and DataFusion support first (equality,
  ordering and hashing for `Struct`, `List` and `Map` columns), and keep a type restricted, or
  equality-only, where the engine lacks it (`map` is the likely case) rather than reimplement
  DuckDB's rule. Record the gaps in DECISIONS.md.
- **Write-back.** If `output` (M2-25…M2-27) has landed, Parquet writes nested types back unchanged
  (a file read and written back keeps its schema), and CSV writes them as JSON text. Otherwise
  add the round trip to M2-27's "Carried over".
- **JSON inference.** Decide whether D-061's inference produces a `struct` (or `list<T>`) when
  every sampled record agrees, and `dynamic` only when they do not. Weigh what happens when a
  later record disagrees with the sample (an error, or falling back to `dynamic`). If the answer
  is yes but it does not fit in this session, hand it to a new task file with an index row.
  Weigh it against a future move of `dynamic` to Arrow Variant (D-074): shredded Variant stores
  mostly uniform JSON as typed columns without failing when record 1,001 differs, which may make
  keeping objects and arrays `dynamic` the better answer.

## Acceptance criteria
- [ ] Golden cases for each comparison and key rule decided, and for the write-back (or its
      handoff).
- [ ] LANGUAGE.md, DIAGNOSTICS.md and DECISIONS.md are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over

## Follow-ups
