# M2-59 — Native `list`, `struct` and `map` types

**Status:** todo
**Depends on:** M2-03, M2-54
**Crates:** `datascript-compiler` (types, binder, `arrow.rs`, `ide/`), `datascript-diagnostics`, `datascript-datafusion` (scan, access lowering), `datascript-engine` (result formatting, writers), `datascript-tests`, `web` (grid formatting)
**Diagnostic codes:** DS1095–DS1099 (names), DS2380–DS2389 (types) (D-018)

## Goal
Carry out [D-091](../DECISIONS.md) (2026-12-12). Parquet `Struct`, `List`/`LargeList` and `Map`
columns read as typed `struct{…}`, `list<T>` and `map<K, V>` values instead of being converted to
JSON text at the scan (D-074), so field access is typed and checked:

```ds
from 'orders.parquet'                 // items: list<struct{sku: string, qty: long, price: real}>
| extend first_sku = items[0].sku, n = items.array_length()
| where items[0].qtty > 1             // error: `items[0]` has no field `qtty`; did you mean `qty`?
```

`mv-expand` over a `list` is M2-36's, and functions that build lists are M2-35's; both wait for
this task.

## Scope
- **Spec first.** LANGUAGE.md §5 (a row per type and a subsection), §5.1 (nested Arrow types read
  natively), and §4 (field access and indexing). Record what differs from D-074 in DECISIONS.md.
- **Types.** Parameterized types in the type system and the catalog (`list<T>`, `struct{…}`,
  `map<K, V>`), how they print in `getschema`, hover and errors, and how they map to Arrow
  (keep the file's own field order, names and nullability). Leaves follow §5.1 as today
  (integer widths may change with M2-60).
- **Access.** `s.field` on a struct (unknown field: an error with did-you-mean and the list of
  fields), `l[i]` on a list (0-based, negative from the end as for `dynamic`; out of range is
  null), `m[key]` on a map. Decide how field access and method calls (`a.f(x)`, D-077) share the
  `.`: a name followed by `(` is a call.
- **Comparisons.** Decide equality, ordering and grouping on nested types (DuckDB allows all
  three). Rejecting them as keys, as for `dynamic` (§5.2), is an acceptable first step if written
  down.
- **Conversions.** `to_dynamic()` on a nested value gives its JSON (D-074's leaf rules), so code
  that wants `dynamic` can still have it, and `to_string()` prints the same JSON.
- **Output.** CLI tables, JSON output, the WASM API and the web grid show nested values (as JSON
  text is fine). If `output` (M2-25) has landed, Parquet writes the nested types back unchanged;
  otherwise add the round trip to M2-27's "Carried over".
- **JSON reader.** Decide whether D-061's inference produces a `struct` when every sampled record
  agrees, and `dynamic` only when they do not. If that does not fit in this session, hand it to a
  new task file with an index row.

## Acceptance criteria
- [ ] Golden cases over a Parquet fixture with a struct, a list of structs and a map column:
      `getschema`, field access, indexing, a misspelled field, a wrong-type comparison, and
      `to_dynamic()`.
- [ ] Existing golden cases that read nested Parquet as `dynamic` are re-blessed and reviewed.
- [ ] LANGUAGE.md, DIAGNOSTICS.md and DECISIONS.md are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, the wasm32 check for the core crates, and the web test suite pass.

## Carried over

## Follow-ups
