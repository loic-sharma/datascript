# M4-18 — `.dsnb` scanner: lazy list continuation and multi-line HTML blocks

**Status:** done — closed CommonMark scanner divergences in `datascript_compiler::notebook` with §5.2–5.3 lazy list continuation (including popped-list interruption rules and §2.2 physical-column tab expansion), §4.6 HTML blocks (types 1–7) with serializer closing for unclosed types 1–5, bounded §5.1 blockquote lazy-continuation tracking, updated `WEB_UI.md §2`, and unit/boundary/proptest coverage.
**Depends on:** M4-13
**Crates:** `datascript-compiler`
**Diagnostic codes:** none

## Goal
Close the two known CommonMark divergences in `datascript_compiler::notebook`'s lightweight
line-based scanner so `.dsnb` parsing matches GitHub and VS Code Markdown rendering on lazy list
continuations and multi-line HTML blocks.

## Scope
- **Lazy list continuation (CommonMark §5.2)**: keep an open list item active across unindented
  paragraph lazy-continuation lines (`- item\ncontinued\n  ```ds`) so a subsequent 2–3 space
  indented `ds` fence stays inside the list item rather than splitting into a DataScript cell.
- **Multi-line HTML blocks (CommonMark §4.6)**: track opaque HTML blocks (at minimum multi-line
  HTML comments `<!--\n```ds\n...\n```\n-->`, plus standard CommonMark HTML block types) so
  commented-out or HTML-wrapped `ds` fences stay Markdown and do not execute as live DataScript
  cells.
- **Serializer boundary safety**: update `serialize` / `serialize_with_base` (and `WEB_UI.md §2`
  if unclosed HTML comments append a closing `-->` before following cells) so round-trip and
  property-test invariants continue to hold for every input.

## Acceptance criteria
- [x] Unit tests verifying `- item\ncontinued\n  ```ds\n  x\n  ``` ` parses as one Markdown cell
      and round-trips without `:literal` escaping.
- [x] Unit tests verifying `<!--\n```ds\nfrom 'a.csv'\n```\n-->` parses as one Markdown cell and
      round-trips cleanly, including when an unclosed `<!--` precedes another cell.
- [x] Existing `.dsnb` fixture and `proptest` suites in `crates/datascript-compiler/tests/notebook.rs`
      pass with lazy-continuation and HTML-block lines added to `line_strategy()`.
- [x] `datascript-compiler` still passes `cargo check --target wasm32-unknown-unknown` with zero
      new runtime dependencies.

## Carried over
- [x] (from M4-13) Close the two CommonMark scanner divergences noted in
      `crates/datascript-compiler/src/notebook/mod.rs`: lazy list continuation lines and
      multi-line HTML blocks (`<!-- ... -->`, etc.).

## Follow-ups
