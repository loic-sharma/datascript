# M2-75 — Lower functions that cannot fail to DataFusion built-ins

**Status:** todo
**Depends on:** M2-74
**Crates:** `datascript-datafusion`, `datascript-tests`
**Diagnostic codes:** none.

## Goal
D-045 lowers every scalar function to a span-carrying UDF, so a runtime error points at its
expression. For functions that can never fail, that buys nothing and costs a kernel we maintain.
Lower those to DataFusion's built-ins **only** when the built-in cannot fail, neither on a value nor
while DataFusion plans the query, and its results are exactly LANGUAGE.md's, also after DataFusion's
plan rewrites (`simplify`, `preimage`, ordering/`ExprProperties` rules). Pin each one so a
DataFusion upgrade that changes it fails loudly.

Split from closed PR #115; reference implementation in `513fb8c`
(`git fetch origin pull/115/head`): `lower.rs::BUILTINS`, `src/builtin_props.rs`,
`tests/cases/functions/builtins/`. Review it as new code.

## What the reference found (verify, don't trust)
- **Candidates that held up:** `tolower`, `toupper` (`lower`/`upper` match `str::to_lowercase` /
  `to_uppercase`), `strlen` (`character_length`, returns `Int32`, cast to `long`), `floor`, `ceiling`,
  `exp`, the operators `contains` and `endswith` (`_cs` and `!` forms; case-insensitive ones compare
  `lower()`ed operands), and the lowercasing in `=~`, `!~`, `in~`, `!in~`.
- **`floor`:** comparisons are rewritten into range tests on the argument (`preimage`). A review
  thought `floor(x) == -0.0` wrongly matches `0.5`; it doesn't (`0.0 == -0.0` in IEEE) and results
  matched the kernel. Keep the pinning cases.
- **Must stay ours:** `sqrt` (fails on a negative; we give `NaN`), `pow` (fails on `0 ^ negative`; we
  give `inf`), `log`/`log10` (DataFusion's `ln`/`log10` ordering rules fail while planning a filter
  over input sorted by them: "Input range of LN contains out-of-domain values", DS4002 at the wrong
  span), `startswith` (against a literal it is rewritten to `LIKE`, compiled to a regex that can
  fail), `replace_string`, `round`, `strcat`, datetime functions, regex functions, conversions,
  checked arithmetic.
- **D-045 is wrong about features:** `datafusion` depends on `datafusion-functions` with default
  features, so the string/unicode/math sets were always compiled in. Naming
  `string_expressions`, `unicode_expressions`, `math_expressions` costs +0.3 KB of wasm. Doing so
  adds lock-only `Cargo.lock` entries (`datafusion-sql`, `datafusion-functions-nested`, …) from a
  weak feature reference; confirm with `cargo tree` they are not built.

## Scope
1. `pub(crate) const BUILTINS` in `lower.rs` is the record, with the excluded functions and why in
   its doc comment. Delete the kernels it replaces.
2. A lowering test: each `BUILTINS` function lowers with none of our UDFs, every other scalar
   function with one (plain `CASE`/`IS NULL`/`coalesce` expressions and `now()` excepted).
3. Golden cases in `tests/cases/functions/builtins/`, **blessed on the old kernels before the
   switch and unchanged after it**, on values DataFusion cannot fold (a `case` over `id`): Unicode
   case mapping, final sigma, `ß`, dotted `İ`, combining marks, emoji, empty and null strings,
   `NaN`, `±inf`, `-0.0`.
4. `plan_rewrites.dstest`: each built-in in a `where`, compared with literals, over input sorted
   by it, and string operators against literals containing `_`, `%`, `\`, regex metacharacters
   and non-ASCII.
5. Property tests (`builtin_props.rs`, `proptest`) comparing each built-in with the Rust standard
   library, bit for bit for reals, against columns **and** literals.
6. A decision entry (next free `D-` number) amending D-045; ARCHITECTURE.md and TESTING.md updated.

## Acceptance criteria
- [ ] Every golden case passes unchanged except the new ones.
- [ ] Gaps the reference did not test: string inputs as `LargeUtf8` and `Utf8View` (Parquet may
      produce view types); built-ins inside `summarize ... by` keys, `join` keys and `sort` (more
      plan rewrites); nulls in every argument position.
- [ ] Gotcha: the code-coverage test fails if a golden case newly covers a code still in its
      `ALLOWLIST` (the reference hit this with `DS4002` while a broken case was blessed).
- [ ] wasm size measured before and after (`wasm-release`, gzip -9), reported in the PR.
- [ ] `cargo fmt --all`, clippy, `cargo test --workspace`, the wasm32 checks pass.

## Follow-ups
