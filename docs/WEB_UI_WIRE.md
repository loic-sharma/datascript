# DataScript Web UI JSON & WebSocket Wire Contract

This document defines the exact JSON and WebSocket wire protocol spoken by `datascript-server`
(`ds ui`) and shared with the `web/` `Runtime` abstraction and `@datascript/wasm` (M5).

Related documents: [WEB_UI.md](WEB_UI.md), [ARCHITECTURE.md](ARCHITECTURE.md),
[DIAGNOSTICS.md](DIAGNOSTICS.md), and [DECISIONS.md](DECISIONS.md) (D-015, D-016, D-025, D-047,
D-055, D-064–D-068, D-071).

---

## 1. Conventions & Shared Types

- All JSON keys use **camelCase**. Optional fields that are unset are omitted (never `null`, except
  where explicitly noted such as `CellHelp.suggestion` and `CellDiagnostic.primary` / `cellIndex`).
- **UTF-16 positions (D-025):** every span offset (`start`, `end`) and 1-based `line` / `column` in
  diagnostics is counted in UTF-16 code units, matching JavaScript strings and CodeMirror 6.
- **Cell indexes:** `cellIndex` and `targetCellIndex` are 0-based across **all** cells in document
  order, Markdown cells included (`WEB_UI.md §2`).
- **Statement indexes:** `statementIndex` is 0-based across **only the target cell's own query
  statements**, ignoring `let` statements and upstream cells (`WEB_UI.md §3`).
- **Timestamps:** `nowMicros` is an integer count of microseconds since the Unix epoch (`1970-01-01T00:00:00Z`),
  which fits safely in IEEE-754 JavaScript `number` (`Number.MAX_SAFE_INTEGER ≈ 9.007e15`) until
  year 2255.

### `Cell`

```json
{ "kind": "datascript", "text": "from 'data/orders.csv' | take 10" }
{ "kind": "markdown",   "text": "# Revenue overview" }
```

- `kind`: `"datascript" | "markdown"`
- `text`: UTF-8 string with LF line endings.

### `SchemaColumn`

```json
{ "name": "amount", "type": "real" }
{ "name": "meta",   "type": "Utf8", "arrowType": "Utf8" }
```

- `name`: column name.
- `type`: DataScript type name (`"bool"`, `"int"`, `"long"`, `"real"`, `"string"`, `"datetime"`,
  `"timespan"`), or the Arrow type string for a projection-only column (`DS2008`).
- `arrowType` *(optional)*: present only for projection-only columns (`DS2008`).

### `CellDiagnostic`

Produced by `StitchedProgram::map_diagnostics_utf16` and `StitchedProgram::map_cell_diagnostics_utf16`
(`crates/datascript-compiler/src/stitch.rs`):

```json
{
  "code": "DS1001",
  "severity": "error",
  "message": "unknown column `amout`",
  "cellIndex": 2,
  "primary": {
    "span": {
      "cellIndex": 2,
      "start": 39,
      "end": 44,
      "line": 1,
      "column": 40,
      "endLine": 1,
      "endColumn": 45
    },
    "message": "no column named `amout` here"
  },
  "secondary": [],
  "help": [
    {
      "message": "a column with a similar name exists: `amount`",
      "suggestion": {
        "applicability": "machine-applicable",
        "edits": [
          {
            "span": {
              "cellIndex": 2,
              "start": 39,
              "end": 44,
              "line": 1,
              "column": 40,
              "endLine": 1,
              "endColumn": 45
            },
            "replacement": "amount"
          }
        ]
      }
    }
  ],
  "notes": [
    "columns available at this point: order_id, customer_id, amount"
  ]
}
```

- `severity`: `"error" | "warning" | "info"`
- `cellIndex`: `number | null` (`primary`'s cell index, else location-less diagnostic's cell)
- `secondary`: labels may point into other cells (e.g. `DS1003` first definition, `DS1085` broken
  upstream `let`) so the UI can render cross-cell jump links.
- `applicability`: `"machine-applicable" | "maybe-incorrect" | "has-placeholders"`

### `RenderSpec`

Serialized using the existing camelCase JSON contract in
[ARCHITECTURE.md § Render layer](ARCHITECTURE.md#render-layer) (D-047).

### `ApiError`

Plain error envelope for HTTP-level errors (`400`, `401`, `403`, `404`, `409`, `413`, `415`, `422`,
`428`, `429`, `500`) that carry no DataScript program span:

```json
{ "error": "human-readable one-line explanation" }
```

---

## 2. Authentication & HTTP Endpoints (M4-01, M4-20)

- **Sign-in:** `GET /?token=<launch_token>` validates the per-launch token, mints a separate random
  session id, sets `Set-Cookie: ds_session_<port>=<session_id>; HttpOnly; SameSite=Strict; Path=/`,
  and returns `302 Found` to `/`.
- **Every `/api/*` route** requires a valid `ds_session_<port>` cookie (`401 Unauthorized` without
  one).
- **Every mutating HTTP route** (`POST`, `PUT`, `PATCH`, `DELETE`) and **`WS /api/ws`** also require
  exactly one `Origin` header matching `http://127.0.0.1:<port>` (`403 Forbidden` otherwise).
- **Per-window client identity (`M4-35`):** browser windows may pass a random per-window ASCII
  identifier (`[A-Za-z0-9._-]`, up to 128 bytes) as `?clientId=<id>` on `WS /api/ws` and as
  `X-DataScript-Client-Id: <id>` on mutating `/api/file` and `/api/dir` requests. The server
  broadcasts those mutations to every connected WebSocket client *except* the originating client so
  other open browser windows stay synchronized without self-echoes.

| Endpoint | Request | Response (`200` / `201`) |
|---|---|---|
| `GET /api/info` | — | `{ rootName, capabilities: { workspaceFiles, streamingExport, exportFormats, hostTables, outputCache }, prefs: { rowLimit, theme }, hostTables }` |
| `PATCH /api/prefs` | `{ rowLimit?, theme? }` (`rowLimit >= 1`; `theme`: `"dark" \| "light" \| "system"`) | `{ rowLimit, theme }` |
| `POST /api/check` | `{ path?, cells? \| text? }` (provide `cells` or `text`, not both; JSON body up to `MAX_DOCUMENT_JSON_BODY_BYTES` = 33 MiB — `2 * MAX_EDITABLE_FILE_BYTES + 1 MiB`, covering 2× escaping for quotes/backslashes/whitespace, though files dense with other ASCII control characters expanding 6× may still exceed it; `413` JSON `ApiError` above) | `{ version: 1, cells: [{ cellIndex, diagnostics: CellDiagnostic[], inScopeLets: LetSummary[] }], unattachedDiagnostics?: CellDiagnostic[] }` |
| `GET /api/schema?source=` | query param `source` | `{ source, kind: "file" \| "table", format?, sizeBytes?, columns: SchemaColumn[] }` (errors return `JsonReport` with status `403` for `DS3007`, `404` for `DS3001`/`DS3004`/`DS1002`, `400` otherwise) |
| `GET /api/files?dir=&includeHidden=` | optional `dir`, `includeHidden` | `{ dir, entries: [{ name, path, kind, sizeBytes?, isHidden, probed? }] }` (`kind`: `"directory" \| "notebook" \| "script" \| "data" \| "text" \| "markdown" \| "other"`; up to `1,000` sorted non-`.dsnb`/`.ds`/data, non-dataless files — visible entries before hidden entries — probed over their first 8 KiB for valid UTF-8 without NUL bytes; `probed: false` is set on unclassified `other` entries whose bytes were not probed due to macOS `SF_DATALESS`, the `1,000`-probe cap, or a probe I/O error, and omitted otherwise, D-071) |
| `GET /api/file?path=` | query param `path` (`.dsnb`, `.ds`, or non-data UTF-8 text/Markdown file; `403` for data files, `422` for invalid UTF-8 or NUL bytes, `413` above `MAX_EDITABLE_FILE_BYTES`) | `{ path, kind: "notebook" \| "script" \| "text" \| "markdown", version, cells?, frontmatter?, text?, readOnly?, readOnlyReason? }` (leading UTF-8 BOM stripped on `text`/`markdown`, `version` computed over raw bytes; `readOnly: true` and `readOnlyReason: "hiddenPath" \| "executable"` for hidden/clutter or Unix-executable text/Markdown files, omitted when writable) |
| `POST /api/file` | `{ path, cells? \| text? }` (`.dsnb` or `.ds` only; `403` for all other extensions; JSON body up to `MAX_DOCUMENT_JSON_BODY_BYTES` = 33 MiB and serialized file up to `MAX_EDITABLE_FILE_BYTES` = 16 MiB, `413` JSON `ApiError` above) | `201 Created` with `FileEntry` including initial `version` |
| `PUT /api/file` | `{ path, expectedVersion, cells? \| text? }` (`.dsnb`, `.ds`, or existing writable UTF-8 text/Markdown file; `403` for data files or hidden/clutter/Unix-executable text/Markdown files, `400` for NUL bytes in body, `413` JSON `ApiError` above `MAX_DOCUMENT_JSON_BODY_BYTES` = 33 MiB or `MAX_EDITABLE_FILE_BYTES` = 16 MiB, `422` if on-disk file is invalid UTF-8 or has NUL bytes, `428` without `expectedVersion`, `409` on external edit, idempotent `200` if disk matches; preserves dominant line ending and leading UTF-8 BOM) | `{ version }` |
| `POST /api/dir` | `{ path }` (relative path inside workspace root; `403` for symlink/escape, `404` if parent missing, `409` if path already exists; M4-16) | `201 Created` with `FileEntry` (`kind: "directory"`) |
| `PATCH /api/file` | `{ from, to }` (renames/moves a `.dsnb`/`.ds` file or safe folder containing only `.dsnb`/`.ds`, nested safe subfolders, and OS clutter; atomic no-clobber via `rustix` `RENAME_NOREPLACE`/`RENAME_EXCL` on Unix and `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING` on Windows, `hard_link` fallback for files only; `400` for identical paths or moving a folder into itself, `403` for symlinks, data/non-`.dsnb`/`.ds` files, or folders containing disallowed files/symlinks, `404` if missing, `409` if `to` exists — with a dedicated case-only message suggesting an intermediate name on case-insensitive filesystems, `422` if filesystem lacks safe no-replace support; M4-16, M4-35) | `FileEntry` for `to` (includes `version` for files) |
| `DELETE /api/file?path=` | query param `path` (deletes a `.dsnb`/`.ds` file or safe folder via two-phase verify-then-delete bottom-up without `remove_dir_all`; `403` for symlinks, non-`.dsnb`/`.ds` files, or folders containing symlinks or files other than `.dsnb`/`.ds` and OS clutter naming the first blocking path, `404` if missing, `409` `ApiError` if a concurrent change stops deletion before anything is removed, `409` `PartialDeleteError` `{ error, partial: true, deleted, remaining }` if stopped mid-way after deleting at least one entry; M4-16, M4-35) | `{ deleted: string[] }` |
| `POST /api/complete` | `{ path?, cells, targetCellIndex, offset }` (`offset` in UTF-16 code units inside the target DataScript cell; JSON body up to `MAX_DOCUMENT_JSON_BODY_BYTES`; `400` if `targetCellIndex` is out of bounds or not DataScript) | `{ from, to, items: [{ label, kind, detail?, documentation?, insertText?, snippet?, retrigger? }] }` (`from`/`to` UTF-16 offsets in the target cell; `kind`: `"column" \| "property" \| "value" \| "table" \| "variable" \| "function" \| "operator" \| "keyword" \| "file" \| "folder"`; files sandboxed to workspace root, D-016) |
| `POST /api/hover` | `{ path?, cells, targetCellIndex, offset }` | `{ contents, span?: CellUtf16Span } \| null` (`contents` is Markdown) |
| `POST /api/signature-help` | `{ path?, cells, targetCellIndex, offset }` | `{ signatures: [{ label, documentation?, parameters: [{ label, start, end }], activeParameter? }], activeSignature, activeParameter? } \| null` (`start`/`end` are UTF-16 offsets inside `signature.label`) |
| `POST /api/export` | `{ path?, cells, targetCellIndex, statementIndex, nowMicros?, format }` (`statementIndex` is 0-based among the target cell's own query statements; JSON body up to `MAX_DOCUMENT_JSON_BODY_BYTES`; `400` for unsupported `format`, out-of-bounds cell/statement, or invalid `path`; `429` if 32 unconsumed export tickets are already pending; check / `DS1085` / missing-source / query-start failures return `{ version: 1, diagnostics: CellDiagnostic[] }` with status `403` for `DS3007`, `404` for `DS3001`/`DS3004`/`DS1002`, `422` otherwise, and no ticket; M4-14) | `{ exportId, url, format, filename }` (`url` is single-use `/api/export/<ticket>`, expires after 60 s dropping the started stream) |
| `GET /api/export/<ticket>` | Session cookie required; `Sec-Fetch-Site` must be `"same-origin"` when present (`403` otherwise without consuming the ticket); `404` if unknown, expired, already consumed, or owned by another session (M4-14) | `200 OK` streaming uncapped result (`Content-Type: text/csv; charset=utf-8` or `application/x-ndjson; charset=utf-8`; `Content-Disposition: attachment; filename="..."`; no `Content-Length`). Mid-stream runtime/I/O errors abort the connection (no clean chunked EOF) and broadcast `exportFailed` over `WS /api/ws` |
| `PUT /api/output-cache` | Binary `DSCACHE1` frame (`application/octet-stream`; per-entry cap `MAX_CACHE_ENTRY_BYTES` = 8 MiB, HTTP body limit `MAX_CACHE_REQUEST_BODY_BYTES` = 8 MiB + 64 KiB headroom): `[magic: 8B "DSCACHE1"][meta_len: u32 BE][CachedCellMeta JSON][chunk_count: u32 BE]([chunk_len: u32 BE][Arrow IPC Stream])...`. Keyed under `<cache_dir>/datascript/ui/v1/` by canonical workspace root + normalized relative `path` + 64-hex SHA-256 `fingerprintHash` + `cellIndex` (with optional `activeCellIndices` to prune obsolete shifted-index entries); `400` on invalid frame/hash, `403` on path traversal, `413` above cap, `503` on cache I/O failure (M4-07) | `{ stored: true, entryId, sizeBytes }` |
| `POST /api/output-cache/lookup` | `{ path, cells: [{ cellIndex, fingerprintHash }] }` (up to 2 MiB JSON). Matches by `fingerprintHash` (disambiguating duplicate identical cells by `cellIndex`), bumps LRU order, caps total response wire size (`DEFAULT_MAX_LOOKUP_RESPONSE_BYTES` = 16 MiB), prunes missing (`NotFound`) or corrupt `.dsout` files, and skips transient read errors without deleting entries (M4-07) | `200 OK` `application/octet-stream` binary `DSBATCH1` frame: `[magic: 8B "DSBATCH1"][entry_count: u32 BE]([cell_index: u32 BE][payload_len: u32 BE][DSCACHE1 payload])...` |
| `DELETE /api/output-cache` | Optional query params `path`, `fingerprintHash`, `cellIndex` (`path` required when `fingerprintHash` or `cellIndex` is set). Scoped strictly to the current canonical workspace root (M4-07) | `{ clearedEntries, clearedBytes }` |

---

## 3. WebSocket Stream (`WS /api/ws`)

A single WebSocket connection per browser tab multiplexes:

1. **Streaming query execution** (`run` / `cancel` → `started`, `resultStarted`, binary `batch`,
   `resultDone`, `done` / `cancelled`). Up to `8` concurrent runs with distinct `runId`s may be
   active on one connection (`MAX_CONCURRENT_RUNS`); additional `run` requests past the cap are
   rejected with `error`.
2. **Live workspace file-change notifications** (`workspaceChanged`), broadcast to connected
   clients whenever workspace files change externally or via another window's server mutation.
3. **Mid-stream export failure notifications** (`exportFailed`, M4-14), delivered to WebSocket
   connections belonging to the owning session whenever an active `GET /api/export/<ticket>`
   download fails after `200` headers were already sent.

### Handshake

- URL: `ws://127.0.0.1:<port>/api/ws` (optional query parameter `?clientId=<id>`, ASCII
  `[A-Za-z0-9._-]`, up to 128 bytes, matching `X-DataScript-Client-Id` on mutating HTTP requests
  for per-client suppression in multi-window setups)
- Required headers:
  - `Cookie: ds_session_<port>=<session_id>` (missing/invalid → `401 Unauthorized`)
  - `Origin: http://127.0.0.1:<port>` (missing/mismatched/duplicate → `403 Forbidden`)

### Framing: Text vs. Binary

- **Text frames** carry UTF-8 JSON objects tagged with `"type"`.
- **Binary frames** carry streaming Arrow IPC batches (`type: "batch"`) with a self-describing
  header so every frame is independently decodable and multiplexing-safe without base64 overhead:

```text
+------------------------------+-----------------------------------+------------------------------+
| header_len: u32 (big-endian) | header: UTF-8 JSON (header_len B) | payload: Arrow IPC Stream    |
+------------------------------+-----------------------------------+------------------------------+
```

Where `header` is:

```json
{
  "type": "batch",
  "runId": "r-1",
  "statementIndex": 0,
  "batchIndex": 0,
  "rows": 250
}
```

- `payload` is a complete **Arrow IPC Stream** (Schema message + single `RecordBatch` message +
  end-of-stream marker), using DataScript's canonical Arrow types and field extension metadata
  (`datascript.type`, `arrow.json`).
- Batches with `rows == 0` are never sent.
- **TypeScript decoding (`web/`):**

```ts
import { tableFromIPC } from "apache-arrow";

function decodeBatchFrame(buf: ArrayBuffer) {
  const view = new DataView(buf);
  const headerLen = view.getUint32(0, false);
  const header = JSON.parse(
    new TextDecoder().decode(new Uint8Array(buf, 4, headerLen)),
  ) as WsBatchHeader;
  const table = tableFromIPC(new Uint8Array(buf, 4 + headerLen));
  return { header, table };
}
```

---

### 3.1 Client → Server Messages

#### `run`

Starts executing a notebook cell, a single query statement in a cell, or bindings validation.

```json
{
  "type": "run",
  "runId": "r-1",
  "path": "notebooks/sales.dsnb",
  "cells": [
    { "kind": "markdown", "text": "# Revenue" },
    { "kind": "datascript", "text": "let orders = from '../data/orders.csv';" },
    { "kind": "datascript", "text": "from orders | take 50" }
  ],
  "targetCellIndex": 2,
  "mode": "cell",
  "statementIndex": 0,
  "nowMicros": 1706659200000000,
  "rowLimit": 10000
}
```

| Field | Type | Required | Semantics |
|---|---|---|---|
| `type` | `"run"` | yes | Message discriminator |
| `runId` | `string` | yes | Non-empty client-chosen run identifier; must not collide with an active run on the same socket |
| `path` | `string \| null` | no | Workspace-relative POSIX path of the `.dsnb` or `.ds` file; relative source paths resolve against its parent directory (or workspace root for unsaved Scratchpads). Validated against workspace symlink/escape rules |
| `cells` | `Cell[]` | yes | Full cell snapshot in document order (Markdown cells included). For plain `.ds` scripts, send `[{ kind: "datascript", text }]` with `targetCellIndex: 0` |
| `targetCellIndex` | `number` | yes | 0-based index of the target DataScript cell in `cells` (Markdown included) |
| `mode` | `"cell" \| "statement" \| "bindings"` | yes | `"cell"`: run every statement in the target cell (`let`-only cells validate with `DS0004` suppressed). `"statement"`: stitch preceding `let`s + only the target query `statementIndex` (omitting other queries and trailing `let`s in the target cell, D-067). `"bindings"`: stitch upstream + target cell's `let`s only (`DS0004` suppressed; queries in the target cell are ignored) |
| `statementIndex` | `number` | iff `mode == "statement"` | 0-based index among the target cell's own query statements (ignoring `let` statements). Rejected if omitted for `"statement"` or provided for `"cell"`/`"bindings"` |
| `nowMicros` | `number` | no | Optional fixed `now()` clock in microseconds since Unix epoch UTC (D-015, shared across "Run all" / "Run cell & below"). When omitted, the server reads its clock once for this run |
| `rowLimit` | `number` | no | Optional per-run row cap (`>= 1`, D-066). When omitted, uses the workspace's persisted `prefs.rowLimit` (default `10_000`) |

#### `cancel`

Cancels an active run immediately by aborting its task and dropping its `RunStream` (D-055).

```json
{
  "type": "cancel",
  "runId": "r-1"
}
```

- If `runId` is active, the server aborts its task, waits for the `RunStream` to drop, and sends
  `cancelled`. No further frames for `runId` are sent after `cancelled`.
- If `runId` already finished or is unknown, `cancel` is a silent no-op.
- Closing the WebSocket connection immediately aborts all active runs on that connection.

---

### 3.2 Server → Client Messages

#### `started`

Sent once after request validation and path checking succeed, before check/execution finishes.

```json
{
  "type": "started",
  "runId": "r-1",
  "nowMicros": 1706659200000000,
  "rowLimit": 10000
}
```

- `nowMicros`: effective clock used by `now()` / `ago()` for this run (capture this in the UI's
  export snapshot so `POST /api/export` reuses the exact same clock, D-015).
- `rowLimit`: effective per-result row cap enforced on this run (used by the UI's truncation notice,
  client-side sort label, and profiler label, D-066).

#### `resultStarted`

Sent once per query statement that starts executing.

```json
{
  "type": "resultStarted",
  "runId": "r-1",
  "statementIndex": 0,
  "sourceCount": 2,
  "columns": [
    { "name": "customer_id", "type": "string" },
    { "name": "revenue", "type": "real" }
  ],
  "render": {
    "kind": "barchart",
    "x": "customer_id",
    "y": ["revenue"],
    "legend": "visible",
    "stacking": "default"
  }
}
```

- `statementIndex`: 0-based index among the target cell's own query statements (in `mode: "statement"`
  with `statementIndex: 1`, this is `1`, not `0`).
- `sourceCount`: distinct `SourceRef`s found by walking `PlanNode::Scan` nodes in this query's
  `QueryPlan::root` (per result, not a union across the cell; `'data/*.parquet'` counts as `1`,
  a self-join on one file counts as `1`, `getschema` counts as `0`).
- `columns`: output columns in schema order (allows the grid to display headers immediately and for
  0-row results).
- `render` *(optional)*: resolved `RenderSpec`, omitted when the query has no `| render`.

#### `batch` (Binary frame)

Zero or more binary frames per result (see [Framing: Text vs. Binary](#framing-text-vs-binary)).
Batches are streamed as the engine produces them, already capped/sliced to `rowLimit` by
`datascript_engine::LimitedQueryStream`.

#### `resultDone`

Sent once when a started query statement finishes streaming (normally, truncated, or failed
mid-stream).

```json
{
  "type": "resultDone",
  "runId": "r-1",
  "statementIndex": 0,
  "rows": 10000,
  "truncated": true,
  "durationMs": 42,
  "diagnostics": [
    {
      "code": "DS4060",
      "severity": "info",
      "message": "result truncated to the first 10,000 rows",
      "cellIndex": 2,
      "primary": {
        "span": {
          "cellIndex": 2,
          "start": 0,
          "end": 11,
          "line": 1,
          "column": 1,
          "endLine": 1,
          "endColumn": 12
        },
        "message": "more rows were available"
      },
      "secondary": [],
      "help": [
        {
          "message": "export the full result, or add `| take` or `| summarize` to the query",
          "suggestion": null
        }
      ],
      "notes": []
    }
  ]
}
```

- `rows`: total rows streamed for this statement (`<= rowLimit`).
- `truncated`: `true` iff at least one more row existed past `rowLimit` (the underlying engine stream
  was dropped immediately on that row to cancel execution, D-066).
- `durationMs`: wall-clock execution duration for this statement in milliseconds.
- `diagnostics`: per-result `CellDiagnostic`s (`DS4060` when `truncated` is `true`, or a mid-stream
  runtime error such as `DS4003` / `DS3008` / `DS4002` / `DS9001`).

#### `done`

Sent once at the end of every non-cancelled run.

```json
{
  "type": "done",
  "runId": "r-1",
  "ok": true,
  "durationMs": 105,
  "resultCount": 1,
  "bindingsCount": 0,
  "version": 1,
  "diagnostics": []
}
```

- `ok`: `true` iff neither checking nor execution produced an error-severity diagnostic.
- `durationMs`: total wall-clock run duration in milliseconds (used by `let`-only / `bindings`
  confirmation lines such as `validated · 2 bindings · 3ms`).
- `resultCount`: number of `resultStarted`/`resultDone` pairs emitted (`0` on compile/`DS1085`
  failure or `bindings`/`let`-only runs).
- `bindingsCount`: number of `let` statements parsed in the target cell.
- `version`: diagnostics JSON format version (`1`, D-025).
- `diagnostics`: check-phase `CellDiagnostic`s mapped through `StitchedProgram::map_cell_diagnostics_utf16`
  (plus any query-start runtime error before `resultStarted`). Mid-stream runtime errors and
  per-result `DS4060` diagnostics appear only in `resultDone.diagnostics` (never duplicated here).
  - **Upstream error blocking (`DS1085`, D-064, D-067, D-076):** if an upstream `let` that the
    target cell actually uses (directly or through a chain of upstream `let`s, including boundary
    `DS0106`/`DS0153` and duplicate `DS1003`) has an error, or an upstream cell cannot be split
    into statements (`CellRunPlan::CheckOnly`, where `Session::check` runs instead of
    `Session::start_cell`), `done` emits one `DS1085` error naming the earliest blocking upstream
    cause (and the intermediate chain when indirect), `ok` is `false`, `resultCount` is `0`, and no
    query executes. Unused broken upstream `let`s (including those shadowed by a column of the same
    name), upstream warnings, and upstream query errors never block and are never included.
  - **`DS0004` suppression (D-065):** `DS0004` ("program has no query to run") is suppressed for
    `mode: "bindings"` and for `mode: "cell"` when the target cell defines at least one `let` and
    no query statements.

#### `cancelled`

Sent in response to `cancel` once the run task has unwound and dropped its `RunStream`.

```json
{
  "type": "cancelled",
  "runId": "r-1"
}
```

#### `workspaceChanged`

Broadcast to all connected clients when files or directories under the workspace root change
externally. The server automatically invalidates `Session`'s schema cache before broadcasting.

```json
{
  "type": "workspaceChanged",
  "changes": [
    { "path": "notebooks/revenue.dsnb", "kind": "created", "version": "v1:1706659200.000000000:...", "renamedFrom": "notebooks/draft.dsnb" },
    { "path": "notebooks/draft.dsnb",   "kind": "removed" },
    { "path": "notebooks/sales.dsnb",   "kind": "modified", "version": "v1:1706659200.000000000:..." },
    { "path": "data/new.csv",           "kind": "created" },
    { "path": "old.ds",                 "kind": "removed" }
  ]
}
```

- `changes`: coalesced list of path changes, sorted by `path`:
  - `path`: normalized workspace-relative POSIX path.
  - `kind`: `"created" | "modified" | "removed"`.
  - `version` *(optional)*: present for existing writable editable files (`.dsnb`, `.ds`, and
    writable UTF-8 text/Markdown files — same opaque version token as `GET /api/file`), allowing
    the UI to detect whether an open file actually changed on disk; omitted for data files, binary
    files, read-only hidden/clutter or Unix-executable text files, oversized files, and macOS
    dataless files (D-071).
  - `renamedFrom` *(optional)*: present on `created` entries emitted by a server-initiated
    `PATCH /api/file` rename of a file or folder (including nested directories and editable files
    inside a renamed folder), carrying the entry's previous workspace-relative POSIX path so other
    open browser windows remap matching open tabs, save queues, and expanded folders instead of
    marking them deleted on disk (M4-37). Omitted for external OS watcher events and non-rename
    mutations.
- `rescan` *(optional boolean, omitted when `false`)*: `true` when the OS watcher overflowed, a
  server mutation affected more than `256` paths (e.g. a large folder rename or delete), or a slow
  WebSocket client lagged past the broadcast buffer; clients should refresh their file tree and
  re-check open files. When a large server folder rename sets `rescan: true`, `changes` still
  carries the top-level folder rename pair (`removed` old folder + `created` new folder with
  `renamedFrom`) so receiving windows remap nested open tabs before rescanning.
- **Per-client server-mutation suppression (M4-35):** OS file-watcher events caused by `PUT /api/file`,
  `POST /api/file`, `POST /api/dir`, `PATCH /api/file`, and `DELETE /api/file` (temporary
  `.ds-tmp-*` files, parent directory metadata updates, saved/renamed files whose on-disk `version`
  matches the server's last written version under the per-path lock, and server-recorded directory
  creations and removals) are suppressed so the OS watcher never emits duplicate or external events
  for them. Instead, when a mutating file/dir request commits, the server broadcasts the resulting
  `workspaceChanged` update to every connected `WS /api/ws` client whose `?clientId=` does not
  match the request's `X-DataScript-Client-Id` header (suppressing only the originating client when
  both header and query param carry the same `clientId`; requests without `X-DataScript-Client-Id`
  broadcast to every connected client). External disk changes are always broadcast to every
  connected client.

#### `exportFailed`

Sent to WebSocket connections belonging to the owning session when an active
`GET /api/export/<ticket>` download encounters a runtime or I/O error after `200` headers were
already sent (the server simultaneously aborts the HTTP connection so the browser marks the
download failed rather than complete; WEB_UI.md §6, M4-14).

```json
{
  "type": "exportFailed",
  "exportId": "9f8c...e1a2",
  "path": "notebooks/sales.dsnb",
  "cellIndex": 2,
  "statementIndex": 0,
  "format": "csv",
  "diagnostic": {
    "code": "DS4003",
    "severity": "error",
    "message": "integer division by zero",
    "cellIndex": 2,
    "primary": {
      "span": {
        "cellIndex": 2,
        "start": 28,
        "end": 37,
        "line": 1,
        "column": 29,
        "endLine": 1,
        "endColumn": 38
      },
      "message": "divisor is zero"
    },
    "secondary": [],
    "help": [],
    "notes": []
  }
}
```

- `exportId`: opaque identifier returned by `POST /api/export` so the originating client routes the
  diagnostic back to the exact cell and statement without echoing the single-use ticket.
- `path` *(optional)*: workspace-relative POSIX path from the export snapshot, omitted for unsaved
  Scratchpads.
- `cellIndex`: 0-based target cell index from the export snapshot.
- `statementIndex`: 0-based cell-relative query statement index.
- `format`: export format (`"csv"`, `"ndjson"`, …).
- `diagnostic`: cell-mapped UTF-16 `CellDiagnostic` (mapped via `StitchedProgram::map_diagnostics_utf16`
  so runtime errors pointing into an inlined upstream `let` keep their real diagnostic code).

#### `error`

Sent for protocol-level or request-validation errors (malformed JSON, unexpected binary client
frame, empty/duplicate `runId`, exceeding the `8` concurrent-run limit, `rowLimit: 0`,
missing/extra `statementIndex`, out-of-bounds `targetCellIndex` or `statementIndex`,
non-DataScript target cell, or sandbox-violating notebook `path`). Program and query-source errors
(such as `from '../outside.csv'` → `DS3007`) are reported as `CellDiagnostic`s inside `done` /
`resultDone` instead (D-068).

```json
{
  "type": "error",
  "runId": "r-1",
  "error": "statement index 2 is out of bounds for cell 1 (1 query statements)"
}
```

- `runId` *(optional)*: omitted when the error is not associated with a specific run, including
  when rejecting a duplicate `runId` (which names the colliding id in `error` so clients routing by
  `runId` never terminate the healthy active run).
- An `error` carrying a `runId` is always strictly terminal for that run (no `resultDone` or `done`
  follows), including in the rare case of a fatal mid-stream IPC encoding failure.

---

## 4. Alignment with `@datascript/wasm` (M5)

`WasmRuntime` (M5-02 / M5-03) runs in a browser Web Worker without a WebSocket transport, but maps
directly onto the same payload contracts so `web/` components and `Runtime.run` consumers see one
uniform event model:

- `RunRequest` carries the same `{ cells, targetCellIndex, mode, statementIndex?, nowMicros?, rowLimit? }`
  fields, stitched with `datascript_compiler::StitchedProgram::for_cell` and `into_run_plan` (D-067).
- `RunEvent` carries the same `started`, `resultStarted`, `batch` (Arrow IPC Stream `Uint8Array`),
  `resultDone` (`DS4060` via `datascript_engine::LimitedQueryStream`), `done`, `cancelled`, and
  `error` shapes.
- `CellDiagnostic`, `RenderSpec`, and `SchemaColumn` are identical JSON structures produced by the
  same compiled-to-WASM `datascript-compiler` and `datascript-diagnostics` crates.
