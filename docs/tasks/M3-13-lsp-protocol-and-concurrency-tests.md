# M3-13 — LSP Arrow runner, concurrency, and handler resilience test gaps

**Status:** done — Added Arrow runner, concurrency race, handler resilience, UTF-16, file-completion, lifecycle, and stdio Arrow parity tests across `datascript-lsp` and `datascript-cli`.
**Depends on:** M3-10
**Crates:** `datascript-lsp`, `datascript-cli` (`tests/lsp_run.rs` only)
**Diagnostic codes:** none.

## Goal
Close the LSP protocol test gaps found in the December 2026 audit: `datascript/run`
`format: "arrow"` error and metadata paths (in-process and over stdio), async edit/close races
during in-flight runs, unopened/closed URI resilience across all IDE handlers, and UTF-16 /
file-completion edge cases.

## Scope

### High-priority LSP protocol and concurrency gaps
- [x] **LSP `datascript/run` (`format: "arrow"`) error, warning, empty-program, `arrowType`, and stdio paths.**
      In `crates/datascript-lsp/tests/lsp.rs`, cover `run_arrow` (`crates/datascript-lsp/src/run.rs`)
      for:
      - query-start failure (`Engine::execute` returning `Err` -> top-level `diagnostics` + LSP
        `publishDiagnostics`),
      - multi-statement partial failure (stmt 1 succeeds, stmt 2 fails, stmt 3 skipped via
        `if stmt_failed { break; }`),
      - empty / `let`-only program (`DS0004`, `failed: false`, `"results"` omitted on the
        JSON-RPC wire via `skip_serializing_if = "Vec::is_empty"` and empty when deserialized into
        `RunResult`),
      - check warnings (e.g., `DS2103`) alongside Arrow results,
      - projection-only Arrow column metadata (non-null JSON `"arrowType"` / Rust
        `arrow_type: Some(...)` from `tests/data/types.parquet`).
      In `crates/datascript-cli/tests/lsp_run.rs`, add a `format: "arrow"` check over real stdio
      JSON-RPC verifying valid Arrow IPC payload and parity.
- [x] **Concurrency race guards for in-flight `datascript/run` and malformed JSON-RPC params.**
      Using a gated `execute` engine in `crates/datascript-lsp/tests/lsp.rs`:
      - edit (`didChange` v2) or `didClose` a document while a failing `datascript/run` is in
        flight, asserting stale runtime diagnostics (`DS4003`) are suppressed (`doc.version == version`),
      - send two overlapping `datascript/run` requests and verify clean completion,
      - send malformed `datascript/run` params (invalid `format: "xml"`, missing `textDocument`)
        and assert `-32602` (`InvalidParams`) without crashing the server.
- [x] **Unopened/closed URI resilience, `rename` `NotRenamable`, and `registerCapability` failure.**
      In `crates/datascript-lsp/tests/lsp.rs`:
      - invoke `completion`, `hover`, `signatureHelp`, `codeAction`, `definition`, `references`,
        `prepareRename`, `rename`, `documentSymbol`, and `semanticTokens/full` on an unopened/
        closed URI asserting clean `null`/empty responses, plus `didChange` and `didClose`
        notifications asserting they are ignored cleanly without crashing,
      - invoke `rename` on a non-renamable symbol (e.g., column `amount` or keyword) asserting
        `Ok(None)` (`RenameError::NotRenamable`),
      - fail `client/registerCapability` in the mock client and assert a `window/logMessage`
        warning is emitted without aborting initialization.

### Medium and low LSP gaps
- [x] **UTF-16 surrogate pairs and CRLF/CR line splitting.**
      - Add unit tests in `crates/datascript-lsp/src/document.rs` for `apply_changes` incremental
        edits across/after surrogate pairs (`😀`) and inverted `range.start > range.end`, and in
        `ide.rs` for `split_lines` on `\r\n` / lone `\r` plus `ide::semantic_tokens` on `.dsnb`
        multiline block comments.
      - Add an `lsp.rs` test exercising `.ds` `didChange`, `completion`, `codeAction`, `rename`,
        and `codeLens` on a line containing `😀`.
- [x] **File-completion details (`ide.rs::file_items`).**
      In `crates/datascript-lsp/tests/lsp.rs`, assert `textEdit.newText` quoting (`'orders.csv'`
      vs `'data/`), `CompletionItemKind::FOLDER`/`FILE`, `editor.action.triggerSuggest` command
      on directories, dotfile exclusion (`.hidden.csv`), missing directory handling, and
      `MAX_FILES` (500) truncation (505 files).
- [x] **Lifecycle fallbacks and low-priority helpers.**
      - In `lsp.rs`: `initialize` with `workspaceFolders: null` and `rootUri: Some(...)`,
        `display_name` for a file outside the workspace root, and `didChangeWatchedFiles` with a
        non-`file:` URI.
      - In `convert.rs` and `ide.rs`: empty secondary label fallback (`"related to this"`) and
        empty `suggestion.edits` skip in `ide::code_actions`.

### Out of scope
- Extracting the shared Arrow column-mapping helper across `datascript-lsp` and
  `datascript-server` ([M3-11](M3-11-shared-arrow-column-helper.md)).

## Acceptance criteria
- [x] All new tests pass under `cargo test -p datascript-lsp` and
      `cargo test -p datascript-cli --test lsp_run` on all CI platforms.
- [x] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`, and
      `cargo test --workspace` pass.

## Follow-ups
