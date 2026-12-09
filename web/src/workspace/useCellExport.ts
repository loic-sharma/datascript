import { useCallback, useEffect, useRef, useState } from "react";
import {
  formatExportOptionLabel,
  type CellRunOutput,
  type ExportFailureState,
} from "../components/results/index.ts";
import {
  isRuntimeError,
  type ExportRequest,
  type Runtime,
} from "../runtime/index.ts";

const EXPORT_FEEDBACK_MS = 2_000;

/**
 * Pure helper building a `POST /api/export` request from a cell's immutable run-time snapshot
 * (`output.exportSnapshot`, `output.nowMicros`, and cell-relative `statementIndex`; D-066, M4-14).
 *
 * Returns `null` when the output has no captured `exportSnapshot`.
 */
export function buildExportRequest(
  output: CellRunOutput,
  statementIndex: number,
  format: string,
): ExportRequest | null {
  const snapshot = output.exportSnapshot;
  if (!snapshot) {
    return null;
  }
  return {
    ...(snapshot.path !== null ? { path: snapshot.path } : {}),
    cells: snapshot.cells.map((c) => ({ kind: c.kind, text: c.text })),
    targetCellIndex: snapshot.targetCellIndex,
    statementIndex,
    ...(output.nowMicros !== null ? { nowMicros: output.nowMicros } : {}),
    format,
  };
}

function exportKey(runId: string, statementIndex: number): string {
  return `${runId}\0${statementIndex}`;
}

export interface UseCellExportOptions {
  readonly runtime: Pick<Runtime, "exportResult">;
  readonly outputsByTabId: Readonly<
    Record<string, Readonly<Record<string, CellRunOutput>>>
  >;
}

export interface CellExportHandle {
  readonly isExporting: (runId: string, statementIndex: number) => boolean;
  readonly getExportError: (
    runId: string,
    statementIndex: number,
  ) => ExportFailureState | null;
  readonly getExportFeedback: (
    runId: string,
    statementIndex: number,
  ) => string | null;
  readonly exportStatement: (
    output: CellRunOutput,
    statementIndex: number,
    format: string,
  ) => Promise<void>;
  readonly dismissExportError: (runId: string, statementIndex: number) => void;
}

/**
 * Coordinates two-step streaming full-result exports (`POST /api/export` → `GET /api/export/<ticket>`)
 * per `(runId, statementIndex)`, surfacing `POST` diagnostics and mid-stream `exportFailed` WS
 * events in the originating cell's result footer (D-066, WEB_UI.md §3 & §6, M4-14).
 */
export function useCellExport({
  runtime,
  outputsByTabId,
}: UseCellExportOptions): CellExportHandle {
  const [exportingByKey, setExportingByKey] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [errorByKey, setErrorByKey] = useState<
    Readonly<Record<string, ExportFailureState>>
  >({});
  const [feedbackByKey, setFeedbackByKey] = useState<
    Readonly<Record<string, string>>
  >({});

  const feedbackTimersRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());
  // Tracks monotonic export attempt per key so a stale `exportFailed` or late `POST` failure from
  // a superseded export never overwrites a newer export's state.
  const attemptSeqRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const timers = feedbackTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  // Prune state for outputs whose `runId` is no longer present (re-run, cleared output, closed tab).
  useEffect(() => {
    const activeRunIds = new Set<string>();
    for (const tabOutputs of Object.values(outputsByTabId)) {
      for (const output of Object.values(tabOutputs)) {
        activeRunIds.add(output.runId);
      }
    }

    const pruneRecord = <T,>(
      prev: Readonly<Record<string, T>>,
    ): Readonly<Record<string, T>> => {
      let changed = false;
      const next: Record<string, T> = {};
      for (const [k, v] of Object.entries(prev)) {
        const runId = k.slice(0, k.indexOf("\0"));
        if (activeRunIds.has(runId)) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    };

    setExportingByKey(pruneRecord);
    setErrorByKey(pruneRecord);
    setFeedbackByKey(pruneRecord);

    for (const [k, timer] of [...feedbackTimersRef.current.entries()]) {
      const runId = k.slice(0, k.indexOf("\0"));
      if (!activeRunIds.has(runId)) {
        clearTimeout(timer);
        feedbackTimersRef.current.delete(k);
      }
    }
    for (const k of [...attemptSeqRef.current.keys()]) {
      const runId = k.slice(0, k.indexOf("\0"));
      if (!activeRunIds.has(runId)) {
        attemptSeqRef.current.delete(k);
      }
    }
  }, [outputsByTabId]);

  const setTemporaryFeedback = useCallback((key: string, text: string) => {
    const existing = feedbackTimersRef.current.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    setFeedbackByKey((prev) => ({ ...prev, [key]: text }));
    const timer = setTimeout(() => {
      feedbackTimersRef.current.delete(key);
      if (!mountedRef.current) {
        return;
      }
      setFeedbackByKey((prev) => {
        if (!(key in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }, EXPORT_FEEDBACK_MS);
    feedbackTimersRef.current.set(key, timer);
  }, []);

  const clearFeedback = useCallback((key: string) => {
    const existing = feedbackTimersRef.current.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      feedbackTimersRef.current.delete(key);
    }
    setFeedbackByKey((prev) => {
      if (!(key in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const exportStatement = useCallback(
    async (
      output: CellRunOutput,
      statementIndex: number,
      format: string,
    ): Promise<void> => {
      const req = buildExportRequest(output, statementIndex, format);
      const snapshot = output.exportSnapshot;
      if (!req || !snapshot) {
        return;
      }
      const key = exportKey(output.runId, statementIndex);
      const attempt = (attemptSeqRef.current.get(key) ?? 0) + 1;
      attemptSeqRef.current.set(key, attempt);

      clearFeedback(key);
      setErrorByKey((prev) => {
        if (!(key in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[key];
        return next;
      });
      setExportingByKey((prev) => ({ ...prev, [key]: true }));

      const cellTextSnapshot = output.cellTextSnapshot;
      const cellIndex = snapshot.targetCellIndex;
      let failedMidStream = false;

      try {
        await runtime.exportResult(req, {
          onFailed: (ev) => {
            if (!mountedRef.current || attemptSeqRef.current.get(key) !== attempt) {
              return;
            }
            failedMidStream = true;
            clearFeedback(key);
            setErrorByKey((prev) => ({
              ...prev,
              [key]: {
                format: ev.format,
                diagnostics: [ev.diagnostic],
                message: null,
                cellTextSnapshot,
                cellIndex,
              },
            }));
          },
        });
        if (
          !mountedRef.current ||
          attemptSeqRef.current.get(key) !== attempt ||
          failedMidStream
        ) {
          return;
        }
        const { label } = formatExportOptionLabel(format);
        setTemporaryFeedback(key, `Exporting ${label}…`);
      } catch (err) {
        if (!mountedRef.current || attemptSeqRef.current.get(key) !== attempt) {
          return;
        }
        const cellDiagnostics =
          isRuntimeError(err) &&
          err.cellDiagnostics &&
          err.cellDiagnostics.length > 0
            ? err.cellDiagnostics
            : [];
        const message =
          cellDiagnostics.length > 0
            ? null
            : err instanceof Error
              ? err.message
              : String(err);
        setErrorByKey((prev) => ({
          ...prev,
          [key]: {
            format,
            diagnostics: cellDiagnostics,
            message,
            cellTextSnapshot,
            cellIndex,
          },
        }));
      } finally {
        if (mountedRef.current && attemptSeqRef.current.get(key) === attempt) {
          setExportingByKey((prev) => {
            if (!(key in prev)) {
              return prev;
            }
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }
      }
    },
    [runtime, clearFeedback, setTemporaryFeedback],
  );

  const dismissExportError = useCallback(
    (runId: string, statementIndex: number) => {
      const key = exportKey(runId, statementIndex);
      setErrorByKey((prev) => {
        if (!(key in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[key];
        return next;
      });
    },
    [],
  );

  const isExporting = useCallback(
    (runId: string, statementIndex: number) =>
      Boolean(exportingByKey[exportKey(runId, statementIndex)]),
    [exportingByKey],
  );

  const getExportError = useCallback(
    (runId: string, statementIndex: number) =>
      errorByKey[exportKey(runId, statementIndex)] ?? null,
    [errorByKey],
  );

  const getExportFeedback = useCallback(
    (runId: string, statementIndex: number) =>
      feedbackByKey[exportKey(runId, statementIndex)] ?? null,
    [feedbackByKey],
  );

  return {
    isExporting,
    getExportError,
    getExportFeedback,
    exportStatement,
    dismissExportError,
  };
}
