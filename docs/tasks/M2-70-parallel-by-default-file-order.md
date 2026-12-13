# M2-70 — Use every core by default and keep file order (D-094)

**Status:** todo
**Depends on:** M2-33
**Crates:** `datascript-datafusion`, `datascript-cli`, `datascript-tests`
**Diagnostic codes:** none expected (`--threads` is checked by clap)

## Goal
Run queries on every core in the native CLI, local server and LSP, while `from f | take 5` still
shows the first five rows of `f`.

Today every query runs on one core in every format. `DataFusionConfig::default()`
(`crates/datascript-datafusion/src/lib.rs:60`) sets `target_partitions: 1`, and the CLI uses that
default: the `session()` helper (`crates/datascript-cli/src/main.rs:225`), used by `ds run`,
`ds check`, `ds explain`, `ds ui` and the REPL, and `ds lsp` (`main.rs:116`). D-017 meant one
partition for golden tests only.

In the [JSON benchmark](../../spikes/json-bench/README.md), an 8-file glob dropped from 7.54s to
1.97s with 4 partitions. In the same experiment, `from 'parts/*.ndjson' | project id | take 3`
returned rows from the third file in 1 of 3 runs. D-094 decides that source order is file order,
so both changes ship together.

## Scope
- **Default partitions.** Native engines default to `std::thread::available_parallelism()`. The
  in-memory engine (`in_memory_context`, WASM) keeps 1, and golden tests keep 1 through
  `datascript-tests/src/pipeline.rs` (D-017). Decide whether the change belongs in
  `DataFusionConfig::default()` or in a separate native constructor. Tests across the workspace
  call `DataFusionEngine::default()`, so check which of them assume one partition.
- **`--threads <N>`** on every command that runs or checks queries (`run`, `check`, `explain`,
  `ui`, the REPL and `lsp`). It sets `target_partitions`. `--threads 1` gives today's behaviour.
  Document it in `--help` and the CLI reference.
- **File order.** Rows reach the operators that keep order in file order, with a glob's files in
  sorted path order, while the scan stays parallel. Those operators are `where`, `project*`,
  `extend`, `take` and `render`, plus `output`. DataFusion has no switch for this, so options to
  evaluate are:
  - each partition carries its position (file index, then byte offset), and partitions merge back
    in that order. A hidden ordering column plus a declared output ordering may let DataFusion's
    `SortPreservingMergeExec` do the merge;
  - turning off round-robin repartitioning where it would reorder rows;
  - something simpler you find.

  Measure the cost. D-094 adds no option to turn order off unless the merge costs more than about
  10%. `take` must still stop reading early.
- **Spec.** Update LANGUAGE.md §3.4: a source's rows come in file order, a glob's files in sorted
  path order. Say that this differs from KQL's `take`.
- **Every format.** Measure CSV, TSV and Parquet too, before and after, and record the numbers
  here.

## Acceptance criteria
- [ ] `ds run` uses every core by default: CPU time well above wall time on the 8-file glob from
      [spikes/json-bench](../../spikes/json-bench/README.md), and close to the 1.97s measured
      for group by. Record the numbers here.
- [ ] `--threads 1` restores single-partition execution. Covered by a CLI test.
- [ ] Tests showing that `from '<glob>' | take n` and `from <file> | where … | take n` return the
      first matching rows in file order on every run, with several partitions and with files
      large enough to fill more than one batch.
- [ ] `from <glob> | extend … | output 'x.csv'` writes rows in file order. Covered by a test.
- [ ] Golden tests unchanged; WASM engine still one partition.
- [ ] LANGUAGE.md §3.4 and the CLI reference updated.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and
      `cargo check -p datascript-syntax -p datascript-compiler --target wasm32-unknown-unknown`
      pass.

## Follow-ups
