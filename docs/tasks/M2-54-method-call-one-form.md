# M2-54 — Method calls: one form per function, and the migration

**Status:** todo
**Depends on:** M2-44
**Crates:** `datascript-syntax` (targeted errors), `datascript-compiler` (binder, catalog, lints),
`datascript-diagnostics`, `datascript-tests`, `datascript-cli`/`datascript-lsp`/`datascript-server`
(tests), `web`, `editors/vscode`
**Diagnostic codes:** DS0315–DS0319 (syntax), DS2350–DS2359 (types), DS2105 (the `dynamic` lint, in
the lint range) (D-018).

## Goal
Part 3 of 4 of [D-077](../DECISIONS.md), second half. Split from [M2-44](M2-44-method-calls.md)
(2026-12-11). M2-44 makes `a.f(x)` work and accepts both forms for methods. This task makes each
function have **one** form: calling a method in function form is an error with a
machine-applicable fix, every fix the compiler offers writes the target's form, and every call in
the repo moves to its one form.

Like M2-42 and M2-43, this rewrites most golden files: nothing else that adds or edits many
`.dstest` cases should run alongside it (see the task index).

## Scope
- **Wrong form.** Calling a method in function form is an error with a fix
  (`to_lower(s)` → `s.to_lower()`). The fix parenthesizes a receiver that binds more loosely than a
  call (`(a + b).to_lower()`, `(-1).to_string()`, D-035). Offer a fix only when it works
  (`verify_check_fixes`, DIAGNOSTICS.md): `to_lower()` and `tolower()` have no receiver, so they get
  no fix. `not(x)`, `datetime(...)`, `timespan(...)`, `dynamic(...)` and typed nulls never get the
  wrong-form fix.
- **Every `DS1004` fix in one step.** The fix for an unknown function (`binder.rs`, near
  `unknown.equivalent`) writes the target's form directly, whether the target comes from an old
  KQL name, another `FOREIGN_NAMES` entry or a single similar name: `tolower(s)` → `s.to_lower()`,
  `lower(s)` and `len(s)` → `s.to_lower()` and `s.length()`, `to_lowr(s)` → `s.to_lower()`,
  `x.dcount()` → `count_distinct(x)`, `x.sm()` → `sum(x)`. One fix leaves no second error.
- **`dynamic` lint.** A field access on a `dynamic` value whose name is a method name containing
  an underscore (`d.to_string`) warns and suggests `d.to_string()` or `d['to_string']`. One-word
  method names (`length`, `log`, `exp`, …) never warn (D-077). Bracket access never warns. It is
  `DS2105`, a row of `lints::LINTS`, using the expression hook M2-42 adds so scalar `let` values
  are checked too. (M2-44 already gives `DS2012` the `()` help on a non-`dynamic` value.)
- **Help text in Rust code.** Diagnostic help and fixes that write a call (`swap_with` in
  `catalog.rs`, which formats `f(a, b)`; conversion hints in `catalog.rs`, `binder.rs` and
  `operators.rs`; `lexer.rs`'s help for `^`, which suggests `pow(x, y)`) use method form for
  methods. The migration script does not see Rust strings. Every fix that moves an expression
  into receiver position parenthesizes it: `swap_with` (`1h.bin(ts + 1m)` → `(ts + 1m).bin(1h)`)
  and the `trim` warning (`@"\s+".trim(name)` → `name.trim(@"\s+")`,
  `@"\s+".trim(a + b)` → `(a + b).trim(@"\s+")`).
- **`trim` warning in method form.** `trim(@"\s+", name)` first gets the wrong-form fix to
  `@"\s+".trim(name)`, then `DS2104`. Update M2-42's `DS2104` cases and help to method form.
- **Migration.** Move every call of a method to method form in `tests/cases/`, `examples/`,
  `docs/` (not DECISIONS.md), Rust tests, `web/` and `editors/vscode`, with a throwaway script
  that applies the wrong-form fixes innermost-first and repeats until none are left (D-077).
  Re-bless and review the diff. Leave the IDE tests that complete, hover or show signatures for
  functions (`ide/tests.rs`, `crates/datascript-lsp/tests/lsp.rs`) to M2-45: hover and signature
  help do not understand method calls until then. Rewrite only what stops compiling or checking.
- **Spec.** LANGUAGE.md §4 (each function has one form), §5.2 (field versus call on `dynamic`, the
  lint), §7 (examples in method form); DIAGNOSTICS.md (new codes, the lint).

## Acceptance criteria
- [ ] `to_lower(s)`, `(a + b)` and `-1` receivers each have a golden case with the wrong-form error
      and the exact fix.
- [ ] `d.to_string` on a `dynamic` warns; `d.length`, `d['to_string']` and `d.to_string()` do not.
- [ ] `tolower(s)`, `lower(s)` and `to_lowr(s)` each have one machine-applicable fix to
      `s.to_lower()`; `x.dcount()` and `x.sm()` have one fix each to `count_distinct(x)` and
      `sum(x)`.
- [ ] `to_lower()` gives its error with no fix.
- [ ] `trim(@"\s+", name)` gets the wrong-form fix, then `DS2104`, with golden cases.
- [ ] No call in `tests/cases/`, `examples/`, `docs/` (outside DECISIONS.md and `docs/tasks`),
      `web/` or `editors/vscode` uses the wrong form (the migration script finds nothing to fix).
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass.

## Carried over

## Follow-ups
