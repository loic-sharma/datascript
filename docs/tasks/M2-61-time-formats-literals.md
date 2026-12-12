# M2-61 — Time formats and literals: strftime, `parse_datetime`, no `tick`

**Status:** todo
**Depends on:** M2-51
**Crates:** `datascript-syntax` (lexer: `tick`, `timespan(...)` literals), `datascript-compiler` (catalog, `arg_values.rs`), `datascript-diagnostics`, `datascript-datafusion`, `datascript-tests`, `editors/vscode` and `web` (grammars, if they list units)
**Diagnostic codes:** DS2400–DS2404 (types) (D-018). Literal errors reuse `DS0003`; bad format
strings reuse `DS4004`.

## Goal
Carry out the formats-and-literals part of [D-086](../DECISIONS.md) (2026-12-12): remove the .NET
leftovers in time handling.

```ds
| extend day = ts.format_datetime("%Y-%m-%d")            // was "yyyy-MM-dd"
| extend d = raw.parse_datetime("%d/%m/%Y")              // new: "11/12/2026"
| where duration > 1d + 2h + 3m + 4s                     // was timespan(1.02:03:04)
```

## Scope
- **Spec first.** LANGUAGE.md §1 (timespan literals and units) and §7 (`format_datetime`,
  `format_timespan`, `parse_datetime`, `to_timespan`), each marked ≠ KQL.
- **`tick`.** `25tick` is `DS0003` ("DataScript time has microsecond precision; `25tick` is
  2.5 µs"), with help suggesting the nearest whole microseconds (a fix when the count is a
  multiple of 10).
- **Clock-style `timespan(…)` literals.** Every `timespan([-][d.]hh:mm[:ss[.fffffff]])` form
  (`literal::timespan` in `datascript-syntax`), with or without the day part, including negative
  ones (`timespan(-01:00)`), is `DS0003` with a machine-applicable fix to a sum of units. The
  lexer does not know the surrounding expression, so a sum of two or more parts is always wrapped
  in parentheses (`ts - timespan(1.02:03:04)` → `ts - (1d + 2h + 3m + 4s)`, not
  `ts - 1d + 2h + …`); a single part needs none (`timespan(00:30:00)` → `30m`). Drop zero parts,
  with `0s` when every part is zero. A negative literal is always wrapped, every part negated:
  `timespan(-01:00)` → `(-1h)`, `timespan(-01:30)` → `(-1h - 30m)`. Unary `-` binds more loosely
  than a method call, so `-1h.to_string()` would negate the string, and wrapping always keeps
  the fix inside `literal::timespan` (which sees only the token) with no look-ahead for `.`.
  Fractional seconds become `ms`/`us` parts (`timespan(00:00:01.5)` → `(1s + 500ms)`). Digits
  below a microsecond (`timespan(00:00:00.0000005)`) get help, not a fix, as `tick` does: a
  fix would silently drop them. Short
  forms such as `timespan(90m)` stay. `to_timespan()` keeps reading the .NET format and also reads ISO 8601
  durations (`"PT1H30M"`).
- **`format_datetime`** takes strftime codes (`%Y`, `%m`, `%d`, `%H`, `%M`, `%S`, `%f`, `%A`,
  `%B`, …; list the supported set). `%f` is six digits of microseconds, as in DuckDB and
  Python; `chrono` and DataFusion's `to_char` print nine (nanoseconds), so translate it rather
  than pass the format through. A format with no `%` that contains `yyyy`, `MM`, `dd` or `HH`
  is `DS4004` whose help gives the strftime equivalent (a machine-applicable fix when every code
  maps). An unknown code is `DS4004`.
- **`format_timespan`** (M2-51 left it here): add it with strftime-like codes, or decide a smaller
  set; write it down.
- **`s.parse_datetime(format)`** (method flag on: its first parameter is the value, D-077) with
  the same codes; a value that does not match follows D-089
  (an error if M2-57 has landed, with `try_parse_datetime`; otherwise null, and hand the change to
  M2-57's "Carried over").
- Rewrite every golden case and example that uses .NET format codes, `tick` or the long timespan
  literal.

## Acceptance criteria
- [ ] Golden `run` cases for each supported format code, `parse_datetime`, ISO 8601 durations in
      `to_timespan`, and the .NET format in `to_timespan`.
- [ ] Golden `check` cases: `25tick`, `20tick` (with a fix), `timespan(1.02:03:04)` inside
      `ts - …` and `… * 2` (with fixes that keep the meaning), `timespan(00:30:00)`,
      `timespan(00:00:00)`, `timespan(-01:30)`, a
      .NET format string (with a fix), and an unknown strftime code.
- [ ] LANGUAGE.md and DIAGNOSTICS.md are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over

## Follow-ups
