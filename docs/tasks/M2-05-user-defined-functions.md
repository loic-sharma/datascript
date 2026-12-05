# M2-05 — User-defined functions

**Status:** todo
**Depends on:** M1-13, M2-13, M2-42
**Crates:** `datascript-syntax`, `datascript-compiler`
**Diagnostic codes:** DS0250–DS0269 (syntax), DS1060–DS1079 (names), DS2260–DS2279 (types) (D-018)

## Goal
`let f = (x: long, y: real = 1.0) { x * y };` for scalar functions, and tabular functions
`let recent = (T: (timestamp: datetime)) { from T | where timestamp > ago(1d) };` (a pipeline
starts with `from`, D-036, including one over a tabular parameter).

## Acceptance criteria
- [ ] Inlined during planning (no engine support needed).
- [ ] Errors point both at the call site and at the definition (secondary label).
- [ ] Recursion is rejected with a clear message.
- [ ] Sources inside function bodies follow the same constant rule as elsewhere (D-020, D-022): a
      path built from a parameter is DS3006 unless the argument is constant at every call site
      after inlining. Source resolution stays in the binder; no pre-pass.

## Carried over
- [ ] (from planning, 2026-11-22) If M3-02 or M3-03 is done, extend the language server to UDFs: completion and signature help for UDF calls, and go to definition, find references and rename for UDFs and their parameters, each with an LSP test.
- [ ] (from M3-02) Offer user-defined functions in completion (expression contexts in `datascript_compiler::ide::complete`), with hover and signature help from their definitions.
- [ ] (from M2-19) Accept optional trailing commas in UDF parameter lists (`(x: long, y: real = 1.0,)`) and tabular parameter schema lists (`(timestamp: datetime,)`) by parsing them with `list()` (or matching terminator logic).
- [ ] (from D-077) Old KQL names are not catalog names, so a UDF may be called `strlen`, and calls
      then reach the UDF instead of the old-name `DS1004` (M2-42); add a golden case.
- [ ] (from D-077) If M2-44 (method calls) is done, user-defined functions are not methods:
      `x.my_udf()` is an error with a fix to `my_udf(x)`, with a golden case. If not, M2-44 does it.

## Follow-ups
