# M2-43 — Operator names: snake_case string operators, `get-schema`

**Status:** todo
**Depends on:** M2-42
**Crates:** `datascript-syntax` (lexer, parser), `datascript-compiler` (binder, IDE), `datascript-datafusion`,
`datascript-tests`, `datascript-cli`/`datascript-lsp`/`datascript-server` (tests), `editors/vscode`
(TextMate grammar and its test), `web` (editor grammar and tests)
**Diagnostic codes:** DS0300–DS0309 (D-018)

## Goal
Part 2 of 4 of [D-077](../DECISIONS.md), as amended by [D-079](../DECISIONS.md). String operators
take their snake_case names: `starts_with` and `ends_with`, with their `!` and `_cs` forms. Pipe
operators keep hyphens between words (D-079): `getschema` becomes `get-schema`, and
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
- **Checks that read one token.** A few places look at a single `IDENT` where a hyphenated name
  may follow. Today they work for `project-away` only because `project` is itself an operator;
  `get-schema`, `make-series` and `mv-expand` fall through. Make each use `op_name`'s joined-name
  lookahead (`at_operator_on_new_line` already does, through `at_known_operator`):
  - `at_double_pipe` in `parser/grammar.rs`, so `|| get-schema` is read as a doubled pipe;
  - `from_after_pipe` in `parser/grammar.rs`, so `| from get-schema` is seen as `from` before an
    operator (`DS0152`);
  - the forgotten-pipe branch of `pipeline` in `parser/grammar.rs`, which passes
    `p.nth_text(0)` to `missing_pipe` (`parser/targeted.rs`). Pass the joined name, and make
    `missing_pipe` underline all of it, as `operator_without_source` does with `op_name_text()`.
    Today `where x > 1 project-away a` says "missing `|` before `project`".
- **Case variants.** `op_name` matches `HYPHENATED_OPERATORS` case-sensitively, so `| Get-Schema`
  and `| Project-Away` are read as `Get` and `Project`. Match it case-insensitively (keeping the
  source text as the name), so the existing wrong-case branch of `unknown_operator_diagnostic`
  gives `DS0104` "operator names are case-sensitive" with a fix to `get-schema`, underlining the
  whole joined name. `operator_inner` keeps its exact-case check against `OPERATORS`. Match the old
  and underscore spellings below case-insensitively too, so `| GetSchema`, `| GETSCHEMA`,
  `| Get_Schema` and `| Project_Away` get this task's new error with a fix to the hyphenated name
  (the wrong-case message would be misleading, since the fix also adds a hyphen).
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
  operator: `parser/targeted.rs` (`bang_prefix`'s note, the SQL `LIKE` habit, and `method_call`'s
  `DS0113` list until M2-44 retires it), `INFIX_WORDS` and `CONTINUATIONS` in
  `parser/grammar.rs`, `StringOp`'s display names in `operators.rs`, `ast.rs`,
  `datascript-datafusion`'s `lower.rs`, and `ide/mod.rs`. The acceptance grep finds them all.
- **IDE.** Semantic tokens and completion keep their hyphenated-operator handling; check that
  `get-schema` highlights and completes as one operator, with tests.
- **Migration.** Rewrite every use of `getschema` and the old string operators in `tests/cases/`,
  `examples/`, `docs/` (not DECISIONS.md), Rust tests, `web/` and `editors/vscode` with a throwaway
  script that applies the new fixes (D-077). Re-bless and review the diff. About 115 grep hits at
  planning time: about 60 are uses the script rewrites, and the rest are Rust code edited by hand
  (see the bullet above).
- **Spec.** LANGUAGE.md: the introduction (keeps KQL's operator names except where D-077 and
  D-079 say otherwise), §1 (negated operators), §1.1 (add `get-schema` to the hyphenated names;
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
      suggestion. `|| get-schema` and `|| mv-expand` are read as doubled pipes. `| from get-schema`
      gives `DS0152` as before an operator. `where x > 1 project-away a` gives `DS0102` naming and
      underlining `project-away`.
- [ ] `| Get-Schema` gives `DS0104` "operator names are case-sensitive" with a fix to
      `get-schema`. `| GetSchema` and `| Project_Away` give this task's new error with a fix to
      the hyphenated name. Each has a golden case.
- [ ] The VS Code and web grammars highlight `get-schema` and the new string-operator names, and
      their tests pass.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass.

## Carried over
- [ ] (from D-085) M2-49 later retires the `_cs` forms (string operators become case-sensitive,
      and `~` ignores case). Rename them here anyway, so every old spelling keeps one path to a
      fix, but add no tests for them beyond the rename.

## Follow-ups
