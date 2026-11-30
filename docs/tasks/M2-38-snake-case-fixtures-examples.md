# M2-38 — snake_case test fixture columns and examples

**Status:** done
**Depends on:** M1-13
**Crates:** `datascript-fixtures`, `datascript-tests`, `datascript-syntax`, and tests across the
workspace (`datascript-cli`, `datascript-compiler`, `datascript-datafusion`, `datascript-engine`,
`datascript-diagnostics`, `datascript-lsp`, `datascript-server`); `examples/`; `editors/vscode`
(tests)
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
- **Rename every reference.** About 285 files mention `customerId`, 230 `orderId`, 10
  `signupDate` (2026-11-29). Most are `.dstest` cases; also Rust tests and doc comments in
  `datascript-cli` (including `src/repl/editor.rs` and `session.rs` tests),
  `datascript-compiler` (`binder_tests.rs`, `catalog_tests.rs`, `ide/tests.rs`, `render.rs`,
  `stitch_tests.rs`, `tests/notebooks/*.json`), `datascript-datafusion`, `datascript-engine`,
  `datascript-diagnostics` (tests and insta snapshots), `datascript-lsp`, `datascript-server`,
  `datascript-syntax` (`tests/ast.rs`, `examples/parse_bench.rs`) and `datascript-tests`
  (`src/schema.rs` docs), plus the catalog examples in
  `crates/datascript-compiler/src/builtins.rs` that name fixture columns (`dcount(customerId)`,
  `substring(orderId, 0, 3)`; its other camelCase examples are M2-39's). A word-boundary replace (`orderId` → `order_id`, `customerId` →
  `customer_id`, `signupDate` → `signup_date`, `customerId1`/`customerId2` →
  `customer_id1`/`customer_id2`) does most of it; then `DS_BLESS=1 cargo test -p
  datascript-tests` re-aligns expected tables (columns get wider) and re-run the insta
  snapshots. A word-boundary replace misses names glued to an escape in Rust strings
  (`"\norderId\n"` in `crates/datascript-cli/tests/repl.rs`); search for those separately.
  Rename synthetic schemas in unit tests too, so the repo reads one way, except
  where camelCase is the point of the test (for example `did_you_mean("CustomerID", …)` in
  `datascript-diagnostics/src/suggest.rs`, which tests case-insensitive matching).
- **Typo cases need hand edits.** Golden cases misspell the columns on purpose to exercise
  did-you-mean (`custmerId`, `custId`, `custid`, `ordrId`). Rename them to the snake_case
  equivalent (`custmer_id`, `cust_id`, `ordr_id`, …) and check each case still
  produces the same diagnostic and suggestion; edit distances change, so a suggestion can
  appear or disappear. If one changes, adjust the typo so the case keeps testing what its
  comment says. (`right_customerId` in `DS1007`
  help is built by the compiler from the column name, so re-blessing renames it.)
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
  query text; M2-39 updates README.md to match. Other golden cases also bind camelCase `let`
  names: `let topCustomers` in `tests/cases/operators/join/readme_example.dstest` and
  `tests/cases/plan/readme_example.dstest`, `let includeAll` in
  `tests/cases/lints/ds2102_not_constant.dstest`. Rename them, and user-chosen column names such
  as `avgPrice` (`tests/cases/plan/summarize.dstest`), in the same pass.
- **VS Code test workspace.** `editors/vscode/test/workspace/orders.csv` is a separate,
  hand-written fixture (`orderId,customerId,amount`), not generated by `datascript-fixtures`.
  Rename its header and the queries that use it: `editors/vscode/test/e2e/suite/trusted.test.ts`,
  `untrusted.test.ts` and `editors/vscode/test/grammar/queries.ds`. M2-37 also edits
  `trusted.test.ts`.
- **Coordinate with in-flight branches.** Any open branch that adds `.dstest` cases over the
  fixtures breaks after this lands. Check open PRs and task statuses before starting; land this
  between other tasks rather than alongside a large golden-test change if possible. The fix on
  the other branch is the same word-boundary replace plus a re-bless.
- **Out of scope.** Generated names (M2-37), docs prose and snippets (M2-39), JSON wire keys
  (D-047), Rust/TypeScript identifiers, and DECISIONS.md history (D-019 quotes the old README
  example; leave it).

## Acceptance criteria
- [x] `cargo run -p datascript-fixtures` regenerates byte-identical files from the committed
      generator, and `cargo test -p datascript-fixtures` passes.
- [x] `git grep -nwE 'orderId|customerId|signupDate|customerId[0-9]' -- tests crates examples editors/vscode`
      finds nothing except tests where camelCase is the point (each listed in the PR).
- [x] No camelCase `let` name remains in examples or tests:
      `git grep -nE 'let [a-z]+[A-Z]' -- examples tests crates` finds nothing.
- [x] Every renamed typo case still produces the diagnostic and suggestion its comment
      describes.
- [x] `cargo run -p datascript-cli -- run examples/top_customers.ds` works.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the VS Code E2E and grammar tests pass. (The grammar tests and `typecheck` pass. The
      E2E suite could not run in the cloud session: the VS Code download host was blocked. That
      check is handed to M2-39, which also has to pass the VS Code tests.)

## Carried over

## Follow-ups
- Notes (no owner needed): `did_you_mean("Customer_ID", …)` in
  `crates/datascript-diagnostics/src/suggest.rs` keeps a mixed-case input on purpose (it tests
  case-insensitive matching, distance 0 to `customer_id`). No did-you-mean suggestion changed
  after the typo renames (`custmer_id`, `cust_id`, `ordr_id`). The DS1001 sample at the top of
  `docs/DIAGNOSTICS.md` and the `mode: check` sample in `docs/TESTING.md` had to change here,
  because tests read them with `include_str!`. TESTING.md's `mode: run` sample (copied by hand in
  `datascript-engine`'s `table.rs` test) and its fixture list changed too, to stay consistent.
- The VS Code E2E suite and the docs/web remainder are handed to M2-39 under "Carried over".
