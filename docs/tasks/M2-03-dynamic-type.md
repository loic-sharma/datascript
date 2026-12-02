# M2-03 — `dynamic` type: representation, literals, access and sources

**Status:** done — `dynamic` (`Utf8` + `arrow.json` behind `datascript-datafusion::dynamic`), `dynamic(...)` literals, member/index access, canonical equality/`in`, conversions, Parquet nested/glob `arrow.json` sources, IDE hover/tokens, and CLI/JSON/NDJSON/web output landed (D-074, D-075).
**Depends on:** M1-13, M2-13
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-datafusion`, `datascript-engine` (table and JSON output), `datascript-tests`
**Diagnostic codes:** DS0230–DS0236 (syntax), DS2230–DS2239 (types); also rewords the registered DS2012 (D-018)

## Goal
The `dynamic` type itself: its storage, `dynamic(...)` literals, member and index access
(`d.a.b`, `d[0]`, `d['key']`), equality, conversions to and from scalar types, and reading nested
columns from JSON and Parquet as `dynamic`.

Split from the original M2-03 (2026-11-28). Not this task's: the functions `parse_json`,
`todynamic`, `bag_keys`, `array_length`, `split`, `make_list` and `make_set` belong to
[M2-35](M2-35-dynamic-functions.md); the `mv-expand` operator belongs to
[M2-36](M2-36-mv-expand.md). Both depend on this task.

## Scope

### 1. Decide Q-003 first *(settled — D-074)*
Closed in [DECISIONS.md](../DECISIONS.md#d-074--dynamic-representation-utf8--arrowjson-behind-an-isolated-module-m2-03)
(D-074) and [LANGUAGE.md §5](../LANGUAGE.md#5-types): `dynamic` uses `Utf8` + `arrow.json`
behind one internal module in `datascript-datafusion`, top-level JSON `null` normalizes to
Arrow/DataScript `null`, and Parquet nested columns convert to `arrow.json` per §5.1.

### 2. Settle the semantics in LANGUAGE.md *(settled — D-075)*
All six areas are settled in
[DECISIONS.md](../DECISIONS.md#d-075--dynamic-semantics-access-comparisons-equality-operators-conversions-and-literals-m2-03)
(D-075) and specified in [LANGUAGE.md §5.2](../LANGUAGE.md#52-the-dynamic-type):
- **Member and index access:** result type `dynamic`; missing key, out-of-range, non-object/non-array,
  null base/index, and accessed JSON `null` return `null`; negative array indexes count from the
  end; index must be integer (`int`/`long`) or `string` (`DS223x` otherwise; `DS2009` for `d[null]`).
- **Comparing `dynamic` with scalars:** `==`, `!=`, `in`, and `!in` accept `dynamic` with JSON-native
  scalars (`bool`, `int`/`long`, `real`, `string`) without cross-kind coercion (non-finite reals
  never equal any JSON value); `datetime`/`timespan`, ordering (`<`, `<=`, `>`, `>=`, `between`,
  `!between`), and string operators (≠ KQL) stay `DS2003` with conversion help.
- **Canonical equality (≠ KQL):** decoded UTF-8 strings, unordered object keys, last-wins nested
  duplicate keys, ordered arrays, and exact canonical decimal numeric equality (`1 == 1.0`,
  `100 == 1e2`, `-0.0 == 0`, preserving D-061's distinct 64-bit/big integers and `1e400`).
- **Where `dynamic` is allowed:** follows KQL by rejecting `dynamic` in `sort by`, `top`,
  `summarize by`, `distinct` (including `distinct *`), `join on` (all `DS223x`), `min`, `max`,
  `dcount` (`DS2006`), and `render` chart axes/series (`DS5002`) with conversion help;
  `Type::common(dynamic, scalar) = None` (no implicit widening in `union` `DS2003`, `iff`/`case`/
  `coalesce` `DS2006`); allowed in `project`, `extend`, `project-away`, `project-rename`, `where`,
  `take`, `count`, `take_any`, `getschema` (`"dynamic"`), `describe` (`count`/`null_percentage`
  only), `render table`, and `render card`.
- **Conversions and `isempty`:** unwrap JSON scalars and apply §7 scalar conversion rules; `tostring`
  unquotes strings and formats arrays/objects as stored compact JSON (`strcat` matches); `isempty`/
  `isnotempty` follow KQL (`true` for `null` and JSON `""`, `false` for `[]` and `{}`).
- **Literals:** strictly literals only (unary `-` on numbers allowed, DataScript numeric bounds),
  JSON-native scalars only (`datetime(...)`/`timespan(...)` rejected with help, ≠ KQL), quoted
  object keys only, `["a"]` and `[""]` as 1-element arrays (D-028, D-075), optional trailing commas
  (D-059, ≠ KQL), and last-wins duplicate keys with no diagnostic.

### 3. Implement
- Lexer & parser: `dynamic(...)` bodies (with 256-level nesting limit `DS0100`), member access,
  index access, `a['key']`, and moving `DS0007` on `['']`/`[""]` from the lexer to identifier/name
  positions so `d[""]`, `d['']`, and `dynamic([""])` work (D-075).
- Binder: `Type::Dynamic` in expressions, the access/comparison/operator rules above (`DS223x` for
  bad index types and `sort`/`top`/`summarize by`/`distinct`/`join on`), `DS2012` rewording, and
  `render` rejecting `dynamic` on categorical chart axes (`barchart`/`columnchart`/`piechart`).
- Arrow mapping: `from_arrow_source` maps `arrow.json` and Parquet Struct/List/LargeList/Map to
  `dynamic` (keeping `FixedSizeList`/`ListView`/`LargeListView` and nested columns containing
  `Binary`/unmappable Arrow types or non-primitive `Map` keys as `DS2008` unsupported, per D-074 /
  §5.1). Parquet nested columns need a runtime conversion to `arrow.json` JSON text.
- Runtime: access, equality, `in`/`!in`, `isempty`/`isnotempty`, `describe` (`count`/
  `null_percentage` only), and conversions in `datascript-datafusion`. JSON parsing must not add a
  filesystem or tokio dependency to `datascript-compiler` (ARCHITECTURE.md layering).
- Output: CLI table output shows `dynamic` values as stored compact JSON; JSON/NDJSON writers emit
  raw JSON values directly (preserving exact numbers like `1e400` and key order instead of falling
  back to quoted strings). Result fields carry the canonical extension type (D-024).

## Test data
`tests/data/events/*.ndjson` has only a flat `props` object (`page`, `ref`), with no arrays and
no nesting. Either add nested and array fields to it (and re-bless every golden case whose output
changes, such as `getschema` and `take` over events), or add a new fixture under
`tests/data/json/` and document it in `tests/data/README.md`. No Parquet fixture has nested
columns (`types.parquet` has none), so add one with Struct, List and Map columns, including nulls
and an empty list, built the same reproducible way as the existing fixtures. Add a
second file with the same nested schema, so the glob (`Merged`) path can be tested too.

## Acceptance criteria
- [x] Q-003 is closed in DECISIONS.md and every rule in "Settle the semantics" is in LANGUAGE.md.
- [x] The `dynamic` representation lives behind one internal module in `datascript-datafusion`
      (parse, path access, canonical compare, conversion to and from Arrow, display as JSON text).
      Functions, operators (M2-35, M2-36) and source conversion go through it and never touch the
      storage format directly, so a later switch (e.g. JSON text to Variant) changes that module
      and the readers only. The decision record for Q-003 says so.
- [x] Golden cases over JSON data: member access, nested paths, indexing (including missing key,
      out-of-range and negative index), `dynamic(...)` literals, equality between two `dynamic`
      values that differ only in escapes or key order, and `getschema` showing `dynamic`.
- [x] Golden cases over Parquet Struct, List and Map columns, and over a Parquet glob whose
      `arrow.json` column stays `dynamic` (not `string`).
- [x] Type errors when using `dynamic` values in typed contexts suggest the right conversion.
- [x] Syntax errors for malformed `dynamic(...)` bodies (unclosed, non-literal element, bad key)
      and type errors for indexing with the wrong type, each with a golden case.
- [x] CLI table and JSON output for `dynamic` columns are covered by tests.

## Carried over
- [x] (from planning, 2026-11-22) If M3-02 or M4-09 is done, show `dynamic` values in hover and in the web results grid (as JSON text, collapsed when long), with tests. (M3-02 is done, so hover is in scope. M4-09 owns the grid; its "Carried over" item covers it if M4-09 lands after this task.)
- [x] (from M1-01) Inside `dynamic(...)`, read a `QUOTED_IDENT` token such as `["a"]` as a one-element array (D-028).
- [x] (from M1-02) `a['key']` lexes the index as a `QUOTED_IDENT`, so it does not parse as indexing yet; `dynamic([...])` bodies are not parsed. (The `mv-expand` part of this item moved to M2-36.)
- [x] (from M1-23) `arrow::from_arrow_source` returns `UnsupportedArrowType` (DS2008) for Struct, List, LargeList, Map and Utf8 with `arrow.json` in M1 (D-039). Map them to `dynamic` again, update LANGUAGE.md §5.1, and flip the `nested_is_unsupported_until_m2`, `json_text_is_unsupported_until_m2` and `canonical_round_trip` tests in `arrow.rs`.
- [x] (from M2-13) Reword `DS2012` (`needs_dynamic` in `crates/datascript-compiler/src/binder.rs`): remove its note saying "`dynamic` values are not available yet; they are planned for M2", and update the registry line in DIAGNOSTICS.md. Do not suggest `todynamic(x)` / `parse_json(x)` yet (DIAGNOSTICS.md style rules: never suggest syntax that does not exist yet); M2-35 owns adding them to `DS2012` help when those functions land.
- [x] (from M2-19) Accept optional trailing commas in `dynamic([...])` arrays and `dynamic({...})` objects (including `}` as a list terminator) by parsing them with `list()` (or matching terminator logic). (The `mv-expand` part of this item moved to M2-36.)
- [x] (from M2-33) The JSON reader now produces `Utf8` + `arrow.json` for nested and mixed columns, never `Struct`/`List` (Parquet still produces `Struct`/`List`, so mapping those stays in scope); remove the `Type::Dynamic` guard in `crates/datascript-compiler/src/binder/sources.rs`, `crates/datascript-compiler/src/ide/mod.rs`, and `crates/datascript-datafusion/src/lower.rs` (line 303, used by `describe`) when `from_arrow_source` maps `arrow.json`; nested values are stored as written minus whitespace, so `dynamic` equality (`==`/`!=`/`in`) and duplicate-key handling must work on parsed values (see D-061, D-075); JSON sources skip the glob merge, but Parquet columns carrying `arrow.json` still go through `Merged`, whose `Merged::Arrow` drops field metadata so they read as `string`: make `Merged` keep `arrow.json` (`dynamic`) when `from_arrow_source` maps it.
- [x] (from M2-40, amended by D-075) Because D-075 rejects `dynamic` on chart axes (`xcolumn`/`ycolumns`) and `series` (amending D-073), keep `"dynamic"` **out** of `TYPED_COLUMN_TYPES` in `web/src/components/results/visualizeQuery.ts` (update its comment/tests in `visualizeQuery.test.ts` to cite D-075, and update `tests/cases/render/ds5002_categorical_arrow_only.dstest` once `arrow.json` columns are typed as `dynamic` instead of arrow-only).

## Follow-ups
- Generated names for unnamed `dynamic` member/index access (`d.a.b` → `d_a_b` vs. `column_1`) → [M2-41](M2-41-dynamic-generated-names.md).
- Deduplicating the RFC 8259 JSON validator/compactor between `datascript-engine::writers` and `datascript-datafusion::dynamic` → carried over to [M2-35](M2-35-dynamic-functions.md).
- All `dynamic` functions and `DS2012` `todynamic`/`parse_json` help → [M2-35](M2-35-dynamic-functions.md); `mv-expand` → [M2-36](M2-36-mv-expand.md).
