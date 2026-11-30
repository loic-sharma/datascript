# M2-39 — snake_case in docs, catalog examples, editor and web content

**Status:** todo
**Depends on:** M2-37, M2-38
**Crates:** `datascript-compiler` (catalog examples only); docs; `editors/vscode`; `web/`
**Diagnostic codes:** none

## Goal
Everything a user reads shows snake_case names that match what DataScript produces after M2-37
(generated names) and M2-38 (fixture columns and examples): README.md, the docs, the function
catalog's examples shown in hover and completion, editor snippets and web UI content. After this
task the repo reads one way.

Part 3 of 3 of the move to snake_case naming (planned 2026-11-29). It runs last so result tables
in the docs show the final generated names and fixture columns.

## Scope
- **README.md.** The opening example (`topCustomers` → `top_customers`, `customerId` →
  `customer_id`), the `ds run -e …` example and its output table, and the diagnostic sample.
  Regenerate the shown output by running the commands, not by hand; the query must stay
  identical to `examples/top_customers.ds` and `tests/cases/examples/readme.dstest` (M2-38).
- **Docs snippets and result tables.** `docs/LANGUAGE.md` (§2 examples, §3.2 join paragraph,
  §6.2 roles example), `docs/TESTING.md` (sample case, fixture list, render summary line),
  `docs/DIAGNOSTICS.md` (sample diagnostic; the `customerId` → `customerId1` rename example),
  `docs/ARCHITECTURE.md` (RenderSpec example `series`), `docs/WEB_UI_WIRE.md` and
  `docs/WEB_UI.md` (column names inside example payloads, never the keys), and
  `editors/vscode/README.md`. Find them with
  `git grep -nE '\b[a-z]+[A-Z][a-zA-Z0-9]*\b' -- README.md docs editors/vscode/README.md` and
  sort hits into DataScript names (rename) and JSON keys, TypeScript or Rust identifiers and
  product names such as `macOS` (keep). Also check `docs/design/` (the static mock shows a
  `columns available here: orderId, customerId, …` note).
- **Planning docs still `todo`.** Rename DataScript snippets in task files whose status is still
  `todo` when this runs (at planning time: M2-07's formatter examples, M2-25's example, M7-03's
  example), so their goldens start out snake_case. Leave `done` task files and DECISIONS.md
  history alone.
- **Function catalog examples.** `crates/datascript-compiler/src/builtins.rs` examples shown in
  hover and completion use camelCase columns (M2-38 already renamed the fixture names
  `customerId` and `orderId`; the rest remain: `take_any(customerName)`, `isnull(shippedAt)`,
  `strcat(firstName, " ", lastName)`, `datetime_diff("day", shippedAt, orderedAt)`). Rename
  them, and check operator docs in `ide/` and any did-you-mean or quick-fix text that builds a
  name. Update the IDE and LSP tests that assert those strings.
- **Editor snippets.** `editors/vscode/snippets/datascript.code-snippets` placeholders are
  already lowercase (`name`, `total`, `column`, `key`); confirm, and keep any new placeholder
  snake_case. The LSP's own completion snippets (`let ${1:name} = …`) likewise.
- **Web UI content.** Sample data in `web/e2e/workspace.spec.ts` (`orderId,customerId,…` CSV
  headers) and `web/src/workspace/__tests__/paths.test.ts`, the design-system gallery's code sample (`web/src/gallery/GalleryPage.tsx`), and any
  Scratchpad or starter template (none existed on 2026-11-29; check again, since M4-15/M4-32 may
  add some). Re-bless Playwright visual baselines only if the change is visible in them; say in
  the PR which baselines changed and why.
- **Out of scope.** JSON wire keys (`rowLimit`, `sourceCount`, …: camelCase on purpose,
  WEB_UI_WIRE.md, and D-047 for RenderSpec), TypeScript and Rust identifiers, `spikes/` and `docs/spikes/` (archived; the DataFusion
  spike's `col("customerId")` note is about camelCase on purpose), and user data.

## Acceptance criteria
- [ ] No camelCase `let` name remains in examples or docs:
      `git grep -nE 'let [a-z]+[A-Z]' -- examples docs README.md ':!docs/DECISIONS.md' ':!docs/tasks/M2-3[789]-*' ':!docs/spikes'` finds
      only `done` task files.
- [ ] `git grep -nwE 'orderId|customerId|signupDate|topCustomers|customerId[0-9]' -- README.md docs editors web ':!docs/DECISIONS.md' ':!docs/tasks/M2-3[789]-*' ':!docs/spikes'`
      finds only `done` task files.
- [ ] `git grep -nwE 'Column[0-9]+|ColumnName|ColumnOrdinal|Count' -- README.md docs editors web ':!docs/DECISIONS.md' ':!docs/tasks'`
      finds no column-name uses (wire keys like `resultCount` don't match `-w`).
- [ ] The README's `ds run -e` output matches what the command prints when this task lands.
- [ ] Catalog examples are snake_case: `git grep -nE 'examples\(&\[[^]]*[a-z][A-Z]' -- crates/datascript-compiler/src/builtins.rs`
      finds nothing.
- [ ] `cargo test --workspace`, `npm test` and the Playwright suite in `web/`, and the VS Code
      tests pass.

## Carried over
- [ ] (from M2-38) M2-38 already renamed the docs blocks that tests read with `include_str!`: the
      DS1001 sample at the top of `docs/DIAGNOSTICS.md`, and the two sample cases plus the
      fixture list in `docs/TESTING.md`. Every other docs hit (TESTING.md's `render:` summary
      line, DIAGNOSTICS.md's `customerId1` example, …) is still this task's.
- [ ] (from M2-38) `web/src/editor/__tests__/datascriptLanguage.test.ts` and
      `web/src/workspace/__tests__/diagnosticMapping.test.ts` also use `customerId`, and so do
      `web/e2e/cell-editing.spec.ts` and `workspace.spec.ts`. They aren't named in Scope, but
      the `web` acceptance grep finds them.
- [ ] (from M2-38) Run the VS Code E2E suite (`npm run test:e2e` in `editors/vscode`). M2-38
      renamed `test/workspace/orders.csv` and the queries in `trusted.test.ts` and
      `untrusted.test.ts`, but couldn't run the suite: the cloud session's network blocked the
      VS Code download.

## Follow-ups
