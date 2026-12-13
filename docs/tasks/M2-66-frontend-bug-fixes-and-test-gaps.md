# M2-66 — Frontend, diagnostics, and harness bug fixes and test gaps

**Status:** done — Fixed UTF-8 panics in `wildcard_match` and `Binder::bad_pattern`, malformed multi-dot/trailing-dot `timespan(...)` literals, `arrow_only` handling in `join`/`union`/`distinct *`, mixed-type `null in`/`between` ICE, `reader_source` sandbox check order, `doubled_quotes` autofix, and stale first-engine section handling in `bless`, and closed all scoped frontend, diagnostics, IR, proptest, snapshot, and runner test gaps.
**Depends on:** M2-32
**Crates:** `datascript-syntax`, `datascript-diagnostics`, `datascript-compiler`, `datascript-tests`
**Diagnostic codes:** none (fixes and tests for existing codes only; D-018).

## Goal
Fix five critical frontend bugs uncovered by the December 2026 test-gap audit (two UTF-8 panics,
one silent literal misparse, and two `DS9001` ICE / broken-plan paths), fix two high-severity
autofix and sandbox-ordering gaps, and close the remaining test gaps across `datascript-syntax`,
`datascript-diagnostics`, `datascript-compiler`, and `datascript-tests`.

## Scope

### Critical bug fixes with regression tests
- [x] **UTF-8 panic in `project-away` wildcard matching (`wildcard_match`).**
      In `crates/datascript-compiler/src/binder/ops.rs` (`wildcard_match`), slicing
      `&name[first.len()..name.len() - last.len()]` happens *before* `if !name.ends_with(last)`,
      panicking on multi-byte UTF-8 column names (e.g., `project-away *x` on `['café']` or
      `['価格']`). Check `name.ends_with(last)` before slicing. Add unit tests in
      `binder/ops.rs` (`wildcard_match("*x", "café")`, `wildcard_match("a*z", "a日本語")`,
      `wildcard_match("*é", "café")`) and a golden `check` case in
      `tests/cases/operators/project_away/`.
- [x] **UTF-8 panic and miscomputed span in `DS3009` glob error reporting (`Binder::bad_pattern`).**
      In `crates/datascript-compiler/src/binder/sources.rs` (`Binder::bad_pattern`),
      `glob[position..]` indexes directly as a byte offset even though `glob::PatternError::pos`
      is a character index, panicking on non-ASCII glob paths (e.g., `from '日[a.csv'`). Convert
      the character index safely (update the `SourceError::BadPattern { position }` doc comment in
      `crates/datascript-compiler/src/source.rs` to match, and handle verbatim `@'...'` / escaped
      strings cleanly). Add a unit test in `binder_tests.rs` and golden `check` cases for both
      `from '日[a.csv'` (panic) and `from 'café/日[a.csv'` (span offset) in `tests/cases/sources/`.
- [x] **Silent wrong semantics in multi-dot `timespan(...)` literals.**
      In `crates/datascript-syntax/src/literal.rs` (`short_timespan` + `fraction_of`),
      `number.split_once('.')` and `fraction_of`'s `.filter(u8::is_ascii_digit)` silently drop
      extra dots so `timespan(1.2.3s)` evaluates to `1.23s` and `timespan(..s)` evaluates to `0s`
      with no diagnostic. Reject malformed multi-dot / dot-only / trailing-dot bodies with
      `DS0003`. Add unit tests in `literal.rs` and a golden `syntax` case in `tests/cases/lexer/`
      covering `timespan(1.2.3s)`, `timespan(..s)`, `timespan(1.s)`, and `timespan(-1.2.3m)`.
- [x] **Missing `DS2008` / broken plans for `arrow_only` columns in `join`, `union`, and `distinct *`.**
      - `crates/datascript-compiler/src/binder/join.rs` (`join_key`): `Type::Error.common(_)`
        returns `Some(Type::Error)` without emitting a diagnostic, yielding `Op::Error` with 0
        diagnostics and triggering a `DS9001` ICE in `plan.rs`.
      - `crates/datascript-compiler/src/binder/ops.rs` (`bind_union`): `existing.ty.common(column.ty)`
        silently merges `arrow_only` (`Type::Error`) with any scalar type, emitting an invalid
        `Union` plan with no `DS2003`/`DS2008`.
      - `crates/datascript-compiler/src/binder/ops.rs` (`bind_distinct`): `distinct *` rejects
        `Type::Dynamic` but admits `arrow_only` columns into `PlanNode::Distinct`.
      Emit the appropriate diagnostics (`DS2008`/`DS2003`) in all three operators and add
      `binder_tests.rs`, `plan_tests.rs`, and golden `check`/`explain` cases using
      `parquet_nested_unsupported.parquet`.
- [x] **Untyped `null` on LHS of `in` / `between` with mixed-type RHS causes `DS9001` ICE.**
      In `crates/datascript-compiler/src/binder.rs` (`in_list` and `between`), `null in (1, 'a')`,
      `null !in (1, 'a')`, and `null between (1 .. 'a')` pass `operators::binary` against
      `Type::Null`, then hit `ty.common(...) -> None -> Type::Error` and return `ExprKind::Error`
      with zero diagnostics, failing `plan.rs` with `DS9001`. Emit `DS2003` and add golden
      `check` + `explain` cases (including valid `null in (null)` and `null between (null .. null)`).

### High-priority fixes and test gaps
- [x] **Sandbox check order in `Binder::reader_source`.**
      In `crates/datascript-compiler/src/binder/sources.rs`, call `sandbox_rejects_or_pending`
      before `format_unsupported` (`DS4001`), matching `path_source`, so sandboxed
      `read_parquet('/etc/passwd')` under restricted `Capabilities` emits `DS3007` instead of
      leaking `DS4001`. Add a unit test in `binder_tests.rs`.
- [x] **Broken `MachineApplicable` autofix in `doubled_quotes` (`DS0117`).**
      In `crates/datascript-syntax/src/parser/targeted.rs` (`doubled_quotes`), `'''a'` and `''''`
      produce syntactically invalid fixes because `text.replace("''", "\\'")` rewrites the
      opening quote. Fix the replacement logic and add `mode: syntax` golden cases in
      `tests/cases/errors/syntax/` for `'''a'`, `''''`, `@'a''"b'`, and `'a'"b"`.
- [x] **`JsonReport::to_diagnostics` validation and fallback tests.**
      In `crates/datascript-diagnostics/tests/render.rs`, test `JsonError::InvalidOffset` (past
      EOF and splitting a UTF-16 surrogate pair), `JsonError::OverlappingEdits`,
      `JsonError::Display`, locationless unknown `file: Some(...)`, and `UNKNOWN_FILE` when
      `Span.file` is missing from `SourceMap` (`crates/datascript-diagnostics/src/json.rs`).
- [x] **IR serde, span checks, and `extract_aggregates` coverage.**
      Extend `crates/datascript-compiler/src/plan_tests.rs` (`README_LIKE` and `check_expr`) so
      all `PlanNode`/`ExprKind`/`Value` variants (`PlanNode::Describe`, `ExprKind::DynamicField`,
      `ExprKind::DynamicIndex`, `ExprKind::In`, `ExprKind::Between`, `ExprKind::Unary`,
      `Value::Dynamic`) plus `QueryPlan.render` (`RenderSpec`) and `QueryPlan.render_span` are
      round-tripped and span-checked (updating `query.render.is_none()` in
      `every_node_and_expression_has_a_span_in_the_source` to validate `render_span` when `render`
      is `Some`). Add golden `explain` and `run` cases for post-aggregate `take_any(d).k`,
      `sum(x) between (1 .. 10)`, and `-sum(x)` (`crates/datascript-compiler/src/plan.rs`).
- [x] **Zero-column tables (`project-away *`).**
      Add golden `check` and `run` cases for `from t | project-away *` followed by `count`,
      `getschema`, `distinct *`, unknown column `DS1001` (`"there are no columns at this point"`),
      and `render card` (`DS5002`).

### Medium and low test gaps
- [x] **`parser_props.rs` proptest blind spots and linear-time guard.**
      Include lowercase `"from"` in `fragment()`, validate `secondary` and `help.suggestion.edits`
      spans on char boundaries, instrument `Parser` with a `#[doc(hidden)]` or test-only step
      counter to add a non-ignored deterministic linear-time check alongside the ignored
      wall-clock test in `crates/datascript-syntax/tests/parser_props.rs`, and assert
      `apply_suggestions` never panics on fuzzed trees (in `crates/datascript-tests`, or via a
      small local edit-application helper in `parser_props.rs` since `datascript-tests` depends on
      `datascript-syntax`).
- [x] **Literal edge cases.**
      Add unit tests in `crates/datascript-syntax/src/literal.rs` and golden cases in
      `tests/cases/lexer/` for negative `datetime` offsets (`-05:00`), year `0000`, trailing dot
      (`datetime(2024-01-01T00:00:00.)`), and malformed escapes `\u{}`, `\u{D800}`, unclosed
      `\u{1F60`, and >6-digit `\u{0000001}`.
- [x] **Diagnostic renderer snapshots.**
      Add `insta` snapshots in `crates/datascript-diagnostics/tests/render.rs` for secondary-only
      diagnostics across two files, overlapping primary + secondary labels on one line, multiline
      `help`/`note` indentation, and ANSI-colored `Warning` and `Info` output.
- [x] **Multi-engine `.dstest` runner integration test.**
      Add a two-driver test in `crates/datascript-tests/tests/runner.rs` exercising shared
      `---- expected`, per-engine `---- expected[<engine>]`, `[engine]` failure labels, and
      multi-engine bless splitting.
- [x] **Low-risk fallback branches.**
      Add compact unit tests for `cap_errors` with `file == None` (`collection.rs`), `Span::new`
      reversed-offset swapping and `Span::to` (`span.rs`), `DS2102` overflow folding and `DS2103`
      long/multiline first key (`lints.rs`), and empty `caps.formats` / `~` notes
      (`binder/sources.rs`).

## Acceptance criteria
- [x] Every bug fix above has a regression test that fails before the fix and passes after.
- [x] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and
      `cargo check -p datascript-syntax -p datascript-compiler --target wasm32-unknown-unknown`
      pass.

## Follow-ups
- Handed to [M2-67](M2-67-datafusion-udf-udaf-and-runtime-fixes.md): `from t | project-away * | distinct *` passes `check` and `explain`, but fails at runtime in `datascript-datafusion` with `DS9001` (`Invalid argument error: must either specify a row count or at least one column`). `zero_columns_check.dstest` covers `distinct *` at check time; `zero_columns_run.dstest` covers `count` and `getschema` at run time.
