# Tasks

One file per unit of work. Each task should fit in a single focused agent session.

**How to use this** (also in [AGENTS.md](../../AGENTS.md)):

1. Pick a `todo` task whose dependencies are all `done`.
2. Set it to `in-progress` here *and* in the task file. Work on branch `task/<id>-<slug>`.
3. When finished, set it to `done` here *and* in the task file (with a one-line summary in the task
   file). Hand every follow-up to an owner: either add `- [ ] (from <id>) …` to the owning task's
   "Carried over" section, or create a new task file with an index row. The "Carried over" items in
   your own task file are part of your scope.
4. Found extra work? Add a new task file with the next free id in that milestone and a row below.
   Don't grow the current task.

Statuses: `todo` · `in-progress` · `done` · `blocked` (say why in the task file).

Tasks that share no dependency edge can run in parallel sessions as long as they do not edit the
same files; check the active conflict notes below.

Two shared files are touched by many tasks:
- **This index.** Status-only conflicts in the table are expected when parallel branches merge.
  Resolve them by keeping every row's newest status.
- **The diagnostic code registry.** Each task allocates codes only from the block named in its task
  file (D-018, [DIAGNOSTICS.md](../DIAGNOSTICS.md#error-code-ranges)).

## M0 — Foundation

| ID | Task | Depends on | Status | Parallel with |
|---|---|---|---|---|
| [M0-01](M0-01-workspace-scaffold.md) | Workspace scaffold and CI | — | done | |
| [M0-02](M0-02-diagnostics-core.md) | Diagnostics core | M0-01 | done | M0-04 |
| [M0-03](M0-03-golden-test-harness.md) | Golden test harness | M0-01, M0-02 | done | M0-04 |
| [M0-04](M0-04-test-fixtures.md) | Test fixture datasets | M0-01 | done | M0-02, M0-03 |
| [M0-05](M0-05-datafusion-wasm-spike.md) | Spike: DataFusion on wasm32 | M0-01 | done | M0-02, M0-03, M0-04 |

## M1 — Core language + CLI

| ID | Task | Depends on | Status | Parallel with |
|---|---|---|---|---|
| [M1-01](M1-01-lexer.md) | Lexer | M0-02, M0-03 | done | M1-04 |
| [M1-02](M1-02-parser.md) | Parser and syntax tree | M1-01 | done | M1-04 |
| [M1-03](M1-03-syntax-diagnostics.md) | Syntax diagnostics quality pass | M1-02 | done | M1-05 and later |
| [M1-04](M1-04-types-function-catalog.md) | Type system and function catalog | M0-02 | done | M1-01, M1-02 |
| [M1-15](M1-15-walking-skeleton.md) | Walking skeleton: one query through every layer | M1-02, M1-04, M0-04, M0-05 | done | M1-03 |
| [M1-18](M1-18-parser-long-input.md) | Parser: long and deep input | M1-03 | done | M1-20, M1-23, M1-05 and later |
| [M1-19](M1-19-parser-grammar-recovery.md) | Parser: grammar fixes and recovery | M1-18 | done | M1-20, M1-23, M1-05 and later |
| [M1-20](M1-20-lexer-literal-fixes.md) | Lexer and literal fixes | M1-03 | done | M1-18, M1-19, M1-21, M1-23 |
| [M1-21](M1-21-syntax-fix-correctness.md) | Syntax suggestions that produce valid code | M1-18 | done | M1-19, M1-20, M1-23 |
| [M1-22](M1-22-syntax-diagnostics-coverage.md) | Syntax diagnostics: more habits and style fixes | M1-21, M1-19 | done | M1-23, M1-05 and later |
| [M1-23](M1-23-type-system-fixes.md) | Type system and catalog fixes | M1-04 | done | M1-18…M1-22 |
| [M1-24](M1-24-from-keyword.md) | Require `from` at the start of a query | M1-22 | done | M1-23 |
| [M1-25](M1-25-from-diagnostics.md) | `from` mistakes and statement starts | M1-24 | done | M1-23, M1-05 and later |
| [M1-05](M1-05-binder.md) | Binder core and expression checking | M1-15, M1-24 | done | M1-03 |
| [M1-16](M1-16-operator-schemas-joins.md) | Binder: operator schemas, column naming, joins | M1-05 | done | M1-03, M1-17 |
| [M1-17](M1-17-source-resolution-capabilities.md) | Binder: source resolution and capability pass | M1-05 | done | M1-03, M1-16 |
| [M1-06](M1-06-logical-plan-ir.md) | Logical plan IR and `explain` | M1-16, M1-17 | done | M1-03 |
| [M1-07](M1-07-engine-api.md) | Engine API and Session | M1-06 | done | M1-03, M1-10 |
| [M1-08](M1-08-datafusion-sources.md) | DataFusion: sources and schemas | M1-07, M0-04, M0-05 | done | M1-10 |
| [M1-09](M1-09-datafusion-lowering.md) | DataFusion: lowering and execution | M1-08 | done | M1-10 |
| [M1-10](M1-10-render-operator.md) | `render` operator semantics | M1-16, M1-06 | done | M1-14 |
| [M1-11](M1-11-cli.md) | CLI: check, run, explain | M1-09 | done | |
| [M1-12](M1-12-repl.md) | REPL | M1-11 | done | |
| [M1-13](M1-13-m1-acceptance.md) | M1 acceptance and polish | M1-03, M1-10, M1-11, M1-12, M1-14, M1-18…M1-25 | done | |
| [M1-14](M1-14-lints.md) | Warning lints | M1-16 | done | M1-06…M1-12 |

## M2 — Language breadth

| ID | Task | Depends on | Status |
|---|---|---|---|
| [M2-01](M2-01-tabular-operators.md) | Remaining tabular operators: `sample`, `project-reorder`; errors for `lookup` and `as` (D-093) | M1-13, M2-13, M2-54 | todo |
| [M2-02](M2-02-parse-operator.md) | `parse` operator | M1-13, M2-13 | todo |
| [M2-03](M2-03-dynamic-type.md) | `dynamic` type: representation, literals, access, sources | M1-13, M2-13 | done |
| [M2-04](M2-04-make-series.md) | `make-series` | M2-03, M2-35, M2-13, M2-54 | blocked |
| [M2-05](M2-05-user-defined-functions.md) | User-defined functions | M1-13, M2-09, M2-13, M2-54 | todo |
| [M2-06](M2-06-function-library.md) | Function library: aggregates, aggregate filters (D-088), `arg_max(x, *)`, unsupported functions | M1-13, M2-13, M2-54 | todo |
| [M2-07](M2-07-formatter.md) | Formatter (`ds fmt`): engine, pipeline layout, spacing, comments, LSP | M1-13 | todo |
| [M2-08](M2-08-error-explanations.md) | Long-form error explanations | M1-13, M2-13 | todo |
| [M2-09](M2-09-schema-overrides.md) | Reader schema overrides | M1-13, M2-13 | todo |
| [M2-10](M2-10-decimal-guid.md) | `decimal` and `guid` types | M1-13, M2-13, M2-54 | todo |
| [M2-11](M2-11-streaming-run.md) | Stream results in `ds run` | M1-13 | done |
| [M2-12](M2-12-runtime-source-errors.md) | Name the file in runtime read errors | M1-13, M2-13 | todo |
| [M2-13](M2-13-task-contract-fixes.md) | Fix task contracts and diagnostic code blocks | M1-13 | done |
| [M2-14](M2-14-spec-code-mismatches.md) | Spec/code mismatches from the docs review | M1-13 | done |
| [M2-15](M2-15-golden-run-gaps.md) | Golden `run` coverage gaps | M1-13 | done |
| [M2-16](M2-16-cli-repl-test-gaps.md) | CLI and REPL integration test gaps | M2-11 | done |
| [M2-17](M2-17-sumif-overflow-message.md) | `sumif` overflow names `sum` instead of `sumif` | M2-15 | done |
| [M2-18](M2-18-calendar-year-range-min.md) | `calendar::year_range` panics on `i64::MIN` year | M2-15 | done |
| [M2-19](M2-19-trailing-commas.md) | Trailing commas in lists | M1-13 | done |
| [M2-20](M2-20-conversion-diagnostics.md) | Conversions that can never succeed | M1-13, M2-54 | todo |
| [M2-21](M2-21-division-by-zero-guard-help.md) | `DS4003` help: guard the divisor per row | M1-13 | done |
| [M2-22](M2-22-csv-sniffing.md) | CSV sniffing | M1-13, M2-13 | todo |
| [M2-23](M2-23-describe-operator.md) | `describe` operator | M1-13, M2-13 | done |
| [M2-24](M2-24-excel-reader.md) | Excel reader | M1-13, M2-09, M2-13 | todo |
| [M2-25](M2-25-output-operator.md) | `output` operator: syntax, writers, CLI | M1-13, M2-13 | todo |
| [M2-26](M2-26-writer-functions.md) | `output`: writer functions, options and compression | M2-25, M2-27 | todo |
| [M2-27](M2-27-output-parquet-safety.md) | `output`: Parquet, self-overwrite check and read-back check | M2-25 | todo |
| [M2-28](M2-28-excel-writer.md) | Excel writer | M2-24, M2-26 | todo |
| [M2-29](M2-29-engine-datafusion-integration-tests.md) | Engine and DataFusion integration tests | M2-15 | done |
| [M2-30](M2-30-compiler-harness-ci-test-gaps.md) | Golden harness, CI and testing-docs gaps | M2-32 | done |
| [M2-31](M2-31-cli-repl-test-improvements.md) | CLI and REPL bug fixes and test hygiene | M2-16, M3-07 | done |
| [M2-32](M2-32-compiler-ide-bug-fixes.md) | Compiler, IDE and diagnostics bug fixes from the test audit | — | done |
| [M2-33](M2-33-json-reader-arrow-json.md) | Custom JSON/NDJSON reader with `arrow.json` columns | M1-13, M2-13 | done |
| [M2-34](M2-34-json-read-diagnostics.md) | Accurate `DS3008` diagnostics for JSON/NDJSON errors | M2-33 | todo |
| [M2-35](M2-35-dynamic-functions.md) | `dynamic` functions (`parse_json`, `split`, `make_list`, …) | M2-03, M2-54, M2-63 | todo |
| [M2-36](M2-36-mv-expand.md) | `mv-expand` operator | M2-03, M2-54, M2-63 | todo |
| [M2-37](M2-37-snake-case-generated-names.md) | snake_case generated column names (`column_1`, `count`, `column_name`) | M1-13 | done |
| [M2-38](M2-38-snake-case-fixtures-examples.md) | snake_case test fixture columns and examples | M1-13 | done |
| [M2-39](M2-39-snake-case-docs-editor-web.md) | snake_case in docs, catalog examples, editor and web content | M2-37, M2-38 | done |
| [M2-40](M2-40-categorical-chart-datetime-x.md) | Categorical charts (`columnchart`, `barchart`, `piechart`) fall back to non-`string` typed x-axis columns | M1-10, M4-03 | done |
| [M2-41](M2-41-dynamic-generated-names.md) | Generated names for `dynamic` member and index access | M2-03 | todo |
| [M2-42](M2-42-snake-case-function-names.md) | snake_case function names, method flags and source-first `trim` (D-077) | M1-13, M2-13 | todo |
| [M2-43](M2-43-operator-names.md) | Operator names: snake_case string operators (`starts_with`), `get-schema`; pipe operators keep hyphens (D-079) | M2-42 | todo |
| [M2-44](M2-44-method-calls.md) | Method calls `a.f(x)`: syntax and binding (both forms accepted) | M2-43 | todo |
| [M2-45](M2-45-method-call-ide.md) | IDE support for method calls | M2-54 | todo |
| [M2-46](M2-46-output-caches-hosts.md) | `output`: cache clearing and long-lived hosts | M2-25 | todo |
| [M2-47](M2-47-writer-columns-timestamps-json-array.md) | `output`: `force_quote`, `timestamp_format` and JSON arrays | M2-26 | todo |
| [M2-48](M2-48-formatter-wrapping.md) | Formatter: width-driven wrapping inside a stage | M2-07 | todo |
| [M2-49](M2-49-infix-string-operators.md) | String operators: one case rule (`~` ignores case), `has_any` (D-085) | M2-54 | todo |
| [M2-50](M2-50-string-functions.md) | String functions | M2-06 | todo |
| [M2-51](M2-51-datetime-math-functions.md) | Datetime and math functions | M2-06 | todo |
| [M2-52](M2-52-row-generators.md) | Row generators: `range`, `datatable`, `print` | M1-13, M2-09, M2-13, M2-54 | todo |
| [M2-53](M2-53-union-withsource.md) | `union withsource = <col>` | M1-13, M2-13, M2-54 | todo |
| [M2-54](M2-54-method-call-one-form.md) | Method calls: one form per function, and the migration | M2-44 | todo |
| [M2-55](M2-55-make-series-charts.md) | Charts for `make-series` output | M2-04 | blocked |
| [M2-56](M2-56-udf-ide.md) | IDE support for user-defined functions | M2-05 | todo |
| [M2-57](M2-57-conversion-runtime-errors.md) | Conversions that fail on a value: runtime errors and `try_` versions (D-089) | M2-20, M2-54 | todo |
| [M2-58](M2-58-window-functions.md) | Window functions (D-090) | M2-06, M2-54 | todo |
| [M2-59](M2-59-native-nested-types.md) | Nested types, part 1: parameterized `Type` and Arrow mapping (D-091) | M2-03, M2-54 | todo |
| [M2-60](M2-60-date-type.md) | `date` type (D-092) | M1-13, M2-13, M2-54 | todo |
| [M2-61](M2-61-time-formats-literals.md) | Time formats and literals: strftime, `parse_datetime`, no `tick` (D-086) | M2-51 | todo |
| [M2-62](M2-62-time-zones.md) | Time zones: `utc_to_local`, `local_to_utc` (D-087) | M2-51 | todo |
| [M2-63](M2-63-nested-types-scan-access.md) | Nested types, part 2: native scan, field access and indexing (D-091) | M2-59 | todo |
| [M2-64](M2-64-nested-types-comparisons-json.md) | Nested types, part 3: comparisons, write-back and JSON inference (D-091) | M2-63 | todo |
| [M2-65](M2-65-numeric-widths.md) | Integer and float columns keep their width (Q-012) | M1-13, M2-13, M2-54 | blocked |
| [M2-66](M2-66-frontend-bug-fixes-and-test-gaps.md) | Frontend, diagnostics, and harness bug fixes and test gaps | M2-32 | done |
| [M2-67](M2-67-datafusion-udf-udaf-and-runtime-fixes.md) | DataFusion UDF/UDAF bug fixes and runtime execution test gaps | M2-29 | done |
| [M2-68](M2-68-engine-sources-sandbox-and-printer-tests.md) | Engine, DataFusion sources, sandbox, and printer test gaps | M2-29, M4-19 | done |
| [M2-69](M2-69-cli-repl-pty-and-edge-tests.md) | CLI and interactive TTY REPL test gaps | M2-31 | done |

## M3 — Editor experience

| ID | Task | Depends on | Status |
|---|---|---|---|
| [M3-01](M3-01-lsp-diagnostics.md) | LSP core and diagnostics | M1-13 | done |
| [M3-02](M3-02-lsp-completion-hover.md) | LSP completion, hover, signature help | M3-01 | done |
| [M3-03](M3-03-lsp-navigation-fixes.md) | LSP quick fixes, navigation, semantic tokens | M3-01, M2-13 | done |
| [M3-04](M3-04-vscode-extension.md) | VS Code extension | M3-01 | done |
| [M3-05](M3-05-vscode-run.md) | VS Code Run CodeLens with CLI-style output | M3-04 | done |
| [M3-06](M3-06-vscode-results-panel.md) | VS Code results panel (grid and charts) | M3-05, M4-09, M4-03, M2-13 | done |
| [M3-07](M3-07-repl-column-completion.md) | REPL column completion | M3-02 | done |
| [M3-08](M3-08-lsp-test-gaps.md) | LSP integration test gaps | M3-05 | done |
| [M3-09](M3-09-vscode-e2e-gaps.md) | VS Code extension E2E test gaps | M3-05 | done |
| [M3-10](M3-10-lsp-vscode-test-improvements.md) | LSP and VS Code test improvements | M3-08, M3-09 | done |
| [M3-11](M3-11-shared-arrow-column-helper.md) | Shared Arrow schema column-mapping helper across LSP and server | M3-06, M4-10 | todo |
| [M3-12](M3-12-vscode-panel-sort-export.md) | VS Code results panel: Sort in query and Export full result (D-066) | M3-06, M4-14 | todo |
| [M3-13](M3-13-lsp-protocol-and-concurrency-tests.md) | LSP Arrow runner, concurrency, and handler resilience test gaps | M3-10 | done |
| [M3-14](M3-14-vscode-webview-trust-and-grammar-tests.md) | VS Code extension security, webview bridge, unit suite, and grammar tests | M3-06, M3-10 | done |

## M4 — Local web UI

| ID | Task | Depends on | Status |
|---|---|---|---|
| [M4-08](M4-08-notebook-stitcher.md) | Notebook `StitchedProgram` & `DS1085` | M1-13, M2-13 | done |
| [M4-13](M4-13-notebook-parser-serializer.md) | `.dsnb` notebook parser & lossless serializer | M1-13, M2-13 | done |
| [M4-12](M4-12-sandbox-hardening.md) | Path sandbox hardening & `DS3007` | M1-13, M2-13 | done |
| [M4-01](M4-01-server-api.md) | Local server foundation (`ds ui`): sign-in, CSP, prefs, check & schema | M4-08, M4-12 | done |
| [M4-20](M4-20-workspace-files-api.md) | Local server (`ds ui`): workspace files API (list, read, create, atomic save) | M4-01, M4-13 | done |
| [M4-10](M4-10-server-streaming.md) | Local server (`ds ui`): WS streaming runs & row-limit helper | M4-01, M4-20 | done |
| [M4-21](M4-21-web-scaffold-runtime.md) | Web UI: scaffold, `Runtime` & save queue (v1) | M4-01, M4-20, M2-13 | done |
| [M4-22](M4-22-web-design-system.md) | Web UI: design direction & design system (v1) | M4-21 | done |
| [M4-02](M4-02-web-frontend.md) | Web UI: workspace shell & auto-save (v1) | M4-21, M4-22 | done |
| [M4-15](M4-15-web-cell-editing.md) | Web UI: Markdown cells, cell reordering & cell-kind switching (v1) | M4-02, M4-24 | done |
| [M4-32](M4-32-web-live-checking.md) | Web UI: DataScript syntax highlighting & live notebook checking (v1) | M4-15 | done |
| [M4-09](M4-09-web-results-grid.md) | Web UI: cell execution, virtualized Arrow grid & multi-result tabs | M4-32, M4-10 | done |
| [M4-14](M4-14-export-full-result.md) | Export full result (server & UI) | M4-09 | done |
| [M4-03](M4-03-web-charts.md) | Charts from `RenderSpec` (Apache ECharts) | M4-09, M1-10 | done |
| [M4-04](M4-04-web-schema-completion.md) | Web UI: Contextual Inspector — Result Profiler & Source Schema | M4-09 | done |
| [M4-33](M4-33-web-ide-completion.md) | Web UI & Server: IDE completion, hover & signature help | M4-32, M3-02, M2-13 | done |
| [M4-05](M4-05-web-shortcuts-polish.md) | Web UI: Command Mode, Command Palette & Quick Open | M4-09, M4-03, M4-04, M4-33, M4-16, M4-17 | done |
| [M4-16](M4-16-web-file-management.md) | Web UI: safe file & folder management | M4-02, M4-10, M4-20 | done |
| [M4-17](M4-17-web-tabs-outline.md) | Web UI: tab pinning, Outline & Scope | M4-09, M4-04 | done |
| [M4-06](M4-06-notebook-cli-lsp.md) | `.dsnb` notebooks in CLI (`ds run`/`ds check`) and LSP / VS Code | M4-08, M4-13, M3-01, M3-02 | done |
| [M4-07](M4-07-web-output-cache.md) | Web UI: local output cache across reloads *(optional for M4 "done")* | M4-09, M4-03 | done |
| [M4-11](M4-11-precise-upstream-blocking.md) | Notebooks: block a cell run only on the upstream `let`s it uses | M4-08, M4-10 | done |
| [M4-18](M4-18-notebook-commonmark-blocks.md) | `.dsnb` scanner: lazy list continuation and multi-line HTML blocks | M4-13 | done |
| [M4-19](M4-19-sandbox-fd-object-store.md) | Handle-based sandboxed `ObjectStore` (TOCTOU defense) | M4-12 | done |
| [M4-23](M4-23-server-body-limit.md) | Local server: align JSON body limit with `MAX_EDITABLE_FILE_BYTES` | M4-20 | done |
| [M4-24](M4-24-web-shell-hooks-refactor.md) | Web UI: extract workspace shell state into focused hooks | M4-02 | done |
| [M4-25](M4-25-server-text-files.md) | Local server: text file detection, reading and saving | M4-20 | done |
| [M4-26](M4-26-web-text-file-tabs.md) | Web UI: plain text file tabs | M4-25 | done |
| [M4-27](M4-27-web-markdown-file-tabs.md) | Web UI: Markdown file tabs | M4-26, M4-15 | done |
| [M4-28](M4-28-web-data-file-tabs.md) | Web UI: data file tabs (temporary, run on open) | M4-09 | done |
| [M4-29](M4-29-web-large-file-guard.md) | Web UI: size cap or warning for large text, Markdown and data files | M4-26, M4-27, M4-28 | done |
| [M4-30](M4-30-web-hook-integration-tests.md) | Web UI: `renderHook` unit tests for workspace hooks | M4-24 | done |
| [M4-31](M4-31-server-text-file-followups.md) | Local server: text file watcher & listing performance follow-ups | M4-25 | done |
| [M4-34](M4-34-windows-sandbox-handle-opens.md) | Windows handle-relative sandboxed opens (`SandboxedObjectStore`) | M4-19 | done |
| [M4-35](M4-35-web-file-management-followups.md) | Web UI & server: file management follow-ups | M4-16 | done |
| [M4-36](M4-36-web-file-tree-keyboard.md) | Web UI: keyboard navigation in the File Explorer | M4-16, M4-05 | done |
| [M4-37](M4-37-web-multi-window-rename-sync.md) | Web UI & server: multi-window rename tab remapping & file-identity case check | M4-35 | done |
| [M4-38](M4-38-server-security-dos-and-wire-tests.md) | Local server security, Windows FFI, DoS guards, and wire-contract tests | M4-37 | done |
| [M4-39](M4-39-web-ui-e2e-and-accessibility-tests.md) | Web UI Playwright E2E, accessibility, and CI test gaps | M4-36, M4-37 | done |
| [M4-40](M4-40-web-ui-unit-and-component-tests.md) | Web UI Vitest unit and component test gaps | M4-36, M4-37 | done |
| [M4-41](M4-41-web-design-token-contrast-and-baselines.md) | Web UI WCAG AA color-contrast polish & Linux visual baselines | M4-39 | in-progress |

## M5 — In-browser runtime (WASM)

| ID | Task | Depends on | Status |
|---|---|---|---|
| [M5-01](M5-01-wasm-build.md) | Build the engine for wasm32 | M1-13, M2-13 | done |
| [M5-02](M5-02-wasm-js-api.md) | JS/TS API (`@datascript/wasm`) | M5-01, M3-02, M4-08, M4-13, M2-13 | todo |
| [M5-03](M5-03-wasm-playground.md) | WASM runtime adapter and playground | M5-02, M4-02, M4-09, M4-14, M4-03, M4-04, M4-33, M2-13 | todo |
| [M5-04](M5-04-parity-tests.md) | CLI ↔ WASM parity tests | M5-02 | todo |
| [M5-05](M5-05-wasm-module-test-gaps.md) | WASM compiler/engine JS-boundary, parity, and release-bundle test gaps | M5-01 | done |

## M6 — Release readiness

| ID | Task | Depends on | Status |
|---|---|---|---|
| [M6-01](M6-01-reference-docs.md) | Language reference and docs site | M2-08, M5-03, M2-13, M6-04 | todo |
| [M6-02](M6-02-packaging.md) | Packaging and releases | M1-13, M2-13, M3-04, M4-02, M5-02 | todo |
| [M6-03](M6-03-sql-backend.md) | Second backend: SQL emitter | M1-13 | todo |
| [M6-04](M6-04-core-docs-refresh.md) | Bring the core docs in line with the code | M2-13, M2-14 | todo |

## M7 — Data access and embedding

| ID | Task | Depends on | Status |
|---|---|---|---|
| [M7-01](M7-01-https-sources.md) | HTTPS sources | M1-13, M2-13 | todo |
| [M7-02](M7-02-cloud-object-stores.md) | S3, GCS and Azure sources | M7-01 | todo |
| [M7-03](M7-03-python-package.md) | Python package | M2-11, M2-13, M7-05 | todo |
| [M7-04](M7-04-c-api.md) | C API | M2-11, M2-13, M7-05 | blocked |
| [M7-05](M7-05-in-memory-host-tables.md) | In-memory host tables on a live session | M2-13 | todo |

## M8 — Desktop app

| ID | Task | Depends on | Status |
|---|---|---|---|
| [M8-01](M8-01-desktop-spike.md) | Spike: Tauri 2 window over the in-process `ds ui` server | M4-09, M4-14 | done |
| [M8-02](M8-02-server-service-layer.md) | Server: request/response service layer *(optional for Phase 1)* | M4-16 | todo |
| [M8-03](M8-03-desktop-scaffold.md) | `datascript-desktop` scaffold | M8-01 | todo |
| [M8-05](M8-05-desktop-workspace-lifecycle.md) | Desktop: welcome screen, folder picker and recent workspaces | M8-03 | todo |
| [M8-04](M8-04-desktop-window-state.md) | Desktop: remember window size and position | M8-05 | todo |
| [M8-06](M8-06-desktop-native-bridge.md) | Desktop: native bridge, downloads and external links | M8-05 | todo |
| [M8-07](M8-07-desktop-file-associations.md) | Desktop: open `.dsnb` and `.ds` files from the OS | M8-05, M8-06 | todo |
| [M8-08](M8-08-desktop-packaging-macos-windows.md) | Desktop packaging: macOS and Windows (unsigned) | M8-05 | todo |
| [M8-09](M8-09-desktop-packaging-linux.md) | Desktop packaging: Linux (AppImage and `.deb`) | M8-08 | todo |
| [M8-10](M8-10-desktop-signing.md) | Desktop: code signing, notarization and final icons | M8-07, M8-08, M6-02 | todo |
| [M8-11](M8-11-desktop-tests.md) | Desktop tests | M8-05, M8-07 | todo |
| [M8-12](M8-12-desktop-ipc-runtime.md) | Desktop: `TauriRuntime` over IPC *(optional)* | M8-02, M8-15, M8-06, M8-07, M8-11, M4-14 | todo |
| [M8-13](M8-13-desktop-webview2-install.md) | Desktop: WebView2 install mode on Windows | M8-08 | todo |
| [M8-14](M8-14-desktop-graceful-close.md) | Desktop: closing windows without losing unsaved work | M8-06 | todo |
| [M8-15](M8-15-server-transport-neutral-runs.md) | Server: transport-neutral streaming runs and exports *(optional for Phase 1)* | M8-02 | todo |
| [M8-16](M8-16-desktop-menus.md) | Desktop: native menus and shortcuts | M8-06, M8-14, M4-05 | todo |
| [M8-17](M8-17-desktop-auto-update.md) | Desktop: auto-update | M8-10, M8-14, M8-16, M6-02 | todo |

## Web, server, and desktop guardrails

Every M8 task, and any `web/` or `datascript-server` task, follows these guardrails (keeping a later
switch to IPC cheap):

1. The UI talks to the engine only through `Runtime` (`web/src/runtime/`). No `fetch` or
   `WebSocket` elsewhere.
2. Native features go through the optional `runtime.host` bridge, never through desktop-only HTTP
   endpoints.
3. No important UI state in origin-keyed browser storage (`localStorage`, IndexedDB); keep it in
   server prefs or OS config/cache storage.
4. New server features put their logic outside the axum handlers (in M8-02's service layer once it
   exists), so handlers stay thin.
5. UI changes follow [M4-22's design checklist](M4-22-web-design-system.md#design-checklist).

## Active sequencing and conflict notes

- **Parallel tracks:** Milestones M2–M8 are largely independent tracks (language, editor, web, wasm,
  desktop) that can run in parallel. Keep `wasm32` compatibility (checked in CI) intact on every
  track. M3 and M4 landed ahead of M2: where an M2 task adds something the editor or web UI must
  show, its "Carried over" section says so. Where the language spec is silent, behaviour follows
  SQL/DuckDB expectations (D-083, amending D-014).
- **M2 renames & method calls (`M2-42`–`M2-45`, `M2-54`):** Carry out D-077/D-079 in strict order:
  `M2-42` (snake_case functions, `day_of_week` per D-084) → `M2-43` (operator names; pipe operators
  keep hyphens) → `M2-44` (method-call syntax/binding, both forms accepted; rewrites only retired
  `DS0113` cases) → `M2-54` (one form per function and repo-wide migration) → `M2-45` (IDE support).
  `M2-42`, `M2-43`, and `M2-54` each rewrite most `.dstest` files; do not run tasks that add/edit
  many golden cases alongside them (including `M2-07`/`M2-48`, `M2-59`, `M2-60`, `M2-63`; `M2-07`
  and `M2-48` also should not run alongside `M2-44`). Any open branch that adds `.dstest` cases
  (including `M2-07`/`M2-48` formatter cases) must apply the same rewrite when it rebases. Tasks
  adding or changing functions/operators (`M2-01`, `M2-04`–`M2-06`, `M2-10`, `M2-20`, `M2-35`,
  `M2-36`, `M2-49`, `M2-52`, `M2-53`, and through `M2-06` also `M2-50`/`M2-51`) wait for `M2-54`.
- **Parser & `Type` overlaps:**
  - `M2-01`, `M2-02`, `M2-04`–`M2-07`, `M2-09`, `M2-25`, `M2-36`, `M2-44`, `M2-47`–`M2-49`,
    `M2-52`–`M2-54`, `M2-61` all touch `datascript-syntax` — run them one at a time (`M2-49` edits
    only the lexer/parser, not the catalog, so it waits only on `M2-54` and can run alongside
    catalog-only tasks like `M2-50`/`M2-51`; `M2-07`/`M2-48` add a formatter module over
    `SyntaxKind` rather than editing `grammar.rs`).
  - `M2-09` builds the shared `name: type` parser list; `M2-05` and `M2-52` wait for it and reuse it.
  - `M2-59` touches every user of `Type`, and `M2-60` and `M2-63` change how files are read and
    re-bless many golden files: run one at a time and not alongside `M2-42`, `M2-43`, or `M2-54`.
    (`M2-65` is `blocked` on Q-012.)
- **Sources, readers, writers & DataFusion errors:**
  - `M2-09`, `M2-12`, `M2-22`, `M2-24`–`M2-28`, `M2-46`, `M2-47`, `M7-01`, and `M7-02` touch source
    resolution or reader/writer catalogs (`source::READERS`, `is_glob`, `SourceRef::for_path`,
    DataFusion sources) — run one at a time or keep each to its own modules.
  - `M2-12` and `M2-34` both edit `crates/datascript-datafusion/src/errors.rs` — run one at a time.
  - `M2-46` and `M2-27` both touch `datascript-engine`'s run path — prefer one at a time.
- **M2 safe parallel pairs:**
  - `M2-35` (catalog + DataFusion UDFs) and `M2-36` (parser, binder, plan, lowering) can run in
    parallel once `M2-54` and `M2-63` land.
  - `M2-50` and `M2-51` can run in parallel once `M2-06` lands; after `M2-51` lands, `M2-61` and
    `M2-62` can run in parallel with each other (and with `M2-50`) — each edits `builtins.rs` and
    `catalog.rs`, so whichever lands second rebases.
- **M7 embedding:** `M7-03` and `M7-04` both wait for `M7-05` (in-memory host tables); once `M7-04`
  is unblocked, `M7-03` and `M7-04` can run in parallel.
- **M8 desktop & server:** Phase 1 is a Tauri 2 shell running `datascript-server` in-process with
  the existing `web/` UI over `ServerRuntime` (D-080); IPC `TauriRuntime` (`M8-12`) is optional.
  `M8-02` and `M8-15` must not run alongside other tasks editing `datascript-server` handlers or
  `ws.rs` (`M3-11`, `M8-03`, `M8-06`, `M8-07`). Run `M8-05` before `M8-07` (both route windows/files;
  `M8-07` also waits on `M8-06`). `M8-06`, `M8-07`, `M8-14`, and `M8-16` edit `web/` wiring
  (`WorkspaceShell.tsx`), so run them one at a time and not alongside other `web/` tasks editing the
  same file. macOS and Windows come first; Linux packaging (`M8-09`) is lower priority; signing
  (`M8-10`) and auto-update (`M8-17`) are last.
