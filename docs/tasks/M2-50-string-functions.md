# M2-50 — String functions

**Status:** todo
**Depends on:** M2-06
**Crates:** `datascript-compiler` (catalog, builtins), `datascript-diagnostics`, `datascript-datafusion` (UDFs), `datascript-tests`
**Diagnostic codes:** DS2285–DS2289 (types), DS4055–DS4056 (runtime) (D-018)

## Goal
Split from [M2-06](M2-06-function-library.md) (2026-12-11). Add the string functions an analyst
coming from SQL or DuckDB reaches for (D-083, 2026-12-12), using KQL's name where it fits. Functions that return `dynamic` (`extract_all`,
`parse_url`, `parse_csv`, …) are not in this task; M2-35 owns them (see its "Carried over").

M2-51 also edits `builtins.rs` and `catalog.rs`. The two can run in parallel; whichever lands
second rebases.

## Scope
Candidate list, written at the split (2026-12-11) and revised by D-083 (2026-12-12). Decide each
by D-083: the name and behaviour an analyst coming from SQL or DuckDB expects, KQL's name where it
reads well under D-077, and the other names (KQL's or DuckDB's) in `FOREIGN_NAMES` with a fix.
Implement it or add it to M2-06's unsupported table with a reason, and tick it off:

- [ ] `trim_start`, `trim_end` (see "Carried over")
- [ ] `reverse`
- [ ] `concat_ws(sep, …)` (DuckDB and PostgreSQL), instead of KQL's `strcat_delim`
- [ ] `repeat(s, n)`, instead of KQL's `strrep`
- [ ] `count_of` (KQL's `countof`; plain and `kind=regex`; named arguments are `DS2011` today, so
      decide first how the regex mode is spelled, e.g. a separate function or a positional
      argument)
- [ ] `replace_regex` (matches `replace_string`); DuckDB's `regexp_replace` in `FOREIGN_NAMES`
- [ ] `strcmp`: probably unsupported, since `<` and `>` already compare strings; decide
- [ ] byte length beside `length` in characters: KQL's `string_size`, DuckDB's `octet_length`;
      pick one name by D-077
- [ ] `url_encode`, `url_decode` (`url_encode_component` / `url_decode` in current KQL; check)
- [ ] `to_base64`, `from_base64` (DuckDB), instead of KQL's `base64_encode_tostring`,
      `base64_decode_tostring`
- [ ] `sha256`, `md5` (DuckDB), instead of KQL's `hash_sha256`, `hash_md5`; KQL's `hash`, whose
      values are KQL-specific, goes into the unsupported table
- [ ] `index_of_regex` (KQL's `indexof_regex`)
- [ ] Not in KQL's list, but common in SQL: left and right padding (DuckDB's `lpad`, `rpad`) and
      `split_part`. Add them if they fit, or hand them to a new task.

## Acceptance criteria
- [ ] Every function added has catalog docs, an example, and golden cases for its happy path, a
      null argument and a wrong-type argument.
- [ ] Every candidate is either implemented or in the unsupported table with a reason.
- [ ] LANGUAGE.md §7 lists each new function, marking any ≠ KQL behaviour.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from KQL review, 2026-11; changed by D-077) Add `trim_start(s [, regex])` and
      `trim_end(s [, regex])`, source first like `trim`, with the regex defaulting to whitespace,
      the method flag set (`s.trim_start()`), and the same argument-order warning as `trim`
      (`DS2104`). Mark them
      ≠ KQL in LANGUAGE.md §7.
- [ ] (from D-077, via M2-06) Name new functions by D-077 (snake_case; for example KQL's
      `countof` → `count_of`), set the method flag by its rule, and add each
      KQL name that differs to the old-name table (`FOREIGN_NAMES`, functions only). Write calls in
      method form where the flag is set.
- [ ] (from M2-70) Lower each new function by D-094: a DataFusion built-in when it cannot fail on
      any value and its results match LANGUAGE.md exactly (add it to `lower.rs::BUILTINS`, add edge
      cases to `tests/cases/functions/builtins/` on values DataFusion cannot fold, and a property in
      `builtin_props.rs`); otherwise a span-carrying UDF. Check DataFusion's source for
      Postgres-style errors first (`sqrt` and `power` fail where we return `NaN`/`inf`), and its
      plan rewrites (`simplify`, `preimage`, ordering rules: `ln` fails while planning a sorted
      filter, `starts_with` against a literal becomes `LIKE`); pin those in `plan_rewrites.dstest`.

## Follow-ups
