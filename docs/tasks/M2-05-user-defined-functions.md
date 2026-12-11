# M2-05 — User-defined functions

**Status:** todo
**Depends on:** M1-13, M2-09, M2-13, M2-54
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-lsp` (tests)
**Diagnostic codes:** DS0250–DS0269 (syntax), DS1060–DS1079 (names), DS2260–DS2279 (types) (D-018)

## Goal
`let f = (x: long, y: real = 1.0) { x * y };` for scalar functions, and tabular functions
`let recent = (T: (timestamp: datetime)) { from T | where timestamp > ago(1d) };` (a pipeline
starts with `from`, D-036, including one over a tabular parameter).

Split 2026-12-11: language-server and editor support for UDFs (completion, hover, signature help,
go to definition, find references, rename) is [M2-56](M2-56-udf-ide.md)'s. Tabular parameter
schemas use the `name: type` list that M2-09 (`schema = (…)`) builds; reuse it.

This task must still leave rename and find references **correct**, because a UDF is a `let`:
`classify_let_ref` in `crates/datascript-compiler/src/ide/lets.rs` treats a call's callee as never
a `let`, so renaming `f` would change the definition but not the `f(...)` calls. Make a callee that
names a UDF resolve to its `let`, so rename and references include the calls. `lets.rs` keeps one
table of `let` names for the whole document with no scopes, so a name in a UDF body that a
parameter binds (`let x = 1; let f = (x: long) { x * 2 };`, or a tabular parameter used as
`from T`) must never count as a reference to an outer `let`. Until M2-56 scopes parameters to the
body, `prepare_rename` refuses a UDF parameter, and refuses an outer `let` whose name a parameter
shadows: add a `RenameError` variant whose message says renaming a function parameter (or a `let`
that a parameter shadows) is not supported yet. M2-56 removes the variant.

## Acceptance criteria
- [ ] Inlined during planning (no engine support needed).
- [ ] Errors point both at the call site and at the definition (secondary label).
- [ ] Recursion is rejected with a clear message.
- [ ] Rename on a UDF name changes the definition and every call; find references on it lists the
      calls; rename on a parameter, and on an outer `let` a parameter shadows, is refused; find
      references on an outer `x` does not list a shadowing parameter's uses. Each has an LSP test
      (`crates/datascript-lsp/tests/lsp.rs`).
- [ ] Sources inside function bodies follow the same constant rule as elsewhere (D-020, D-022): a
      path built from a parameter is DS3006 unless the argument is constant at every call site
      after inlining. Source resolution stays in the binder; no pre-pass.

## Carried over
- [ ] (from M2-19) Accept optional trailing commas in UDF parameter lists (`(x: long, y: real = 1.0,)`) and tabular parameter schema lists (`(timestamp: datetime,)`) by parsing them with `list()` (or matching terminator logic).
- [ ] (from D-077) Old KQL names are not catalog names, so a UDF may be called `strlen`, and calls
      then reach the UDF instead of the old-name `DS1004` (M2-42); add a golden case.
- [ ] (from D-077) User-defined functions are not methods: `x.my_udf()` is an error with a fix to
      `my_udf(x)` (M2-44's wrong-form error), with a golden case.

## Follow-ups
