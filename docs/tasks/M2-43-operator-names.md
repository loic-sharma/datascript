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
machine-applicable fix (except the three planned operators, which get no fix). Runs after M2-42
because both rewrite the same golden files.

## Scope
- **Operators.** In `crates/datascript-syntax/src/parser/grammar.rs`, replace `getschema` with
  `get-schema` in `OPERATORS` (which already lists `project-away` and `project-rename`), add it to
  `HYPHENATED_OPERATORS`, and update the `"getschema"` arm of `operator_named`. Also the binder's
  operator dispatch; IDE completion and hover (`ide/`, including `INFIX` in `ide/complete.rs` and
  the operator hover table in `ide/mod.rs`, whose `describe` entry names `getschema`);
  `datascript-datafusion` where it matches operator names. D-026's joining stays as it is,
  including the `spaced` flag and `DS0104`'s `project - away` suggestion.
- **Lookahead that reads one token.** `at_double_pipe` checks a single `IDENT` against
  `OPERATORS`, so `|| get-schema` would stop being read as a doubled pipe (`|| project-away`
  already has this gap). Make it, and any other single-token operator check such as the
  forgotten-pipe recovery (`at_operator_on_new_line`), use the same joined-name lookahead as
  `op_name`.
- **String operators.** The lexer's negatable names (`NEGATABLE`) and the parser accept
  `starts_with`, `ends_with`, `!starts_with`, `!ends_with` and the `_cs` forms.
- **Old names.** `| getschema`, `startswith`, `!startswith` and the other old string-operator
  spellings give an error from this task's block, with a machine-applicable fix to the new name.
  The lexer keeps `!startswith` as a token only for this error (otherwise it falls into `DS0111`).
- **Underscore spellings of pipe operators.** `| project_away`, `| project_rename`,
  `| get_schema`, `| project_reorder`, `| make_series` and `| mv_expand` give an error from this
  task's block naming the hyphenated spelling, with a machine-applicable fix. `| getschema` and
  `| get_schema` share this one code; the old string-operator spellings get a second code. Today
  `unknown_operator_diagnostic` (`targeted.rs`) already reaches `project-away` through
  `did_you_mean` as `DS0104` with a fix; check for the new error before `did_you_mean`, so each
  spelling gets one diagnostic, and re-bless the `DS0104` goldens that change. An operator still
  in `LATER_OPERATORS` (today `project-reorder`, `make-series`, `mv-expand`) gets the error with
  **no fix**: the fix would lead to "not available yet" (`DS0104`), which `verify_check_fixes`
  (`datascript-tests/src/pipeline.rs`) rejects and DIAGNOSTICS.md forbids. Decide fix or no fix
  by looking the hyphenated name up in `LATER_OPERATORS`, never by naming the three operators, so
  the fix appears on its own when M2-01, M2-04 or M2-36 removes an operator from that list.
- **Editors.** `editors/vscode/syntaxes/datascript.tmLanguage.json` and its grammar test (checked
  against the lexer, D-053), and the web editor's grammar and tests: add `get-schema` to the
  joined names and the new string-operator names. Hyphen joining stays.
- **Names in Rust code.** Help text and display names that spell `getschema` or an old string
  operator: `parser/targeted.rs` (the SQL `LIKE` habit, `not startswith`, and others),
  `INFIX_WORDS` in `parser/grammar.rs`, `StringOp`'s display names in `operators.rs`, `ast.rs`,
  `datascript-datafusion`'s `lower.rs`, and `ide/mod.rs`. The acceptance grep finds them all.
- **IDE.** Semantic tokens and completion keep their hyphenated-operator handling; check that
  `get-schema` highlights and completes as one operator, with tests.
- **Migration.** Rewrite every use of `getschema` and the old string operators in `tests/cases/`,
  `examples/`, `docs/` (not DECISIONS.md), Rust tests, `web/` and `editors/vscode` with a throwaway
  script that applies the new fixes (D-077). Re-bless and review the diff. About 115 grep hits at
  planning time: about 60 are uses the script rewrites, and the rest are Rust code edited by hand
  (see the bullet above).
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
      work, with golden cases. `| project - away a` and `| get - schema` give `DS0104` with its
      suggestion. `|| get-schema` is read as a doubled pipe. Case variants (`| GetSchema`,
      `| Get-Schema`) get the same help as other wrongly cased operators.
- [ ] The VS Code and web grammars highlight `get-schema` and the new string-operator names, and
      their tests pass.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass.

## Carried over

## Follow-ups
