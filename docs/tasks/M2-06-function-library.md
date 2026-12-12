# M2-06 — Function library: aggregates, aggregate filters, `arg_max(x, *)` and unsupported functions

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
| **M2-06** (this) | The remaining §7 aggregates (`arg_max(x, *)`, `arg_min(x, *)`), aggregate filters `agg(...) where pred` replacing the `_if` aggregates (D-088), the `iif` error, and the table of deliberately unsupported functions |
| [M2-49](M2-49-infix-string-operators.md) | String operators: one case rule (`~` ignores case), `has_any` (D-085) |
| [M2-50](M2-50-string-functions.md) | String functions, including `trim_start`/`trim_end` |
| [M2-51](M2-51-datetime-math-functions.md) | Datetime and math functions, including the `floor(x, size)` hint |

M2-50 and M2-51 add their own entries to the unsupported table this task creates.

Not this task's: `split`, `make_list` and `make_set` belong to M2-35 (they need `dynamic`);
`todecimal`, `toguid` and `new_guid` belong to M2-10.

## Scope
Candidate list, written at the split (2026-12-11). Decide each by D-083 (what an analyst coming
from SQL or DuckDB expects; KQL's name where it fits), implement it or move it to the unsupported
table with a reason, and tick it off.
Name each by D-077 (snake_case, method flag by its rule) and add the KQL name to `FOREIGN_NAMES`
when it differs.

- [ ] `arg_max(x, *)` and `arg_min(x, *)` (LANGUAGE.md §7, in `PLANNED`): parse `*` as a function
      argument (see "Carried over"), decide the output columns (KQL: the `x` column, then every
      other column; with explicit columns, those), and decide how ties pick a row. Remove them from
      `PLANNED`.
- [ ] **Aggregate filters** (D-088, replacing the planned `avg_if`, `min_if`, `max_if`,
      `count_distinct_if` and `take_any_if`): `<aggregate call> where <predicate>` in `summarize`.
      Write the rule in LANGUAGE.md (§3.2's `summarize` row and §7's aggregates, marked ≠ KQL)
      first. Parser: `where` as a contextual keyword after a call in a `summarize` item, the
      predicate running to the end of the enclosing expression, stopping at the first `,`, `)`,
      `by`, `|` or `;` not nested inside it, so `(count() where status >= 500) * 1.0 / count()`,
      `round(avg(x) where p, 2)` and `count() where ok by region` work; `=` in it gets
      `DS0110` (set `eq_compares` while parsing it, including in unnamed items). Attach `where`
      to the call, so `1.0 * count() where p` is `1.0 * (count() where p)`; add a golden case.
      A `where` that starts a line may be a forgotten `|` (`DS0102`, `at_operator_on_new_line`):
      choose the line rule (D-088 suggests: a filter only when indented deeper than the item's
      first line), and test `summarize total = sum(amount)⏎where total > 100` and an indented
      filter on its own line. Binder: the predicate is
      a row-level `bool` (an aggregate inside it, a filter on a non-aggregate call, and a filter
      outside `summarize` are errors from this task's block). IR and lowering: DataFusion
      aggregates take a `filter` expression directly, so no rewrite to `iff` is needed (attach it
      to the inner aggregate where lowering wraps one, as `avg` on `timespan` does in casts); `explain`
      shows the filter. Settle generated names for unnamed filtered aggregates (D-088 recommends
      requiring a name) and record the choice in DECISIONS.md.
- [ ] **Retire `count_if` and `sum_if`** (D-088): they, KQL's `countif`, `sumif`, `avgif`,
      `minif`, `maxif`, `dcountif`, `take_anyif`, and the snake_case names users will guess by
      D-077 (`avg_if`, `min_if`, `max_if`, `count_distinct_if`, `take_any_if`) become errors with a
      machine-applicable fix to the filter form (`count_if(p)` → `count() where p`,
      `sum_if(x, p)` → `sum(x) where p`), keeping the item's output name, and wrapping the result
      in parentheses when the call is not the whole item
      (`count_if(ok) / count()` → `(count() where ok) / count()`). `FOREIGN_NAMES` only maps one
      name to another, so this needs its own fix; reuse `DS1004` if its wording fits. Offer the fix
      only in a `summarize` aggregate item (not in `by`, and not inside another filter's
      predicate) and with the right arity (one argument for `count_if`, two for the
      others), so applying it never leaves another error. Put every one of these names in
      `PREDICATE_FUNCTIONS` (`targeted.rs`) so `count_if(x = 1)` and `avg_if(x, a = 1)` still get
      `DS0110` before the old-name error. Rewrite every `count_if`/`sum_if` in `tests/cases/`,
      `examples/`, `docs/` (not DECISIONS.md) and the catalog by applying the fix, and re-bless;
      also the Rust tests that use them (signature help in `ide/tests.rs`, `sumif` plumbing and
      tests around `checked_sum` in `udaf.rs`).
      `crates/datascript-compiler/src/catalog.rs` also has a `count_if(is_not_null(...))` hint to
      reword as `count() where …`.
- [ ] **Unsupported functions.** A table in the catalog (beside `PLANNED` and `FOREIGN_NAMES`) of
      KQL functions DataScript deliberately does not offer, each with a reason, so calling one gives
      a tailored error (reuse `DS1004` if its wording fits, else a code from this task's block)
      instead of "unknown function". List them in LANGUAGE.md §7. Start with the aggregates: KQL's
      `hll`, `hll_merge`, `tdigest`, `tdigest_merge` (DataScript's aggregates are exact), and
      `percentiles`/`percentiles_array` until `dynamic` arrays can carry them (or hand those to a
      new task after M2-35).
- [ ] **KQL row functions** (D-090): `prev`, `next`, `row_cumsum`, `row_rank_dense`,
      `row_rank_min`, `row_window_session` go into the unsupported table, with the reason
      that window functions are planned (M2-58). Do not show the `over` syntax yet: M2-58 depends
      on this task, so it never exists when this lands, and DIAGNOSTICS.md forbids suggesting
      syntax that does not exist; M2-58 adds the rewrite to the help. (`row_number` is a window
      function in M2-58; until then it is unknown. `| serialize` is M2-58's.)

## Acceptance criteria
- [ ] Golden `run` cases for filtered `count`, `sum`, `avg`, `count_distinct` and `percentile`,
      a filter that keeps no rows (null, or 0 for `count`), a rate
      (`(count() where p) * 1.0 / count()`), and `explain` output; golden `check` cases for each
      new error, `=` in a filter, a filter without parentheses inside a larger expression, and
      each retired `_if` name with its fix, including one inside a ratio.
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
- [ ] (from the DuckDB review, via M2-07) If the formatter (M2-07) has landed, format aggregate filters with formatter golden
      cases; otherwise M2-07's "Carried over" covers it.

## Follow-ups
