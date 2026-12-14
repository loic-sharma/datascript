# M2-42 — snake_case function names, method flags and source-first `trim`

**Status:** done — Renamed all 28 KQL functions to snake_case with `DS1004` fixes and catalog method flags, flipped `trim` to source-first with `DS2104` lint and expression-level lint walking, added `day_of_year`, implemented D-084 ISO `day_of_week` and Monday-start week functions, and migrated all tests, docs, examples, and web/VS Code code.
**Depends on:** M1-13, M2-13
**Crates:** `datascript-compiler` (catalog, builtins, binder), `datascript-syntax`
(`PREDICATE_FUNCTIONS`), `datascript-datafusion` (lowering by function name), `datascript-tests`,
`datascript-cli`/`datascript-lsp`/`datascript-server` (tests), `editors/vscode`, `web`
**Diagnostic codes:** DS2104 (the `trim` warning, in the lint range) (D-018). Old names reuse `DS1004`.

## Goal
Part 1 of 4 of [D-077](../DECISIONS.md) (closes Q-010). Every function takes its snake_case name,
the old KQL names become `DS1004` errors with a machine-applicable fix, the catalog gains the
method flag (read by M2-44, M2-54 and M2-45, not used for calls yet), and `trim` takes its source
first. This lands before M2-06, M2-50, M2-51, M2-10 and M2-35 so the functions they add start with
the new names.

## Scope
- **Rename** every function in D-077's table in `crates/datascript-compiler/src/builtins.rs`,
  including docs and examples. Check every place that matches on a function name as a string:
  `catalog.rs` (the conversion list near `"tostring"`), `capabilities.rs`, `binder.rs`,
  `ide/`, and `datascript-datafusion`'s lowering. `git grep -nwE` over the old names lists them.
- **Old names.** Add every old KQL name to `FOREIGN_NAMES` (`catalog.rs`) pointing at the new name.
  `concat`, `count_distinct` and `length` become catalog names, so drop those entries and repoint
  the others (`len`, `char_length` → `length`; `lower` → `to_lower`; `todouble` → `to_real`;
  `countdistinct` → `count_distinct`, …). Update the comment on `FOREIGN_NAMES` and
  `UnknownFunction::equivalent`, which say KQL names need no entry (D-014). The `DS1004` help
  for an old KQL name may say so ("`tolower` is KQL's name; DataScript calls it `to_lower`"); the
  fix stays machine-applicable. (`PLANNED` already uses snake_case names; leave it.)
- **Help text in Rust code.** Diagnostic help, notes and fix text that spell a function name as a
  string literal (`catalog.rs`: the `count_if(is_not_null(...))` hint, conversion hints in
  `ArgTypeError`; `binder.rs`; `operators.rs`, which suggests `toreal(x)`/`tostring(x)`) use the
  new names. The migration script does not see Rust strings, so `git grep` for each old name in
  `crates/*/src`. M2-54 later moves these to method form.
- **`PREDICATE_FUNCTIONS`** (`crates/datascript-syntax/src/parser/targeted.rs`) gains `count_if`
  and `sum_if` and keeps `countif`, `sumif` and `iif`, so `countif(x = 1)` still gets `DS0110`.
- **Method flag.** A boolean on `FunctionDef`, set for exactly the methods D-077 lists. Nothing
  reads it in this task except a unit test that pins the list; M2-44 makes calls use it.
- **`trim(source [, regex])`.** Flip the parameters, make the regex optional (default: whitespace,
  `@"\s+"` semantics), and move the constant-regex check in `Binder::check_constant_args` to
  argument 1. When argument 0 is a constant and argument 1 is not, give warning `DS2104` with a
  `MaybeIncorrect` fix that swaps them ("`trim` takes the text first"); it is a guess, since
  `trim("  x  ", chars)` is valid. Add it as a row of `lints::LINTS` (DIAGNOSTICS.md; the test
  `lints_match_the_registry` keeps every lint in DS2100–DS2149). Make the lint pass visit scalar
  `let` values too: `lints.rs` skips `LetValue::Scalar` today, and `Lint::check` takes only a
  `&Stage`, so add a hook that sees expressions (M2-44's `dynamic` lint uses it too).
- **`datetime_part` part names.** `arg_values.rs` accepts only `"dayofyear"` today, and
  `datetime_diff` shares the table. Accept `"day_of_year"` as well, list it (not `dayofyear`) in
  `DATETIME_PARTS`/`DATETIME_PART_NAMES` so `DS4004` notes and did-you-mean suggest it, and keep
  `"dayofyear"` accepted. Update the catalog docs for both functions.
- **Generated names.** Unnamed aggregates follow the new names (`count_distinct_x`, `count_if_`);
  the naming code reads the catalog name, so this should need no code change. Check it with a
  `.dstest` case.
- **Migration.** Rewrite every call in `tests/cases/`, `examples/`, `docs/` (not DECISIONS.md),
  `README.md` (`startofmonth`), Rust tests, `web/` and `editors/vscode` with a throwaway script that
  applies the `DS1004` fixes until none are left (D-077). Re-bless with
  `DS_BLESS=1 cargo test -p datascript-tests` and review the diff. Swap the arguments of every
  existing `trim` call.
- **Spec.** LANGUAGE.md: the introduction (no longer keeps KQL's function names; operator names
  are M2-43's, D-079), §7 with the new names and `trim(s [, regex])` marked ≠ KQL, §4 and §5.2
  examples, and any other example. DIAGNOSTICS.md: the `DS1004` row mentions old KQL names; register the
  new warning. ARCHITECTURE.md if it names functions.

## Acceptance criteria
- [x] `git grep -nwE 'countif|sumif|dcount|isnull|isnotnull|isempty|isnotempty|strlen|strcat|tolower|toupper|indexof|tostring|toint|tolong|toreal|tobool|todatetime|totimespan|startof(day|week|month|year)|endof(day|week|month|year)|dayofweek' -- ':!docs/DECISIONS.md' ':!docs/tasks'`
      finds only `FOREIGN_NAMES`, `PREDICATE_FUNCTIONS`, old-name tests and ≠ KQL notes.
- [x] `tolower(s)` gives `DS1004` with a machine-applicable fix to `to_lower(s)`, with a golden
      case; one golden case per row of D-077's table.
- [x] `countif(x = 1)` and `count_if(x = 1)` both get `DS0110`.
- [x] `trim(s)`, `trim(s, @"[-_]+")` work; `trim(@"\s+", name)` and
      `let t = trim(@"\s+", to_string(now()))` give the new warning with a `MaybeIncorrect` swap
      fix; a bad constant regex in argument 1 is still `DS4004` at check time.
- [x] `summarize count_distinct(x)` names its column `count_distinct_x`.
- [x] `datetime_part("day_of_year", ts)` and `datetime_part("dayofyear", ts)` give the same value,
      with golden cases; a misspelled part name's `DS4004` suggests `day_of_year`.
- [x] A unit test pins the set of functions with the method flag to D-077's list.
- [x] `day_of_week` and the week functions follow D-084 (see "Carried over"), with golden cases.
- [x] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass.

## Carried over
- [x] (from D-084) In the same change as the rename, so the golden files are re-blessed once:
      `day_of_week` returns a `long` from 1 (Monday) to 7 (Sunday) instead of a `timespan` since
      Sunday; `start_of_week`, `end_of_week` and `datetime_diff("week", …)` start weeks on Monday,
      matching `datetime_part("week_of_year", …)`; `start_of_week` and `end_of_week` take an
      optional `"monday"`/`"sunday"` argument, case-insensitive (anything else is `DS4004`, at check time when
      constant). They already take KQL's optional integer offset second (`period()` in
      `builtins.rs`): the week start goes after the offset, or second when there is no offset,
      so add signatures `(dt, string)` and `(dt, integer, string)` beside the existing ones. The `DS1004` help for `dayofweek` says the result is now a number from 1
      (Monday) to 7 (Sunday). Update LANGUAGE.md §7 (both marked ≠ KQL) and D-014's
      "`startofweek` starts on Sunday" remark in §7, and add golden cases: a Sunday date through
      each week function, `day_of_week` as a `summarize` key, `start_of_week(ts, "sunday")`,
      `start_of_week(ts, -1, "sunday")`, a bad week-start name, and `day_of_week(ts) == 1d`
      giving `DS2003` (function form: method calls are M2-44's, and M2-54 migrates the case).
- [x] (from D-088) `count_if` and `sum_if` are short-lived: M2-06 replaces them with aggregate
      filters (`count() where p`) and gives them a fix. Rename them here anyway, as planned, so
      every old name keeps one path to a fix.

## Follow-ups
