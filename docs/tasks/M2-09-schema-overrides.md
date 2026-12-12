# M2-09 — Reader schema overrides

**Status:** todo
**Depends on:** M1-13, M2-13
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-datafusion`
**Diagnostic codes:** DS0280–DS0289 (syntax), DS1080–DS1084 (names), DS2300–DS2309 (types), DS3050–DS3059 (sources) (D-018)

## Goal
`read_csv('x.csv', schema = (price: real, ts: datetime))` for partial or full schema
declaration, overriding inference. The parser needs `name: type` lists inside a call
argument. This task owns that `name: type` list: build it so M2-52's `datatable` and M2-05's
tabular parameter schemas can reuse it (both wait for this task).

## Acceptance criteria
- [ ] Partial schemas merge with inferred columns. Unknown column names in the schema give did-you-mean.
- [ ] Parse failures at runtime point at the schema entry.

## Carried over
- [ ] (from M2-13) DIAGNOSTICS.md deferred a second `DS2003` help to this task: when a column read from a file has the wrong type, also suggest declaring it, e.g. `read_csv('products.csv', schema = (price: real))`. Add it, with a golden case, and remove the "From M2-09 on" note in DIAGNOSTICS.md.
- [ ] (from M2-33) The JSON reader decodes into any target schema by key name; pass the declared schema to it for `read_json` rather than casting after the read, and use the M2-33 type-check table for values that do not match a declared type.
- [ ] (from D-089) A value that does not convert to its declared type is a runtime error, as for
      `to_real()` and the other conversions (M2-57): name the value, the column and the file. Add a
      reader option that turns such values into null instead, and decide its name and default
      (error). Golden cases for both.
- [ ] (from D-091) Nested types (`list<T>`, `struct{…}`, `map<K, V>`) arrive with M2-59 and M2-63,
      which decide how a user spells them. If they have landed, accept them in
      `schema = (...)`; otherwise leave this item for M2-63 to pick up.

## Follow-ups
