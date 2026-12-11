# M2-50 — String functions

**Status:** todo
**Depends on:** M2-06
**Crates:** `datascript-compiler` (catalog, builtins), `datascript-diagnostics`, `datascript-datafusion` (UDFs), `datascript-tests`
**Diagnostic codes:** DS2285–DS2289 (types), DS4055–DS4056 (runtime) (D-018)

## Goal
Split from [M2-06](M2-06-function-library.md) (2026-12-11). Add the commonly used KQL string
functions DataScript does not have yet. Functions that return `dynamic` (`extract_all`,
`parse_url`, `parse_csv`, …) are not in this task; M2-35 owns them (see its "Carried over").

M2-51 also edits `builtins.rs` and `catalog.rs`. The two can run in parallel; whichever lands
second rebases.

## Scope
Candidate list, written at the split (2026-12-11). Confirm each against KQL's current
documentation, implement it or add it to M2-06's unsupported table with a reason, and tick it off:

- [ ] `trim_start`, `trim_end` (see "Carried over")
- [ ] `reverse`
- [ ] `strcat_delim`
- [ ] `strrep`
- [ ] `countof` (plain and `kind=regex`; named arguments are `DS2011` today, so decide first how
      the regex mode is spelled, e.g. a separate function or a positional argument)
- [ ] `replace_regex`
- [ ] `strcmp`
- [ ] `string_size` (bytes, beside `length` in characters)
- [ ] `url_encode`, `url_decode` (`url_encode_component` / `url_decode` in current KQL; check)
- [ ] `base64_encode_tostring`, `base64_decode_tostring`
- [ ] `hash_sha256`, `hash_md5` (and decide on KQL's `hash`, whose values are KQL-specific)
- [ ] `indexof_regex`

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

## Follow-ups
