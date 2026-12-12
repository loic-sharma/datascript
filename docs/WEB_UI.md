# DataScript Web UI Design Specification

This document is the authoritative design spec for DataScript's local web UI (`ds ui`, Milestone
M4). The same React front end (`web/`) also powers the in-browser WASM playground (M5), shares its
result grid and chart components (`web/src/components/results/`) with the VS Code results panel
(M3-06), and is structured so a native desktop shell (Tauri) can wrap it later without
rewriting the UI.

Related documents: [ARCHITECTURE.md](ARCHITECTURE.md), [WEB_UI_WIRE.md](WEB_UI_WIRE.md),
[LANGUAGE.md §2.1](LANGUAGE.md#21-notebooks-dsnb),
[DECISIONS.md](DECISIONS.md) (D-063–D-066), [DIAGNOSTICS.md](DIAGNOSTICS.md), and
[tasks/README.md](tasks/README.md).

---

## 1. Product Vision & Aesthetic Direction

DataScript's web UI is a **notebook-first, local-files-first analytical workbench** that blends the
best ergonomics of five tools:

| Inspiration | What we take |
|---|---|
| **DuckDB UI** | Minimal notebook cells, execution timing summaries (`4,589 rows · 105ms · 3 sources`), virtualized data grid with column type badges & `NULL` styling, live right-hand column profiler (distinct counts, null %, distributions), fullscreen expand, one-click copy/export |
| **Obsidian** | Local working-directory tree, collapsible sidebars, debounced auto-save, Quick Open (`Cmd/Ctrl+P`), Command Palette, Markdown prose cells, document outline, calm distraction-free typography |
| **VS Code** | Slim multi-file tab bar, LSP-grade inline diagnostics/squiggles with one-click Quick Fixes, rich autocomplete/hover/signature help, keyboard-first workflows |
| **Azure Data Explorer (ADX)** | Pipe-based exploration ergonomics, language-native `| render` visualizations directly below the query with Chart/Table toggle, optional run-statement-at-cursor shortcut |
| **Claude Code** | Terminal aesthetic: muted dark-first monochrome surfaces, sharp typography, monochrome SVG icons, minimal chrome, subtle inline keyboard hints (`⌘↵`, `⎋`), and clear diff/quick-fix cards for diagnostics |

### Visual principles

- **Dark-first, dual-theme.** Deep charcoal/neutral surfaces (not pure `#000`), hairline 1px
  borders, monochrome SVG icons/glyphs (never color emoji in UI chrome), restrained accent colors
  reserved for active focus, execution state, and data viz; paired with a high-contrast
  light theme.
- **Typography-led hierarchy.** Monospace for DataScript code, table cells, column types,
  timings, and diagnostic snippets; clean sans-serif for prose, headings, sidebar labels, and UI
  controls. Tabular numerals (`font-variant-numeric: tabular-nums`) in every grid cell, row count,
  and profiler stat.
- **Low chrome, progressive disclosure.** Cell action bars, drag handles, and insert dividers stay
  quiet until hover or focus. Keybindings appear as subtle keycap hints (`⌘↵`, `⇧↵`, `⎋`) where
  relevant rather than cluttering toolbars with icons.
- **Diagnostics as a first-class UI surface.** Errors and warnings render both inline in the
  CodeMirror editor (squiggles + hover tooltip) and as clean, rustc/Claude-Code-style diagnostic
  cards below the cell editor—complete with code (`DS1001`), span context, `help`/`note` lines, and
  one-click **Apply fix** buttons for machine-applicable `Suggestion`s (D-025).

---

## 2. Notebook File Format (`.dsnb`)

Notebooks are stored on disk as **strictly source-only, plain-text Markdown files** with the
`.dsnb` extension (D-064). Language-level scoping rules are specified in
[LANGUAGE.md §2.1](LANGUAGE.md#21-notebooks-dsnb).

### Why `.dsnb` Markdown?

- **Dedicated extension** gives clean OS/desktop file associations later and unambiguous discovery
  in repos and tooling without colliding with `README.md` or `docs/*.md`.
- **Plain-text Markdown inside** keeps notebooks human-readable, easy to diff in git, and
  easy to export to `.md`. *(GitHub treats unknown extensions as plain text by default; repos
  that want rendered Markdown previews on GitHub can add `*.dsnb linguist-language=Markdown` to
  `.gitattributes`.)*
- **Works outside the browser**: the single canonical `.dsnb` parser/serializer lives alongside
  `StitchedProgram` in `datascript-compiler` (a small, dependency-free, line-based CommonMark fence
  scanner that builds for `wasm32`) so `datascript-server`, `ds run`/`ds check`/`ds explain`
  (M4-06), `ds lsp`/VS Code (M4-06), and `datascript-wasm` (M5) all reuse it—`web/` never
  duplicates the parser.
- **Strictly source-only**: query outputs, row counts, and chart images are never written into
  `.dsnb` files, so git diffs show only source changes. (Optional local output caching outside the repo—stored
  under the user's OS cache dir for `ds ui` or `IndexedDB` for the static WASM playground, showing
  Stale-badged previous outputs on reopen—is tracked separately in M4-07.)

### Serialization grammar & canonical layout

A `.dsnb` file is a sequence of cells parsed from and serialized to UTF-8 Markdown:

1. **Optional YAML frontmatter** at the top of the file (`--- ... ---` starting on line 1) is
   preserved verbatim on round-trip.
2. **DataScript cells** are **top-level** fenced code blocks (0–3 leading spaces of indentation,
   with CommonMark's content-indent stripping; `ds` fences inside blockquotes, list items —
   including lazy list continuations — or CommonMark §4.6 HTML blocks stay part of the surrounding
   Markdown cell, so hand-edited blocks like `<details>`/`<div>` need a blank line before a
   following `ds` fence and an unclosed `<!--` comment absorbs subsequent fences until `-->`)
   parsed per CommonMark fenced-code-block rules:
   - Accepts both backtick (`` ``` ``) and tilde (`~~~`) fences of length ≥ 3, tagged with info
     string `ds` or `datascript` (any extra tokens after `ds` on the opening line are ignored in v1
     and preserved on untouched cells).
   - A closing fence must use the same fence character and be at least as long as the opening
     fence, so a ```` ```ds ```` block nested inside a longer non-`ds` fence (e.g. ````` ````markdown `````)
     stays part of the Markdown cell.
   - An **unclosed fence** runs to EOF per CommonMark (checked as a normal DataScript cell; no
     extra `.dsnb`-specific diagnostic code in v1).
   - On save, newly created or modified DataScript cells emit `ds` as the canonical tag with a
     backtick fence strictly longer than any backtick run inside the cell (minimum 3), so a
     DataScript string containing ```` ``` ```` never terminates the fence early.
3. **Markdown cells** are non-whitespace prose blocks between DataScript cells:
   - **Whitespace-only text** (blank lines) between two DataScript cells is a separator, never an
     empty Markdown cell; an empty/whitespace-only Markdown cell created in the UI is dropped on
     save/reload.
   - Non-`ds` fenced code blocks (e.g. `json`, `bash`) inside prose stay part of the Markdown cell.
   - Two adjacent Markdown cells are delimited by a standalone HTML comment on its own line:
     ```markdown
     <!-- ds:cell -->
     ```
   - **Escaping is stacking, so it is lossless for every input**: on save, any standalone line in
     a Markdown cell of the form `<!-- ds:cell -->`, `<!-- ds:cell:literal -->`,
     `<!-- ds:cell:literal:literal -->`, … gains one more `:literal`; on load, a line of that form
     with at least one `:literal` loses one. So a user's literal `<!-- ds:cell:literal -->` is
     written as `<!-- ds:cell:literal:literal -->` and loads back unchanged. (All forms stay
     invisible in Markdown renderers.)
   - **The serializer never lets a cell change cell boundaries.** Every cell is checked with the
     same scanner in its new position before it is written, including untouched cells whose bytes
     are reused (item 4 below), because deleting, reordering, or appending cells changes their neighbours:
     - a **top-level fence tagged `ds` or `datascript`** inside a Markdown cell is written with
       the same stacking escape on its tag (`ds` → `ds:literal`, `ds:literal` →
       `ds:literal:literal`, likewise for `datascript`), and the parser removes one `:literal`
       from such a tag inside Markdown cells. A top-level fence tagged `ds:literal` is never a
       DataScript cell;
     - a **fence left open at the end of a cell** (a Markdown cell's fence in any language, or an
       unclosed DataScript fence that ran to EOF) gets a matching closing fence line appended when
       any cell follows it, so it cannot swallow the cells after it;
     - a **multi-line HTML block left open at the end of a Markdown cell** (CommonMark §4.6 types
       1–5, which a blank line does not close: `<pre>`/`<script>`/`<style>`/`<textarea>`, `<!--`,
       `<?`, `<!` + ASCII letter such as `<!DOCTYPE`, and `<![CDATA[`) gets its matching closing
       line appended (e.g. `-->`, `</pre>`) when any cell follows it, so it cannot swallow the
       cells after it (types 6–7 are already closed by the separator's blank line);
     - when the file has **no frontmatter** and the first cell is Markdown starting with a `---`
       line, the serializer writes one blank separator line first, so the cell is not read back as
       frontmatter.

     Property tests assert `parse(serialize(cells)) == normalize(cells)` for every cell list, where
     `normalize` drops empty/whitespace-only Markdown cells and trims leading and trailing blank
     lines from Markdown cells (those belong to the separator); an appended closing fence or HTML
     block closer is the only other difference.
   - **No persisted cell metadata in v1** (nothing in M4 v1 or its follow-up tasks needs it, keeping the delimiter
     unambiguous).
4. **Canonical separators & deterministic lossless round-trip**:
   - Blank lines between cells belong to the separator (canonical separator for newly serialized
     cells is one blank line `\n\n`, using the file's dominant line ending, defaulting to `\n`).
   - **Content diff against the base file (no cell IDs)**: the client sends only `expectedVersion`
     and its cells (`{ kind, text }`) on `PUT /api/file`. Under the per-path lock, after the `409`
     check, the server re-parses the on-disk file (which is the file at `expectedVersion`) and
     matches incoming cells to base cells by **content**: first a longest-common-subsequence diff
     over the `(kind, text)` sequences, then each still-unmatched incoming cell pairs with the
     first still-unmatched base cell of identical content (so a moved cell is matched too). The
     match is deterministic, and identical duplicate cells pair up in document order. A matched
     cell re-emits its exact original bytes (preserving line endings, fence style, and tag); an
     unmatched (modified or new) cell is serialized in canonical form. A cell's bytes never
     include the separator or a `<!-- ds:cell -->` delimiter: **separators are recomputed from
     each cell's new neighbours**. The original separator bytes are reused only when both
     neighbours are the same matched cells, in the same order, as on disk; otherwise the canonical
     separator is written, with `<!-- ds:cell -->` whenever two Markdown cells end up adjacent
     (e.g. after deleting the DataScript cell between them).
   - **Cell `text` is normalized** wherever it is produced or compared: line endings are LF (CRLF
     and lone CR become LF), a DataScript cell's text excludes the fences and the newline before
     the closing fence, and a Markdown cell's text has leading and trailing blank lines trimmed
     (they belong to the separator). `GET /api/file` returns normalized text, and the server
     normalizes incoming cells the same way before diffing, so an editor that converts CRLF to LF
     (CodeMirror does) still matches every untouched cell. Normalization only affects matching:
     a matched cell re-emits its original bytes, CRLF included.
   - Nothing the client holds goes stale except `version`: a successful `PUT` returns
     `WriteResult { version }`, and the client sends that version with its next save.
   - **One save in flight per file**: because every save changes `version`, `ServerRuntime` never
     sends a second `PUT` for a path until the previous one has answered. Edits made meanwhile are
     merged into one follow-up save, sent with the fresh `version`.
   - **Retrying is just resending**: after an error response other than `409`, a timeout, or a lost
     response, `ServerRuntime` resends **the same cells** it sent before (not merged newer edits)
     with the same old `expectedVersion`, then sends newer edits as the follow-up save. This is
     safe because **`PUT` is idempotent**: when `expectedVersion` does not match but the file on
     disk already equals the request (normalized cells for `.dsnb`; text with LF line endings for
     `.ds`), the server answers `200` with the current `version` instead of `409`. So a save that
     never landed is applied, one that landed (even a slow one that lands after the resend) gets
     `200`, and only a real external change gets `409` and the "changed on disk" banner.
     Without this, a slow disk turns two quick auto-saves into a `409` and a
     false "changed on disk" banner.
   - **`expectedVersion` is required** on every `PUT` to an existing file: a `PUT` without it is
     rejected with `428 Precondition Required`, because the `409` check and the content diff both
     need a base version. Only `POST` (create) omits it.
   - **Cell indexes**: `cellIndex` and `targetCellIndex` count **every** cell in document order,
     Markdown cells included, so the client can use the index of its own cell list directly.
     `statementIndex` counts only the query statements inside one DataScript cell (§3).

### Plain `.ds` scripts & Scratchpads

- **`.ds` files**: Opening any `.ds` file from the left tree opens it as a single-editor DataScript
  script view with the same diagnostics, completion, Run controls, result grid, charts, and
  right-hand inspector.
- **Launch Scratchpad**: When `ds ui` opens in a directory with no open notebooks (e.g. a folder of
  raw CSV/Parquet files), it opens an unsaved **Scratchpad** notebook with one empty DataScript
  cell (relative paths resolve against the workspace root). While empty, a quiet, dismissible
  quick-preview strip lists data files discovered in the folder, each with a one-click **Preview**
  action that inserts `from '<relpath>' | take 100` and runs it immediately. Pressing `Cmd/Ctrl+S`
  defaults the Save destination to the **workspace root** so root-relative paths remain valid (if
  the user selects a subfolder, the UI warns that relative paths in the Scratchpad may need
  updating to be relative to the subfolder).

### Saving, atomic writes & external edits

- **Saved files on disk** (`.dsnb`, `.ds`) use **debounced auto-save** (~500 ms after edits stop,
  Obsidian-style), with full undo/redo history and immediate flush on `Cmd/Ctrl+S`.
- **Scratchpads** stay in memory until explicitly saved.
- **Atomic writes & serialization**: Every `PUT /api/file` runs under a per-path `tokio::sync::Mutex`
  in the server so the `expectedVersion` check, content diff, and write never interleave. Writes
  go to a temporary file in the same directory, call `sync_all()`, preserve existing Unix
  permissions, and atomically rename into place—so a crash or kill mid-auto-save never truncates a
  notebook.
- **External-change protection**: Writes carry the last-known file `version` (etag from mtime +
  content hash). If the file changed on disk (e.g. edited in VS Code or switched by `git checkout`),
  auto-save pauses and displays a non-destructive banner (`Reload from disk` / `Overwrite disk`).
- **Per-client suppression & multi-window sync (D-081)**: every server mutation
  (`PUT`/`POST`/`PATCH`/`DELETE` on `/api/file` and `/api/dir`) fires an OS file-watch event. The
  server remembers the paths and versions it wrote so the OS watcher suppresses duplicate
  filesystem notifications, and broadcasts each committed server mutation directly over `/api/ws` to
  every connected client *except* the originating window (identified by `X-DataScript-Client-Id` /
  `?clientId=`). That way a window's own auto-saves and file operations never trip its conflict
  banner, while other open windows on the same workspace still refresh their file tree and conflict
  banners immediately.

---

## 3. Execution Model & Cross-Cell State

### Top-to-bottom lexical `let` scope (D-064)

A notebook behaves identically to a single DataScript program split into cells
([LANGUAGE.md §2.1](LANGUAGE.md#21-notebooks-dsnb)):

- Every DataScript cell sees all scalar and tabular `let` declarations from DataScript cells
  **above it** in document order, compiled via `datascript_compiler::StitchedProgram` (§6).
- **Whole-notebook live checking**: `POST /api/check` checks the **entire notebook in one pass**
  (the same check `ds check notebook.dsnb` performs in M4-06) and returns diagnostics grouped by
  `cellIndex`, so editing a `let` in cell 1 updates diagnostics across cells 2, 3, … in a single
  request instead of $O(N^2)$ per-cell checks.
- **Reordering cells** immediately updates scope and diagnostics deterministically—there is never
  hidden Jupyter-style execution-order state.
- **No shadowing across cells**: Re-declaring an existing `let` name in a lower cell reports
  `DS1003` with a secondary label pointing back to the earlier cell (D-007).
- **Lazy `let` visibility**: Because `let` bindings are logical aliases (not yet materialized),
  running a downstream cell re-scans the sources behind upstream `let`s. Each result's status line
  shows how many **distinct `SourceRef`s** its query plan scanned (computed by walking
  `PlanNode::Scan` nodes in `QueryPlan::root`, so `'data/*.parquet'` counts as 1 source — e.g.
  `4,589 rows · 105ms · 3 sources`). `sourceCount` is **per result** (per query statement), not a
  union across the cell; in a multi-statement cell each result sub-tab shows its own count.
  Materialized/cached `let` results are flagged as higher priority in [ROADMAP.md](ROADMAP.md).

### Upstream `let` prepending & `DS1085`

This section is the single definition of what an interactive run of one cell compiles and when it
is blocked. [LANGUAGE.md §2.1](LANGUAGE.md#21-notebooks-dsnb) and D-064 link here rather than
restating it.

- During live **`check`**, errors in an upstream cell are reported on that upstream cell itself;
  downstream references to a broken `let` receive the binder's error type silently (D-038) so
  errors do not cascade.
- **One program for runs, export, and IDE requests**: running cell $k$ compiles **every `let`
  statement from the DataScript cells above it**, in document order, followed by the part of cell
  $k$ being run. Upstream query statements are left out. Because these are the same `let`s live
  check binds, scoping, duplicates (`DS1003`), and lookup order behave exactly as in live check.
- **`DS1085`** (error) blocks the run, and nothing else in it runs, when:
  1. **an upstream `let` that cell $k$ actually uses** — directly, or transitively through a chain
     of active upstream `let`s — has an error-severity diagnostic (lexical, syntax, semantic,
     boundary `DS0106`/`DS0153`, or duplicate upstream `DS1003` on that `let`'s name); or
  2. **an upstream cell cannot be split into statements** (top-level syntax error or unclosed block
     comment `DS0006`, routed through `CellRunPlan::CheckOnly`, D-067) or has an unnamed `let`
     syntax error (`let = 1;`), because its intended binding names cannot be known.

  A broken upstream `let` that cell $k$ does **not** use (including one shadowed by a column of
  the same name in a row expression with known columns) does not block: cell $k$ still plans and
  executes (`StitchedProgram::compile_cell` / `Session::start_cell`, D-076). Lookup order matches
  live check in every position (columns win over scalar `let`s under known columns; `let`s win
  under unknown columns, in table positions, and in constant positions such as `take n` and scalar
  `render` properties). The run reports one `DS1085`, naming the earliest blocking upstream cause
  in document order (breaking ties by shortest chain, then earliest reference in cell $k$). A run
  never shows diagnostics located in upstream text (errors or warnings): live check already shows
  them on their own cells. Errors in upstream query statements and warnings anywhere never block.
  Errors in cell $k$ itself are reported normally.
- **`DS1085` shape** (DIAGNOSTICS.md style):
  - message:
    - direct use: ``cannot run this cell because `orders` (cell 2) has errors``;
    - indirect use through a chain (`big` → `adjusted` → broken `threshold`):
      ``cannot run this cell because `threshold` (cell 2) has errors (used via `big` -> `adjusted`)``;
    - unsplit upstream cell or unnamed `let`: ``cannot run this cell because cell 2 has a syntax error``;
  - primary span: the resolved reference in cell $k$ (labelled `references broken binding` when
    direct, or ``depends on broken `threshold` `` when indirect), or cell $k$'s first statement
    (`blocked by upstream error`) for an unsplit upstream cell or unnamed `let`;
  - secondary label: the broken upstream statement (`` `orders` is defined here ``, or
    `syntax error here` for an unsplit upstream cell or unnamed `let`);
  - help: ``fix the error in cell 2, then run this cell again``. The web UI renders the secondary
    label as a jump link to that cell.
- **What the target cell contributes**: `Session::start_cell` checks the stitched program and runs
  nothing if cell $k$ or any upstream `let` it uses has an error (unused broken upstream `let`s are
  ignored), so the part of cell $k$ included decides what in the cell can block a run:
  - **Run cell** (`mode: "cell"`) includes every statement of cell $k$. An error in any of them
    blocks the whole cell run (no partial results), reported on that statement.
  - **Run statement at cursor** (`mode: "statement"`) and **Export full result** include cell
    $k$'s preceding `let` statements and only the target query statement (omitting other queries
    and any `let` statements written after the target query, which cannot be in scope for it;
    D-067), so a half-typed neighbouring query or trailing `let` never blocks running or exporting
    a working one. The target is then the only query in the program, so no `RunStream::select` is
    needed.
  - **Validating bindings** (`mode: "bindings"`: Run statement at cursor on a `let`, or running a
    `let`-only cell) includes only cell $k$'s `let` statements, with `DS0004` suppressed.
  - **IDE requests** (completion, hover, signature help) include all of cell $k$, so completion
    offers every upstream `let` and every `let` in the cell.

### Explicit execution, staleness, `ds run` vs "Run all" & clocks

- Queries **never auto-run** on edit, reorder, or file open—with two explicit-intent exceptions:
  1. clicking **Preview** (or **Describe**) in the Scratchpad quick-preview strip or Source Schema
     inspector; and
  2. opening a **temporary data file tab** from the File Explorer or Quick Open, which runs its
     initial `from '<rel>'` query once on open under D-066's display cap so the file's rows appear
     immediately (D-082); subsequent edits in that tab never auto-run.
- Each cell tracks a fingerprint of its own source plus every upstream `let` statement (the same
  `let`s a run compiles). When either changes after a cell has produced output, the output header
  shows a subtle **Stale** badge.
- Execution actions:
  - **Run cell** (`Cmd/Ctrl+Enter`) — runs all query statements in the focused cell.
  - **Run cell & advance** (`Shift+Enter`) — runs the focused cell and moves focus to the next cell
    (inserting a new DataScript cell if at the bottom).
  - **Run statement at cursor** (`Cmd/Ctrl+Alt+Enter` or cell gutter button) — if the cursor is on
    a query statement, runs that statement (`mode: "statement"`); if on a `let` statement (or in a
    `let`-only cell), validates the cell's bindings (`mode: "bindings"`); if between statements,
    runs the nearest preceding query statement (or validates if none).
  - **Run cell & below** / **Run all** — executes cells sequentially top-to-bottom under **one
    shared `nowMicros` clock** (honoring D-015 so `ago()` aligns across every cell in the batch),
    stopping at the first failing or cancelled cell (including if the user manually re-runs the
    currently executing cell) so earlier cells' outputs remain visible. *(By contrast,
    `ds run notebook.dsnb` in M4-06 checks the entire notebook as one program upfront and refuses
    to run if any cell has an error; see [LANGUAGE.md §2.1](LANGUAGE.md#21-notebooks-dsnb).)*
  - **Cancel / Stop** (`Cmd/Ctrl+.`, or the inline Stop button) — cancels the active `RunStream`
    immediately (D-055).

### `let`-only cells & multi-statement cells (D-065, closes Q-004)

- **`let`-only cell**: Running a cell that defines only `let` statements validates its bindings,
  **suppresses `DS0004`** ("program has no query to run"), and displays a compact status line
  (`validated · 2 bindings · 3ms`, matching `docs/design/DESIGN.md`) with no empty table.
- **Multi-statement cell**: Running a cell with multiple query statements renders compact output
  sub-tabs (`Result 1`, `Result 2`, … — labelled with the `render` title if present) inside the
  cell's output frame.

### Result size limits & streaming export (D-066, closes Q-007)

- UI executions cap streamed output at `row_limit = 10_000` by default. Users can configure a
  per-workspace default (stored server-side in the user's OS config dir via `PATCH /api/prefs`,
  keyed by canonical workspace root, so it survives `ds ui`'s random port across launches; in the
  static WASM playground on a stable origin, stored in `localStorage`) or override it per run.
  Today the limit lives only inside `ResultStream::collect`, which buffers. M4-10 extracts that
  logic (count rows per batch, slice the final batch at the limit, drop the stream on the next row
  to cancel execution, report `truncated`) into one streaming-limit helper in `datascript-engine`,
  and `collect` calls the helper, so the CLI, `datascript-server`, M3-06, and M5 share a single
  implementation that cannot drift.
- When `truncated` is true, the runtime emits the `DS4060` info diagnostic
  (``result truncated to the first {N} rows``, where `{N}` is the run's `rowLimit`, e.g.
  `10,000`; primary span on the query statement, help:
  ``export the full result, or add `| take` or `| summarize` to the query``) and the cell footer
  shows a truncation notice using the run's actual `rowLimit` (e.g.
  `Showing first {N} rows · truncated`) with an **Export full result** menu.
- **Export full result** sends **the immutable cell snapshot captured at run time** (so exporting a
  Stale result still matches the code that produced the grid) and re-executes the exact statement
  with **the original run's `nowMicros` clock** (preserving `now()` / `ago()` windows per D-015),
  **the target `statementIndex`** (0-based among the target cell's own query statements, ignoring
  upstream and local `let` statements), and **the same upstream-`let` cell context**. Because
  export re-reads source files from disk, external changes to source files since the grid ran will
  be reflected in the exported file (noted in the export menu tooltip). To stream directly to disk
  without buffering in browser memory, export uses a two-step ticketed download (`POST /api/export`
  → one-shot `GET /api/export/<ticket>`, §6) streaming uncapped rows through
  `datascript_engine::writers`; a failed export is reported, never saved as a file that looks
  complete (§6). **v1 formats** are CSV and NDJSON, the existing streaming row
  writers, so M4-14 adds no writer. JSON is offered once M2-47 makes `write_json` stream (today it
  takes every batch at once), Parquet once M2-27 lands, and `.xlsx` once M2-28 lands; new formats
  come from the `output` operator's writers, never from export-only code. The export menu lists
  only the formats the running server can write.

---

## 4. Three-Pane Workspace Layout

```
┌──────────────────────┬─────────────────────────────────────────────┬──────────────────────────┐
│  [Files]        [+ ] │ [sales.dsnb ×] [Scratchpad ●] [+] ▶ Run all │ [Profile] [Outline] [Let]│
│ ──────────────────── │ ─────────────────────────────────────────── │ ──────────────────────── │
│  Filter files...     │ ┌─────────────────────────────────────────┐ │  4,589 Rows · 4 Columns  │
│  ▾ data/             │ │ # Monthly Revenue Analysis              │ │  Filter columns...       │
│      orders.parquet  │ │ Exploring top customers by region.      │ │  ─────────────────────── │
│      customers.csv   │ └─────────────────────────────────────────┘ │  T   id          4.59K - │
│  ▾ notebooks/        │ ┌─────────────────────────────────────────┐ │  #   downloads   null 88%│
│    ● sales.dsnb      │ │ ▶  let orders = from '../data/orders…'; │ │  T   region        4 -   │
│      adhoc.ds        │ │    validated · 1 binding (4ms)          │ │  dt  month        12 -   │
│                      │ └─────────────────────────────────────────┘ │                          │
│  ATTACHED TABLES     │ ┌─────────────────────────────────────────┐ │  (Starts collapsed;      │
│    live_events       │ │ ▶  from orders                          │ │   switches to Source     │
│                      │ │    | summarize rev = sum(amount) by ... │ │   Schema when a data     │
│                      │ │    | render timechart                   │ │   file is selected)      │
│                      │ │  4,589 rows · 105ms · 3 sources         │ │                          │
│                      │ │  ┌───────────────────────────────────┐  │ │                          │
│                      │ │  │       (ECharts / Arrow Grid)      │  │ │                          │
│                      │ │  └───────────────────────────────────┘  │ │                          │
│                      │ └─────────────────────────────────────────┘ │                          │
└──────────────────────┴─────────────────────────────────────────────┴──────────────────────────┘
```

All three panes have drag-resizable splitters, and both sidebars collapse via
shortcuts (`Cmd/Ctrl+B` left, `Cmd/Ctrl+Shift+B` right) or top-bar icons. **The right pane starts
collapsed by default** so the notebook and wide result grids get the full width on
laptop screens; users open it on demand via `Cmd/Ctrl+Shift+B`, the top-bar inspector toggle, or
clicking a column header's stats trigger.

> **Staged delivery:** M4 v1 is `M4-08` ∥ `M4-13` ∥ `M4-12` → `M4-01` → `M4-20` → (`M4-10` ∥
> `M4-21` → `M4-22` → `M4-02` → `M4-15` → `M4-32`) → (`M4-33` ∥ (`M4-09` → `M4-03` ∥ `M4-04` ∥
> `M4-14`)), where ∥ means the tasks can run in parallel.
> It ships a multi-file tab view (D-069) with a read-only file tree + `.dsnb` creation,
> DataScript & Markdown cells, virtualized grid, ECharts, full-result export, auto-save/conflict
> handling, IDE completion/hover/signature help, and the collapsible Result Profiler + Source Schema inspector. After v1: Cell Command
> Mode, Command Palette and Quick Open (`M4-05`), file rename/delete and folders (`M4-16`),
> tab pinning and Outline/Scope tabs (`M4-17`), CLI/LSP `.dsnb` support (`M4-06`), optional
> local output caching (`M4-07`), and precise upstream blocking (`M4-11`).

### 4.1 Left Pane — Working Directory Tree & Attached Tables

- **Full working directory view**: Displays the directory passed to `ds ui [dir]` (default `.`).
  Hidden files and common clutter (`.git`, `node_modules`, `target`, `.DS_Store`) are hidden by
  default with a quick toggle and live filename filter box.
- **Visual distinction**: Monochrome SVG file icons distinguish `.dsnb` notebooks, `.ds` scripts,
  supported data files (`.parquet`, `.csv`, `.tsv`, `.json`, `.jsonl`, `.ndjson`, `.xlsx`),
  plain UTF-8 text files (`FileText` icon with visible extension label, un-dimmed in `M4-26`) and
  Markdown `.md` files (`BookOpen` icon with visible `MD` extension label, un-dimmed in `M4-27`;
  both detected by inspecting the first 8 KiB for valid UTF-8 without NUL bytes; data files take
  precedence over text so `.csv`/`.json` stay data, D-071), folders, and other/binary files (subtly
  dimmed).
- **Text, Markdown and other file interactions (`M4-26`, `M4-27`)**:
  - **Single-click** (or `Enter`/`Space` on the focused row) on a `text` entry opens it in a plain
    text file tab, and on a `markdown` entry opens it in a Markdown file tab (or focuses the
    existing tab if already open). Unprobed `other` entries (`probed: false`, such as macOS
    `SF_DATALESS` cloud placeholders or unclassified files past `MAX_TEXT_PROBES_PER_LISTING` =
    1,000, D-071) also call `GET /api/file` on click so valid text and Markdown files open on
    demand and binary files report `422` without opening an editor.
  - Probed `other` entries (binary, non-UTF-8, or containing a NUL byte) stay dimmed and do nothing
    on click, `Enter`, or `Space`.
  - Rename and Delete actions in the tree remain restricted to `.dsnb`/`.ds` files and safe folders
    (never shown on plain text, Markdown, or data files).
- **Safe file CRUD** (confined strictly to the workspace root, D-016):
  - M4 v1 (`M4-20`, `M4-21`, `M4-02`) supports creating and saving `.dsnb`/`.ds` files; `M4-25`
    adds reading and saving existing non-data UTF-8 text and Markdown files (preserving dominant
    line endings and any leading UTF-8 BOM, refusing NUL bytes in disk or request bodies, and
    refusing saves to text/Markdown files under hidden or clutter path segments such as
    `.git/hooks/pre-commit`, `.env`, `node_modules`, or `target`, or with Unix executable bits
    `mode & 0o111 != 0`, while returning them with `readOnly: true` on `GET`, D-071).
    Creating (`POST`), folder creation, rename, and delete (`M4-16`) continue allowing only
    `.dsnb`/`.ds` files.
  - **The workspace file API never writes, renames, or deletes data files** (explicit query
    `output` operators from M2-25…M2-28, M2-46 and M2-47 may still write data files inside the
    D-016 sandbox):
    - All mutating endpoints (`POST`, `PUT`, and M4-16's `POST /api/dir`, `PATCH`, `DELETE`) check
      every path component under the root via `symlink_metadata` and open the final path with
      `O_NOFOLLOW`, refusing any in-root symlink (such as `notes.ds -> data/orders.csv`). *(The
      tiny TOCTOU window of an external process swapping a parent directory component mid-request
      is accepted for a local single-user tool.)*
    - Creating (`POST`) uses `OpenOptions::create_new(true)` (`O_CREAT|O_EXCL`). Renaming
      (`PATCH`, M4-16) never overwrites, refusing any non-`.dsnb`/`.ds` extension or existing
      path:
      - **Files and folders use the same no-replace rename**: `rustix`'s
        `renameat_with(RENAME_NOREPLACE)` on Linux / `RENAME_EXCL` on macOS (safe wrapper), and
        `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING` on Windows (a small `unsafe` FFI call
        with a comment explaining why, per AGENTS.md). It is one atomic step, so a crash never
        leaves the notebook under two names, and it works on filesystems without hard links
        (FAT32/exFAT drives, many SMB/NFS shares).
      - Where the no-replace rename is not supported (`EINVAL`/`ENOTSUP`, e.g. some network
        filesystems on Linux), **files** fall back to `std::fs::hard_link(from, to)` +
        `remove_file(from)` (not atomic: a crash between the two steps leaves both names, which
        is safe). **Folders** cannot be hard-linked, so a folder rename has no fallback. If the
        no-replace rename (or the file fallback) fails, refuse with a plain error that names the
        filesystem limitation; never fall back to a rename that can overwrite.
    - **OS clutter files** (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `._*` AppleDouble files) are
      allowed inside a folder being deleted or renamed. Finder creates `.DS_Store` in every folder
      it opens, and the tree hides these files, so refusing them would block almost every folder
      on macOS with no visible reason.
    - Deleting a folder (`DELETE`, M4-16) never calls `remove_dir_all`. It runs in two phases:
      1. **Verify everything first**: walk the whole tree (nested subfolders included) with
         `symlink_metadata`, and refuse the request before deleting anything if it finds a
         symlink or any file other than `.dsnb`/`.ds` and OS clutter. The refusal names the first
         blocking path (relative to the root), including hidden files.
      2. **Delete bottom-up**: unlink the verified files, then `rmdir` each folder, deepest first.
         If a new file appeared concurrently, that `rmdir` fails and the request stops. Files
         already unlinked stay deleted, and the response lists what was deleted and what was
         left, so the UI can say so instead of claiming nothing happened.

      Renaming a folder runs the same verify phase (it never needs the delete phase).
- **Data file interactions (`M4-28`, D-082)**:
  - **Single-click** (or `Enter`/`Space` on the focused row, or `Enter` in Quick Open) opens a
    **temporary data file tab** (or focuses it if already open, preserving query edits) without
    modifying the previously active notebook, and selects the file in the right-hand inspector so
    its **Source Schema** stays visible.
  - Each temporary data file tab holds one DataScript query cell initialized to `from '<rel>'`
    (with `<rel>` relative to the workspace root, no add-cell dividers), runs automatically once on
    open under D-066's display cap, and lets the user refine the query (`where`, `sort`, `render`,
    …) and re-run it manually. The tab is never saved to disk (italic tab title, "Temporary (not
    saved)" tooltip, no save-state dot, no `Save…` button, closes without prompting, lost on
    reload; `Cmd/Ctrl+S` shows a short toast and creates no file) and never writes to the data
    file.
  - Data file rows in the File Explorer have no inline `+` insert button and do not insert on
    double-click or `Enter`. To insert a data file into a notebook or script with a path relative
    to that document's parent directory (e.g. `../data/orders.parquet` inside
    `notebooks/sales.dsnb`), use the Source Schema inspector's **Insert `from '<rel>'`** action
    (or `Shift+Enter` in Quick Open).
- **Attached Tables section**: Shown only when host tables are registered (`ds ui --table ...`),
  listing their names and schemas (DuckDB UI style). Attached table rows keep their inline `+`
  button and double-click/`Enter` insert behavior (`from <table>`), while single-click or `Space`
  selects the table and shows its Source Schema in the Inspector without leaving the tree.
- **Keyboard navigation & accessibility (`M4-36`)**:
  - Follows the WAI-ARIA tree view pattern with VS Code Explorer ergonomics across both workspace
    files and Attached Tables (rendered as two `role="tree"` containers sharing one roving
    `tabIndex`, keeping status notices and the "Attached tables" heading outside `role="tree"` and
    hover action buttons out of the `Tab` order and outside `role="treeitem"`).
  - **One `Tab` stop**: exactly one visible row holds `tabIndex={0}` (the last focused row,
    persisted across sidebar collapse, else the active document's row, else the first row).
  - **Movement**: `ArrowUp`/`ArrowDown` (no wrap), `Home`/`End`, `PageUp`/`PageDown`, and
    case-insensitive type-ahead (500 ms prefix buffer; repeating a single letter cycles matches;
    `Space` appends during an active prefix and otherwise activates the row; `?` stays owned by the
    shortcuts cheat sheet). Row tooltips appear on pointer hover only, never on keyboard focus.
  - **Folders**: `ArrowRight` expands a collapsed folder or moves to the first child of an expanded
    folder (staying put while loading); `ArrowLeft` collapses an expanded folder or moves to the
    parent folder; `Enter`/`Space` toggle folders. In filter mode, `ArrowDown` from the filter box
    enters the filtered rows, `Esc` clears the filter, and `ArrowRight`/`ArrowLeft` traverse
    visible parent/child rows without changing folder expansion.
  - **Opening & actions**: `Enter` on any openable file (`.dsnb`, `.ds`, plain text, Markdown, or
    data file) opens or activates its tab and moves focus into the document (first/last-focused cell
    frame for notebooks, empty canvas for empty notebooks, editor for scripts, writable text, data,
    and edit-mode Markdown tabs, document card for read-only text and rendered Markdown tabs,
    content area for loading/error tabs) unless focus moved
    elsewhere or loading failed. `Space` and mouse click open the file while keeping focus on the
    row. On manageable `.dsnb`/`.ds` files and folders, `F2` renames (returning focus to the
    renamed row), `Delete` (`Cmd+Backspace` on macOS) opens the delete confirmation dialog (moving
    focus to the next visible row outside a deleted file or expanded folder, or to the filter box
    if empty), and `Shift+F10` / `ContextMenu` opens the Actions menu with its first item focused.
  - **Entering, leaving & stability**: `Cmd/Ctrl+Shift+E` (or Command Palette's **Focus File
    Explorer**) opens the sidebar if collapsed and focuses the roving row (or filter box / empty
    state button when no rows are visible). `Esc` on a row or collapsing the sidebar (`Cmd/Ctrl+B`)
    while the tree has focus returns focus to the active document. Watcher updates, rescans,
    hidden-files toggles, and folder collapses keep focus on the same path if still visible, else
    move it to the collapsed parent, sibling neighbor, nearest visible ancestor, or nearest row
    (never `<body>`).
- **Live workspace sync** (M4-09, over M4-10's file-change events): file additions, renames, and
  deletions on disk update the tree and invalidate `Session`'s schema cache automatically, and an
  external change to the open file shows the "changed on disk" banner right away instead of on the
  next save. (Before M4-09, M4-02 detects external edits only through the `409` on save.)

### 4.2 Center Pane — Notebook Canvas

- **Header & tabs** (D-069): the center pane's header is a slim multi-file tab bar, from M4 v1
  (`M4-02`). Each open notebook, script, plain text file (`M4-26`), Markdown file (`M4-27`),
  temporary data file view (`M4-28`, italic title, no save-state dot, "Temporary (not saved)"
  tooltip, lost on reload), or Scratchpad is a tab that keeps its outputs, scroll position, and
  undo history alive; the tab shows the file's save state (or `Read-only` for read-only text and
  Markdown files, or no dot for temporary data views) and its tooltip the full path (there is no
  separate path breadcrumb). Tab pinning lands in `M4-17`, Quick Open (`Cmd/Ctrl+P`) in `M4-05`
  (which also opens and focuses plain text, Markdown, and data files).
- **Plain text file tabs (`M4-26`)**:
  - **Editor**: a single CodeMirror 6 editor displaying the file as plain text—no syntax
    highlighting, no DataScript live checking (`POST /api/check`), and no Run controls in the tab
    bar or editor header.
  - **Auto-save, conflicts & line endings**: edits auto-save after the standard debounce through
    the existing `FileSaveQueue` / `ServerRuntime` save path; `Cmd/Ctrl+S` flushes immediately,
    closing a tab with pending edits flushes before closing, external changes (`409` or
    `workspaceChanged`) show the standard "changed on disk" banner (`Reload from disk` /
    `Overwrite disk`), and the server preserves dominant CRLF line endings and any leading UTF-8
    BOM on save (D-071).
  - **Read-only files**: text files the server marks `readOnly: true` (under hidden/clutter paths
    such as `.env` or `.git/config`, or Unix executable files) open in a read-only CodeMirror view
    with a quiet note explaining why they cannot be edited, and never attach a save queue or send
    `PUT /api/file`.
  - **Binary refusal (`422`)**: if `GET /api/file` rejects a file with `422` (e.g. a file whose
    first 8 KiB were valid UTF-8 but which contains a NUL byte or invalid UTF-8 later, or an
    unprobed binary file), the UI displays the server's error message without opening an editor.
- **Markdown file tabs (`M4-27`)**:
  - **Reuse & view**: `.md` files reuse the same standalone Markdown viewer/editor component as
    notebook Markdown cells (`M4-15`: GFM + DOMPurify with the same inline-image rules). The tab
    opens **rendered by default**; clicking the **pencil (Edit)** button (or clicking the prose)
    switches to edit mode in CodeMirror with Markdown syntax highlighting; clicking the **check
    (Render)** button, `Cmd/Ctrl+Enter`, or `Esc` returns to the rendered view. Notebook-only
    shortcuts (`Shift+Enter` advancing to the next cell, cell kind switching) and Run controls do
    not apply, and `POST /api/check` is never called.
  - **Plain code fences**: ```` ```ds ```` fences inside a `.md` file render as plain code blocks
    with no Run controls—they are never parsed as notebook cells or executed.
  - **Outline**: the right-hand **Outline** tab lists the `.md` file's Markdown headings (`#`,
    `##`, `###`, …) for quick jumping in both rendered and edit modes.
  - **Auto-save, read-only & binary refusal**: the check button only switches the view (it is not a
    manual save button). Edits auto-save with the standard debounce through the same
    `FileSaveQueue` / `ServerRuntime` path as plain text tabs (`Cmd/Ctrl+S` flushes immediately,
    closing a tab flushes pending edits, `409`/external edits show the conflict banner, and dominant
    CRLF / UTF-8 BOM are preserved). Files the server marks `readOnly: true` (hidden/clutter paths
    or Unix executable files) omit the pencil button, ignore clicks to edit, show the same quiet
    read-only note, and never queue saves. Binary `422` refusals show the error message without
    opening a tab.
- **Large file safeguards (`M4-29`)**:
  Opening large files from the File Explorer or Quick Open uses `sizeBytes` returned by
  `GET /api/files` to guard before fetching or auto-running, backed by HTTP `413` handling when a
  file grows on disk after listing. Thresholds were measured in headless Chromium (1440×900)
  against `ds ui` using wall-clock open latency, `PerformanceObserver` long-task durations, and a
  10 ms main-thread timer probe:

  | File category | Threshold | Behavior above threshold | Measured basis |
  |---|---|---|---|
  | Any editable file (`text`, `markdown`, `.ds`, `.dsnb`, unprobed `other`) | **16 MiB** (`MAX_EDITABLE_FILE_BYTES`) | Refused pre-fetch and on HTTP `413` (`payload_too_large`) with a clear in-tab message (**Check again** / **Close tab**) and **no editor** | Matches `datascript-server`'s hard `413` limit |
  | Plain text, `.ds`, `.dsnb`, unprobed non-Markdown `other` | **2 MiB** (`LARGE_TEXT_WARNING_BYTES`) | In-tab warning before calling `GET /api/file` with **Open read-only**, **Open for editing** (or **Open anyway** for `.ds`/`.dsnb`), and **Cancel** | Up to 2 MiB: open 148–266 ms, auto-save block < 36 ms; at 4 MiB auto-save `JSON.stringify` crosses 50 ms (59–80 ms), reaching 144–246 ms at 8–15 MiB |
  | Markdown (`.md`, including unprobed `.md`) | **256 KiB** (`LARGE_MARKDOWN_WARNING_BYTES`) | In-tab warning before calling `GET /api/file` with **Open as plain text** (read-only CodeMirror, skips Markdown rendering & Outline), **Open rendered**, and **Cancel** | `marked` + `DOMPurify` + DOM mount (+ Outline `marked.lexer`) stays ~170–270 ms at 256 KiB, but freezes 340–520 ms at 512 KiB, 0.65–1.0 s at 1 MiB, and 1.3–2.1 s at 2 MiB; raw CodeMirror stays < 120 ms (0 ms long-task) |
  | Temporary data file tabs (`M4-28`) | **50 MiB** (`LARGE_DATA_AUTORUN_BYTES`) | Opens the temporary tab and loads **Source Schema** immediately, but skips automatic `from '<rel>'` execution on open and shows a warning banner with **Preview 100 rows** (`| take 100`) and **Run query** | Narrow 150 MiB CSVs stay < 200 ms under D-066's 10,000-row cap, but wide files (600 cols = 50.6 MiB) and large-cell files (10 cols × 1–2 KiB = 96–192 MiB) take 2.5–5.7 s and block 137–466 ms decoding 10,000 rows |
  | Result Profiler (`ResultProfilerView`) | **1,000,000 cells** (`columns × rows`, `WIDE_RESULT_PROFILE_CELLS`) | Shows an opt-in **Profile anyway** banner instead of synchronously profiling every column on open | 300 cols × 10,000 rows blocks the main thread for 1.4 s; 600 cols × 10,000 rows blocks for 3.0 s |

  Tabs opened via the large-file **Open read-only** or **Open as plain text** action attach no save
  queue and skip automatic background re-fetches on external disk writes (`workspaceChanged`).
- **Cell list & reordering**:
  - Every cell has a quiet left gutter drag handle supporting pointer drag-and-drop reordering and
    `ArrowUp`/`ArrowDown` keyboard reordering when the handle is focused, plus **Move cell up**,
    **Move cell down**, and **Convert to …** actions in the cell overflow menu (`M4-15`). Command
    Mode adds cell-level keyboard reordering (`Shift+Up`/`Shift+Down`, `Shift+K`/`Shift+J`,
    `M4-05`) plus the Command Palette—leaving `Alt+Up`/`Alt+Down` free for CodeMirror line
    movement.
  - Subtle `+ DataScript  + Markdown` insert dividers appear between cells on hover or at the end
    of the notebook.
- **Markdown cells**:
  - Rendered by default (GFM: headings, tables, task lists, inline code, links, code blocks)
    through DOMPurify, backed by the SPA's strict Content-Security-Policy (§6). **External remote
    `http(s)://` images and relative workspace image files are not loaded in v1** (inline `data:`/
    `blob:` images only; prevents tracking pixels from cloned repos and avoids exposing an
    arbitrary file-serving route).
  - Click/double-click, press `Enter` (in Command Mode), or click the cell toolbar's **pencil
    (Edit)** button to edit raw Markdown in CodeMirror, with Markdown syntax highlighting.
  - `Cmd/Ctrl+Enter` or the toolbar's **check (Render)** button renders in place; `Shift+Enter`
    renders and advances to the next cell; `Esc` renders and exits to Command Mode on that cell.
  - The toolbar (shown on hover/focus, like other cell actions) has no Run button on Markdown
    cells; the check button takes its place while editing.
- **Cell kind switch**: While a cell is being edited, a quiet kind label in its corner
  (`Markdown` / `DataScript`) switches the cell between Markdown and DataScript, keeping its text.
- **DataScript cells**:
  - **Editor**: CodeMirror 6 with DataScript syntax highlighting (matching D-026), inline
    diagnostic squiggles, hover documentation, signature help, and context-aware autocomplete
    backed by `datascript_compiler::ide`.
  - **Cell header / status bar**: Compact Play/Stop button, execution duration, row count, and
    distinct source-scan count (`4,589 rows · 105ms · 3 sources`), Stale badge (when applicable),
    Chart/Table toggle (for `| render` queries), fullscreen expand, and overflow menu (duplicate,
    split, copy query, collapse output, delete).
  - **Diagnostics panel**: Renders any compiler or runtime `Diagnostic`s in rustc/Claude-Code style
    with clickable **Apply fix** buttons for machine-applicable `Suggestion`s. Secondary labels that
    point into another cell (e.g. `DS1003`'s first definition, or `DS1085` from a run) render as
    jump links to that cell.
  - **Tabular output (virtualized Arrow grid, `M4-09`)**:
    - Reads Arrow IPC `RecordBatch`es directly via `apache-arrow` with row and column virtualization
      (`@tanstack/react-virtual`).
    - Row index gutter, compact monochrome column headers with type glyphs (`T` string, `#`
      long/int/real/decimal, `dt` datetime, `ts` timespan, `b` bool, `id` guid, `{}` dynamic) and a subtle
      null indicator (clicking opens the column in the right-hand profiler), subtle italic `NULL`
      cell styling, column resizing, click-to-copy cell/row, and quick export menu.
    - **Truncation-aware sorting**: client-side column sort clearly labels *"sorted first {N}
      rows"* using the run's actual `rowLimit` whenever the result is truncated (D-066), and every
      column header offers a **Sort in query** action that inserts `| sort by <col> desc` (or
      `asc`, always explicit so `DS2103` never fires, D-005) **before any trailing `| render ...`**
      (or updates an existing `sort` in place) and re-runs over all rows so code remains the single
      source of truth.
  - **Visualization output (`| render`, `M4-03`)**:
    - Queries ending with `| render <kind>` default to Chart view with a **Chart / Table**
      toggle and PNG/SVG download.
    - Supports all 9 render kinds in [LANGUAGE.md §6](LANGUAGE.md#6-render): `table`, `timechart`,
      `linechart`, `areachart`, `barchart` (horizontal), `columnchart` (vertical), `piechart`,
      `scatterchart`, and `card` (KPI summary card).
    - Plain table queries without `| render` stay in Table view by default; a quiet
      **Visualize (`| render`)** helper can append a starter `| render ...` line to the query so
      DataScript code remains the single source of truth (D-064).
    - Unrenderable specs (e.g. >500 distinct series or empty chart data) degrade gracefully with a
      clear explanatory banner and one-click switch to Table view—never hanging the tab.
    - Inline charts require `Ctrl`/pinch to wheel-zoom so plain mouse-wheel scrolling in notebooks
      is never hijacked (bare wheel zooms in fullscreen), and zoom/legend selections carry across
      inline ↔ fullscreen transitions. In `stacked100` charts, shares are computed from all series
      in the query result, so hiding a series in the legend preserves the remaining series' shares
      of the total rather than rescaling to 100%.

### 4.3 Right Pane — Contextual Inspector (Collapsed by Default)

The right pane starts collapsed so wide tables keep full horizontal space, and opens on demand via
`Cmd/Ctrl+Shift+B`, the top-bar inspector icon, selecting a data file in the left tree, or clicking
a column header's stats badge. It provides contextual views (with Outline and Scope tabs added in
`M4-17`):

1. **Inspector (default contextual tab, M4-04)**:
   - **When a cell with results is focused → Live Result Profile (DuckDB UI style)**:
     - Header: total rows (explicitly labelled `"of first {N} rows"` using the run's actual
       `rowLimit` when truncated per D-066), column count, copy-schema button, column search input,
       and sort selector (`Default`, `Name`, `Null %`, `Distinct`).
     - Per-column row: monochrome type glyph, column name, distinct count, null % pill, and compact
       distribution summary (inline sparkbar / top values / min–max on expand).
     - Computed **client-side** over the cell's loaded Arrow `RecordBatch`es, so it works with zero
       extra server round-trips in `ds ui`, WASM, and desktop alike.
   - **When a data file or attached table is selected in the left tree → Source Schema**:
     - File path, format, size, and searchable column list (`name`, DataScript type, and underlying
       Arrow type when projection-only).
     - Quick actions: **Insert `from '<rel>'`** (relative to the active notebook's parent dir),
       **New preview cell (`take 100`)**, and **Describe** (`from '<rel>' | describe`, M2-23).
2. **Outline (Obsidian style, M4-17)**:
   - Interactive jump list of Markdown headings (`#`, `##`, `###`) and DataScript cells (showing
     defined `let` names or `render` title / first line) for fast navigation in long notebooks.
3. **Scope (`let`s, M4-17)**:
   - Lists every scalar `let` (name, type, constant value if known) and tabular `let` (name,
     inferred output columns & types, defining cell link) visible to the currently focused cell.

---

## 5. Keyboard Shortcuts & Command Mode

The UI uses a **hybrid modeless + cell Command Mode** model (D-064). Shortcuts are chosen to avoid
CodeMirror 6 editing bindings (`Alt+Up/Down` move line, `Cmd/Ctrl+Shift+Up/Down` selection), OS
dead keys / `AltGr`, and browser-reserved chords (`Ctrl+W`, `Ctrl+Shift+N`, Firefox's
`Cmd/Ctrl+Shift+P`). Because browser chord reservation varies across platforms (for example,
Chrome's `Cmd/Ctrl+Shift+B` bookmarks bar toggle on macOS), M4-05 tests verify preventability and
every action remains reachable via the Command Palette (`Cmd/Ctrl+K`) and toolbar icons. Modifier
chords match on `KeyboardEvent.code`, browser-safe `Alt` chords (`Alt+W`, `Alt+N`) fire only
outside text inputs (preserving macOS `Option` dead keys inside CodeMirror), and `Ctrl+Alt+Enter`
ignores `AltGraph` events on Windows European layouts.

### Global & Modeless Shortcuts

| Action | macOS | Windows / Linux |
|---|---|---|
| Run DataScript cell / render Markdown cell in place | `Cmd+Enter` | `Ctrl+Enter` |
| Run / render cell & advance (or insert below) | `Shift+Enter` | `Shift+Enter` |
| Run statement at cursor *(ignores `AltGraph`; also in cell gutter)* | `Cmd+Alt+Enter` | `Ctrl+Alt+Enter` |
| Run all cells | `Cmd+Shift+Enter` | `Ctrl+Shift+Enter` |
| Cancel running query | `Cmd+.` | `Ctrl+.` |
| Leave Edit Mode (renders Markdown) → Command Mode | `Esc` | `Esc` |
| Command Palette *(primary; `Cmd/Ctrl+Shift+P` alias where browser allows)* | `Cmd+K` | `Ctrl+K` |
| Quick Open file / notebook *(M4-05)* | `Cmd+P` | `Ctrl+P` |
| Toggle left sidebar (Files; moves focus to active document if collapsing while tree is focused) | `Cmd+B` | `Ctrl+B` |
| Focus File Explorer *(opens sidebar if collapsed; preventable in Chromium, conflicts with Firefox DevTools Network on Windows/Linux — Command Palette fallback, M4-36)* | `Cmd+Shift+E` | `Ctrl+Shift+E` |
| Toggle right sidebar (Inspector; verify `preventDefault` in Chrome, toolbar fallback) | `Cmd+Shift+B` | `Ctrl+Shift+B` |
| Save immediately / Save Scratchpad | `Cmd+S` | `Ctrl+S` |
| Close active tab *(M4-02 tabs, chord wired in M4-05; outside text inputs in browser; `Cmd/Ctrl+W` in desktop shell)* | `Alt+W` | `Alt+W` |
| New Scratchpad notebook *(M4-05; outside text inputs in browser; `Cmd/Ctrl+Shift+N` in desktop shell)* | `Alt+N` | `Alt+N` |
| Toggle line comment (in cell editor) | `Cmd+/` | `Ctrl+/` |

### Cell Command Mode (`Esc` from editor → cell frame focused; `Enter` re-enters editor, M4-05)

| Key | Action |
|---|---|
| `j` / `Down`, `k` / `Up` | Move selection to next / previous cell |
| `Shift+Up` / `Shift+Down` (or `Shift+K` / `Shift+J`) | Reorder selected cell up / down |
| `Enter` | Enter Edit Mode on selected cell |
| `a` / `b` | Insert new DataScript cell above / below |
| `m` / `y` | Convert selected cell to Markdown / DataScript |
| `d d` | Delete selected cell |
| `z` | Undo last cell structure change (delete/move/convert) |
| `x` / `c` / `v` | Cut / copy / paste cell |
| `o` | Toggle output collapsed / expanded |
| `?` | Open keyboard shortcuts cheat sheet |

### File Explorer (`Cmd/Ctrl+Shift+E` or `Tab` into the file tree, M4-36)

| Key | Action |
|---|---|
| `Up` / `Down` | Move focus to previous / next visible row (no wrap; spans Attached Tables) |
| `Home` / `End` | Move focus to first / last visible row |
| `PageUp` / `PageDown` | Move focus up / down by one visible viewport page |
| `Right` | Expand collapsed folder, or move to first child of expanded folder |
| `Left` | Collapse expanded folder, or move to parent folder |
| `Enter` | Open file and focus document; toggle folder; insert Attached Table (`from <table>`) |
| `Space` | Open file keeping focus in tree; toggle folder; select Attached Table (Source Schema) |
| `F2` | Rename focused `.dsnb`/`.ds` file or folder |
| `Delete` (`Cmd+Backspace` on macOS) | Open delete confirmation dialog for focused `.dsnb`/`.ds` file or folder |
| `Shift+F10` / `ContextMenu` | Open Actions menu with first item focused (`Esc` closes back to row) |
| Printable characters | Case-insensitive type-ahead jump (500 ms buffer; repeat letter to cycle; `Space` extends active buffer) |
| `Down` / `Esc` *(in filter box)* | Move focus to first filtered row / clear active filter |
| `Esc` *(on a tree row)* | Return focus to the active document |

---

## 6. Architecture, Stack & Multi-Target Reuse

### Frontend stack (D-063, closes Q-002)

- **UI Framework**: React + TypeScript + Vite
- **Styling**: Tailwind CSS with semantic CSS custom properties (`--surface-*`, `--border-*`,
  `--text-*`, `--accent-*`) for zero-flash dark/light theming and monochrome SVG icons
- **Editor**: CodeMirror 6 (lightweight, multi-instance friendly for notebooks, native diagnostics &
  completion extensions, small bundle for WASM)
- **Data interchange**: Apache Arrow IPC (`apache-arrow`)
- **Grid virtualization**: `@tanstack/react-virtual`
- **Charts**: Apache ECharts (tree-shaken modules covering all 9 `RenderSpec` kinds; the Canvas
  renderer draws on screen, and SVG download re-renders the chart off-screen with the
  `SVGRenderer`, since a Canvas chart can only export PNG)
- **Markdown rendering**: `marked` or `markdown-it` + DOMPurify, reinforced by the server's strict
  CSP header
- **Testing**: Vitest (unit/component tests) + Playwright (E2E & chart visual regression tests)

### The `Runtime` abstraction (Web, WASM, Desktop, VS Code)

All UI logic talks exclusively to a TypeScript `Runtime` interface, never calling `fetch` or
`WebSocket` directly from components:

```ts
export interface Runtime {
  readonly capabilities: {
    workspaceFiles: boolean;      // true in ds ui & Tauri; false/virtual in WASM playground
    streamingExport: boolean;     // true in ds ui & Tauri; client-side blob export in WASM
    exportFormats: string[];      // from GET /api/info on ds ui (v1: "csv", "ndjson")
    hostTables: boolean;
    outputCache?: boolean;        // true when local output cache is available (M4-07)
  };

  // Workspace info & preferences (persisted in OS config dir on ds ui; localStorage on WASM)
  getInfo(): Promise<WorkspaceInfo>;
  updatePrefs(patch: Partial<WorkspacePrefs>): Promise<WorkspacePrefs>;

  // Language & execution
  // check checks the whole notebook in one pass ({ path, cells } -> diagnostics grouped by cellIndex)
  check(req: CheckRequest): Promise<CheckResponse>;
  run(req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle; // RunRequest { cells, targetCellIndex, mode: "cell" | "statement" | "bindings", statementIndex?, nowMicros? }; RunEvent includes nowMicros, rowLimit, sourceCount
  complete(req: IdeRequest): Promise<CompletionResponse>;
  hover(req: IdeRequest): Promise<HoverResponse | null>;
  signatureHelp(req: IdeRequest): Promise<SignatureHelpResponse | null>;
  schemaOf(source: string): Promise<SchemaResponse>;
  // ExportRequest carries the run-time snapshot { path, cells, targetCellIndex, statementIndex, nowMicros, format }
  exportResult(req: ExportRequest): Promise<void>;

  // Workspace files (when capabilities.workspaceFiles is true)
  listFiles(dir?: string): Promise<FileEntry[]>;
  // Returns structured cells ({ kind, text }, parsed by datascript-compiler) for `.dsnb`, or UTF-8 text for `.ds`/text/Markdown, plus version/etag (and readOnly for hidden text/Markdown files)
  readFile(path: string): Promise<FileDocument>;
  // expectedVersion is required (428 without it); at most one writeFile per path in flight (§2); WriteResult = { version }
  writeFile(path: string, doc: FileDocumentInput, expectedVersion: string): Promise<WriteResult>;
  createFile(path: string, doc?: FileDocumentInput): Promise<FileEntry>;
  // Added in M4-16:
  createDir?(path: string): Promise<FileEntry>;
  renameFile?(from: string, to: string): Promise<FileEntry>;
  deleteFile?(path: string): Promise<void>;
  // Added in M4-09 (consumes M4-10's WS file-change events):
  subscribeWorkspace?(onEvent: (ev: WorkspaceEvent) => void): () => void;
  // Added in M4-07 (local output cache across reloads: OS cache dir on ds ui, IndexedDB on WASM):
  putCachedOutput?(entry: CachedOutputPutRequest): Promise<void>;
  lookupCachedOutputs?(req: CachedOutputLookupRequest): Promise<CachedOutputMatch[]>;
  clearCachedOutputs?(target?: CachedOutputClearTarget): Promise<CachedOutputClearResult>;
}
```

How each target plugs in:

| Surface | Runtime implementation | Notes |
|---|---|---|
| **Local Web UI (`ds ui`)** | `ServerRuntime` (M4) | HTTP + WebSocket to `datascript-server` (`axum`, 127.0.0.1, `HttpOnly` session cookie, Origin check, CSP, D-016 sandbox) |
| **WASM Playground** | `WasmRuntime` (M5-03) | In-browser Web Worker (`@datascript/wasm`); dropped/sample files mapped as virtual workspace entries; parses/serializes `.dsnb` via the same compiled-to-WASM `datascript-compiler` module |
| **VS Code Results Panel** | Direct component import (M3-06) | Imports `web/src/components/results/` (Arrow grid from M4-09, ECharts `RenderSpec` chart from M4-03, diagnostic cards) into a dedicated Vite webview bundle |
| **Desktop App** | `ServerRuntime` (M8, Phase 1); optional `TauriRuntime` (M8-12) | Tauri 2 shell (no Node/Electron) that runs `datascript-server` in-process on `127.0.0.1` and opens a window at its launch URL (D-080). Native extras (folder picker, menus, save dialog, reveal in file manager) go through an optional `runtime.host` bridge, never desktop-only HTTP endpoints. Phase 2 (M8-12) can replace HTTP with Tauri IPC over the same `Runtime` interface |

### Server auth, CSP & API contract (`datascript-server`, M4-01, M4-10, M4-14, M4-04 & M4-16)

*(The workspace files endpoints, `/api/files` and `/api/file`, are M4-20; the IDE endpoints,
`/api/complete`, `/api/hover` and `/api/signature-help`, are M4-33, split out of M4-04.)*

- **Cookie-based session auth**: Opening the launch URL `http://127.0.0.1:<port>/?token=<token>`
  validates the per-launch token on the server, mints a **separate random session id**, sets
  `Set-Cookie: ds_session_<port>=<session id>; HttpOnly; SameSite=Strict; Path=/`, and responds
  with `302 Found` to `/`. Page reloads (`F5`), duplicate tabs, and restored tabs remain
  authenticated for the server's lifetime, and neither secret is readable from JavaScript.
  - **Why the port is in the cookie name**: cookies are not isolated by port (RFC 6265), and
    SameSite ignores the port too, so every server on `127.0.0.1` shares one cookie jar. A fixed
    name would let a second `ds ui` (on another port) overwrite the first one's cookie and sign
    its tabs out. The cookie value is a session id rather than the launch token because the launch
    token is printed in the terminal and lands in browser history.
  - **`GET /` without a valid session cookie** (and without a valid `?token=`) returns a small
    static page saying to open the URL that `ds ui` printed, rather than an SPA that then fails
    every API call with `401`.
- **`Origin` enforcement**: Every mutating HTTP endpoint (`POST`, `PUT`, `PATCH`, `DELETE`) and the
  `WS /api/ws` handshake require the session cookie AND verify that the `Origin` header
  matches the server's local origin. Read endpoints (`GET`) require the session cookie.
- **Content-Security-Policy (defense in depth)**: The SPA HTML response sends:
  ```text
  Content-Security-Policy: default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'
  ```
  (`style-src 'unsafe-inline'` is required by CodeMirror 6 and ECharts runtime styling; this
  enforces remote-image blocking and blocks `<video poster>`, `<audio>`, CSS external `url()`,
  inline scripts, and iframes at the browser level even if Markdown sanitization ever had a bug.)
- **Streaming downloads**: `POST /api/export` (cookie + `Origin` check) mints a short-lived
  single-use download ticket (`/api/export/<ticket>`). `GET /api/export/<ticket>` requires the
  session cookie, verifies `Sec-Fetch-Site: same-origin` when present, consumes the ticket
  atomically, and streams `Content-Disposition: attachment` straight to disk without buffering in browser
  memory.
- **Export errors never produce a file that looks complete**, and never leave the page:
  - `POST /api/export` checks and plans the snapshot and starts the query (`Session::start` up to
    the target `QueryStream`) before it mints the ticket. Check, `DS1085`, sandbox, and
    source-not-found errors come back from the `POST` as diagnostics, with no ticket. The ticket
    holds the started stream; it expires after 60 s, and expiry drops the stream (cancelling the
    query).
  - The SPA starts the download by clicking a programmatic `<a href="/api/export/<ticket>"
    download>`. A same-origin `download` link never unloads the page, and a `4xx` answer (ticket
    used, expired, or unknown) shows as a failed download instead of replacing the SPA. This is why
    `frame-src 'none'` in the CSP costs nothing: no hidden iframe is needed.
  - If a runtime or I/O error happens after the `200` headers are sent, the server **aborts the
    connection** (no final chunk / no clean end), so the browser marks the download as failed
    rather than complete. The server also sends an `exportFailed` event with the `Diagnostic`
    over `WS /api/ws`, and the cell footer shows it.

| Endpoint | Milestone | Purpose |
|---|---|---|
| `GET /?token=...` | M4-01 | Validates launch token, sets the `HttpOnly; SameSite=Strict` `ds_session_<port>` cookie (random session id), `302` redirects to `/`; without a valid cookie or token, serves a static "open the printed URL" page |
| `GET /api/info` | M4-01 | Root folder name, capabilities, persisted preferences (`row_limit`, theme), registered host tables, and `exportFormats` (the formats this server can write; added by M4-14) |
| `PATCH /api/prefs` | M4-01 | Persist per-root UI preferences (`row_limit`, theme) in the user's OS config dir (`dirs::config_dir()`) |
| `GET /api/files?dir=&includeHidden=` | M4-20, M4-25 | Directory tree under root (sandboxed, D-016); classifies `.dsnb`/`.ds`/data by extension (data takes precedence) and other regular files as `text`, `markdown` (`.md`), or `other` via an 8 KiB UTF-8/no-NUL prefix probe (D-071) |
| `GET /api/file?path=` | M4-20, M4-25 | Read a `.dsnb` (parsed cells `{ kind, text }` + frontmatter), `.ds` script, or non-data UTF-8 text/Markdown file + `version` (etag; leading UTF-8 BOM stripped on `text`/`markdown`; `readOnly: true` for hidden/clutter or Unix-executable text/Markdown files; `403` for data files, `422` for invalid UTF-8 or NUL bytes, D-071) |
| `PUT /api/file` | M4-20, M4-25 | Atomic save (per-path lock, required `expectedVersion` (`428` without it), `409` check, idempotent `200` on match, lossless `.dsnb` content diff via `datascript-compiler`, line-ending and UTF-8 BOM preservation on text/Markdown/script saves, temp file + `sync_all` + rename; refuses data files, hidden/clutter or Unix-executable text/Markdown files (`403`), NUL bytes (`400`/`422`), and symlink components, D-071). Returns `WriteResult { version }` |
| `POST /api/file` | M4-20 | Create a new `.dsnb` or `.ds` file atomically (`O_CREAT\|O_EXCL`; refuses non-`.dsnb`/`.ds` paths, existing files, and symlink components) |
| `POST /api/dir`, `PATCH /api/file`, `DELETE /api/file` | M4-16 | Create folders, rename (no-clobber: `rustix` no-replace rename / `MoveFileExW` for files and folders, `hard_link` fallback for files only), or delete `.dsnb`/`.ds` files or safe folders (verify the whole tree first, then per-file unlink + bottom-up `rmdir`; refuses symlinks and any folder containing files other than `.dsnb`/`.ds` and OS clutter such as `.DS_Store`) |
| `GET /api/schema?source=` | M4-01 | Inspect schema of a file or host table via `Session` |
| `POST /api/check` | M4-01 | Check a `.ds` script or whole `.dsnb` notebook in one pass (`{ path, cells }` → diagnostics grouped by `cellIndex` (every cell, Markdown included) in UTF-16 offsets + per-cell in-scope `let` summaries) |
| `WS /api/ws` | M4-10 | Multiplexed stream for: (1) query execution (`run` with `mode` = `cell` / `statement` (+ `statementIndex`) / `bindings` and optional shared `nowMicros` for Run all / `cancel` → `started` with `nowMicros` and `rowLimit`, then per result its `statementIndex` and `sourceCount`, streaming capped Arrow IPC batches + `RenderSpec` + diagnostics incl. `DS4060`/`DS1085` + timing, suppressing `DS0004` for `bindings` runs and `let`-only cells), and (2) workspace file-change notifications |
| `POST /api/export` | M4-14 | Accepts the run-time cell snapshot `{ path, cells, targetCellIndex, statementIndex, nowMicros, format }` (`statementIndex` is 0-based among the target cell's own query statements), checks, plans and starts the query (returning diagnostics instead of a ticket on failure), and returns a short-lived single-use download URL `/api/export/<ticket>` |
| `GET /api/export/<ticket>` | M4-14 | Requires the session cookie + one-shot ticket (checks `Sec-Fetch-Site` when present) and streams the full uncapped result as `Content-Disposition: attachment`, aborting the connection on a mid-stream error (plus a WS `exportFailed` event) via `datascript_engine::writers` (v1: `csv`, `ndjson`; `json` once M2-47 lands, `parquet` once M2-27 lands, `xlsx` once M2-28 lands) |
| `POST /api/complete`, `/api/hover`, `/api/signature-help` | M4-33 | IDE helpers (`{ path, cells, targetCellIndex, offset }`) backed by `datascript_compiler::ide` over the same `StitchedProgram` as runs (every upstream `let` in scope, §3) |

### Cross-cell combined program & `.dsnb` parser (`datascript-compiler`, M4-08 & M4-13)

Both the dependency-free, line-based `.dsnb` Markdown fence scanner/serializer and the
segment-stitching / span-mapping primitive (`StitchedProgram`, extracted from `ReplProgram` in
`datascript-cli`, which delegates to it) live in **`datascript-compiler`** (pure, no I/O,
`wasm32`-compatible). `datascript-server` (M4-01, M4-20, M4-10, M4-14, M4-33), `datascript-cli` (`ds run`/
`ds check`/`ds explain` on `.dsnb`, M4-06), `datascript-lsp` (M4-06), and `datascript-wasm` (M5)
all reuse them:
- Whole-notebook check stitches every DataScript cell's statements in document order (mapping every
  diagnostic span back to `{ cellIndex, start, end, line, column }` in UTF-16, D-025).
- Runs, exports, and IDE requests (`run`, `export`, `complete`, `hover`, `signature_help`) compile
  every upstream `let` statement in document order, separated by `\n;\n` glue segments, followed
  by the part of the target cell the request needs. Runs and exports then apply the `DS1085` rule
  in [§3](#upstream-let-prepending--ds1085); IDE requests return no diagnostics.
- Relative file paths inside the notebook resolve against the `.dsnb` file's parent directory (or
  the workspace root for unsaved Scratchpads), always enforced by the D-016 sandbox in `ds ui`.
