# M2-06 — Function library: aggregates, `arg_max(x, *)` and unsupported functions

**Status:** todo
**Depends on:** M1-13, M2-13, M2-54
**Crates:** `datascript-syntax`, `datascript-compiler`, `datascript-datafusion`
**Diagnostic codes:** DS0275–DS0279 (syntax), DS2280–DS2284 (types) (D-018). The rest of the
original block went to the split tasks: DS0270–DS0274 to M2-49, DS2285–DS2289 and DS4055–DS4056 to
M2-50, DS2290–DS2299 and DS4057–DS4059 to M2-51.

## Goal
The original "complete the function library" task was split on 2026-12-11 into four, so each fits
in a session:

| Task | Scope |
|---|---|
| **M2-06** (this) | The remaining §7 aggregates (`arg_max(x, *)`, `arg_min(x, *)`), the other conditional aggregates, the `iif` error, and the table of deliberately unsupported functions |
| [M2-49](M2-49-infix-string-operators.md) | Infix string operators `has_any`, `has_all`, `has_prefix`, `has_suffix` |
| [M2-50](M2-50-string-functions.md) | String functions, including `trim_start`/`trim_end` |
| [M2-51](M2-51-datetime-math-functions.md) | Datetime and math functions, including the `floor(x, size)` hint |

M2-50 and M2-51 add their own entries to the unsupported table this task creates.

Not this task's: `split`, `make_list` and `make_set` belong to M2-35 (they need `dynamic`);
`todecimal`, `toguid` and `new_guid` belong to M2-10.

## Scope
Candidate list, written at the split (2026-12-11). Confirm each against KQL's current
documentation, implement it or move it to the unsupported table with a reason, and tick it off.
Name each by D-077 (snake_case, method flag by its rule) and add the KQL name to `FOREIGN_NAMES`
when it differs.

- [ ] `arg_max(x, *)` and `arg_min(x, *)` (LANGUAGE.md §7, in `PLANNED`): parse `*` as a function
      argument (see "Carried over"), decide the output columns (KQL: the `x` column, then every
      other column; with explicit columns, those), and decide how ties pick a row. Remove them from
      `PLANNED`.
- [ ] Conditional aggregates beside `count_if`/`sum_if`: KQL's `avgif`, `minif`, `maxif`,
      `dcountif`, `take_anyif`. Add the new predicate-taking names to `PREDICATE_FUNCTIONS`
      (`targeted.rs`) so `=` in their predicate gets `DS0110`.
- [ ] **Unsupported functions.** A table in the catalog (beside `PLANNED` and `FOREIGN_NAMES`) of
      KQL functions DataScript deliberately does not offer, each with a reason, so calling one gives
      a tailored error (reuse `DS1004` if its wording fits, else a code from this task's block)
      instead of "unknown function". List them in LANGUAGE.md §7. Start with the aggregates: KQL's
      `hll`, `hll_merge`, `tdigest`, `tdigest_merge` (DataScript's aggregates are exact), and
      `percentiles`/`percentiles_array` until `dynamic` arrays can carry them (or hand those to a
      new task after M2-35).

## Acceptance criteria
- [ ] Every function added has catalog docs, an example, and a golden case.
- [ ] Every candidate above is either implemented or in the unsupported table with a reason.
- [ ] Calling an unsupported function gives the tailored error, with a golden case.

## Carried over
- [ ] (from M1-02) `*` as a function argument (`arg_max(x, *)`) is not parsed yet.
- [ ] (from KQL review, 2026-11) `iif` is KQL's alias for `iff`. Keep `iff` as the only name and give
      `iif(...)` a tailored error with a machine-applicable fix to `iff` via `FOREIGN_NAMES` in
      `crates/datascript-compiler/src/catalog.rs` (reusing `DS1004`, as `todouble` → `toreal` and
      `if` → `iff` do). `iif` stays in `PREDICATE_FUNCTIONS` (`targeted.rs`) so `iif(x = 1, …)`
      still gets the `==` fix. Check first what `iif(...)` gives today: it is one edit from `iff`,
      so the "similar name" help may already offer the fix, and this only changes the wording.
      Update the comments on `FOREIGN_NAMES` and `UnknownFunction::equivalent`, which say KQL
      names need no entry (D-014); `todouble` already contradicts them.
- [ ] (from D-077) Name new functions by D-077 (snake_case), set the method flag by its rule, and
      add each KQL name that differs to the old-name table (`FOREIGN_NAMES`, functions only). Write
      calls in method form where the flag is set. (M2-49, M2-50 and M2-51 carry the same rule.)

## Follow-ups
