# M2-52 — Row generators: `range`, `datatable`, `print`

**Status:** todo
**Depends on:** M1-13, M2-09, M2-13, M2-54
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-diagnostics`, `datascript-datafusion`, `editors/vscode` (TextMate grammar)
**Diagnostic codes:** DS0210–DS0219 (syntax), DS2210–DS2219 (types) (D-018)

## Goal
Split from [M2-01](M2-01-tabular-operators.md) (2026-12-11). The row generators of LANGUAGE.md,
which start a query without `from` (D-036):

```ds
range x from 1 to 10 step 1 | extend y = x * x;
datatable(name: string, amount: long) ['a', 1, 'b', 2,] | summarize sum(amount);
print greeting = 'hello', answer = 42
```

They share the parser's generator-at-head path (`grammar::generator`, `Parser::at_generator`), so
they are one task.

`datatable` needs a `name: type` list; reuse the one M2-09 (`schema = (price: real)`) builds.

## Acceptance criteria
- [ ] Parser, binder, IR (extend the IR only if desugaring isn't possible), and lowering for each
      generator.
- [ ] Golden happy-path and error cases per generator, including a `datatable` value of the wrong
      type, a row with the wrong number of values, and `range` with a zero or wrong-signed step.
      Either require constant bounds and step (check-time errors from this task's block) or, if
      computed values are allowed, stop and ask for a runtime block (D-018); record the choice in
      LANGUAGE.md.
- [ ] LANGUAGE.md marks them ●, and DS0104's "row generator … before M2-52" wording is removed
      from DIAGNOSTICS.md and `codes.rs`.
- [ ] Completion and hover know the generators (`ide/complete.rs`, `operator_doc` in `ide/mod.rs`),
      with a case each in `ide/tests.rs`.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from M1-24) Generators start a query without `from` (D-036). The parser already sends `range`, `datatable` and `print` at a pipeline head to `grammar::generator` (via `Parser::at_generator`), which reports DS0104 "not available yet" and skips them; replace that with their grammar, so a generator is a `PIPELINE` whose first child is the generator node. Update `tests/cases/syntax/generator_at_head.dstest`. `range(1, 5)` with no space must stay a call.
- [ ] (from M1-25) `range x⏎from 1 to 10` must stay one statement (D-037): after `range x` the generator is not complete, so `from` there is not a statement start. Today `grammar::generator` recovers with `Parser::at_new_statement`, which stops at a `from` first on its line; the real grammar must not. Add a golden case once `range` parses.
- [ ] (from M2-13, via M2-01) Add the generators (`datatable`, `range`, `print`) to the TextMate
      grammar in `editors/vscode/syntaxes/datascript.tmLanguage.json`; the Rust test that checks
      the grammar against the lexer (D-053) should cover them.
- [ ] (from M2-19, via M2-01) Accept optional trailing commas in every new comma-separated list
      (`datatable(...) [...]` schema and value lists, `print` items) by parsing them with `list()`
      (or matching terminator logic).
- [ ] (from Q-011) `range` is one of the triggers for deciding gap filling. When this lands,
      add a note under Q-011 in DECISIONS.md on what it makes easy (generating every bucket and
      joining the data onto it) so the maintainer can revisit it.

## Follow-ups
