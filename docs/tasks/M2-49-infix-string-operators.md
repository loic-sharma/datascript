# M2-49 — String operators: one case rule (`~` ignores case), `has_any`

**Status:** todo
**Depends on:** M2-54
**Crates:** `datascript-syntax` (lexer, parser), `datascript-compiler` (binder, `ide/`), `datascript-diagnostics`, `datascript-datafusion`, `editors/vscode` (TextMate grammar), `web` (editor grammar)
**Diagnostic codes:** DS0270–DS0274 (syntax) (D-018). Old spellings reuse M2-43's old-operator
code.

## Goal
Carry out [D-085](../DECISIONS.md#d-085--string-operators-case-sensitive-by-default--ignores-case-m2-49)
(rescoped 2026-12-12; this task first added `has_any`, `has_all`, `has_prefix` and `has_suffix`
with KQL's case rules). Every string operator respects case, like `==`; a trailing `~` ignores
case, as in `=~` and `in~`. Add `has_any`, and give the KQL spellings that are not kept an error
with a fix:

```ds
from logs
| where message contains~ "timeout"                 // any case
| where path starts_with "/api/"                    // exact case
| where message has_any ("refused", "reset")        // whole words, exact case
| where user_agent matches regex @"\bcurl"          // instead of has_prefix "curl"
```

These are operators, not functions, so they touch the lexer, the parser, both editor grammars and
completion rather than the catalog.

## Scope
- **Spec first.** Rewrite LANGUAGE.md §4's string-operator paragraph and table rows: the
  case-sensitive default marked ≠ KQL (D-085), the `~` forms, `has_any`, and the spellings that are
  errors. Keep the definition of a `has` term.
- **Case-sensitive default.** `contains`, `has`, `starts_with`, `ends_with` and their `!` forms
  compare exactly. Today they compare Unicode lowercase forms; the lowering in
  `datascript-datafusion` changes, and every golden case that relies on case-insensitive matching
  is re-blessed or rewritten with `~` (review the diff: a case that changes result is the point
  of the change, not a regression).
- **`~` forms.** `contains~`, `!contains~`, `has~`, `!has~`, `starts_with~`, `!starts_with~`,
  `ends_with~`, `!ends_with~`, `has_any~`. Decide how the lexer reads them (one token, like `in~`,
  is the obvious choice) and give a space before the `~` (`contains ~ "x"`) a targeted error with
  a fix.
- **`has_any (...)`** takes a parenthesized list like `in`, with optional trailing commas (D-059).
  KQL has no `!has_any`; decide `!has_any` and `!has_any~` by consistency with `!in`, `!in~` and
  the other negated string operators. Decide what an empty list does (error or always false).
- **Retired spellings** give M2-43's old-operator error with a machine-applicable fix:
  - every `_cs` form (`contains_cs`, `!has_cs`, `starts_with_cs`, …, and KQL's `startswith_cs`)
    → the plain operator, which now means the same;
  - `has_prefix`, `has_suffix` and KQL's `hasprefix`, `hassuffix` (and `_cs`, `!` forms): when the
    operand is a string literal, `matches regex` with the regex-escaped text, with `(?i)` for the
    case-insensitive spellings; otherwise help only. The `!` forms become
    `not(… matches regex …)`. `\b` is the readable form (`has_prefix "curl"` →
    `matches regex @"(?i)\bcurl"`) but differs from KQL's terms: `_` counts as a word character
    for `\b` and not for a term, and `\b` before a literal that starts with punctuation
    (`has_prefix ".log"`) needs a word character before it. So the `\b` fix is `MaybeIncorrect`.
    A machine-applicable fix needs the exact term rule, e.g. `(^|[^\p{L}\p{N}])curl` for a prefix
    and `\.log($|[^\p{L}\p{N}])` for a suffix; pick one and test both kinds of literal;
  - `has_all (a, b)` → `s has~ a and s has~ b` (KQL's `has_all` ignores case; `has` for the
    `_cs` form) when the left operand is a column or other simple expression; otherwise help
    only. Wrap the result in parentheses when the surrounding expression binds tighter than
    `and` (`not s has_all ("a", "b")` → `not (s has~ "a" and s has~ "b")`, since `not` binds
    tighter than `and`), and test that case.
- **Lowering** in `datascript-datafusion`, beside the existing `has` lowering.

## Acceptance criteria
- [ ] Golden `run` cases for each kept operator and each of its `!` and `~` forms, including a
      value that matches only when case is ignored.
- [ ] Golden `check` cases: each retired spelling with its error and fix (literal and non-literal
      operand), an empty `has_any ()` list, a non-string operand, `contains ~ "x"` with a space,
      and `s.has_any(...)` with M2-44's string-operator-as-method error and fix.
- [ ] The VS Code and web grammars highlight the new operators, and their tests pass (D-053).
- [ ] Completion offers the kept operators and their `~` forms where `INFIX` operators are
      offered, and not the retired ones.
- [ ] LANGUAGE.md §4 and DIAGNOSTICS.md are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from KQL review, 2026-11; changed by D-085) `has_any` takes a `(...)` list like `in`
      (respecting M2-19 trailing commas). Update the lexer (`NEGATABLE`),
      `editors/vscode/syntaxes/datascript.tmLanguage.json` (checked against the lexer per D-053),
      and `INFIX` in `crates/datascript-compiler/src/ide/complete.rs`.
- [ ] (from D-077, via M2-06; changed by D-085) Retired string-operator spellings are not
      functions: give them M2-43's old-operator error, and add `has_any` to M2-44's list of
      string operators called as methods (`s.has_any('x')` → `s has_any ('x')`). The `~` forms
      are single tokens like `in~`, so `s.contains~('x')` never parses as a method call and needs
      no entry.
- [ ] (from the DuckDB review, via M2-07) If the formatter (M2-07) has landed, format the `~` operators and `has_any` with formatter golden
      cases; otherwise M2-07's "Carried over" covers it.

## Follow-ups
