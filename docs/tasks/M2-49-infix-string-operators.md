# M2-49 — Infix string operators `has_any`, `has_all`, `has_prefix`, `has_suffix`

**Status:** todo
**Depends on:** M2-54
**Crates:** `datascript-syntax` (lexer, parser), `datascript-compiler` (binder, `ide/`), `datascript-diagnostics`, `datascript-datafusion`, `editors/vscode` (TextMate grammar), `web` (editor grammar)
**Diagnostic codes:** DS0270–DS0274 (syntax) (D-018). Old spellings reuse M2-43's old-operator
code.

## Goal
Split from [M2-06](M2-06-function-library.md) (2026-12-11). The everyday log-filtering infix
string operators, with their `_cs` and `!` forms where KQL has them:

```ds
from logs | where message has_any ('timeout', 'refused') and path has_prefix '/api/'
```

These are operators, not functions, so they touch the lexer, the parser, both editor grammars and
completion rather than the catalog; that is why they are a task of their own.

## Scope
- `has_any (...)` and `has_all (...)` take a parenthesized list like `in`, with optional trailing
  commas (D-059). `has_prefix` and `has_suffix` take one string, like `starts_with`.
- Semantics follow KQL's term matching for `has` (LANGUAGE.md §4); write each operator's rule,
  including case sensitivity and the `_cs`/`!` forms, in LANGUAGE.md §4 before implementing.
- Lowering in `datascript-datafusion`, beside the existing `has` lowering.

## Acceptance criteria
- [ ] Golden `run` cases for each operator and each of its `_cs` and `!` forms.
- [ ] Golden `check` cases: an empty `has_any ()` list (decide: error or always false), a
      non-string operand, each old spelling with M2-43's error and fix, and
      `s.has_prefix('x')` with M2-44's string-operator-as-method error and fix.
- [ ] The VS Code and web grammars highlight the new operators, and their tests pass (D-053).
- [ ] Completion offers them where `INFIX` operators are offered.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from KQL review, 2026-11) Prioritize the everyday log-filtering infix string operators:
      `has_any`, `has_all`, `has_prefix`, `has_suffix` (D-077; and their `_cs` / `!` forms where KQL has
      them). `has_any`/`has_all` take a `(...)` list like `in` (respecting M2-19 trailing commas).
      Update the lexer (`NEGATABLE`), `editors/vscode/syntaxes/datascript.tmLanguage.json` (checked
      against the lexer per D-053), and `INFIX` in `crates/datascript-compiler/src/ide/complete.rs`.
- [ ] (from D-077, via M2-06) New string operators (`has_prefix`, `has_suffix`) are not
      functions: give their old spellings (`hasprefix`, `!hasprefix`, `hassuffix_cs`, …) M2-43's
      old-operator error with a fix, and add them to M2-44's list of string operators called as
      methods (`s.has_prefix('x')` → `s has_prefix 'x'`).

## Follow-ups
