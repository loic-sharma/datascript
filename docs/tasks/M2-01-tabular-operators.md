# M2-01 — Remaining tabular operators: `lookup`, `as`, `sample`, `project-reorder`

**Status:** todo
**Depends on:** M1-13, M2-13, M2-54
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-datafusion`
**Diagnostic codes:** DS0200–DS0209 (syntax), DS1050–DS1054 (names), DS2200–DS2209 (types) (D-018). The rest of the original block went to the split tasks: DS0210–DS0219 and DS2210–DS2219 to M2-52, DS1055–DS1059 to M2-53.

## Goal
Add the simpler ○ operators from LANGUAGE.md: `lookup`, `as`, `sample`, `project-reorder`.

Split 2026-12-11: the row generators `range`, `datatable` and `print` are
[M2-52](M2-52-row-generators.md)'s, and `union withsource` is [M2-53](M2-53-union-withsource.md)'s.

## Acceptance criteria
- [ ] Parser, binder, IR (extend the IR only if desugaring isn't possible), and lowering for each.
- [ ] Golden happy-path and error cases per operator.
- [ ] LANGUAGE.md marks them ●.

## Carried over
- [ ] (from M1-02) These operators currently parse as an unknown-operator error with a "planned" note; replace that with real parsing.
- [ ] (from M1-25) `lookup from t on k` should get DS0152 with the fix removing `from`, as `join` and `union` do: call `grammar::right_table` for the table after `lookup`.
- [ ] (from M3-02) Teach completion the new operators in `datascript_compiler::ide::complete` (`classify`): the right side of `lookup` is a table position like `join`'s, and each operator's clauses need their keywords and column contexts. Add a case per operator to `crates/datascript-compiler/src/ide/tests.rs`, and an `operator_doc` line each (`ide/mod.rs`). (M2-52 does the same for the generators.)
- [ ] (from M2-13) Add the new operators (`lookup`, `as`, `sample`, `project-reorder`) to the TextMate grammar in `editors/vscode/syntaxes/datascript.tmLanguage.json`; the Rust test that checks the grammar against the lexer (D-053) should cover them.
- [ ] (from M2-19) Accept optional trailing commas in every new comma-separated list (`project-reorder` columns, `lookup ... on` keys) by parsing them with `list()` (or matching terminator logic).
- [ ] (from D-077, amended by D-079) Name new operators by D-079 (hyphens between words after
      `|`): `project-reorder`. M2-43 gives the underscore spelling `project_reorder` an error whose
      fix follows `LATER_OPERATORS`, so removing `project-reorder` from that list adds the fix on
      its own; re-bless the `project_reorder` golden case and check that it now has the fix.

## Follow-ups
