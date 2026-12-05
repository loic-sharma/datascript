# M2-43 — snake_case operator names

**Status:** todo
**Depends on:** M2-42
**Crates:** `datascript-syntax` (lexer, parser), `datascript-compiler` (binder, IDE), `datascript-datafusion`,
`datascript-tests`, `datascript-cli`/`datascript-lsp`/`datascript-server` (tests), `editors/vscode`
(TextMate grammar and its test), `web` (editor grammar and tests)
**Diagnostic codes:** DS0300–DS0309 (D-018)

## Goal
Part 2 of 4 of [D-077](../DECISIONS.md). Operators take their snake_case names: `starts_with`,
`ends_with` (with `!` and `_cs` forms), `get_schema`, `project_away`, `project_rename`, and the
planned `project_reorder`, `make_series` and `mv_expand`. The old spellings give an error with a
machine-applicable fix. Runs after M2-42 because both rewrite the same golden files.

## Scope
- **Operators.** `OPERATORS`, `LATER_OPERATORS` and `HYPHENATED_OPERATORS` in
  `crates/datascript-syntax/src/parser/grammar.rs`; the binder's operator dispatch; IDE
  completion and hover (`ide/`, including `INFIX` in `ide/complete.rs`); `datascript-datafusion`
  where it matches operator names.
- **String operators.** The lexer's negatable names (`NEGATABLE`) and the parser accept
  `starts_with`, `ends_with`, `!starts_with`, `!ends_with` and the `_cs` forms.
- **Old names.** `| project-away` (adjacent tokens, D-026), `| getschema`, `startswith`,
  `!startswith` and the other old string-operator spellings give one new error each from this
  task's block, with a machine-applicable fix to the new name. The lexer keeps `!startswith` as a
  token only for this error (otherwise it falls into `DS0111`). The planned operators' old names
  (`make-series`, `mv-expand`, `project-reorder`) give the same old-name error naming the new
  spelling, but **no fix** while the operator is in `LATER_OPERATORS`: the fix would lead to
  "not available yet" (`DS0104`), which `verify_check_fixes` (`datascript-tests/src/pipeline.rs`)
  rejects and DIAGNOSTICS.md forbids. M2-01, M2-04 and M2-36 add the fix when each operator
  lands. Only the adjacent spelling (`project-away`) gets the old-name error. `DS0104` stays the
  general unknown-operator error and loses its `project - away` case: drop the `spaced` flag from
  `op_name` in `grammar.rs`, so `| project - away a` parses as `project` with the expression
  `-away`, like any other expression (D-077).
- **Editors.** `editors/vscode/syntaxes/datascript.tmLanguage.json` and its grammar test (checked
  against the lexer, D-053), and the web editor's grammar and tests. Hyphen joining leaves the
  grammars.
- **Help text and strings outside the migration script.** Rust help that names an operator
  (`targeted.rs`: the SQL `DROP`/`RENAME`/`LIKE` habits and `not startswith`; `binder/ops.rs`;
  `binder/join.rs`) and `IMPLICIT_KEYWORD_SPACE_RE` in `web/src/editor/cmIde.ts`, which lists
  `project-away`. The acceptance grep finds them.
- **IDE.** Remove the three-token merge for hyphenated operators in `ide/semantic_tokens.rs` and
  the `hyphenated_operator` handling in `ide/complete.rs`, with their tests.
- **Migration.** Rewrite every operator use in `tests/cases/`, `examples/`, `docs/` (not
  DECISIONS.md), Rust tests, `web/` and `editors/vscode` with a throwaway script that applies the
  new fixes (D-077). Re-bless and review the diff. About 465 uses at planning time.
- **Spec.** LANGUAGE.md: the introduction (no longer keeps KQL's operator names), §1 (negated
  operators), §1.1 (remove the hyphen-joining paragraph; say old names are recognized only for
  the error), §3.2 operator table, §4 string operators, §5.2, §8 grammar, each ≠ KQL. D-026's text
  stays as history (D-077 supersedes it). DIAGNOSTICS.md: register the new codes and reword
  `DS0104`.

## Acceptance criteria
- [ ] `git grep -nwE 'startswith(_cs)?|endswith(_cs)?|getschema' -- ':!docs/DECISIONS.md' ':!docs/tasks'` and
      `git grep -nE 'project-(away|rename|reorder)|make-series|mv-expand' -- ':!docs/DECISIONS.md' ':!docs/tasks'`
      find only the old-name handling, its tests and ≠ KQL notes.
- [ ] Each old spelling (`project-away`, `project-rename`, `getschema`, `startswith`,
      `!startswith`, `endswith_cs`, `make-series`, `mv-expand`, `project-reorder`) has a golden
      case with the new error; each has a machine-applicable fix except the three planned
      operators, which have none.
- [ ] `| project_away a`, `| get_schema`, `where s starts_with 'x'`, `where s !ends_with_cs 'x'`
      work, with golden cases.
- [ ] The VS Code and web grammars highlight the new names, and their tests pass.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass.

## Carried over

## Follow-ups
