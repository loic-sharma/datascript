# M2-01 — Remaining tabular operators: `sample`, `project-reorder`; errors for `lookup` and `as`

**Status:** todo
**Depends on:** M1-13, M2-13, M2-54
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-datafusion`
**Diagnostic codes:** DS0200–DS0209 (syntax), DS1050–DS1054 (names), DS2200–DS2209 (types) (D-018). The rest of the original block went to the split tasks: DS0210–DS0219 and DS2210–DS2219 to M2-52, DS1055–DS1059 to M2-53.

## Goal
Add the simpler ○ operators from LANGUAGE.md: `sample` and `project-reorder`. `lookup` and `as` are
not added ([D-093](../DECISIONS.md), 2026-12-12): each gets an error that shows what DataScript
already has instead.

Split 2026-12-11: the row generators `range`, `datatable` and `print` are
[M2-52](M2-52-row-generators.md)'s, and `union withsource` is [M2-53](M2-53-union-withsource.md)'s.

## Scope
- **`sample`, `project-reorder`**: parser, binder, IR (extend the IR only if desugaring isn't
  possible), and lowering.
- **`| lookup`** (D-093): an error from this task's block with a machine-applicable fix to
  `join kind = leftouter`, keeping the right side and the `on` clause
  (`| lookup customers on customer_id` → `| join kind = leftouter customers on customer_id`). A
  `kind =` written on the `lookup` is kept: `lookup kind = inner` becomes `join kind = inner`.
  Make the fix machine-applicable only when the `kind` is valid and an `on` clause is present,
  so applying it never leaves another error. Reword `DS0122`'s summary (DIAGNOSTICS.md and
  `codes.rs`), "missing `on` in `join`/`lookup`", to name `join` only.
- **`| as name`** (D-093): an error from this task's block whose help shows the `let` form
  (`let name = <the pipeline before as>;`). Decide whether a fix is safe when `as` is the last
  operator of a statement; KQL's `as` also passes its input through, so the fix cannot always keep
  the statement's meaning.
- Remove `lookup` and `as` from `LATER_OPERATORS` so they stop saying "not available yet".

## Acceptance criteria
- [ ] Golden happy-path and error cases for `sample` and `project-reorder`.
- [ ] Golden `check` cases for `lookup` (with and without `kind =`, and with a parenthesized right
      side) and `as`, showing the error and the fix or help.
- [ ] LANGUAGE.md marks `sample` and `project-reorder` ●; `lookup` and `as` are already in §9
      (not planned), with a pointer to the error.

## Carried over
- [ ] (from M1-02) These operators currently parse as an unknown-operator error with a "planned" note; replace that with real parsing (or, for `lookup` and `as`, with the D-093 errors).
- [ ] (from M1-25; changed by D-093) `lookup from t on k`: the fix to `join` should also drop the `from`, as `join from t` gets DS0152. Parse the table after `lookup` with `grammar::right_table` so the fix sees it.
- [ ] (from M3-02) Teach completion the new operators in `datascript_compiler::ide::complete` (`classify`): each operator's clauses need their keywords and column contexts (`lookup` and `as` are not offered, D-093). Add a case per operator to `crates/datascript-compiler/src/ide/tests.rs`, and an `operator_doc` line each (`ide/mod.rs`). (M2-52 does the same for the generators.)
- [ ] (from M2-13) Add the new operators (`sample`, `project-reorder`) to the TextMate grammar in `editors/vscode/syntaxes/datascript.tmLanguage.json`; the Rust test that checks the grammar against the lexer (D-053) should cover them.
- [ ] (from M2-19) Accept optional trailing commas in every new comma-separated list (`project-reorder` columns) by parsing them with `list()` (or matching terminator logic).
- [ ] (from D-077, amended by D-079) Name new operators by D-079 (hyphens between words after
      `|`): `project-reorder`. M2-43 gives the underscore spelling `project_reorder` an error whose
      fix follows `LATER_OPERATORS`, so removing `project-reorder` from that list adds the fix on
      its own; re-bless the `project_reorder` golden case and check that it now has the fix.

## Follow-ups
