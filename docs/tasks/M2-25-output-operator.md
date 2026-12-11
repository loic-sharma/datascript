# M2-25 — `output` operator

**Status:** todo
**Depends on:** M1-13, M2-13
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-engine`, `datascript-datafusion`, `datascript-cli`, `datascript-tests`, `datascript-diagnostics`
**Diagnostic codes:** DS0295–DS0299 (syntax), DS3090–DS3092 (sources), DS4065–DS4069 (engine) (D-018)

## Goal
Write a query's result to a file from the language, inspired by DuckDB's `COPY … TO`. A sink that
mirrors sources: `from 'x.csv'` on the way in, `output 'x.csv'` on the way out, with the same path
rules and formats by extension.

```ds
from 'orders.csv'
| summarize revenue = sum(amount) by customer_id
| output 'out/revenue.csv';                          // format from the extension

from 'orders.csv' | output 'out/orders.ndjson';     // .ndjson and .jsonl: newline-delimited
from 'orders.csv' | output 'out/orders.json';       // .json: newline-delimited too, as DuckDB
```

This task writes uncompressed CSV, TSV and newline-delimited JSON with default settings, and runs
`output` from the CLI (`ds run`). Clearing schema caches after a write and the long-lived hosts
(REPL, VS Code, WASM) are M2-46's (split 2026-12-11). Parquet,
the check that a query does not overwrite its own input, and the check for reading a file back in
the same program are M2-27's. Writer functions with options
(`output write_csv('x.csv', delimiter = ';')`) and compressed output (`'x.csv.gz'`) are M2-26's.

The statement's result is a one-row summary (as DuckDB's `COPY` returns a row count), printed
like any other result:

```
path               | format  | rows
string             | string  | long
-------------------+---------+------
out/revenue.csv    | csv     |  113
```

KQL has no such operator (its `.export` is a management command, LANGUAGE.md §9), so this is
≠ KQL. Record the design in DECISIONS.md.

## Scope

### Syntax and binding
- `output <target>`, where `<target>` is a path string or a scalar `let` bound to one. The parser
  accepts any expression, as after `from` (D-029); the binder rejects the rest. A value that is not
  a string (`output 5`) reuses DS2040, and a non-constant path reuses DS3006; reword both codes'
  summaries in the DIAGNOSTICS.md registry and `codes.rs` to cover output targets. M2-26 adds
  writer calls as targets.
- `output` must be the last operator, and only in a query statement, each with an error from this
  task's syntax block. A query cannot have both `output` and `render`, and no separate error is
  needed: `… | render … | output …` is DS0120 (`render` is not last), and `… | output … | render …`
  is this task's "`output` is not last" error.
- Paths follow the source rules (LANGUAGE.md §3.1): resolved against the same base directory per
  host, constant (DS3006), format from the extension (`.csv`, `.tsv`, `.json`, `.ndjson`, `.jsonl`),
  unknown extension DS3002. Until M2-27 and M2-26 land, `.parquet` and a compression suffix
  (`.gz`, `.bz2`, `.xz`, `.zst`) are DS3002 with help saying they are planned.
- Globs in an output path are an error, and so is a URL (`output 'https://…'`, `s3://…`), which
  would otherwise be written as a local path like `./https:/…`. Writing to remote stores is not
  planned (M7-01, M7-02 read only).
- The statement's schema is the summary table above. Its column names (`path`, `format`, `rows`)
  are snake_case, like every generated column name (D-072); this is no longer an exception.
- `output` is a new operator in `datascript-syntax`, so this task edits the parser (see the
  parallelism note in the task index).
- The TextMate grammar in `editors/vscode` already highlights any identifier after `|` as an
  operator, so it needs no change. Hover covers `output` (`operator_doc` in `ide/mod.rs`), and
  completion after `| output ` offers a path or a scalar `let` (the target position), with tests
  in `ide/tests.rs`; M2-26 builds writer-call completion on that context. If M2-07 (formatter) is
  done, format `output` there too; otherwise M2-07's "Carried over" item covers it.

### Writing
- Defaults: CSV with a header row, comma-separated, empty text for null; TSV likewise with tabs;
  newline-delimited JSON.
- Values are written as the CLI's CSV and JSON writers print them today (`datascript_engine::writers`,
  D-043, streaming since D-055), so `ds run --format csv` and `output 'x.csv'` give the same bytes.
- Lower to a sink node in the IR; the DataFusion backend streams batches into the writer (D-055),
  so a large result is never buffered. `Capabilities`
  (`crates/datascript-compiler/src/capabilities.rs`) has only the readable `formats` today: add a
  field for the formats a backend can write (e.g. `write_formats: BTreeSet<SourceFormat>`).
  `Capabilities::full()` includes every writable format; `DataFusionEngine` fills it per
  `Storage` (empty for the in-memory engine until M2-46); the SQL backend (M6-03) reports none
  until it can.
- Write to a temporary file in the target directory and rename it when done (DuckDB's
  `USE_TMP_FILE`), so a failed or cancelled query never leaves a half-written file. Create missing
  parent directories (decide, and say so in LANGUAGE.md).
- Single files are overwritten, as DuckDB does, so a script can be re-run. (M2-26 adds an
  `overwrite` option to refuse instead.) Because rows go to a temporary file that replaces the target only at the end, a query
  that reads the file it writes does not corrupt it on Unix; M2-27 turns that case into a clear
  error everywhere.
- I/O failures (permission denied, disk full, a directory in the way) are runtime errors from this
  task's engine block that name the path and point at the `output` operator.
- `check` and `explain` never write; only running does. (Tests that the language server and REPL
  completion never write are M2-46's.)
- **Known gap until M2-46:** schema caches are not cleared after a write, so a long-lived session
  (REPL, `ds ui`, VS Code) can bind a later query against a file's schema from before it was
  rewritten. One-shot `ds run` is not affected. M2-46 clears the caches.

### Hosts
- CLI: write relative to the base directory. `--output` and `--format` stay for printing
  results to standard output or piping; document how they differ from `output`.
- Sandbox: every host shares the engine, so the sandbox check lands here, not in M2-46: writes go
  through D-016's sandbox (`ExecContext::sandbox`), so in `ds ui` only paths under the root are
  allowed (DS3007). See "Carried over".
- REPL, VS Code, WASM and the Python/C APIs are M2-46's. Until then:
  - native hosts write through the shared engine, like the CLI, with the cache gap above;
  - the in-memory engine (`DataFusionEngine::new_in_memory`, `Storage::InMemory`, the default on
    wasm32) reports no writable formats until M2-46 makes it write into its
    file store, so `output` there is a clear check-time error rather than a run-time I/O error:
    a code from this task's DS4065–DS4069 block, modelled on DS4001's `format_unsupported`
    (`crates/datascript-compiler/src/binder/sources.rs`), saying the engine cannot write that
    format and listing the formats it can write. The SQL backend (M6-03), which reports none, gives
    the same error.
    `Session::check` uses the engine's capabilities, so a native test through `new_in_memory`
    covers it. The browser editor's own checks (`datascript-wasm-compiler`) use
    `Capabilities::full()`, so they do not show this error; it appears when the query runs.

### Tests and docs
- Golden tests must read a written file back, which cannot happen in the same program
  (`Session::run` checks every statement before running the first; see M2-27). Add a harness
  directive that reads a written file after the run (or runs a second program in the same test),
  and document it in TESTING.md. M2-26, M2-27 and M2-28 reuse it.
- LANGUAGE.md: a new section after §3.1 for sinks, `output` in §3.2, the grammar sketch in §8.
  README: an `output` example in "Getting started".

## Acceptance criteria
- [ ] Golden `run` cases for every example in the Goal, each reading the written file back and
      comparing it with the query result.
- [ ] Golden `check` cases for every new error: `output` not last (including before `render`),
      `output` outside a query statement, unknown extension, `.parquet` before M2-27,
      non-constant path, glob path.
- [ ] A test that a cancelled or failed query leaves no file and no temporary file behind.
- [ ] A test that `check` and `explain` never create the file.
- [ ] A write outside the sandbox is DS3007, with a test.
- [ ] `output` on the in-memory engine is this task's check-time "cannot write" error, with a test
      through `DataFusionEngine::new_in_memory`.
- [ ] Hover on `output` shows its doc; completion after `| output ` offers paths and scalar `let`s.
- [ ] `ds run --format csv` and `output 'x.csv'` produce identical bytes for the fixtures.

## Carried over
- [ ] (from M4-12) Apply D-016's sandbox (`sources::check_sandbox` / `datascript_compiler::source::outside_sandbox_diagnostic`) to `output` paths so writes outside `ExecContext::sandbox` fail with `DS3007`, with a test.

## Follow-ups
