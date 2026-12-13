import type {
  JsonDiagnostic,
  RenderSpec,
  SchemaColumn,
} from "../runtime/types.ts";

/** Per-query result payload returned by `datascript/run` with `format: "arrow"`. */
export interface ArrowQueryResultPayload {
  readonly statementIndex: number;
  readonly sourceCount: number;
  readonly columns: readonly SchemaColumn[];
  /** Base64-encoded Arrow IPC Stream bytes. */
  readonly arrowIpc: string;
  readonly rows: number;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly render?: RenderSpec;
  readonly diagnostics: readonly JsonDiagnostic[];
}

/** Response payload of `datascript/run` with `format: "arrow"`. */
export interface ArrowRunResultPayload {
  readonly output: string;
  readonly failed: boolean;
  readonly rowLimit?: number;
  readonly durationMs?: number;
  readonly nowMicros?: number;
  readonly diagnosticsVersion?: number;
  readonly diagnostics?: readonly JsonDiagnostic[];
  readonly results?: readonly ArrowQueryResultPayload[];
}

/** Messages posted from the VS Code extension host to the results webview. */
export type HostToWebviewMessage =
  | {
      readonly type: "runStarted";
      readonly runId: string;
      readonly title: string;
      readonly statement?: number;
      readonly documentText: string;
      readonly rowLimit: number;
    }
  | {
      readonly type: "runCompleted";
      readonly runId: string;
      readonly title: string;
      readonly statement?: number;
      readonly documentText: string;
      readonly result: ArrowRunResultPayload;
    }
  | {
      readonly type: "runCancelled";
      readonly runId: string;
      readonly title: string;
      readonly statement?: number;
      readonly durationMs: number;
    }
  | {
      readonly type: "runRefused";
      readonly runId: string;
      readonly title: string;
      readonly statement?: number;
      readonly message: string;
    }
  | {
      readonly type: "rowLimitChanged";
      readonly rowLimit: number;
    }
  | {
      readonly type: "setReportRender";
      readonly enabled: boolean;
    };

/** Compact snapshot of the webview's rendered DOM state, reported back to the host for E2E tests. */
export interface WebviewRenderSummary {
  readonly runId: string;
  readonly status: "idle" | "running" | "done" | "error" | "cancelled";
  readonly resultCount: number;
  readonly subTabTitles: readonly string[];
  readonly activeView: "grid" | "chart" | "card" | "none";
  readonly decodedRows: number;
  readonly gridColumnNames: readonly string[];
  readonly hasChartCanvas: boolean;
  readonly renderKind?: string;
  readonly truncated: boolean;
  readonly rowLimit: number;
  readonly truncationText?: string;
  readonly singleResultStatusText?: string;
  readonly diagnosticCodes: readonly string[];
  readonly transportError: string | null;
}

/** Messages posted from the results webview back to the VS Code extension host. */
export type WebviewToHostMessage =
  | { readonly type: "ready" }
  | { readonly type: "cancel"; readonly runId: string }
  | { readonly type: "changeRowLimit"; readonly rowLimit: number }
  | {
      readonly type: "exportFile";
      readonly filename: string;
      readonly mimeType: string;
      readonly base64: string;
    }
  | {
      readonly type: "jumpToSpan";
      readonly line: number;
      readonly column: number;
      readonly endLine: number;
      readonly endColumn: number;
    }
  | { readonly type: "rendered"; readonly summary: WebviewRenderSummary };

/** Minimal subset of the VS Code webview API used by the results panel. */
export interface VsCodeApi {
  postMessage(message: WebviewToHostMessage): void;
  getState<T = unknown>(): T | undefined;
  setState<T = unknown>(state: T): void;
}
