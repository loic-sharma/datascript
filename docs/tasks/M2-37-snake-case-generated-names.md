# M2-37 — snake_case generated column names

**Status:** done — generated names are snake_case (`column_1`, `count`, `column_name`/`column_ordinal`/`data_type`), D-072, and `summarize count` help suggests `count()`.
**Depends on:** M1-13
**Crates:** `datascript-compiler`, `datascript-tests`, `datascript-cli` (tests), `datascript-lsp`
(tests), `editors/vscode` (E2E test)
**Diagnostic codes:** none. Help text on existing codes changes; no new code is needed. If one
turns out to be needed, stop and ask for a block (D-018).

## Goal
Every column name the compiler makes up is snake_case, so DataScript has one naming convention
for generated names. This is a deliberate break from KQL, which uses PascalCase:

| Today (KQL) | After | Made by |
|---|---|---|
| `Column1`, `Column2`, … | `column_1`, `column_2`, … | unnamed `project`/`extend` expressions, unnamed `summarize` items that are not a bare aggregate call (`sum(a) * 2`), unnamed `by` keys that read zero or several columns |
| `Count` | `count` | the `count` operator |
| `ColumnName`, `ColumnOrdinal`, `DataType` | `column_name`, `column_ordinal`, `data_type` | `getschema` |

Already snake_case and unchanged: unnamed aggregates (`sum_amount`, `sum_`, `count_`) and
`describe`'s columns (`column_name`, `column_type`, …). Names that follow the user's columns are
unchanged too: an unnamed `by` key that reads one column (`bin(ts, 1h)` → `ts`) and `join`
collision renames (`name1`, `name2`, `DS1007`).

This supersedes the PascalCase half of D-062 and the `Column1` naming in D-040. Why: one
convention everywhere, consistent with `describe`, `output`'s summary columns (M2-25) and the
unnamed aggregate names, so a user never has to remember which operator family a column came
from. `getschema`'s `column_name` now matches `describe`'s.

Part 1 of 3 of the move to snake_case naming (planned 2026-11-29). M2-38 renames the test
fixture columns and the examples; M2-39 updates docs, editor and web content.

## Scope
- **Compiler.** `crates/datascript-compiler/src/binder/ops.rs` (`format!("Column{generated}")`,
  `count_columns`, `getschema_columns`, and the doc comments on `Naming::Generated` and the
  summarize naming function) and the fallback name in `plan.rs` (`hir::Op::Count`). Check
  `datascript-datafusion` lowering for any name it builds itself rather than reading from the
  plan (for example `getschema`'s Arrow schema) and change it too. Update `hir.rs`'s doc comment
  on `Op::Count`.
- **`column_1`, with an underscore** (decided in PR review, 2026-11-29). `read_csv(...,
  header = false)` already names its columns `column_1`, `column_2`, … (DataFusion's default,
  `tests/cases/sources/reader_csv_options.dstest`), so every column without a name is spelled
  the same way, whether the reader or the binder named it. Generated names keep skipping names
  already taken, so `extend a + 1` after a headerless three-column CSV gives `column_4`; add a
  `.dstest` case for that. Derived names keep their collision suffix without an underscore
  (`sum_amount1`, D-040); the decision says why the two differ (a suffix on a derived name versus
  a position in a generated one). Document the reader's `column_1` names in LANGUAGE.md §3.1 or
  §3.3, since they are not written down today.
- **A column named `count` must stay usable.** `count` is a contextual keyword (LANGUAGE.md §1.1,
  D-013): an operator name only after `|`, and an aggregate only when called. A quick check on
  `main` (renaming `Count` to `count` by hand) showed `| where count > 5`, `| project count,
  c2 = count * 2`, `| sort by count asc`, `| extend y = count + 1`,
  `| summarize s = sum(count), n = count() by count` all work, so no parser change or quoting is
  expected. `describe`'s output already has a `count` column, and `project-rename n = count`,
  `distinct count`, `top 1 by count`, `project-away count` and `render … with (ycolumns = count)`
  work on it today. Add `.dstest` cases (`tests/cases/operators/count/`) that pin this after `| count`:
  - `| count | where count > 5`, `| count | project count`, `| count | extend c2 = count * 2`,
    `| count | sort by count asc`, `| count | summarize sum(count) by count`;
  - `| count | count` (the input already has a `count` column; the output is one `count`
    column);
  - `| count | summarize count` gives `DS2005` ("column `count` is not aggregated"). Its help
    today suggests `sum(count)` or `by count`; add that `count()` counts rows, since a user who
    writes `summarize count` most likely forgot the parentheses;
  - `| summarize count` with no `count` column gives `DS1001` today with no help. Add help that
    suggests `count()` (a help change only, same code).
  If any case fails, fix the parser or binder in this task and record why in the decision.
- **Messages that name the old columns.** Hover and completion docs (`ide/mod.rs` says the
  `count` operator's column is `Count`; check `getschema`'s doc too), function and operator docs
  in the catalog, and any help or did-you-mean text that suggests or produces `Column1`, `Count`
  or the `getschema` names. `git grep -nwE 'Column[0-9]+|ColumnName|ColumnOrdinal|DataType|Count'`
  in `crates/` lists them (ignore Arrow's `DataType` type and the `Count` AST variants).
- **Spec and decision.**
  - LANGUAGE.md §3.2: the `project`, `extend`, `count` and `getschema` rows use the new names,
    each marked **≠ KQL** with the new decision's number. `describe`'s row: `column_type` is "as
    `getschema`'s `data_type`".
  - LANGUAGE.md §3.3: rewrite the "Generated column naming convention (D-062)" bullet: generated
    column names are snake_case, always; new operators follow it (≠ KQL). Add that `let` names
    and column names in examples, docs and suggested fixes are snake_case, while user columns are
    never renamed (`by`-key and join-collision names keep following the user's names). Replace
    the `Column1` mentions.
  - DECISIONS.md: a new entry (the next free D-number when this lands; D-072 at planning time)
    that supersedes D-062's PascalCase half and D-040's `Column1`, says why (above), and says it
    is ≠ KQL: KQL queries that read `Count`, `Column1` or `ColumnName` need renaming when pasted.
    Quote the old KQL names only in DECISIONS.md: LANGUAGE.md's ≠ KQL marks say "KQL uses
    PascalCase here" without spelling the names, so the acceptance greps stay clean.
    Add a one-line "superseded in part by D-0xx" note to D-040 and D-062; leave their text
    otherwise as history.
  - If M2-25 (`output`) is still `todo`, update its "lowercase, not KQL's PascalCase … naming
    exception" note to point at the new decision (it is no longer an exception).
- **Tests.** Unit tests in the binder for each generated name. Re-bless the affected `.dstest`
  cases (`DS_BLESS=1 cargo test -p datascript-tests`) and hand-edit queries that read the old
  names (`where Count > 5`, `project ColumnName`). Update Rust tests that assert the old names:
  `crates/datascript-cli/tests/{cli,notebook,repl}.rs`, `crates/datascript-lsp/tests/lsp.rs`,
  and `editors/vscode/test/e2e/suite/trusted.test.ts` (M2-38 also edits that file).
- **Out of scope.** JSON wire keys (camelCase: WEB_UI_WIRE.md, and D-047 for RenderSpec), Rust and TypeScript
  identifiers, user data, and the fixture columns (`orderId`, `customerId`, M2-38).

## Acceptance criteria
- [x] `git grep -nwE 'Column[0-9]+|ColumnName|ColumnOrdinal' -- ':!docs/DECISIONS.md' ':!docs/tasks' ':!spikes'`
      finds nothing.
- [x] `git grep -nE '(^|[^A-Za-z_]|\\n)Count([^A-Za-z0-9_]|$)' -- tests editors 'crates/*/tests/**'`
      (not `-w`, which misses `"\nCount\n"` in Rust strings; 41 hits on 2026-11-29) finds only the `Operator::Count` AST variant in
      `datascript-syntax` tests and user-written text such as `ytitle="Count"` in
      `tests/cases/render/piechart_explicit.dstest`. In `crates/*/src`, the only remaining
      `Count`/`DataType` uses are AST/HIR variants, Arrow's `DataType`, and comments that are not
      column names (such as `datascript-server/src/ws.rs`'s "Count target-cell …").
- [x] `from 'orders.csv' | count` gives one `long` column named `count`, and the `count` cases
      in Scope pass as `.dstest` cases, including `| count | where count > 5`.
- [x] `getschema` returns `column_name: string, column_ordinal: long, data_type: string`.
- [x] `project a + 1` gives `column_1`; a second unnamed expression gives `column_2`; an input
      column already named `column_1` makes the generated one skip to the next free name, and
      `extend` over a headerless three-column CSV gives `column_4`.
- [x] The new decision is in DECISIONS.md, D-040 and D-062 point to it, and LANGUAGE.md §3.2 and
      §3.3 state the convention with ≠ KQL marks.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the VS Code E2E suite pass. (All pass locally except the VS Code E2E suite, which
      is left to CI: see Follow-ups.)

## Carried over

## Follow-ups
- Informational: the VS Code E2E suite (`trusted.test.ts`, `'count\nlong\n-----\n    2\n'`) was
  updated by hand and is left to CI; the cloud session cannot download VS Code. The column is the
  same width as before, so only the header text changed.
- Informational: the `count` column needed no parser change; every case in Scope passes as written
  (D-072).
