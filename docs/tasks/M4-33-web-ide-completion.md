# M4-33 — Web UI & Server: IDE completion, hover & signature help

**Status:** done — added `HostTable` / `complete_with_host_tables` (and host-table hover) in `datascript-compiler`, removed the CLI REPL host-table workaround, added sandboxed `POST /api/complete`, `/api/hover`, and `/api/signature-help` endpoints with LSP parity tests in `datascript-server`, and wired M4-22-styled CodeMirror 6 completion, hover, and signature help across `.dsnb`, `.ds`, and Scratchpad editors in `web/`.
**Depends on:** M4-32, M3-02, M2-13
**Crates:** `datascript-compiler`, `datascript-cli`, `datascript-server`, `web/`
**Diagnostic codes:** none

## Goal
Wire CodeMirror 6 completion, hover tooltips, and signature help in the web UI to
`datascript_compiler::ide` through `datascript-server`, and extend
`datascript_compiler::ide::complete` to accept host table names so `ds ui` and the CLI REPL share
one implementation. Split out of [M4-04](M4-04-web-schema-completion.md) (2026-11-30). Does not
depend on M4-04 or M4-09, so M4-04 and M4-33 can run in either order or in parallel.

## Scope
- **Host-table completion** (`datascript-compiler`, `datascript-cli`):
  - Extend `datascript_compiler::ide::complete` to accept host table names so they are offered in
    table-source positions next to tabular `let`s.
  - Update `datascript-cli` REPL to pass its `--table` names into `ide::complete` and remove its
    workaround (see Carried over from M3-07).
- **Server IDE endpoints** (`datascript-server`):
  - Add `POST /api/complete`, `POST /api/hover`, and `POST /api/signature-help` backed by
    `datascript_compiler::ide` (M3-02, D-057) over M4-08's `StitchedProgram` (every upstream `let`
    plus the whole target cell, so completion offers upstream `let`s the cell does not reference
    yet, [WEB_UI.md §3](../WEB_UI.md#upstream-let-prepending--ds1085)), listing sandboxed files for
    `Completions::files` (D-016) and passing registered `--table` host tables.
- **Editor IDE extensions** (`web/src/runtime/`, `web/src/editor/`, `web/src/workspace/`):
  - Wire CodeMirror 6 autocomplete, hover tooltips, and signature help through `Runtime` for
    `.dsnb` notebooks, `.ds` scripts, and Scratchpads.

## Acceptance criteria
- [x] Completion, hover, and signature-help results match the LSP for the same text and cursor
      (shared test vectors), plus cross-cell `let` completion tests (including an upstream `let`
      that the target cell does not reference yet being offered) and host-table completion tests.
- [x] Playwright tests driving CodeMirror completion, hover tooltips, and signature help across
      cells (`.dsnb`, `.ds`, and Scratchpad).

## Carried over
- [x] (from M3-02) `datascript_compiler::ide::complete` knows no host tables (the LSP has none). When `ds ui` gets host tables, give `complete` a way to receive their names so they are offered after `from`, next to tabular `let`s. File names come back as `Completions::files` for the server to list, as the LSP does in `crates/datascript-lsp/src/ide.rs`.
- [x] (from M3-07) Once `datascript_compiler::ide::complete` accepts host tables, pass the REPL's `--table` names to it and remove the `is_table_position` / `add_host_tables` workaround in `crates/datascript-cli/src/repl/editor.rs` (and `CompletionContext::let_names_before` in `crates/datascript-cli/src/repl/session.rs`).
- [x] (from M4-22) Style CodeMirror completion, hover, and signature-help popups strictly from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots in both dark and light themes to the PR.

## Follow-ups
- (verified) Independent review subagent checked Rust sandboxing/LSP parity, web IDE lifecycle/races, and dark/light screenshots against M4-22's design checklist; all findings (hover row WCAG AA contrast, `.cm-completionInfo` `white-space: normal` + full signature header, signature-help `Escape`/destroy races, `stateCache` popup cleanup, `/api/hover` `AbortController`, `.cm-snippetField` dark-theme token, and 24px click-accessible pager buttons) were fixed and re-verified.
