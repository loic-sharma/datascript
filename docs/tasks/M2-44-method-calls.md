# M2-44 — Method calls `a.f(x)`: the syntax and binding

**Status:** todo
**Depends on:** M2-43
**Crates:** `datascript-syntax` (parser, targeted errors), `datascript-compiler` (binder, lints),
`datascript-diagnostics`, `datascript-tests`
**Diagnostic codes:** DS0310–DS0314 (syntax), DS2345–DS2349 (types), DS2105 (the `dynamic` lint,
in the lint range) (D-018). Retires `DS0113`. The rest of the original block (DS0315–DS0319,
DS2350–DS2359) went to M2-54.

## Goal
Part 3 of 4 of [D-077](../DECISIONS.md), first half. `a.f(x)` is sugar for `f(a, x)` for functions
with the method flag (set by M2-42). In this task **both forms are accepted** for methods
(`to_lower(s)` and `s.to_lower()`), so no existing call breaks and no migration is needed.

Split 2026-12-11: the one-form rule (a method called in function form is an error with a fix),
the `DS1004` fixes in the target's form, Rust help text in method form, and the repo-wide
migration are [M2-54](M2-54-method-call-one-form.md)'s. Keeping the migration out of
this task keeps the semantic change reviewable apart from a diff that touches most golden files.

## Scope
- **Binder.** The parser already builds a nameless `CALL_EXPR` whose first child is the member
  access (D-033). The binder rewrites it to a call with the receiver as argument 0 and takes the
  existing call path. Calling a non-method in method form is an error with a fix (`x.sum()` →
  `sum(x)` with "`sum` is an aggregate, not a method"). Offer a fix only when it works
  (`verify_check_fixes`, DIAGNOSTICS.md): `x.count()` cannot become `count(x)` (`count` takes no
  arguments), so it gets no fix. Calling a method in function form stays valid until M2-54.
- **Interim `DS1004` fixes in method form.** For an unknown name in method form (`x.sm()`,
  `x.dcount()`), the existing name-only fix would give `x.sum()` or `x.count_distinct()`, which is
  then a non-method in method form: a second error, which `verify_check_fixes` and DIAGNOSTICS.md
  forbid. Until M2-54 writes fixes in the target's form, offer the name-only fix in method form only
  when the suggested name is a method (`s.to_lowr()` → `s.to_lower()`); otherwise give the error
  with no fix.
- **Not catalog calls.** `not(x)`, `datetime(...)`, `timespan(...)`, `dynamic(...)` and typed nulls
  never get the wrong-form fix. `x.not()` is an error with a fix to `not(x)`, given by the parser:
  `not` is reserved, so after `.` it reports `DS0126` (suggesting `x.['not']()`) today. Handle
  `.not(` in the postfix loop in `grammar.rs` before the name check. Only an empty argument list
  gets the fix; `x.not(1)` gets the error alone.
- **String operators as methods.** `s.contains('x')`, `s.starts_with('x')`, the `_cs` forms and the
  old names give a targeted error from this task's syntax block with a fix to `s starts_with 'x'`
  (M2-49 adds the `~` forms; `has_prefix`/`has_suffix` are retired by D-085). As in `targeted.rs` today, only exactly
  one argument gets the fix; inside another comparison the fix adds parentheses
  (`s.starts_with('x') == false` → `(s starts_with 'x') == false`). Retire `DS0113`: list it
  with the retired codes in DIAGNOSTICS.md and never reuse it. (The `!` forms are single
  `NEGATED_OP` tokens and cannot follow `.`.)
- **Errors.** Arity errors count arguments without the receiver (`s.to_lower(1)` "takes no
  arguments, found 1"); argument type errors number arguments the same way; a type error on the
  receiver points at the receiver and calls it the value. `DS2011` (named arguments) is
  unchanged. `$left.a.to_lower()` outside a join condition keeps `DS1030`/`DS1031`.
- **Only a plain name makes a method call.** `s.['to_lower']()` is not a method call (as
  `['to_lower'](s)` is not a call): the postfix loop in `grammar.rs` accepts `QUOTED_IDENT` after
  `.` (`NAME_START`), so restrict the method-call path to `IDENT`. A quoted name followed by `(`
  is an error; it never reaches the catalog (D-077).
- **Precedence.** `-x.abs()` is `-(x.abs())`; `2.abs()` lexes as `2` `.` `abs`. Add golden cases.
- **`dynamic` lint.** A field access on a `dynamic` value whose name is a method name containing
  an underscore (`d.to_string`) warns and suggests `d.to_string()` or `d['to_string']`. One-word
  method names (`length`, `log`, `exp`, …) never warn (D-077). Bracket access never warns. It is
  `DS2105`, a row of `lints::LINTS`, using the expression hook M2-42 adds so scalar `let` values
  are checked too.
- **`DS2012` help.** On a non-`dynamic` value, `DS2012` suggests adding `()` when the name is a
  method (`s.to_lower` → `s.to_lower()`).
- **Spec.** LANGUAGE.md §4 (replace "There are no methods" with the method rule and precedence,
  and say that a method can also be called in function form until M2-54 makes each function have
  one form; D-077's 2026-12-11 amendment records this), §5.2 (field versus call on `dynamic`, the
  lint), §7 (mark each method), §8 grammar; DIAGNOSTICS.md (new codes, `DS0113` retired, `DS2012`
  help, the lint). Method-form examples are M2-54's.

## Acceptance criteria
- [ ] `s.to_lower().replace_string(' ', '_').substring(0, 10)` runs, with a golden case.
- [ ] `s.to_lower()` and `to_lower(s)` both run and give the same values (golden case).
- [ ] `x.sum()`, `x.not()` and `s.starts_with('x')` each have a golden case with the error and the
      exact fix; `(a + b).to_lower()` and `(-1).to_string()` run.
- [ ] `s.to_lower(1)` and `s.substring("a")` report argument counts and positions without the
      receiver.
- [ ] `x.not()` gives the fix to `not(x)`, not `DS0126`.
- [ ] `x.count()`, `x.not(1)` and `s.starts_with()` give their errors with no fix;
      `s.starts_with('x') == false` gets the parenthesized fix.
- [ ] `s.to_lower` (no parentheses, `s: string`) gets `DS2012` with help to add `()`.
- [ ] `d.to_string` on a `dynamic` warns; `d.length`, `d['to_string']` and `d.to_string()` do not.
- [ ] `s.['to_lower']()` is an error, not a call, with a golden case.
- [ ] `x.sm()` gives `DS1004` with no fix, and `s.to_lowr()` gives a fix to `s.to_lower()`, with
      golden cases.
- [ ] No `DS0113` is produced anywhere; it is listed as retired.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass (as a regression check; this task changes
      no web or VS Code code).

## Carried over

## Follow-ups
