# M2-44 — Method calls `a.f(x)`

**Status:** todo
**Depends on:** M2-43
**Crates:** `datascript-syntax` (parser, targeted errors), `datascript-compiler` (binder, lints),
`datascript-tests`, `datascript-cli`/`datascript-lsp`/`datascript-server` (tests), `web`, `editors/vscode`
**Diagnostic codes:** DS0310–DS0319 (syntax), DS2345–DS2359 (types), DS2105 (the `dynamic` lint, in
the lint range) (D-018).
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
  (`(a + b).to_lower()`, `(-1).to_string()`, D-035). Offer a fix only when it works
  (`verify_check_fixes`, DIAGNOSTICS.md): `to_lower()` and `tolower()` have no receiver, and
  `x.count()` cannot become `count(x)` (`count` takes no arguments), so those get no fix.
- **Not catalog calls.** `not(x)`, `datetime(...)`, `timespan(...)`, `dynamic(...)` and typed nulls
  never get the wrong-form fix. `x.not()` is an error with a fix to `not(x)`, given by the parser:
  `not` is reserved, so after `.` it reports `DS0126` (suggesting `x.['not']()`) today. Handle
  `.not(` in the postfix loop in `grammar.rs` before the name check. Only an empty argument list
  gets the fix; `x.not(1)` gets the error alone.
- **Every `DS1004` fix in one step.** The fix for an unknown function (`binder.rs`, near
  `unknown.equivalent`) writes the target's form directly, whether the target comes from an old
  KQL name, another `FOREIGN_NAMES` entry or a single similar name: `tolower(s)` → `s.to_lower()`,
  `lower(s)` and `len(s)` → `s.to_lower()` and `s.length()`, `to_lowr(s)` → `s.to_lower()`,
  `x.dcount()` → `count_distinct(x)`, `x.sm()` → `sum(x)`. One fix leaves no second error.
- **String operators as methods.** `s.contains('x')`, `s.starts_with('x')`, the `_cs` forms and the
  old names give a targeted error from this task's syntax block with a fix to `s starts_with 'x'`
  (M2-06 adds `has_prefix`/`has_suffix` to the list later). As in `targeted.rs` today, only exactly
  one argument gets the fix; inside another comparison the fix adds parentheses
  (`s.starts_with('x') == false` → `(s starts_with 'x') == false`). Retire `DS0113`: list it
  with the retired codes in DIAGNOSTICS.md and never reuse it. (The `!` forms are single
  `NEGATED_OP` tokens and cannot follow `.`.)
- **Errors.** Arity errors count arguments without the receiver (`s.to_lower(1)` "takes no
  arguments, found 1"); argument type errors number arguments the same way; a type error on the
  receiver points at the receiver and calls it the value. `DS2011` (named arguments) is
  unchanged. `$left.a.to_lower()` outside a join condition keeps `DS1030`/`DS1031`.
- **`dynamic` lint.** A field access on a `dynamic` value whose name is a method name containing
  an underscore (`d.to_string`) warns and suggests `d.to_string()` or `d['to_string']`. One-word
  method names (`length`, `log`, `exp`, …) never warn (D-077). Bracket access never warns. It is
  `DS2105`, a row of `lints::LINTS`, using the expression hook M2-42 adds so scalar `let` values
  are checked too. On a
  non-`dynamic` value, `DS2012` suggests adding `()` when the name is a method.
- **Help text in Rust code.** Diagnostic help and fixes that write a call (`swap_with` in
  `catalog.rs`, which formats `f(a, b)`; conversion hints in `catalog.rs`, `binder.rs` and
  `operators.rs`; `lexer.rs`'s help for `^`, which suggests `pow(x, y)`) use method form for
  methods. The migration script does not see Rust strings. Every fix that moves an expression
  into receiver position parenthesizes it: `swap_with` (`1h.bin(ts + 1m)` → `(ts + 1m).bin(1h)`)
  and the `trim` warning (`@"\s+".trim(name)` → `name.trim(@"\s+")`,
  `@"\s+".trim(a + b)` → `(a + b).trim(@"\s+")`).
- **`trim` warning in method form.** `trim(@"\s+", name)` first gets the wrong-form fix to
  `@"\s+".trim(name)`, then `DS2104`. Update M2-42's `DS2104` cases and help to method form.
- **Only a plain name makes a method call.** `s.['to_lower']()` is not a method call (as
  `['to_lower'](s)` is not a call): the postfix loop in `grammar.rs` accepts `QUOTED_IDENT` after
  `.` (`NAME_START`), so restrict the method-call path to `IDENT`. A quoted name followed by `(`
  is an error; it never reaches the catalog (D-077).
- **Precedence.** `-x.abs()` is `-(x.abs())`; `2.abs()` lexes as `2` `.` `abs`. Add golden cases.
- **Migration.** Move every call of a method to method form in `tests/cases/`, `examples/`,
  `docs/` (not DECISIONS.md), Rust tests, `web/` and `editors/vscode`, with a throwaway script
  that applies the wrong-form fixes innermost-first and repeats until none are left (D-077).
  Re-bless and review the diff. Leave the IDE tests that complete, hover or show signatures for
  functions (`ide/tests.rs`, `crates/datascript-lsp/tests/lsp.rs`) to M2-45: hover and signature
  help do not understand method calls until then. Rewrite only what stops compiling or checking.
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
- [ ] `tolower(s)`, `lower(s)` and `to_lowr(s)` each have one machine-applicable fix to
      `s.to_lower()`, and `x.not()` gives the fix to `not(x)`, not `DS0126`.
- [ ] `to_lower()`, `x.count()`, `x.not(1)` and `s.starts_with()` give their errors with no fix;
      `s.starts_with('x') == false` gets the parenthesized fix.
- [ ] `s.['to_lower']()` is an error, not a call, with a golden case.
- [ ] No `DS0113` is produced anywhere; it is listed as retired.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass.

## Carried over

## Follow-ups
