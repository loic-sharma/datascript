import {
  appendArrowIpcBatch,
  createEmptyArrowStore,
  decodeArrowIpcBatch,
  type CellRunOutput,
  type StatementResultState,
} from "../components/results/index.ts";
import type {
  CellDiagnostic,
  CellLabel,
  CellSuggestion,
  CellUtf16Span,
  JsonDiagnostic,
  JsonLabel,
  JsonSpan,
  JsonSuggestion,
} from "../runtime/types.ts";
import type { ArrowRunResultPayload } from "./protocol.ts";

/** Decodes a standard RFC 4648 base64 string into a `Uint8Array`. */
export function decodeBase64(base64: string): Uint8Array {
  if (base64.length === 0) {
    return new Uint8Array(0);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function jsonSpanToCellSpan(span: JsonSpan): CellUtf16Span {
  return {
    cellIndex: 0,
    start: span.start,
    end: span.end,
    line: span.line,
    column: span.column,
    endLine: span.endLine,
    endColumn: span.endColumn,
  };
}

function jsonLabelToCellLabel(label: JsonLabel): CellLabel {
  return {
    span: jsonSpanToCellSpan(label.span),
    message: label.message,
  };
}

function jsonSuggestionToCellSuggestion(
  suggestion: JsonSuggestion,
): CellSuggestion {
  return {
    applicability: suggestion.applicability,
    edits: suggestion.edits.map((edit) => ({
      span: jsonSpanToCellSpan(edit.span),
      replacement: edit.replacement,
    })),
  };
}

/** Converts a `datascript-diagnostics` JSON diagnostic into a `CellDiagnostic` for `DiagnosticCard`. */
export function jsonDiagnosticToCellDiagnostic(
  diag: JsonDiagnostic,
): CellDiagnostic {
  return {
    code: diag.code,
    severity: diag.severity,
    message: diag.message,
    cellIndex: 0,
    primary: diag.primary ? jsonLabelToCellLabel(diag.primary) : null,
    secondary: diag.secondary.map(jsonLabelToCellLabel),
    help: diag.help.map((h) => ({
      message: h.message,
      suggestion: h.suggestion
        ? jsonSuggestionToCellSuggestion(h.suggestion)
        : null,
    })),
    notes: [...diag.notes],
  };
}

/** Builds an in-progress `CellRunOutput` while waiting for `datascript/run` to finish. */
export function createRunningOutput(
  runId: string,
  statement: number | undefined,
  documentText: string,
  rowLimit: number,
): CellRunOutput {
  return {
    runId,
    mode: statement === undefined ? "cell" : "statement",
    ...(statement !== undefined ? { statementIndex: statement - 1 } : {}),
    status: "running",
    nowMicros: null,
    rowLimit,
    durationMs: null,
    ok: true,
    bindingsCount: 0,
    results: [],
    diagnostics: [],
    transportError: null,
    cellTextSnapshot: documentText,
    runFingerprint: runId,
    documentSignature: runId,
  };
}

/** Builds a cancelled `CellRunOutput`. */
export function createCancelledOutput(
  runId: string,
  statement: number | undefined,
  durationMs: number,
  rowLimit: number,
): CellRunOutput {
  return {
    runId,
    mode: statement === undefined ? "cell" : "statement",
    ...(statement !== undefined ? { statementIndex: statement - 1 } : {}),
    status: "cancelled",
    nowMicros: null,
    rowLimit,
    durationMs,
    ok: false,
    bindingsCount: 0,
    results: [],
    diagnostics: [],
    transportError: null,
    cellTextSnapshot: "",
    runFingerprint: runId,
    documentSignature: runId,
  };
}

/** Builds a refused/transport-error `CellRunOutput`. */
export function createRefusedOutput(
  runId: string,
  statement: number | undefined,
  message: string,
  rowLimit: number,
): CellRunOutput {
  return {
    runId,
    mode: statement === undefined ? "cell" : "statement",
    ...(statement !== undefined ? { statementIndex: statement - 1 } : {}),
    status: "error",
    nowMicros: null,
    rowLimit,
    durationMs: null,
    ok: false,
    bindingsCount: 0,
    results: [],
    diagnostics: [],
    transportError: message,
    cellTextSnapshot: "",
    runFingerprint: runId,
    documentSignature: runId,
  };
}

/** Converts a `datascript/run` (`format: "arrow"`) response into a `CellRunOutput`. */
export function arrowRunResultToCellRunOutput(
  runId: string,
  statement: number | undefined,
  documentText: string,
  payload: ArrowRunResultPayload,
  fallbackRowLimit: number,
): CellRunOutput {
  const rowLimit = payload.rowLimit ?? fallbackRowLimit;
  let decodeError: string | null = null;
  const results: StatementResultState[] = (payload.results ?? []).map((res) => {
    let store = createEmptyArrowStore(res.columns);
    if (res.arrowIpc.length > 0) {
      try {
        const bytes = decodeBase64(res.arrowIpc);
        if (res.rows === 0 && res.columns.length > 0) {
          const table = decodeArrowIpcBatch(bytes);
          if (table.schema.fields.length !== res.columns.length) {
            throw new Error(
              `decoded ${table.schema.fields.length} schema field(s) from Arrow IPC stream, expected ${res.columns.length}`,
            );
          }
        }
        store = appendArrowIpcBatch(store, bytes);
        if (store.totalRows !== res.rows) {
          throw new Error(
            `decoded ${store.totalRows} row(s) from Arrow IPC stream, expected ${res.rows}`,
          );
        }
      } catch (err) {
        decodeError ??=
          err instanceof Error
            ? `Failed to decode Arrow IPC result: ${err.message}`
            : `Failed to decode Arrow IPC result: ${String(err)}`;
      }
    } else if (res.rows > 0) {
      decodeError ??= `Failed to decode Arrow IPC result: missing Arrow IPC stream for ${res.rows} row(s)`;
    }
    return {
      statementIndex: res.statementIndex,
      sourceCount: res.sourceCount,
      store,
      ...(res.render ? { render: res.render } : {}),
      rows: res.rows,
      truncated: res.truncated,
      durationMs: res.durationMs,
      done: true,
      diagnostics: res.diagnostics.map(jsonDiagnosticToCellDiagnostic),
    };
  });

  const diagnostics = (payload.diagnostics ?? []).map(
    jsonDiagnosticToCellDiagnostic,
  );
  const failed = payload.failed || decodeError !== null;

  return {
    runId,
    mode: statement === undefined ? "cell" : "statement",
    ...(statement !== undefined ? { statementIndex: statement - 1 } : {}),
    status: failed ? "error" : "done",
    nowMicros: payload.nowMicros ?? null,
    rowLimit,
    durationMs: payload.durationMs ?? null,
    ok: !failed,
    bindingsCount: 0,
    results,
    diagnostics,
    transportError: decodeError,
    cellTextSnapshot: documentText,
    runFingerprint: runId,
    documentSignature: runId,
  };
}
