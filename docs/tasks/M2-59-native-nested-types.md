# M2-59 — Nested types, part 1: parameterized `Type` and Arrow mapping

**Status:** todo
**Depends on:** M2-03, M2-54
**Crates:** `datascript-compiler` (`types.rs`, catalog signatures, `arrow.rs`, every user of `Type`), `datascript-datafusion`, `datascript-engine`, `datascript-lsp`, `datascript-tests`
**Diagnostic codes:** DS2380–DS2381 (types) (D-018)

## Goal
Part 1 of 3 of [D-091](../DECISIONS.md) (native `list`, `struct` and `map` types), split on
2026-12-12 because the whole decision is more than one session:

| Task | Scope |
|---|---|
| **M2-59** (this) | `Type` becomes able to hold `list<T>`, `struct{…}` and `map<K, V>`; Arrow mapping both ways; type display; catalog signatures with type parameters. No change users can see. |
| [M2-63](M2-63-nested-types-scan-access.md) | Parquet nested columns read as native types (the scan stops converting to `arrow.json`), field access, indexing, `to_dynamic()`/`to_string()`, result formatting, re-blessed golden files |
| [M2-64](M2-64-nested-types-comparisons-json.md) | Equality, ordering and grouping on nested types, Parquet write-back, JSON inference producing `struct` |

Today `Type` (`crates/datascript-compiler/src/types.rs`) is a flat `Copy` enum used in about 1,000
places across 47 files. This task changes its shape so the next two tasks only add behaviour.

## Scope
- **Representation.** Add `List`, `Struct` and `Map` variants holding their element, field and
  key/value types. Choose how to keep `Type` cheap to pass around: `Box`/`Arc` children with
  `Type: Clone` (and fix every place that relied on `Copy`), or interned types with a small `Copy`
  id. Record the choice and why in DECISIONS.md. Keep `PartialEq`, `Hash` and the serde form
  stable for the existing variants: `ir::Program` derives `Serialize`/`Deserialize` on `Type`
  directly (`plan_tests.rs` relies on it), so an interned id would need its table serialized too.
- **Classes.** `TypeClass` and the helpers that match on `Type` (`NAMED`, widening in §4.2,
  `is_numeric`-style checks): nested types widen with nothing, and `NAMED` stays the list of types
  a user can name until M2-63 decides the spelling.
- **Display.** `list<long>`, `struct{sku: string, qty: long}`, `map<string, long>` in errors,
  hover and `getschema`'s `data_type` (D-042), with a length limit for deep or wide types.
- **Arrow mapping** (`arrow.rs`): DataScript type → Arrow type and back for nested types, keeping
  field names, order and nullability. Nullability is not part of `Type`'s equality, so two files
  whose struct columns differ only in Arrow's `nullable` flags still `union` and `iff` (decide
  whether `Type` stores it at all, or only the Arrow mapping does). Unsupported leaves (D-074's list: `Binary`, non-primitive
  map keys, `FixedSizeList`, …) still map to "no DataScript type" (`DS2008`).
  Check a field's extension type before its storage type: a future Arrow Variant column
  (`arrow.parquet.variant`) is stored as a `Struct` whose shredded `typed_value` field differs
  between files, and must not be read as a `struct` (today `from_arrow_source` would turn it into
  `dynamic` JSON of its raw storage). Do not assume `dynamic` has one fixed Arrow type (D-074).
- **Catalog signatures** with a type parameter (`list<T>` → `T`, `map<K, V>` → `V`), so M2-35's
  `array_length` and M2-63's indexing can be written once. Unit-test the matcher.
- **No behaviour change.** The scan still converts nested Parquet columns to `arrow.json` (D-074)
  until M2-63, so no golden file changes. Use the new variants only in unit tests here.

## Acceptance criteria
- [ ] Unit tests: display of each nested type, the Arrow round trip for a struct, a list of structs
      and a map, and signature matching with a type parameter.
- [ ] `DS_BLESS=1 cargo test -p datascript-tests` changes no golden file.
- [ ] DECISIONS.md records the representation choice.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from PR #115) Enable DataFusion's `nested_expressions` feature in the workspace `Cargo.toml`
      when this task first lowers to one of its functions. Measured in PR #115: it adds 1.06 MB raw /
      0.21 MB gzipped to the wasm engine (6.23 → 6.44 MB gzipped on `wasm-release` before
      `wasm-opt`, 10 MB budget). Report the measured size in the PR. If this task only adds the
      types and their Arrow mapping, leave it to M2-63.

## Follow-ups
