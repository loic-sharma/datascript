# M2-44 — Method calls `a.f(x)`

**Status:** todo
**Depends on:** M2-43
**Crates:** `datascript-syntax` (parser, targeted errors), `datascript-compiler` (binder, lints),
`datascript-tests`, `datascript-cli`/`datascript-lsp`/`datascript-server` (tests), `web`, `editors/vscode`
**Diagnostic codes:** DS0310–DS0319 (syntax), DS2345–DS2359 (types and the `dynamic` lint) (D-018).
Retires `DS0113`.

## Goal
Part 3 of 4 of [D-077](../DECISIONS.md). `a.f(x)` is sugar for `f(a, x)` for functions with the
method flag (set by M2-42), each function has one form, and the wrong form is an error with a
machine-applicable fix. Every call in the repo moves to its one form.

## Scope
- **Binder.** The parser already builds a nameless `CALL_EXPR` whose first child is the member
  access (D-033). The binder rewrites it to a call with the receiver as argument 0 and takes the
  existing call path. Calling a method in function form, or a non-method in method form, is an
  error with a fix (`to_lower(s)` → `s.to_lower()`, `x.sum()` → `sum(x)` with "`sum` is an
  aggregate, not a method"). The fix parenthesizes a receiver that binds more loosely than a call
  (`(a + b).to_lower()`, `(-1).to_string()`, D-035).
- **Not catalog calls.** `not(x)`, `datetime(...)`, `timespan(...)`, `dynamic(...)` and typed nulls
  never get the wrong-form fix. `x.not()` is an error with a fix to `not(x)`, given by the parser:
  `not` is reserved, so after `.` it reports `DS0126` (suggesting `x.['not']()`) today. Handle
  `.not(` in the postfix loop in `grammar.rs` before the name check.
- **Old names in one fix.** The `DS1004` fix for an old KQL name of a method writes the method form
  directly (`tolower(s)` → `s.to_lower()`), and an old name in method form of a non-method writes
  the function form (`x.dcount()` → `count_distinct(x)`), so one fix leaves no second error.
- **String operators as methods.** `s.contains('x')`, `s.starts_with('x')`, the `_cs` forms and
  the old names give a targeted error from this task's syntax block with a fix to
  `s starts_with 'x'`. Retire `DS0113`: list it with the retired codes in DIAGNOSTICS.md and
  never reuse it. (The `!` forms are single `NEGATED_OP` tokens and cannot follow `.`.)
- **Errors.** Arity errors count arguments without the receiver (`s.to_lower(1)` "takes no
  arguments, found 1"); argument type errors number arguments the same way; a type error on the
  receiver points at the receiver and calls it the value. `DS2011` (named arguments) is
  unchanged. `$left.a.to_lower()` outside a join condition keeps `DS1030`/`DS1031`.
- **`dynamic` lint.** A field access on a `dynamic` value whose name is a method name containing
  an underscore (`d.to_string`) warns and suggests `d.to_string()` or `d['to_string']`. One-word
  method names (`length`, `log`, `exp`, …) never warn (D-077). Bracket access never warns. Add it
  as a row of `lints::LINTS`; the lint pass visits scalar `let` values (M2-42 makes it). On a
  non-`dynamic` value, `DS2012` suggests adding `()` when the name is a method.
- **Help text in Rust code.** Diagnostic help and fixes that write a call (`swap_with` in
  `catalog.rs`, which formats `f(a, b)`; conversion hints in `catalog.rs`, `binder.rs` and
  `operators.rs`) use method form for methods. The migration script does not see Rust strings.
- **Precedence.** `-x.abs()` is `-(x.abs())`; `2.abs()` lexes as `2` `.` `abs`. Add golden cases.
- **Migration.** Move every call of a method to method form in `tests/cases/`, `examples/`,
  `docs/` (not DECISIONS.md), Rust tests, `web/` and `editors/vscode`, with a throwaway script
  that applies the wrong-form fixes innermost-first and repeats until none are left (D-077).
  Re-bless and review the diff.
- **Spec.** LANGUAGE.md §4 (replace "There are no methods" with the method rule and precedence),
  §5.2 (field versus call on `dynamic`, the lint), §7 (mark each method; examples in method form),
  §8 grammar; DIAGNOSTICS.md (new codes, `DS0113` retired, `DS2012` help).

## Acceptance criteria
- [ ] `s.to_lower().replace_string(' ', '_').substring(0, 10)` runs, with a golden case.
- [ ] `to_lower(s)`, `x.sum()`, `x.not()`, `s.starts_with('x')`, `(a + b)` and `-1` receivers each
      have a golden case with the error and the exact fix.
- [ ] `s.to_lower(1)` and `s.substring("a")` report argument counts and positions without the
      receiver.
- [ ] `d.to_string` on a `dynamic` warns; `d.length`, `d['to_string']` and `d.to_string()` do not.
- [ ] `tolower(s)` has one machine-applicable fix to `s.to_lower()`, and `x.not()` gives the fix to
      `not(x)`, not `DS0126`.
- [ ] No `DS0113` is produced anywhere; it is listed as retired.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass.

## Carried over
- [ ] (from D-077) If M2-05 (user-defined functions) is done, `x.my_udf()` is an error with a fix to
      `my_udf(x)`, with a golden case. If not, M2-05 does it.

## Follow-ups
