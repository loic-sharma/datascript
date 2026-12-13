# M2-69 — CLI and interactive TTY REPL test gaps

**Status:** done — Added interactive TTY REPL and TTY Arrow refusal PTY tests (`portable-pty`), pure/injectable unit tests for `editor.rs`/`session.rs`/`script.rs`/`main.rs`, and CLI integration tests for `ds ui` flags/env/bind errors/SIGINT shutdown, non-UTF-8 stdin, `ds explain` error paths, uppercase `.DSNB` flags, piped REPL `BrokenPipe`, and abrupt `ds lsp` stdin EOF.
**Depends on:** M2-31
**Crates:** `datascript-cli`
**Diagnostic codes:** none.

## Goal
Close the CLI and interactive REPL test gaps identified in the December 2026 audit: automated
coverage for the interactive TTY REPL (`editor::run`, Ctrl-C cancellation, history), the TTY
Arrow binary-corruption refusal guard, `ds ui` CLI flags/shutdown, non-UTF-8 stdin, and `ds explain`
error paths.

## Scope

### Critical TTY / interactive coverage gaps
- [x] **Interactive TTY REPL subsystem (`crates/datascript-cli/src/repl/editor.rs`).**
      - Add unit tests for `interruptible` (normal completion, cancel/abort, and `resume_unwind`
        panic propagation), `SubmitRule::validate`, `color_on`, and `history()` unwritable-dir
        warning fallback (using pure/injectable helpers since `datascript-cli` inherits
        `unsafe_code = "forbid"` under Rust 2024 and cannot call `unsafe std::env::set_var` or
        raise `SIGINT` inside the shared test process).
      - Add a `#[cfg(unix)]` PTY integration test (using a safe dev-dependency such as
        `portable-pty`) driving `ds` interactively: multiline submit, preserving saved `let`
        bindings when Ctrl-C cancels a slow query / `.schema` / `.describe`, empty vs non-empty
        prompt Ctrl-C hint (`last_buffer`), and Ctrl-D clean exit.
- [x] **CLI refusal to write binary Arrow IPC to a terminal.**
      Add a `#[cfg(unix)]` PTY test running `ds run -e "from 'orders.csv' | take 1" --format arrow`
      attached to a TTY and asserting exit code 2 + refusal message, then passing `--output <file>`
      and asserting exit code 0 (`main.rs`, `output.rs::Destination::is_terminal`).

### High-priority CLI gaps
- [x] **`ds ui` CLI flags, environment overrides, bind errors, and graceful shutdown.**
      Extend `crates/datascript-cli/tests/cli.rs` to test `--port <N>` collision (`AddrInUse` ->
      exit 2), `--table name=path` valid wiring and unknown file format (`DS3002` -> exit 2),
      `DATASCRIPT_CONFIG_DIR` / `DATASCRIPT_CACHE_DIR` forwarding, default `.` directory when
      omitted, `PermissionDenied` / nested-file parent tip in `report_ui_bind_error`, and Unix
      SIGINT graceful shutdown exiting 0.
- [x] **Non-UTF-8 stdin and `ds explain` error/usage paths.**
      - Test piping invalid UTF-8 (`&[0xff, 0xfe]`) to `ds run -`, `ds check -`, `ds explain -`,
        and piped REPL, asserting exit code 2 (`script.rs`, `repl/mod.rs`).
      - Test `ds explain` with missing file, directory, invalid `--table` (`DS3002`), and
        empty/`let`-only program.

### Medium and low CLI/REPL gaps
- [x] **REPL completion boundary cases (`repl/editor.rs::file_suggestions`, `complete_meta`).**
      Test `file_suggestions` dotfile exclusion (`.hidden.csv`), missing/unreadable directory,
      and `MAX_FILES` (500) truncation (505 files), plus `complete_meta` extra-arg handling
      (`.format csv extra`) in `crates/datascript-cli/src/repl/editor.rs`.
- [x] **Notebook CLI flags, piped `BrokenPipe`, and `ReplSession` write errors.**
      - Add a test in `crates/datascript-cli/tests/notebook.rs` with uppercase `.DSNB` extension
        and `--table` / `--max-rows`.
      - Add unit tests in `crates/datascript-cli/src/repl/session.rs` with failing `Write` and
        `BrokenPipe` writers, and a piped `BrokenPipe` test in `tests/repl.rs`.
- [x] **Abrupt stdin EOF on `ds lsp` (`crates/datascript-cli/tests/lsp_run.rs`).**
      Add a test closing `child.stdin` without sending `shutdown`/`exit`, asserting clean exit
      and empty stderr.
- [x] **Low-priority helpers.**
      Add small tests for `script::unreadable` missing-parent-dir note, `repl/editor.rs::style_of`
      token coverage, and `ds lsp --help`.

### Out of scope
- Windows console-PTY Ctrl-C testing (noted as Unix-only where PTY/SIGINT is required).

## Acceptance criteria
- [x] All new unit and integration tests pass under `cargo test -p datascript-cli` on Linux,
      macOS, and Windows (with PTY/SIGINT cases cleanly `#[cfg(unix)]`-gated).
- [x] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`, and
      `cargo test --workspace` pass.

## Follow-ups
