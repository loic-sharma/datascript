# M2-62 — Time zones: `utc_to_local`, `local_to_utc`

**Status:** todo
**Depends on:** M2-51
**Crates:** `datascript-compiler` (catalog, `arg_values.rs`), `datascript-diagnostics`, `datascript-datafusion` (UDFs), `datascript-tests`
**Diagnostic codes:** DS2405–DS2409 (types) (D-018). Unknown zone names reuse `DS4004`.

## Goal
Carry out [D-087](../DECISIONS.md) (2026-12-12), split from M2-51. Values stay UTC; two functions
convert to and from wall-clock time in an IANA zone, so an analyst can group by local days:

```ds
from orders
| summarize revenue = sum(amount)
    by day = timestamp.utc_to_local("America/New_York").start_of_day()
```

## Scope
- **Spec first.** LANGUAGE.md §7: both functions, that every other datetime function still works
  in UTC, and how `local_to_utc` handles local times that do not exist (spring forward) or occur
  twice (fall back); follow DuckDB or `chrono-tz`'s defaults and write the choice down.
- **Zone database.** The `chrono-tz` crate. Check that it builds for `wasm32-unknown-unknown` in
  the crate that needs it, and its effect on the WASM bundle size (M5); if the size matters, note
  the options (a smaller zone set, a feature flag) in DECISIONS.md. Checking a constant zone
  name at check time (`arg_values.rs` in `datascript-compiler`) puts the zone list into
  `datascript-wasm-compiler` too, not only the engine: measure that bundle, and consider checking
  only zone names there (a name list without the rules) if the full database is large.
- **Names.** `utc_to_local(ts, zone)` and `local_to_utc(ts, zone)` with the method flag (D-077);
  KQL's `datetime_utc_to_local` and `datetime_local_to_utc` in `FOREIGN_NAMES` with a fix that
  keeps the arguments in the right order.
- **Errors.** An unknown zone is `DS4004` with a did-you-mean (`"America/New_Yrok"`), at check time
  when the name is a constant (D-049), at run time otherwise. Decide whether fixed offsets
  (`"+02:00"`) and `"UTC"` are accepted.

## Acceptance criteria
- [ ] Golden `run` cases: a winter and a summer time in one zone, a daylight-saving gap and
      overlap for `local_to_utc`, and grouping by local day.
- [ ] Golden `check` cases: a misspelled zone, a non-string zone, and each old KQL name with its
      fix.
- [ ] LANGUAGE.md and DIAGNOSTICS.md are updated in the same change.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from M2-70) Lower each new function by D-094: a DataFusion built-in when it cannot fail on
      any value and its results match LANGUAGE.md exactly (add it to `lower.rs::BUILTINS`, add edge
      cases to `tests/cases/functions/builtins/` on values DataFusion cannot fold, and a property in
      `builtin_props.rs`); otherwise a span-carrying UDF. Check DataFusion's source for
      Postgres-style errors first (`sqrt` and `power` fail where we return `NaN`/`inf`), and its
      plan rewrites (`simplify`, `preimage`, ordering rules: `ln` fails while planning a sorted
      filter, `starts_with` against a literal becomes `LIKE`); pin those in `plan_rewrites.dstest`.
      DataFusion's timestamp functions already handle time zones through `chrono-tz` (D-087).

## Follow-ups
