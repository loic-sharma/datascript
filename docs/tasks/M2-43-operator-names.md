# M2-43 — Operator names: snake_case string operators, `get-schema`

**Status:** todo
**Depends on:** M2-42
**Crates:** `datascript-syntax` (lexer, parser), `datascript-compiler` (binder, IDE), `datascript-datafusion`,
`datascript-tests`, `datascript-cli`/`datascript-lsp`/`datascript-server` (tests), `editors/vscode`
(TextMate grammar and its test), `web` (editor grammar and tests)
**Diagnostic codes:** DS0300–DS0309 (D-018)

## Goal
Part 2 of 4 of [D-077](../DECISIONS.md), as amended by [D-078](../DECISIONS.md). String operators
take their snake_case names: `starts_with` and `ends_with`, with their `!` and `_cs` forms. Pipe
operators keep hyphens between words (D-078): `getschema` becomes `get-schema`, and
`project-away`, `project-rename` and the planned `project-reorder`, `make-series` and `mv-expand`
keep their names. Old spellings, and underscore spellings of pipe operators, give an error with a
machine-applicable fix. Runs after M2-42 because both rewrite the same golden files.

## Scope
- **Operators.** Add `get-schema` to `HYPHENATED_OPERATORS` and remove `getschema` from
  `OPERATORS` in `crates/datascript-syntax/src/parser/grammar.rs`; the binder's operator dispatch;
  IDE completion and hover (`ide/`, including `INFIX` in `ide/complete.rs`); `datascript-datafusion`
  where it matches operator names. D-026's joining stays as it is, including the `spaced` flag and
  `DS0104`'s `project - away` suggestion.
- **String operators.** The lexer's negatable names (`NEGATABLE`) and the parser accept
  `starts_with`, `ends_with`, `!starts_with`, `!ends_with` and the `_cs` forms.
- **Old names.** `| getschema`, `startswith`, `!startswith` and the other old string-operator
  spellings give an error from this task's block, with a machine-applicable fix to the new name.
  The lexer keeps `!startswith` as a token only for this error (otherwise it falls into `DS0111`).
- **Underscore spellings of pipe operators.** `| project_away`, `| project_rename`,
  `| get_schema`, `| project_reorder`, `| make_series` and `| mv_expand` give an error from this
  task's block naming the hyphenated spelling, with a machine-applicable fix. The three planned
  operators (still in `LATER_OPERATORS`) get the error with **no fix**: the fix would lead to
  "not available yet" (`DS0104`), which `verify_check_fixes` (`datascript-tests/src/pipeline.rs`)
  rejects and DIAGNOSTICS.md forbids. M2-01, M2-04 and M2-36 add the fix when each operator lands.
- **Editors.** `editors/vscode/syntaxes/datascript.tmLanguage.json` and its grammar test (checked
  against the lexer, D-053), and the web editor's grammar and tests: add `get-schema` to the
  joined names and the new string-operator names. Hyphen joining stays.
- **Help text.** Rust help that names `getschema` or an old string operator (`targeted.rs`: the
  SQL `LIKE` habit and `not startswith`; `binder/ops.rs`; `binder/join.rs`). The acceptance grep
  finds them.
- **IDE.** Semantic tokens and completion keep their hyphenated-operator handling; check that
  `get-schema` highlights and completes as one operator, with tests.
- **Migration.** Rewrite every use of `getschema` and the old string operators in `tests/cases/`,
  `examples/`, `docs/` (not DECISIONS.md), Rust tests, `web/` and `editors/vscode` with a throwaway
  script that applies the new fixes (D-077). Re-bless and review the diff. About 115 lines at
  planning time.
- **Spec.** LANGUAGE.md: the introduction (keeps KQL's operator names except where D-077 and
  D-078 say otherwise), §1 (negated operators), §1.1 (add `get-schema` to the hyphenated names;
  underscore spellings are recognized only for the error), §3.2 operator table, §4 string
  operators, §5.2, §8 grammar, each ≠ KQL where the name changed. DIAGNOSTICS.md: register the
  new codes.

## Acceptance criteria
- [ ] `git grep -nwE 'startswith(_cs)?|endswith(_cs)?|getschema' -- ':!docs/DECISIONS.md' ':!docs/tasks'`
      finds only the old-name handling, its tests and ≠ KQL notes.
- [ ] Each old spelling (`getschema`, `startswith`, `!startswith`, `endswith_cs`) and each
      underscore spelling (`project_away`, `project_rename`, `get_schema`, `project_reorder`,
      `make_series`, `mv_expand`) has a golden case with the new error; each has a
      machine-applicable fix except the three planned operators, which have none.
- [ ] `| get-schema`, `| project-away a`, `where s starts_with 'x'` and `where s !ends_with_cs 'x'`
      work, with golden cases. `| project - away a` still gives `DS0104` with its suggestion.
- [ ] The VS Code and web grammars highlight `get-schema` and the new string-operator names, and
      their tests pass.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass.

## Carried over

## Follow-ups
