# M2-26 — `output`: writer functions, options and compression

**Status:** todo
**Depends on:** M2-25, M2-27 (`write_parquet` needs its Parquet writer)
**Crates:** `datascript-compiler`, `datascript-diagnostics`, `datascript-engine`, `datascript-datafusion`, `datascript-lsp`
**Diagnostic codes:** DS2330–DS2334 (types) (D-018; DS2335–DS2339 went to M2-47 in the 2026-12-11 split). Most errors reuse existing codes (below).
The new ones are for problems no existing code describes, such as options that conflict
(`compression_level` with a codec that has no levels).

## Goal
Writer functions as `output` targets, mirroring the reader functions, with the same option names
so a file written with some options reads back with the same options, plus compressed output:

```ds
from 'orders.csv' | output write_csv('out/orders.csv', delimiter = ';');
from 'orders.csv' | output write_csv('out/orders.csv', header = false);
from 'orders.csv' | output 'out/orders.csv.gz';     // compression from the second suffix
from 'logs/*.json' | output write_parquet('out/errors.parquet', compression = "zstd", row_group_size = 100000);
```

Split 2026-12-11: `force_quote`, `timestamp_format` and `write_json(…, format = "array")` are
[M2-47](M2-47-writer-columns-timestamps-json-array.md)'s, because each needs work beyond the
catalog (new option syntax, a projection in lowering, a streaming JSON array writer). Until M2-47
lands, those options are DS3003 with help saying they are planned (M2-47 removes that help) when
their value parses: `force_quote = a`, `timestamp_format = "…"`, `format = "array"`. A column
list `force_quote = (a, b)` is not an expression, so it is DS0101 until M2-47 adds its syntax;
the golden case uses `timestamp_format`.

## Scope

### Binding
- `output write_csv(…)`, `write_parquet(…)`, `write_json(…)`. Writer options live in a writer
  catalog next to `source::READERS` (D-041), checked by the binder with the same codes as reader
  options (DS3003 unknown option with did-you-mean, DS2041 wrong value, DS2043 given twice, DS2042
  not exactly one path). Reword those codes' summaries in the DIAGNOSTICS.md registry and
  `codes.rs` (`datascript-diagnostics`) from "reader option" to "reader or writer option".
- No writer list is needed in `datascript-syntax`: its `READERS` exists only so the parser can
  report DS0150 for a pipeline that starts with a reader call
  (`crates/datascript-syntax/src/parser/grammar.rs`), and a writer never starts a pipeline.
- No syntax change: the parser already accepts any expression after `output` (D-029) and named
  arguments in calls. (`force_quote`'s column lists are M2-47's.)
- LSP completion, hover and signature help cover the writer functions and their options, building
  on M2-25's completion context for the `output` target. If M2-07
  (formatter) is done, format writer calls there too; otherwise M2-07's "Carried over" item covers
  it.

### Options
Reader names win over DuckDB's where a reader option exists.

| Writer | Options |
|---|---|
| `write_csv` | `delimiter`, `header` (default true), `quote`, `escape`, `null_value` (default empty), `compression` (M2-47 adds `force_quote` and `timestamp_format`) |
| `write_parquet` | `compression`, `compression_level`, `row_group_size` |
| `write_json` | `compression` (M2-47 adds `format = "ndjson" \| "array"` and `timestamp_format`) |
| all | `overwrite` (bool, default true): false refuses to replace an existing file, with an error naming it |

- **No `append`.** DuckDB's `APPEND` is for partitioned output, which is not planned (it returns
  with Hive-partitioned directories, Q-006). Appending to a single file would also defeat
  M2-25's temp-file-and-rename and clash with CSV header rows.
- **Compression.** Text writers take `compression` (`"gzip"`, `"bzip2"`, `"xz"`, `"zstd"`, the
  reader values in `source::COMPRESSIONS`) or the second suffix of the path (`.csv.gz`), as
  readers do; remove M2-25's "planned" help for compression suffixes. Parquet has its own codec
  list: `"uncompressed"`, `"snappy"` (the default, M2-27), `"gzip"`, `"zstd"`, `"lz4"`,
  `"brotli"`. `compression_level` applies only to codecs that have levels.
- **Builds.** Compression crates in `datascript-engine` go behind a cargo feature, as reading is
  gated in `datascript-datafusion` (`compression` feature, native only), so the wasm32 build of
  the engine stays free of C code. Where a codec is not built in, writing with it is an error that
  says so, as reading already is.

Excel output (`write_xlsx`) is M2-28's. Partitioned output (`partition_by`) is not planned yet;
it comes back together with reading Hive-partitioned directories (Q-006, ROADMAP.md).

**DuckDB option table.** Add a table to LANGUAGE.md's sink section listing every DuckDB
`COPY … TO` option (check DuckDB's current documentation) with its DataScript name, or "not
supported" and why (for example `append`, `partition_by`, `per_thread_output`, `file_size_bytes`,
`filename_pattern`, and Parquet's `row_group_size_bytes`, `field_ids` and `kv_metadata`). Options
not supported are added only when someone asks. List `force_quote`, `timestamp_format`/`dateformat`
and JSON `ARRAY` as planned in M2-47; M2-47 updates their rows.

## Acceptance criteria
- [ ] Golden `run` cases for every example in the Goal and every option, each reading the file
      back with the M2-25 harness directive (with the matching reader options where they exist).
- [ ] Golden `check` cases: unknown option with did-you-mean, repeated option, wrong value type,
      a Parquet codec given to `write_csv`, `compression_level` with a codec that has no levels,
      and a writer call with no path.
- [ ] A golden `run` case for `overwrite = false` on an existing file.
- [ ] `datascript-engine` still builds for wasm32 without the compression feature.
- [ ] The DuckDB option table in LANGUAGE.md.

## Carried over
- [ ] (from M2-70) Map `write_parquet`'s `compression`, `compression_level` and `row_group_size`
      onto DataFusion's `TableParquetOptions` (M2-27 writes Parquet through DataFusion's sink,
      D-094).

## Follow-ups
