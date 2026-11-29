# M2-38 — snake_case test fixture columns and examples

**Status:** todo
**Depends on:** M1-13
**Crates:** `datascript-fixtures`, `datascript-tests`, `datascript-syntax`, and tests across the
workspace (`datascript-cli`, `datascript-compiler`, `datascript-datafusion`, `datascript-engine`,
`datascript-diagnostics`, `datascript-lsp`, `datascript-server`); `examples/`
**Diagnostic codes:** none

## Goal
The shared fixtures and the examples use snake_case column and `let` names, so every query a
user copies from the repo already follows the convention M2-37 sets (LANGUAGE.md §3.3). The
fixtures have three camelCase columns:

| File | Before | After |
|---|---|---|
| `orders.csv`, `orders.parquet`, `compressed/orders.{csv.gz,tsv.zst,dat}` | `orderId`, `customerId` | `order_id`, `customer_id` |
| `customers.csv` | `customerId`, `signupDate` | `customer_id`, `signup_date` |

Every other fixture column is already lowercase (`types.parquet`, `all_types.parquet`,
`events/*.ndjson`, `edge/`, `json/`, …). The rows do not change.

Part 2 of 3 of the move to snake_case naming (planned 2026-11-29). M2-37 changes generated
names; M2-39 updates docs, editor and web content.

## Scope
- **Regenerate, don't hand-edit.** The fixtures are written by the `datascript-fixtures` crate
  from a fixed seed (`tests/data/README.md`). Change the column names in
  `crates/datascript-fixtures/src/lib.rs` (the CSV headers and the Parquet field names) and in
  `crates/datascript-fixtures/tests/fixtures.rs`, run `cargo run -p datascript-fixtures`, and
  check `cargo test -p datascript-fixtures` (it fails if a committed file differs from the
  generator's output). The compressed files are derived from `orders.csv`, so they regenerate
  with it. Update `tests/data/README.md`'s tables and property text.
- **Rename every reference.** About 280 files mention `customerId`, 220 `orderId`, 8
  `signupDate` (2026-11-29). Most are `.dstest` cases; also Rust tests and doc comments in
  `datascript-cli` (including `src/repl/editor.rs` and `session.rs` tests),
  `datascript-compiler` (`binder_tests.rs`, `catalog_tests.rs`, `ide/tests.rs`, `render.rs`,
  `stitch_tests.rs`, `tests/notebooks/*.json`), `datascript-datafusion`, `datascript-engine`,
  `datascript-diagnostics` (tests and insta snapshots), `datascript-lsp`, `datascript-server`,
  `datascript-syntax` (`tests/ast.rs`, `examples/parse_bench.rs`) and `datascript-tests`
  (`src/schema.rs` docs). A word-boundary replace (`orderId` → `order_id`, `customerId` →
  `customer_id`, `signupDate` → `signup_date`, `customerId1`/`customerId2` →
  `customer_id1`/`customer_id2`) does most of it; then `DS_BLESS=1 cargo test -p
  datascript-tests` re-aligns expected tables (columns get wider) and re-run the insta
  snapshots. Rename synthetic schemas in unit tests too, so the repo reads one way, except
  where camelCase is the point of the test (for example `did_you_mean("CustomerID", …)` in
  `datascript-diagnostics/src/suggest.rs`, which tests case-insensitive matching).
- **Typo cases need hand edits.** Golden cases misspell the columns on purpose to exercise
  did-you-mean (`custmerId`, `custId`, `custid`, `right_customerId` in `DS1007` help). Rename
  them to the snake_case equivalent (`custmer_id`, `cust_id`, …) and check each case still
  produces the same diagnostic and suggestion; edit distances change, so a suggestion can
  appear or disappear. If one changes, adjust the typo so the case keeps testing what its
  comment says.
- **Help text that names fixture columns.** Parser help in
  `crates/datascript-syntax/src/parser/targeted.rs` uses `customerId` as its example
  (`summarize count() by customerId`, `project customerId, amount`, `join {table} on
  customerId`). Change it to `customer_id` here, since it appears in the same golden files this
  task re-blesses. (Catalog examples that use other camelCase names, `shippedAt` or
  `customerName`, are M2-39's.)
- **Examples.** `examples/orders.ds`, `examples/top_customers.ds` and
  `examples/sales_analysis.dsnb` read the fixtures and are run by tests
  (`tests/cases/examples/readme.dstest`, `crates/datascript-cli/tests/cli.rs`), so they must
  change here: rename the columns and the `let` names (`topCustomers` → `top_customers`,
  `enrichedOrders` → `enriched_orders`). Keep `readme.dstest` identical to the README example's
  query text; M2-39 updates README.md to match.
- **Coordinate with in-flight branches.** Any open branch that adds `.dstest` cases over the
  fixtures breaks after this lands. Check open PRs and task statuses before starting; land this
  between other tasks rather than alongside a large golden-test change if possible. The fix on
  the other branch is the same word-boundary replace plus a re-bless.
- **Out of scope.** Generated names (M2-37), docs prose and snippets (M2-39), JSON wire keys
  (D-047), Rust/TypeScript identifiers, and DECISIONS.md history (D-019 quotes the old README
  example; leave it).

## Acceptance criteria
- [ ] `cargo run -p datascript-fixtures` regenerates byte-identical files from the committed
      generator, and `cargo test -p datascript-fixtures` passes.
- [ ] `git grep -nwE 'orderId|customerId|signupDate|customerId[0-9]' -- tests crates examples`
      finds nothing except tests where camelCase is the point (each listed in the PR).
- [ ] No camelCase `let` name remains in `examples/`:
      `git grep -nE 'let [a-z]+[A-Z]' -- examples` finds nothing.
- [ ] Every renamed typo case still produces the diagnostic and suggestion its comment
      describes.
- [ ] `cargo run -p datascript-cli -- run examples/top_customers.ds` works.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace` and the wasm32 check for the
      core crates pass.

## Carried over

## Follow-ups
