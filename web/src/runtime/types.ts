/**
 * Shared TypeScript contracts for the DataScript web UI `Runtime` abstraction and the
 * `datascript-server` HTTP/WebSocket wire protocol.
 *
 * See `docs/WEB_UI.md §6` and `docs/WEB_UI_WIRE.md`.
 */

// ---------------------------------------------------------------------------
// Notebook cells & documents
// ---------------------------------------------------------------------------

export type CellKind = "datascript" | "markdown";

export interface Cell {
  kind: CellKind;
  text: string;
}

export type WorkspaceFileKind = "notebook" | "script" | "text" | "markdown";

export type FileEntryKind =
  | "directory"
  | "notebook"
  | "script"
  | "data"
  | "text"
  | "markdown"
  | "other";

export interface FileEntry {
  name: string;
  path: string;
  kind: FileEntryKind;
  sizeBytes?: number;
  isHidden: boolean;
  /** Present on `POST /api/file` responses; omitted on `GET /api/files`. */
  version?: string;
  /**
   * Set to `false` when `GET /api/files` classified an unclassified file as `other` without
   * probing its bytes (macOS `SF_DATALESS` cloud placeholder, beyond
   * `MAX_TEXT_PROBES_PER_LISTING`, or a probe I/O error, D-071); omitted otherwise.
   */
  probed?: boolean;
}

export interface FileListResponse {
  dir: string;
  entries: FileEntry[];
}

export interface ListFilesOptions {
  includeHidden?: boolean;
}

export interface NotebookFileDocument {
  path: string;
  kind: "notebook";
  version: string;
  cells: Cell[];
  frontmatter?: string;
}

export interface ScriptFileDocument {
  path: string;
  kind: "script";
  version: string;
  text: string;
}

export type ReadOnlyReason = "hiddenPath" | "executable";

export interface TextFileDocument {
  path: string;
  kind: "text";
  version: string;
  text: string;
  /** `true` when `PUT /api/file` refuses saves (hidden/clutter path or Unix executable file). */
  readOnly?: boolean;
  /** Why `PUT /api/file` refuses saves; omitted when writable. */
  readOnlyReason?: ReadOnlyReason;
}

export interface MarkdownFileDocument {
  path: string;
  kind: "markdown";
  version: string;
  text: string;
  /** `true` when `PUT /api/file` refuses saves (hidden/clutter path or Unix executable file). */
  readOnly?: boolean;
  /** Why `PUT /api/file` refuses saves; omitted when writable. */
  readOnlyReason?: ReadOnlyReason;
}

export type FileDocument =
  | NotebookFileDocument
  | ScriptFileDocument
  | TextFileDocument
  | MarkdownFileDocument;

export type FileDocumentInput =
  | { cells: Cell[]; text?: never }
  | { text: string; cells?: never };

export interface WriteResult {
  version: string;
}

export interface DeleteResult {
  /** Workspace-relative POSIX paths removed from disk, in deletion order. */
  deleted: string[];
}

export interface PartialDeleteDetails {
  readonly partial: true;
  readonly deleted: readonly string[];
  readonly remaining: readonly string[];
}

export interface WriteFileOptions {
  /**
   * Hint to pass `fetch(..., { keepalive: true })` during `pagehide` unload flushes so browsers
   * do not cancel in-flight saves while unloading. Ignored (falling back to a regular request)
   * when the serialized body exceeds the 64 KiB `keepalive` limit.
   */
  readonly keepalive?: boolean;
}

// ---------------------------------------------------------------------------
// Workspace info & preferences (`GET /api/info`, `PATCH /api/prefs`)
// ---------------------------------------------------------------------------

export type Theme = "dark" | "light" | "system";

export interface RuntimeCapabilities {
  readonly workspaceFiles: boolean;
  readonly streamingExport: boolean;
  readonly exportFormats: readonly string[];
  readonly hostTables: boolean;
  /** Whether local output caching across reloads (`/api/output-cache` or IndexedDB) is available (M4-07). */
  readonly outputCache?: boolean;
}

export interface WorkspacePrefs {
  rowLimit: number;
  theme: Theme;
}

export interface WorkspaceInfo {
  rootName: string;
  capabilities: RuntimeCapabilities;
  prefs: WorkspacePrefs;
  hostTables: string[];
}

// ---------------------------------------------------------------------------
// Diagnostics (UTF-16 positions, D-025)
// ---------------------------------------------------------------------------

export type DiagnosticSeverity = "error" | "warning" | "info";

export type Applicability =
  | "machine-applicable"
  | "maybe-incorrect"
  | "has-placeholders";

export interface CellUtf16Span {
  cellIndex: number;
  start: number;
  end: number;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface CellLabel {
  span: CellUtf16Span;
  message: string;
}

export interface CellTextEdit {
  span: CellUtf16Span;
  replacement: string;
}

export interface CellSuggestion {
  applicability: Applicability;
  edits: CellTextEdit[];
}

export interface CellHelp {
  message: string;
  suggestion: CellSuggestion | null;
}

export interface CellDiagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  cellIndex: number | null;
  primary: CellLabel | null;
  secondary: CellLabel[];
  help: CellHelp[];
  notes: string[];
}

export interface JsonSpan {
  file: string;
  start: number;
  end: number;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface JsonLabel {
  span: JsonSpan;
  message: string;
}

export interface JsonTextEdit {
  span: JsonSpan;
  replacement: string;
}

export interface JsonSuggestion {
  applicability: Applicability;
  edits: JsonTextEdit[];
}

export interface JsonHelp {
  message: string;
  suggestion: JsonSuggestion | null;
}

export interface JsonDiagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  file: string | null;
  primary: JsonLabel | null;
  secondary: JsonLabel[];
  help: JsonHelp[];
  notes: string[];
}

export interface JsonReport {
  version: number;
  diagnostics: JsonDiagnostic[];
}

// ---------------------------------------------------------------------------
// Whole-notebook / script checking (`POST /api/check`)
// ---------------------------------------------------------------------------

export type CheckRequest =
  | { path?: string; cells: Cell[]; text?: never }
  | { path?: string; text: string; cells?: never };

export interface LetColumn {
  name: string;
  type: string;
  arrowType?: string;
}

export type LetSummaryKind = "scalar" | "table";

export interface LetSummary {
  name: string;
  kind: LetSummaryKind;
  cellIndex: number;
  type?: string;
  value?: string;
  columns?: LetColumn[];
}

export interface CellCheckResult {
  cellIndex: number;
  diagnostics: CellDiagnostic[];
  inScopeLets: LetSummary[];
}

export interface CheckResponse {
  version: number;
  cells: CellCheckResult[];
  unattachedDiagnostics?: CellDiagnostic[];
}

// ---------------------------------------------------------------------------
// Schema inspection (`GET /api/schema?source=`)
// ---------------------------------------------------------------------------

export type SchemaKind = "file" | "table";

export interface SchemaColumn {
  name: string;
  type: string;
  arrowType?: string;
}

export interface SchemaResponse {
  source: string;
  kind: SchemaKind;
  format?: string;
  sizeBytes?: number;
  columns: SchemaColumn[];
}

// ---------------------------------------------------------------------------
// RenderSpec (ARCHITECTURE.md § Render layer, D-047)
// ---------------------------------------------------------------------------

export type RenderKind =
  | "table"
  | "timechart"
  | "linechart"
  | "areachart"
  | "barchart"
  | "columnchart"
  | "piechart"
  | "scatterchart"
  | "card";

export type RenderLegend = "visible" | "hidden";

export type RenderStacking = "default" | "stacked" | "stacked100";

export interface RenderSpec {
  kind: RenderKind;
  x?: string;
  y?: string[];
  series?: string[];
  title?: string;
  xtitle?: string;
  ytitle?: string;
  legend?: RenderLegend;
  ymin?: number;
  ymax?: number;
  stacking?: RenderStacking;
}

// ---------------------------------------------------------------------------
// Streaming execution (`WS /api/ws`, M4-09), IDE (M4-04), export (M4-14)
// ---------------------------------------------------------------------------

export type RunMode = "cell" | "statement" | "bindings";

export interface RunRequest {
  path?: string | null;
  cells: Cell[];
  targetCellIndex: number;
  mode: RunMode;
  statementIndex?: number;
  nowMicros?: number;
  rowLimit?: number;
}

export type RunEvent =
  | {
      type: "started";
      runId: string;
      nowMicros: number;
      rowLimit: number;
    }
  | {
      type: "resultStarted";
      runId: string;
      statementIndex: number;
      sourceCount: number;
      columns: SchemaColumn[];
      render?: RenderSpec;
    }
  | {
      type: "batch";
      runId: string;
      statementIndex: number;
      batchIndex: number;
      rows: number;
      /** Arrow IPC stream bytes for this single RecordBatch. */
      payload: Uint8Array;
    }
  | {
      type: "resultDone";
      runId: string;
      statementIndex: number;
      rows: number;
      truncated: boolean;
      durationMs: number;
      diagnostics: CellDiagnostic[];
    }
  | {
      type: "done";
      runId: string;
      ok: boolean;
      durationMs: number;
      resultCount: number;
      bindingsCount: number;
      version: number;
      diagnostics: CellDiagnostic[];
    }
  | {
      type: "cancelled";
      runId: string;
    }
  | {
      type: "error";
      runId?: string;
      error: string;
    };

export interface RunHandle {
  readonly runId: string;
  cancel(): void;
}

export interface IdeRequest {
  path?: string | null;
  cells: Cell[];
  targetCellIndex: number;
  /** UTF-16 code-unit offset inside the target cell. */
  offset: number;
}

export interface IdeRequestOptions {
  /** Optional abort signal to cancel stale IDE requests when typing or moving the cursor. */
  readonly signal?: AbortSignal;
}

export type CompletionItemKind =
  | "column"
  | "property"
  | "value"
  | "table"
  | "variable"
  | "function"
  | "operator"
  | "keyword"
  | "file"
  | "folder";

export interface CompletionItem {
  label: string;
  kind: CompletionItemKind;
  detail?: string;
  documentation?: string;
  /** Replacement text (or LSP-style snippet when `snippet` is `true`). Defaults to `label`. */
  insertText?: string;
  /** Whether `insertText` contains snippet placeholders (`$0`, `${1:name}`). */
  snippet?: boolean;
  /** Whether accepting this item should immediately re-trigger completion (e.g. folder paths). */
  retrigger?: boolean;
}

export interface CompletionResponse {
  /** Start offset (UTF-16 code units in the target cell) of the range to replace. */
  from: number;
  /** End offset (UTF-16 code units in the target cell) of the range to replace. */
  to: number;
  items: CompletionItem[];
}

export interface HoverResponse {
  contents: string;
  span?: CellUtf16Span;
}

export interface SignatureParameter {
  label: string;
  /** Start offset in UTF-16 code units within `SignatureInfo.label`. */
  start: number;
  /** End offset (exclusive) in UTF-16 code units within `SignatureInfo.label`. */
  end: number;
}

export interface SignatureInfo {
  label: string;
  documentation?: string;
  parameters: SignatureParameter[];
  activeParameter?: number;
}

export interface SignatureHelpResponse {
  signatures: SignatureInfo[];
  activeSignature: number;
  activeParameter?: number;
}

export interface ExportRequest {
  path?: string | null;
  cells: Cell[];
  targetCellIndex: number;
  statementIndex: number;
  nowMicros?: number;
  format: string;
}

export interface ExportTicketResponse {
  exportId: string;
  url: string;
  format: string;
  filename: string;
}

export interface ExportFailedEvent {
  readonly type: "exportFailed";
  readonly exportId: string;
  readonly path?: string | null;
  readonly cellIndex: number;
  readonly statementIndex: number;
  readonly format: string;
  readonly diagnostic: CellDiagnostic;
}

export interface ExportResultOptions {
  /**
   * Invoked if the streaming download fails mid-stream after HTTP 200 headers were sent
   * (delivered over `WS /api/ws` as `exportFailed`).
   */
  readonly onFailed?: (ev: ExportFailedEvent) => void;
}

export type FileChangeKind = "created" | "modified" | "removed";

export interface WorkspaceFileChange {
  path: string;
  kind: FileChangeKind;
  version?: string;
  /**
   * Previous workspace-relative POSIX path when this `created` entry was emitted by a
   * server-initiated `PATCH /api/file` rename of a file or folder (M4-37).
   */
  renamedFrom?: string;
}

export interface WorkspaceEvent {
  type: "workspaceChanged";
  changes: WorkspaceFileChange[];
  rescan?: boolean;
}

export interface SubscribeWorkspaceOptions {
  /**
   * Invoked once when the underlying live-sync channel finishes its initial open (or on a
   * microtask if already open). Used by `useWorkspaceSync` to close the cold-start race where
   * the initial `GET /api/files` scan finished before `WS /api/ws` opened (M4-09 carry-over).
   */
  readonly onOpen?: () => void;
}

// ---------------------------------------------------------------------------
// Local output cache across reloads (M4-07)
// ---------------------------------------------------------------------------

export interface CachedResultMeta {
  readonly statementIndex: number;
  readonly sourceCount: number;
  readonly columns: readonly SchemaColumn[];
  readonly render?: RenderSpec;
  readonly rows: number;
  readonly truncated: boolean;
  readonly durationMs: number | null;
  readonly diagnostics: readonly CellDiagnostic[];
  readonly batchChunkStart: number;
  readonly batchChunkCount: number;
}

export interface CachedCellMeta {
  readonly version: number;
  readonly path: string;
  readonly fingerprintHash: string;
  readonly cellIndex: number;
  readonly activeCellIndices?: readonly number[];
  readonly cachedAtMs: number;
  readonly mode: RunMode;
  readonly statementIndex?: number;
  readonly nowMicros: number | null;
  readonly rowLimit: number;
  readonly durationMs: number | null;
  readonly bindingsCount: number;
  readonly diagnostics: readonly CellDiagnostic[];
  readonly results: readonly CachedResultMeta[];
}

export interface CachedResultInput {
  readonly statementIndex: number;
  readonly sourceCount: number;
  readonly columns: readonly SchemaColumn[];
  readonly render?: RenderSpec;
  readonly rows: number;
  readonly truncated: boolean;
  readonly durationMs: number | null;
  readonly diagnostics: readonly CellDiagnostic[];
  /** Raw Arrow IPC Stream bytes received per batch for this statement. */
  readonly batches: readonly Uint8Array[];
}

export interface CachedOutputPutRequest {
  readonly path: string;
  readonly fingerprintHash: string;
  readonly cellIndex: number;
  /** All live cell indices in this document currently sharing `fingerprintHash`. */
  readonly activeCellIndices?: readonly number[];
  readonly cachedAtMs: number;
  readonly mode: RunMode;
  readonly statementIndex?: number;
  readonly nowMicros: number | null;
  readonly rowLimit: number;
  readonly durationMs: number | null;
  readonly bindingsCount: number;
  readonly diagnostics: readonly CellDiagnostic[];
  readonly results: readonly CachedResultInput[];
}

export interface CachedOutputLookupCell {
  readonly cellIndex: number;
  readonly fingerprintHash: string;
}

export interface CachedOutputLookupRequest {
  readonly path: string;
  readonly cells: readonly CachedOutputLookupCell[];
}

export interface CachedOutputMatch {
  /** 0-based index of the matched cell in the currently opened document. */
  readonly cellIndex: number;
  readonly meta: CachedCellMeta;
  /** Flat list of Arrow IPC Stream byte chunks referenced by `meta.results`. */
  readonly chunks: readonly Uint8Array[];
}

export interface CachedOutputClearTarget {
  readonly path?: string;
  readonly fingerprintHash?: string;
  readonly cellIndex?: number;
}

export interface CachedOutputClearResult {
  readonly clearedEntries: number;
  readonly clearedBytes: number;
}

// ---------------------------------------------------------------------------
// The `Runtime` interface (WEB_UI.md §6)
// ---------------------------------------------------------------------------

/**
 * Abstract runtime interface implemented by `ServerRuntime` (`ds ui`), future `WasmRuntime`
 * (M5-03), and potential future desktop shells. UI components talk exclusively to `Runtime` and
 * never call `fetch` or `WebSocket` directly.
 */
export interface Runtime {
  readonly capabilities: RuntimeCapabilities;

  // Workspace info & preferences
  getInfo(): Promise<WorkspaceInfo>;
  updatePrefs(patch: Partial<WorkspacePrefs>): Promise<WorkspacePrefs>;

  // Language & execution
  check(req: CheckRequest): Promise<CheckResponse>;
  run(req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle;
  complete(
    req: IdeRequest,
    options?: IdeRequestOptions,
  ): Promise<CompletionResponse>;
  hover(
    req: IdeRequest,
    options?: IdeRequestOptions,
  ): Promise<HoverResponse | null>;
  signatureHelp(
    req: IdeRequest,
    options?: IdeRequestOptions,
  ): Promise<SignatureHelpResponse | null>;
  schemaOf(source: string): Promise<SchemaResponse>;
  exportResult(req: ExportRequest, options?: ExportResultOptions): Promise<void>;

  // Workspace files (when capabilities.workspaceFiles is true)
  listFiles(dir?: string, options?: ListFilesOptions): Promise<FileEntry[]>;
  readFile(path: string): Promise<FileDocument>;
  writeFile(
    path: string,
    doc: FileDocumentInput,
    expectedVersion: string,
    options?: WriteFileOptions,
  ): Promise<WriteResult>;
  createFile(path: string, doc?: FileDocumentInput): Promise<FileEntry>;

  // Added in M4-16:
  createDir?(path: string): Promise<FileEntry>;
  renameFile?(from: string, to: string): Promise<FileEntry>;
  deleteFile?(path: string): Promise<DeleteResult | void>;

  // Added in M4-09 (consumes M4-10's WS file-change events):
  subscribeWorkspace?(
    onEvent: (ev: WorkspaceEvent) => void,
    options?: SubscribeWorkspaceOptions,
  ): () => void;

  // Added in M4-07 (local output cache across reloads):
  putCachedOutput?(entry: CachedOutputPutRequest): Promise<void>;
  lookupCachedOutputs?(
    req: CachedOutputLookupRequest,
  ): Promise<CachedOutputMatch[]>;
  clearCachedOutputs?(
    target?: CachedOutputClearTarget,
  ): Promise<CachedOutputClearResult>;
}
