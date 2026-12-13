# Architecture

This document describes the target architecture. Tasks in [`tasks/`](tasks/README.md) build it
incrementally. When the code and this document disagree, fix one of them in the same change.

## Goals that shape the design

1. **One compiler, many surfaces.** CLI, REPL, LSP, local web UI, and WASM all call the same
   compiler API and get the same diagnostics.
2. **Editor-grade front end.** The parser must survive broken input (recovery), keep every byte
   (lossless tree, for formatting and LSP), and be fast enough to run on every keystroke.
3. **Engine independence.** Nothing above the engine boundary knows about DataFusion.
4. **Runs in the browser.** Core crates compile to `wasm32-unknown-unknown` with no threads,
   no filesystem, and no tokio.

## Crate graph

```
                    ┌──────────────────────────┐
                    │  datascript-diagnostics  │  Diagnostic, Span, SourceMap, renderers
                    └────────────▲─────────────┘
                                 │
                    ┌────────────┴─────────────┐
                    │    datascript-syntax     │  lexer, parser, CST (rowan), typed AST
                    └────────────▲─────────────┘
                                 │
                    ┌────────────┴─────────────┐
                    │   datascript-compiler    │◄───────────────────────────────────┐
                    └────────────▲─────────────┘  binder, types, functions,         │
                                 │                logical plan IR                   │
                    ┌────────────┴─────────────┐                       datascript-wasm-compiler
                    │    datascript-engine     │                       (small wasm-bindgen module)
                    └────────────▲─────────────┘                                    │
                                 │                                                  │
                    ┌────────────┴─────────────┐                                    │
                    │  datascript-datafusion   │  lowering IR → DataFusion          │
                    └────────────▲─────────────┘                                    │
           ┌─────────────────┬───┴─────────────┬───────────────────┐                │
   datascript-cli     datascript-lsp    datascript-server    datascript-wasm-engine │
   (ds binary, REPL)  (tower-lsp)       (axum, ds ui)        (wasm-bindgen)         │
                                                 │                   │              │
                                                 └──── web/ ─────────┴──────────────┘
                                                (shared TS front end)
```

Rules:

- `diagnostics`, `syntax`, `compiler` are **pure**. No I/O, no async, no DataFusion, no Arrow
  compute. They must `cargo check` for `wasm32-unknown-unknown`. CI enforces this.
- `compiler` may depend on `arrow-schema` (type definitions only, for the DataScript ↔ Arrow
  mapping and source schemas). It must not depend on `arrow-array` or any compute crate.
- `engine` may depend on `arrow-schema` / `arrow-array` (Arrow is the interchange format between
  engines and frontends), but not on DataFusion. It must `cargo check` for `wasm32-unknown-unknown`.
- Only `datascript-datafusion` depends on DataFusion. From M1-08 on, CI also runs
  `cargo check -p datascript-datafusion --no-default-features --features wasm --target wasm32-unknown-unknown`
  so the browser build cannot rot before M5.
- Frontends depend on `engine` and pick a backend at startup.

## Compilation pipeline

```
source text
  │  lex            (syntax)      tokens + lexical diagnostics
  ▼
  │  parse          (syntax)      lossless CST + syntax diagnostics (with recovery)
  ▼
  │  lower to AST   (syntax)      typed AST view over the CST (no allocation copy)
  ▼
  │  bind           (compiler)    resolve lets, sources, columns, functions; infer schemas;
  │                               type-check expressions → HIR + semantic diagnostics
  ▼
  │  plan           (compiler)    engine-neutral logical plan (relational algebra) + RenderSpec
  ▼
  │  lower          (backend)     IR → engine plan (DataFusion LogicalPlan)
  ▼
  │  execute        (backend)     stream of Arrow RecordBatches
  ▼
QueryResult { schema, batches, render: Option<RenderSpec>, diagnostics, truncated }
```

Each stage keeps going after errors where it can, so one run reports as many independent problems
as possible. A stage only runs if earlier stages produced a usable tree; binder errors on one
statement do not stop other statements from being checked.

### Syntax (`datascript-syntax`)

- Hand-written lexer and **recursive-descent parser**. Hand-written beats a generator here because
  error messages and recovery are the top priority.
- Lossless concrete syntax tree using [`rowan`](https://crates.io/crates/rowan) (as in
  rust-analyzer). Whitespace and comments are trivia tokens in the tree. That gives us the formatter,
  LSP ranges, and error recovery for free.
- A typed AST layer (`ast::WhereOp`, `ast::BinaryExpr`, …) wraps CST nodes.
- Parser output is always a tree, even for garbage input. Error nodes wrap what could not be
  parsed. Recovery points are `|`, `;`, and operator keywords at the start of a line.
- Keywords are contextual (LANGUAGE.md §1.1). The lexer emits identifiers; the parser checks the
  text where the grammar expects a keyword. The lexer is **context-free** (D-026): it never looks at
  the previous token. Hyphenated operator names (`project-away`) are joined by the parser from
  adjacent `ident` `-` `ident` tokens right after `|`. A context-free lexer keeps incremental
  relexing simple and matches what the TextMate grammar can do. The one lexer-level special case is
  the literal body of `datetime(...)` and `timespan(...)` (LANGUAGE.md §1).
- Positional rules that need no names or types are syntax errors, reported by the parser:
  `render` not last (`DS0120`), missing `;` between statements (`DS0106`).

### Semantics (`datascript-compiler`)

- **Types**: DataScript's own scalar types (see [LANGUAGE.md](LANGUAGE.md#5-types)) with a fixed
  mapping to Arrow types. The compiler reasons in DataScript types and backends map them.
- **Function catalog**: one registry describes every scalar and aggregate function: name,
  signatures, return-type rule, docs, examples. The binder, LSP completion/hover, and the generated
  docs all read it. Backends must say how they implement each function. A missing implementation
  is a compile-time diagnostic (`DS4001`), not a runtime panic.
- **Capabilities**: `Capabilities` (supported functions, join kinds, source formats, and
  `deviations`: semantic rules from LANGUAGE.md the backend knowingly does not follow, such as
  checked integer overflow, D-014) is a plain data type defined **in the compiler**. Engines return one; the compiler's capability pass checks the
  bound program against it and reports `DS4001` at the call site. Because the check is in the
  compiler, `check` in the LSP and WASM reports it too, without executing anything.
- **Schema discovery**: the compiler does not read files. It asks a `SchemaProvider` (implemented
  by the engine layer) for a source's schema, synchronously:
  `schema_of(source: &SourceRef) -> SchemaLookup`, where `SchemaLookup` is `Ready(Schema)`,
  `Failed(SourceError)`, or `Pending`. A file path, glob, `read_csv(...)` call, or host table name
  is a `SourceRef`. `Schema` is an `arrow_schema::Schema` already widened to DataScript types
  (LANGUAGE.md §5.1). `SourceError` is structured (`NotFound { nearby }`, `NoMatches`,
  `BadPattern`, `Conflict { column, first, second }`, `OutsideSandbox`, `Unreadable { file,
  problem }`) and carries no span; the binder turns it into the DS3xxx diagnostic at **every** place the source appears.
- **Source resolution** (D-022): schema lookups are async (they read files), but binding is sync.
  The binder never reads files: it asks the provider, which is a cache. On a miss the provider
  answers `Pending`; the binder gives that source the error type silently (no diagnostic, no
  cascade), keeps going, and lists it in `Analysis::pending_sources`. The session fetches every
  pending schema, fills the cache, and binds again. Because sources may only depend on constants
  (a non-constant path or reader option is `DS3006`), the first pass finds every source, so the
  loop normally ends after the second pass. A third pass that still has pending sources is a bug
  (`DS9001`). Name resolution, `let` handling and constant folding live in one place, the binder;
  there is no separate pre-pass that could disagree with it.
- **Binder output**: a typed HIR where every column reference is resolved and every expression
  has a type. The binder computes the output schema of each pipeline stage, which also drives
  column completion in the LSP.
- **Editor features** (`datascript_compiler::ide`): `complete`, `hover`, `signature_help`,
  `goto_definition`, `references`, `prepare_rename`, `rename`, `document_symbols` and
  `semantic_tokens` live in the compiler, so the LSP, the `ds ui` server and WASM return the same
  answers for the same text. `complete`, `hover` and `signature_help` take `(src, analysis,
  offset)`; the syntax-only-capable features take `Option<&Analysis>`, working from the parse alone
  when `None` and adding bound types / D-038 column shadowing when `Some` (D-057, D-060). The
  compiler reads no files: when file names fit at the cursor, `Completions::files` says which
  directory the frontend should list.
- **Logical plan IR**: a small, engine-neutral relational algebra:
  `Scan, Filter, Project, Aggregate, Sort, Limit, TopN, Join, Union, Distinct, Values`, with an
  expression IR (`Column, Literal, Call(fn_id, args), Cast, Case, …`). `ds explain` pretty-prints it.
  The IR is deliberately smaller than KQL. Sugar such as `top`, `count`, and `extend` is
  desugared during planning.

Public facade (sketch):

```rust
pub fn parse(text: &str, file: FileId) -> Parse;           // datascript_syntax::parse: syntax only (LSP fast path)
pub fn check(src: &SourceFile, file: FileId, schemas: &dyn SchemaProvider, caps: &Capabilities)
    -> Analysis;  // Analysis { hir, diagnostics, stage_schemas, pending_sources }
pub fn compile(src: &SourceFile, file: FileId, schemas: &dyn SchemaProvider, caps: &Capabilities)
    -> Result<Program, Vec<Diagnostic>>;
pub fn program_of(analysis: Analysis, file: FileId) -> Result<Program, Vec<Diagnostic>>;
// datascript_compiler::ide (D-057, D-060): `src` must be the text `analysis` checked; offsets are bytes.
pub fn complete(src: &SourceFile, analysis: &Analysis, offset: usize) -> Completions;
pub fn complete_with_host_tables(src: &SourceFile, analysis: &Analysis, offset: usize, host_tables: &[HostTable]) -> Completions;
pub fn hover(src: &SourceFile, analysis: &Analysis, offset: usize) -> Option<Hover>;
pub fn signature_help(src: &SourceFile, analysis: &Analysis, offset: usize) -> Option<SignatureHelp>;
pub fn goto_definition(src: &SourceFile, analysis: Option<&Analysis>, offset: usize) -> Option<Range<usize>>;
pub fn references(src: &SourceFile, analysis: Option<&Analysis>, offset: usize, include_declaration: bool) -> Vec<Range<usize>>;
pub fn prepare_rename(src: &SourceFile, analysis: Option<&Analysis>, offset: usize) -> Option<RenameTarget>;
pub fn rename(src: &SourceFile, analysis: Option<&Analysis>, offset: usize, new_name: &str) -> Result<Vec<RenameEdit>, RenameError>;
pub fn document_symbols(src: &SourceFile, analysis: Option<&Analysis>) -> Vec<DocumentSymbol>;
pub fn semantic_tokens(src: &SourceFile, analysis: Option<&Analysis>) -> Vec<SemanticToken>;
```

`SourceFile` holds a file's name and text but not its `FileId`, which the caller's `SourceMap`
assigns, so the entry points take both; diagnostic spans point into `file`. `program_of` plans an
analysis the caller already has, so the session does not bind a third time.

A `Program` contains one `QueryPlan` per output statement, with an optional `RenderSpec` each.

## Engine abstraction (`datascript-engine`)

```rust
// Send on native targets, ?Send on wasm32 (D-011). Declared once, e.g. with `trait-variant`
// or a pair of cfg_attr'd #[async_trait] attributes.
pub trait Engine: MaybeSendSync {          // Send + Sync on native, nothing on wasm32
    fn name(&self) -> &str;
    fn capabilities(&self) -> &Capabilities;  // compiler type: functions, join kinds, formats
    async fn schema_of(&self, source: &SourceRef, ctx: &ExecContext)
        -> Result<SchemaRef, SourceError>;   // no span: D-023
    async fn execute(&self, plan: &QueryPlan, ctx: &ExecContext) -> Result<ResultStream, Diagnostic>;
}
pub struct ResultStream { pub schema: SchemaRef, pub batches: BatchStream }  // Send stream on native
```

- `schema_of` takes the `ExecContext` too: relative paths resolve against its base directory, and
  the sandbox (D-016) applies to schema reads as much as to execution. M1-15 declares the trait
  with a pair of `cfg_attr`'d `#[async_trait]` attributes.

- Why the `Send` split matters: `axum` handlers and the LSP's multi-threaded tokio runtime need
  `Send` futures, while DataFusion on wasm32 is single-threaded. On native, `Session` is
  `Send + Sync` and can be shared behind an `Arc`.
- `ExecContext` carries the clock value for this run (D-015), the base directory for relative
  paths, an optional path sandbox (D-016), and an optional row limit for UI runtimes (D-066).
- Results are **Arrow** `RecordBatch` streams using the canonical Arrow types (LANGUAGE.md §5).
  Every frontend (terminal table, web grid, JSON/CSV output, WASM → JS through Arrow IPC) consumes
  Arrow. Dropping the stream cancels the query; that is how Ctrl-C, LSP `$/cancelRequest` and the
  web UI's Stop button work.
- Engine errors are mapped to `Diagnostic`s by the backend. When the backend can trace an error
  back to an IR node, it attaches that node's source span. The IR carries spans for this reason.
  The DataFusion backend lowers scalar functions and checked arithmetic to UDFs that carry their
  expression's span, so their errors point at that expression (D-045). Functions that cannot fail,
  also while DataFusion plans them, and whose results match LANGUAGE.md use DataFusion's built-ins
  instead (`lower.rs::BUILTINS`,
  D-094), pinned by `tests/cases/functions/builtins/`.
- `Engine::explain` returns the engine's own plans of a query, if it has any to show;
  `Session::explain_engine` and `ds explain --engine` print them after the IR (D-094). The
  DataFusion engine keeps one `SessionContext` for its life and empties DataFusion's Parquet footer
  cache at the start of each call; a sandboxed run derives a session with its own object store
  (D-016, D-094).
- A `Session` type in this crate wires everything together for frontends: it holds the engine, a
  schema cache, and the clock, and offers `check`, `explain`, and `run` over a `SourceFile`. It does
  not hold one document's text, so the LSP and the web server use one `Session` for many documents
  and concurrent requests. `check` and `run` run the source-resolution loop: bind against the
  schema cache, fetch `pending_sources` through `Engine::schema_of`, bind again (D-022).
  Its methods are `check`, `compile`, `explain` and `run`, each taking `(src, file, ctx)`.
  `start` is the streaming form of `run` (D-055): it returns a `RunStream` that starts one query
  at a time and hands back its batches as the engine produces them, behind the same panic
  boundary. `ds run` and the REPL print from it; `run` collects it.
  `Session::exec_context(base_dir)` builds the `ExecContext` for one call, reading the clock once
  (D-015). The schema cache is keyed by base directory, sandbox and `SourceRef`, holds failed
  lookups too, and is cleared with `invalidate_schemas` / `invalidate_source` (D-043). The session
  enforces `ExecContext::row_limit` and marks the result `truncated`. Engines may also use the
  limit to stop early: the DataFusion engine ends the plan in `LIMIT row_limit + 1`, so a sort
  becomes a TopK (D-094).
- `datascript_engine::table` and `datascript_engine::writers` turn results into the ASCII table,
  CSV, JSON and NDJSON, printing values the same way in all four. `datascript_engine::printer`
  streams a `RunStream` into a writer as `ds run` prints it; the CLI, the REPL and the language
  server's `datascript/run` all print through it (D-056).
- **Panics**: frontends call the compiler and engine through a boundary that turns a panic into
  `DS9001` (`catch_unwind` on native, a panic hook on wasm32). The LSP and `ds ui` must survive a
  compiler bug. Every `Session` method is behind it; `catch_panic` and `catch_panic_async` are
  public for frontends that call the compiler directly (`parse`, `complete`).

Future backends (not planned in detail): a SQL emitter (IR → SQL text for DuckDB, SQLite, or
Postgres), which would prove the abstraction works, and remote engines.

## Diagnostics (`datascript-diagnostics`)

See [DIAGNOSTICS.md](DIAGNOSTICS.md) for the message style guide. Structure:

```rust
pub struct Diagnostic {
    pub code: Code,                 // DS0101
    pub severity: Severity,         // Error | Warning | Info
    pub message: String,            // one line, lowercase start, no trailing period
    pub primary: Option<Label>,     // span + short label text; None only for diagnostics that
                                    // have no location (DS0004, untraceable engine errors)
    pub secondary: Vec<Label>,
    pub file: Option<FileId>,       // names the file when `primary` is None (D-027)
    pub notes: Vec<String>,         // "note: ..."
    pub help: Vec<Help>,            // "help: ...", optionally with a machine-applicable Suggestion
}
pub struct Suggestion { pub edits: Vec<TextEdit>, pub applicability: Applicability }
pub struct TextEdit { pub span: Span, pub replacement: String }   // non-overlapping
```

The JSON form has a top-level `"version": 1` field. Bump it on any breaking change; the web UI and
`@datascript/wasm` check it. Every JSON consumer is JavaScript (CodeMirror, the WASM API, VS Code
webviews), so positions in JSON are **UTF-16 code units** (D-025): each span has `start`/`end`
offsets and 1-based `line`/`column`, all counted in UTF-16. Byte offsets are not part of the JSON
form. The terminal and plain renderers count columns in characters, and print help messages but
not suggestion edits (D-027).

Renderers, all fed from the same struct:

| Renderer | Used by |
|---|---|
| Terminal (color, Unicode, rustc-style snippets) | CLI, REPL |
| Plain (no color, ASCII-stable) | golden tests, `--color never` |
| JSON (serde) | web UI, WASM, `ds check --format json` |
| LSP conversion (`lsp_types::Diagnostic` + code actions from suggestions) | LSP |

The web UI renders JSON diagnostics in the editor and can show the same snippet view as the terminal.

## Render layer

- `render <kind> [with (title = "...", xcolumn = ..., ycolumns = ..., series = ...)]` must be the
  last operator of a query statement (`DS0120` in the parser, `DS5008` in the binder). It does not
  change the data. The planner puts an explicit `ir::RenderSpec` (defaults resolved, LANGUAGE.md §6)
  on `QueryPlan::render`, and the session copies it to `QueryResult::render`. The span of the
  `render` operator travels beside it (`QueryPlan::render_span`, `QueryResult::render_span`), so
  runtimes can point `DS5001` at it; it is not part of the spec or its JSON.
- The compiler validates the spec against the output schema, e.g. "`timechart` needs a datetime
  column for the x-axis, but the result has none".
- **RenderSpec JSON** (serde, the contract with `web/` and VS Code; D-047). Keys are camelCase;
  fields that are not set are absent, never `null`. Columns are output column names (unique after
  §3.3 naming); frontends take their types from the result schema.

  ```json
  {
    "kind": "timechart",
    "x": "month",
    "y": ["revenue"],
    "series": ["customer_id"],
    "title": "Revenue",
    "xtitle": "Month",
    "ytitle": "EUR",
    "legend": "visible",
    "ymin": 0,
    "ymax": 1000,
    "stacking": "default"
  }
  ```

  | Key | Type | Present |
  |---|---|---|
  | `kind` | one of the kinds in LANGUAGE.md §6, as written | always |
  | `x` | string | kinds with an x role |
  | `y` | array of strings, at least one | every kind except `table` (for `card`, all typed columns) |
  | `series` | array of strings, may be empty | kinds that take `series` |
  | `title`, `xtitle`, `ytitle` | string | when given |
  | `legend` | `"visible"` or `"hidden"` | every kind except `table` and `card` (default `"visible"`) |
  | `ymin`, `ymax` | number | when given |
  | `stacking` | `"default"`, `"stacked"` or `"stacked100"` (the `kind` property; `unstacked` becomes `"default"`) | `areachart`, `barchart`, `columnchart` |

  `x` is always the category axis, also for `barchart`, whose bars are horizontal: the frontend
  turns the chart (KQL's docs call that axis y for `barchart`).

  The Rust type is `#[non_exhaustive]`; new keys are only ever added, and frontends ignore keys they
  do not know.
- Frontends decide what to do with it:
  - Web UI and VS Code results panel (M3-06): draw the chart.
  - CLI, REPL and VS Code's Run output in the terminal (M3-05): print the table and an info line saying the chart was not drawn here. Later:
    `--render-out chart.html`.
- The mapping from RenderSpec to a chart library lives in `web/` (TypeScript). The Rust side only
  produces the spec.

## Frontends

| Frontend | Crate | Notes |
|---|---|---|
| CLI | `datascript-cli` | `ds check`, `ds run`, `ds explain` (`--engine` adds DataFusion's plans), `ds fmt`; output as table, CSV, JSON, NDJSON or Arrow IPC; exit codes 0/1/2, 130 on Ctrl-C (D-046) |
| REPL | `datascript-cli` | `ds` with no args; reedline; Enter submits complete input ending in `;`, or on a blank line; lets kept as text across inputs, each input its own `<repl:N>` snippet (D-048); `.schema`, `.tables`, `.format`, `.help`, `.quit`; piped stdin runs the same loop without the editor |
| LSP | `datascript-lsp` | `ds lsp`; tower-lsp-server, incremental sync, a debounced `Session::check` per document with syntax errors first when schemas are slow, schema cache cleared on watched file changes (D-052); completion, hover, signature help, quick-fix code actions, `let` definition/references/rename, document symbols and semantic tokens from `datascript_compiler::ide`, files listed by the server, working from the parse alone in syntax-only mode (M3-02, M3-03, D-057, D-060); Run CodeLens and a custom `datascript/run` request that runs the open document's current text and returns either the text `ds run` prints (`format: "text"`, M3-05, D-054, D-056) or per-result Arrow IPC streams, `RenderSpec`s and UTF-16 JSON diagnostics capped at 10,000 rows (`format: "arrow"`, M3-06, D-066, D-078), the query running on its own task so cancellation is immediate |
| VS Code | `editors/vscode` | TS client, TextMate grammar, "▶ Run" CodeLens above each query statement; results open by default in a webview results panel reusing `web/src/components/results/` (virtualized Arrow grid, ECharts charts, compact multi-result sub-tabs, and diagnostic cards; M3-06, D-078), or in a CLI-style terminal when `datascript.run.output` is `"terminal"` (M3-05). Honors Workspace Trust: in an untrusted workspace the server runs syntax-only (no schema reads, no Run), started with `initializationOptions.syntaxOnly`, and the server path comes from user settings only (D-053) |
| Local web UI | `datascript-server` + `web/` | `ds ui` starts axum on 127.0.0.1 with a random port and a session token, serves the embedded React/CodeMirror/ECharts notebook SPA ([WEB_UI.md](WEB_UI.md)), exposes a JSON/WebSocket API for `.dsnb`/`.ds` files, cross-cell checks, streaming runs, and exports. Query sources and file edits are confined to the root directory (D-016) |
| Desktop app | `datascript-desktop` + `web/` (planned, M8) | Tauri 2 window over `datascript-server` running in-process on 127.0.0.1, reusing the local web UI unchanged; native folder picker, menus, file associations and installers through an optional `runtime.host` bridge (D-080). An IPC runtime with no port is optional (M8-12) |
| WASM | `datascript-wasm-compiler`, `datascript-wasm-engine` + `web/` | Same SPA with a client-side runtime adapter; files come from drag-drop, File System Access API, or URLs |

The `web/` front end talks to a `Runtime` interface (TypeScript) with implementations for
`ServerRuntime` (HTTP/WS to `ds ui`, and to the same server running inside the desktop app, D-080)
and `WasmRuntime` (in-process browser worker), so the UI code is written once. An IPC
`TauriRuntime` for the desktop app is optional (M8-12).

## WASM constraints

- DataFusion builds for `wasm32-unknown-unknown` with default features off plus `parquet` and
  `compression` (the `wasm` feature of `datascript-datafusion`, covering `.gz`, `.bz2`, `.xz`, and
  `.zst`), and runs with `target_partitions = 1`, `DiskManagerMode::Disabled`, and no tokio
  runtime. File bytes are put into an in-memory `ObjectStore` registered at `memory://` before
  queries run, with virtual POSIX path normalization, globs, and sandbox enforcement. Spike M0-05
  confirmed the approach and its build workarounds (a wasm-capable clang for `zstd-sys` and
  `liblzma-sys`, getrandom `wasm_js`, chrono `wasmbind`; see
  [spikes/datafusion-wasm.md](spikes/datafusion-wasm.md)).
- Core crates (`datascript-diagnostics`, `datascript-syntax`, `datascript-compiler`,
  `datascript-engine`) avoid `std::fs`, `std::time::SystemTime::now()` (use an injected clock,
  because `now()` and `ago()` need one), and threads. CI checks all four plus
  `datascript-datafusion` on `wasm32-unknown-unknown`, and builds and tests both WASM modules in
  headless Chrome.
- The browser build ships as **two wasm modules** behind one JS API (`@datascript/wasm`): a small
  compiler module (`datascript-wasm-compiler`: diagnostics, syntax, compiler: `check`, `complete`,
  `format`) that loads at once, and the large engine module (`datascript-wasm-engine`: DataFusion)
  that loads lazily on the first `run` or the first schema lookup. Diagnostics and completion for
  syntax and names then work before the engine has downloaded. Both run in a Web Worker; cancelling
  a run terminates or interrupts that worker, because a CPU-bound query on a single thread cannot
  see a dropped stream. Both modules install a `DS9001` panic hook (`set_panic_handler`) that
  delivers v1 JSON diagnostics synchronously before the Wasm instance aborts.
- `@datascript/wasm` exposes at least `registerFile(name, bytes)`, `check(text) -> Diagnostic[]`,
  `run(text)` and `complete(text, offset)`. `run` returns one result (Arrow IPC, `RenderSpec`,
  diagnostics) per query, not one per program. M5-02 owns the full API, including what `web/` and
  the parity tests need (statement index, row limit, `schema`, `hover`, `explain`, host tables,
  an injected `now`, cancellation), and writes it here.
- **Binary size baseline (M5-01)**, built with `wasm-pack build --profile wasm-release --target web --no-opt`
  followed by `wasm-opt -Oz`, `gzip -9`, and `brotli -q 11` (MB = 10⁶ bytes). CI reports these
  sizes on every run and enforces the gzipped budgets:

  | Module | Raw | `wasm-opt -Oz` | `gzip -9` | `brotli -q 11` | CI budget (`gzip -9`) |
  |---|---|---|---|---|---|
  | `datascript-wasm-compiler` | 1.11 MB | 1.02 MB | 0.39 MB | 0.30 MB | ≤ 1 MB |
  | `datascript-wasm-engine` | 25.46 MB | 21.97 MB | 6.37 MB | 4.14 MB | ≤ 10 MB |
