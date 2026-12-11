# M2-47 — `output`: `force_quote`, `timestamp_format` and JSON arrays

**Status:** todo
**Depends on:** M2-26
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-diagnostics`, `datascript-engine`, `datascript-datafusion`, `datascript-lsp`, `datascript-server`
**Diagnostic codes:** DS2335–DS2339 (types) (D-018), for problems no existing code describes, such
as a column-list option naming a column the writer cannot apply it to. A malformed column list
(`force_quote = (a,, b)`) is DS0101, as a double comma is in every other list
(`tests/cases/errors/syntax/trailing_comma_double.dstest`), so no syntax block is needed.

## Goal
Split from [M2-26](M2-26-writer-functions.md) (2026-12-11). The three writer options that need
more than a catalog entry:

```ds
from 'orders.csv' | output write_csv('out/orders.csv', force_quote = (customer_id, note));
from 'orders.csv' | output write_csv('out/orders.csv', timestamp_format = "yyyy-MM-dd");
from 'orders.csv' | top 10 by amount desc | output write_json('out/top10.json', format = "array");
```

## Scope

### `force_quote` (column-list option values)
`force_quote = (a, b)` needs syntax that does not exist yet: a parenthesized list of column names
is not an expression in `datascript-syntax`, and `OptionValue`
(`crates/datascript-compiler/src/source.rs`) holds only `Bool`, `Long` and `String`. Add the
syntax for option values only, an `OptionValue` case for a column list, and check each name against
the input schema (DS1001 with did-you-mean). Specify and test:
- `force_quote = (a)` with one column, which already parses as a parenthesized expression, so
  the binder must accept that shape as a one-column list;
- trailing commas, `(a,)` and `(a, b,)`, allowed as in every other list (D-059);
- `force_quote = *` (every column) is not in this task.

This edits `datascript-syntax`; see the parallelism note in the task index.

### `timestamp_format` (`write_csv`, `write_json`)
DataScript has no `date` type (`Date32`/`Date64` widen to `datetime`, LANGUAGE.md §5.1), so there
is no `date_format`: `timestamp_format` covers every `datetime` column and uses
`format_datetime`'s specifiers (LANGUAGE.md §7), not DuckDB's `strftime` ones. Check the format
string at check time, as `format_datetime`'s own argument is checked
(`crates/datascript-compiler/src/arg_values.rs`), with the same code. **Apply it in the plan, not
in the writer:** lowering adds a projection before the sink that turns each `datetime` column into
text with the existing `format_datetime` function. The formatting code lives in
`datascript-datafusion` and the writers in `datascript-engine`, which does not depend on it, so
this needs no code moved, and the output matches `format_datetime` exactly.

### `write_json(…, format = "ndjson" | "array")`
The `read_json` option name (DuckDB's `ARRAY`). `"array"` needs a streaming JSON array writer:
`writers::write_json` still collects every row into a `Vec<Value>`. Make it stream (sharing the
code with `printer.rs`). Add `json` to M4-14's export formats (D-066) with a read-back test, and
update `crates/datascript-server/src/export.rs` and WEB_UI.md accordingly.

### Docs and IDE
- Remove M2-26's "planned" help for these three options.
- Add the three options to M2-26's option table and DuckDB option table in LANGUAGE.md.
- LSP completion, hover and signature help cover the new options. If M2-07 is done, format
  column-list option values there too.

## Acceptance criteria
- [ ] Golden `run` cases for every example in the Goal, each reading the file back with the M2-25
      harness directive (with the matching reader options where they exist).
- [ ] Golden `check` cases: unknown column in `force_quote`, a one-column and a trailing-comma
      `force_quote`, `force_quote` on `write_json`, an invalid `timestamp_format`.
- [ ] A test that a large `format = "array"` output is streamed, not collected.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over

## Follow-ups
