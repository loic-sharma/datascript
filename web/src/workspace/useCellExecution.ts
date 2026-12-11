import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  appendArrowIpcBatch,
  createEmptyArrowStore,
  type CellRunOutput,
  type ExportSnapshot,
  type StatementResultState,
} from "../components/results/index.ts";
import type {
  Cell,
  RunEvent,
  RunHandle,
  RunMode,
  RunRequest,
  Runtime,
} from "../runtime/index.ts";
import type { CodeMirrorHandle } from "./CodeMirrorEditor.tsx";
import {
  computeCellRunFingerprint,
  selectStatementAtCursor,
} from "./statementAnalysis.ts";
import {
  isDataScriptSingleEditorTab,
  isNonDataScriptTab,
  type EditableCell,
  type OpenTab,
} from "./types.ts";
import { computeCheckSignature } from "./useLiveCheck.ts";

export const SCRIPT_OUTPUT_KEY = "__script__";

export interface RunTargetOptions {
  readonly mode?: RunMode;
  readonly statementIndex?: number;
  readonly nowMicros?: number;
  readonly rowLimit?: number;
  /** Optional up-to-date cells override (used when editing & running in the same tick). */
  readonly cellsOverride?: readonly EditableCell[];
  /** Optional up-to-date script text override (used when editing & running in the same tick). */
  readonly scriptTextOverride?: string;
}

export interface UseCellExecutionOptions {
  readonly runtime: Pick<Runtime, "run">;
  readonly tabs: readonly OpenTab[];
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly editorHandlesRef: RefObject<Map<string, CodeMirrorHandle>>;
  readonly defaultRowLimit: number;
}

export interface CellExecutionHandle {
  /** Per-tab map of cell outputs (`outputsByTabId[tabId][cellId | SCRIPT_OUTPUT_KEY]`). */
  readonly outputsByTabId: Readonly<
    Record<string, Readonly<Record<string, CellRunOutput>>>
  >;
  /** True when the given tab currently has any running query or active batch. */
  readonly isTabRunning: (tabId: string) => boolean;
  readonly runCell: (
    tabId: string,
    cellId: string,
    options?: RunTargetOptions,
  ) => Promise<boolean>;
  readonly runScript: (
    tabId: string,
    options?: RunTargetOptions,
  ) => Promise<boolean>;
  readonly runStatementAtCursor: (
    tabId: string,
    target: string | "script",
  ) => Promise<boolean>;
  readonly runCellAndBelow: (tabId: string, startCellId: string) => Promise<void>;
  readonly runAll: (tabId: string) => Promise<void>;
  readonly cancelTarget: (tabId: string, target: string | "script") => void;
  readonly cancelTabRuns: (tabId: string) => void;
  readonly clearCellOutput: (tabId: string, cellId: string) => void;
}

interface ActiveRunEntry {
  readonly handle: RunHandle;
  readonly resolve: (ok: boolean) => void;
  settled: boolean;
}

/**
 * Pure reducer applying one streaming `RunEvent` to a cell's `CellRunOutput`.
 */
export function applyRunEvent(
  prev: CellRunOutput,
  ev: RunEvent,
): CellRunOutput {
  switch (ev.type) {
    case "started":
      return {
        ...prev,
        nowMicros: ev.nowMicros,
        rowLimit: ev.rowLimit,
      };
    case "resultStarted": {
      const nextResult: StatementResultState = {
        statementIndex: ev.statementIndex,
        sourceCount: ev.sourceCount,
        store: createEmptyArrowStore(ev.columns),
        render: ev.render,
        rows: 0,
        truncated: false,
        durationMs: null,
        done: false,
        diagnostics: [],
      };
      const existingIdx = prev.results.findIndex(
        (r) => r.statementIndex === ev.statementIndex,
      );
      const results =
        existingIdx >= 0
          ? prev.results.map((r, i) => (i === existingIdx ? nextResult : r))
          : [...prev.results, nextResult];
      return { ...prev, results };
    }
    case "batch": {
      const idx = prev.results.findIndex(
        (r) => r.statementIndex === ev.statementIndex,
      );
      if (idx < 0) {
        return prev;
      }
      const target = prev.results[idx]!;
      let nextStore;
      try {
        nextStore = appendArrowIpcBatch(target.store, ev.payload);
        if (ev.rows > 0 && nextStore.totalRows === target.store.totalRows) {
          throw new Error(
            `Expected ${ev.rows} rows in Arrow IPC batch, decoded 0`,
          );
        }
      } catch (err) {
        return {
          ...prev,
          status: "error",
          ok: false,
          transportError: `Failed to decode Arrow IPC batch: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const updated: StatementResultState = {
        ...target,
        store: nextStore,
        rows: nextStore.totalRows,
      };
      return {
        ...prev,
        results: prev.results.map((r, i) => (i === idx ? updated : r)),
      };
    }
    case "resultDone": {
      const idx = prev.results.findIndex(
        (r) => r.statementIndex === ev.statementIndex,
      );
      if (idx < 0) {
        return prev;
      }
      const target = prev.results[idx]!;
      const updated: StatementResultState = {
        ...target,
        rows: ev.rows,
        truncated: ev.truncated,
        durationMs: ev.durationMs,
        done: true,
        diagnostics: ev.diagnostics,
      };
      return {
        ...prev,
        results: prev.results.map((r, i) => (i === idx ? updated : r)),
      };
    }
    case "done": {
      const hadError = prev.transportError !== null;
      const finalOk = ev.ok && !hadError;
      return {
        ...prev,
        status: finalOk ? "done" : "error",
        ok: finalOk,
        durationMs: ev.durationMs,
        bindingsCount: ev.bindingsCount,
        diagnostics: ev.diagnostics,
      };
    }
    case "cancelled":
      return {
        ...prev,
        status: "cancelled",
        ok: false,
      };
    case "error":
      return {
        ...prev,
        status: "error",
        ok: false,
        transportError: ev.error,
      };
  }
}

/**
 * Manages cell and script execution over `Runtime.run` (`WS /api/ws`), preserving every tab's
 * cell outputs across tab switches (M4-22 carry-over), coordinating sequential **Run all** /
 * **Run cell & below** batches under one shared `nowMicros` clock (D-015), and supporting
 * immediate cancellation (`Cmd/Ctrl+.`).
 */
export function useCellExecution({
  runtime,
  tabs,
  tabsRef,
  editorHandlesRef,
  defaultRowLimit,
}: UseCellExecutionOptions): CellExecutionHandle {
  const [outputsByTabId, setOutputsByTabId] = useState<
    Record<string, Record<string, CellRunOutput>>
  >({});

  // Key: `${tabId}\0${targetKey}`
  const activeRunsRef = useRef<Map<string, ActiveRunEntry>>(new Map());
  // Monotonic batch tokens per tab so cancelling a batch immediately stops sequential loops.
  const batchTokenByTabRef = useRef<Map<string, number>>(new Map());
  // Tracks which cell is currently being awaited by an active batch on each tab.
  const activeBatchCellByTabRef = useRef<Map<string, string>>(new Map());
  const defaultRowLimitRef = useRef(defaultRowLimit);
  defaultRowLimitRef.current = defaultRowLimit;

  const setCellOutput = useCallback(
    (
      tabId: string,
      targetKey: string,
      updater: (prev: CellRunOutput | undefined) => CellRunOutput | undefined,
    ) => {
      setOutputsByTabId((prev) => {
        const tabMap = prev[tabId] ?? {};
        const nextVal = updater(tabMap[targetKey]);
        if (nextVal === tabMap[targetKey]) {
          return prev;
        }
        const nextTabMap = { ...tabMap };
        if (nextVal === undefined) {
          delete nextTabMap[targetKey];
        } else {
          nextTabMap[targetKey] = nextVal;
        }
        return { ...prev, [tabId]: nextTabMap };
      });
    },
    [],
  );

  // Prune outputs & cancel active runs for closed tabs or deleted cells.
  useEffect(() => {
    const openTabMap = new Map<string, OpenTab>();
    for (const t of tabs) {
      openTabMap.set(t.id, t);
    }

    // Cancel runs belonging to closed tabs or deleted cells.
    for (const [compoundKey, entry] of [...activeRunsRef.current.entries()]) {
      const sep = compoundKey.indexOf("\0");
      const tabId = compoundKey.slice(0, sep);
      const targetKey = compoundKey.slice(sep + 1);
      const tab = openTabMap.get(tabId);
      const stillExists =
        tab !== undefined &&
        (targetKey === SCRIPT_OUTPUT_KEY
          ? isDataScriptSingleEditorTab(tab)
          : tab.cells.some((c) => c.id === targetKey));
      if (!stillExists) {
        activeRunsRef.current.delete(compoundKey);
        if (!entry.settled) {
          entry.settled = true;
          entry.resolve(false);
        }
        entry.handle.cancel();
      }
    }

    setOutputsByTabId((prev) => {
      let changed = false;
      const next: Record<string, Record<string, CellRunOutput>> = {};
      for (const [tabId, tabOutputs] of Object.entries(prev)) {
        const tab = openTabMap.get(tabId);
        if (!tab) {
          changed = true;
          continue;
        }
        if (isDataScriptSingleEditorTab(tab)) {
          next[tabId] = tabOutputs;
          continue;
        }
        const validCellIds = new Set(tab.cells.map((c) => c.id));
        const filtered: Record<string, CellRunOutput> = {};
        let tabChanged = false;
        for (const [cellId, output] of Object.entries(tabOutputs)) {
          if (validCellIds.has(cellId)) {
            filtered[cellId] = output;
          } else {
            tabChanged = true;
          }
        }
        if (tabChanged) {
          changed = true;
          next[tabId] = filtered;
        } else {
          next[tabId] = tabOutputs;
        }
      }
      return changed ? next : prev;
    });
  }, [tabs]);

  // Cancel all active runs on unmount.
  useEffect(() => {
    const runs = activeRunsRef.current;
    const batches = batchTokenByTabRef.current;
    return () => {
      batches.clear();
      for (const entry of runs.values()) {
        if (!entry.settled) {
          entry.settled = true;
          entry.resolve(false);
        }
        entry.handle.cancel();
      }
      runs.clear();
    };
  }, []);

  const executeTarget = useCallback(
    (
      tabId: string,
      targetKey: string,
      req: RunRequest,
      cellTextSnapshot: string,
      runFingerprint: string,
      documentSignature: string,
      exportSnapshot: ExportSnapshot,
    ): Promise<boolean> => {
      const compoundKey = `${tabId}\0${targetKey}`;

      // Cancel any prior active run for this cell/script first.
      const prior = activeRunsRef.current.get(compoundKey);
      if (prior) {
        activeRunsRef.current.delete(compoundKey);
        if (!prior.settled) {
          prior.settled = true;
          prior.resolve(false);
        }
        prior.handle.cancel();
      }

      return new Promise<boolean>((resolve) => {
        let activeRunId = "";
        let entryRef: ActiveRunEntry | null = null;
        let initialized = false;
        let currentOutput: CellRunOutput | null = null;
        const earlyEvents: RunEvent[] = [];

        const finish = (ok: boolean) => {
          if (entryRef && !entryRef.settled) {
            entryRef.settled = true;
            if (activeRunsRef.current.get(compoundKey) === entryRef) {
              activeRunsRef.current.delete(compoundKey);
            }
            resolve(ok);
          }
        };

        const processEvent = (ev: RunEvent) => {
          if (
            activeRunId &&
            "runId" in ev &&
            ev.runId !== undefined &&
            ev.runId !== activeRunId
          ) {
            return;
          }
          if (!currentOutput) {
            return;
          }

          currentOutput = applyRunEvent(currentOutput, ev);
          const snapshot = currentOutput;
          setCellOutput(tabId, targetKey, (prev) => {
            if (!prev || prev.runId !== activeRunId) {
              return prev;
            }
            return snapshot;
          });

          if (ev.type === "done") {
            finish(snapshot.ok);
          } else if (ev.type === "cancelled" || ev.type === "error") {
            finish(false);
          }
        };

        const handle = runtime.run(req, (ev: RunEvent) => {
          if (!initialized) {
            earlyEvents.push(ev);
            return;
          }
          processEvent(ev);
        });

        activeRunId = handle.runId;
        entryRef = { handle, resolve, settled: false };
        activeRunsRef.current.set(compoundKey, entryRef);

        const initialOutput: CellRunOutput = {
          runId: handle.runId,
          mode: req.mode,
          statementIndex: req.statementIndex,
          status: "running",
          nowMicros: req.nowMicros ?? null,
          rowLimit: req.rowLimit ?? defaultRowLimitRef.current,
          durationMs: null,
          ok: false,
          bindingsCount: 0,
          results: [],
          diagnostics: [],
          transportError: null,
          cellTextSnapshot,
          runFingerprint,
          documentSignature,
          exportSnapshot,
        };
        currentOutput = initialOutput;
        setCellOutput(tabId, targetKey, () => initialOutput);
        initialized = true;

        for (const ev of earlyEvents) {
          processEvent(ev);
        }
      });
    },
    [runtime, setCellOutput],
  );

  const runCell = useCallback(
    async (
      tabId: string,
      cellId: string,
      options: RunTargetOptions = {},
    ): Promise<boolean> => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (
        !tab ||
        isDataScriptSingleEditorTab(tab) ||
        isNonDataScriptTab(tab) ||
        tab.loading ||
        tab.loadError
      ) {
        return false;
      }
      const editableCells = options.cellsOverride ?? tab.cells;
      const targetCellIndex = editableCells.findIndex((c) => c.id === cellId);
      if (targetCellIndex < 0) {
        return false;
      }
      const targetCell = editableCells[targetCellIndex]!;
      if (targetCell.kind !== "datascript") {
        return false;
      }

      const wireCells: Cell[] = editableCells.map(({ kind, text }) => ({
        kind,
        text,
      }));
      const mode: RunMode = options.mode ?? "cell";
      const fingerprint = computeCellRunFingerprint(wireCells, targetCellIndex);
      const docSignature = computeCheckSignature({
        ...tab,
        cells: editableCells,
      });

      const req: RunRequest = {
        ...(tab.path ? { path: tab.path } : {}),
        cells: wireCells,
        targetCellIndex,
        mode,
        ...(mode === "statement" && options.statementIndex !== undefined
          ? { statementIndex: options.statementIndex }
          : {}),
        ...(options.nowMicros !== undefined
          ? { nowMicros: options.nowMicros }
          : {}),
        ...(options.rowLimit !== undefined
          ? { rowLimit: options.rowLimit }
          : {}),
      };

      const exportSnapshot: ExportSnapshot = {
        path: tab.path ?? null,
        cells: wireCells.map((c) => ({ kind: c.kind, text: c.text })),
        targetCellIndex,
      };

      return executeTarget(
        tabId,
        cellId,
        req,
        targetCell.text,
        fingerprint,
        docSignature,
        exportSnapshot,
      );
    },
    [tabsRef, executeTarget],
  );

  const runScript = useCallback(
    async (
      tabId: string,
      options: RunTargetOptions = {},
    ): Promise<boolean> => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (
        !tab ||
        !isDataScriptSingleEditorTab(tab) ||
        tab.loading ||
        tab.loadError
      ) {
        return false;
      }
      const text = options.scriptTextOverride ?? tab.scriptText;
      const wireCells: Cell[] = [{ kind: "datascript", text }];
      const mode: RunMode = options.mode ?? "cell";
      const fingerprint = computeCellRunFingerprint(wireCells, 0);
      const docSignature = computeCheckSignature({
        ...tab,
        scriptText: text,
      });

      const req: RunRequest = {
        ...(tab.path ? { path: tab.path } : {}),
        cells: wireCells,
        targetCellIndex: 0,
        mode,
        ...(mode === "statement" && options.statementIndex !== undefined
          ? { statementIndex: options.statementIndex }
          : {}),
        ...(options.nowMicros !== undefined
          ? { nowMicros: options.nowMicros }
          : {}),
        ...(options.rowLimit !== undefined
          ? { rowLimit: options.rowLimit }
          : {}),
      };

      const exportSnapshot: ExportSnapshot = {
        path: tab.path ?? null,
        cells: wireCells.map((c) => ({ kind: c.kind, text: c.text })),
        targetCellIndex: 0,
      };

      return executeTarget(
        tabId,
        SCRIPT_OUTPUT_KEY,
        req,
        text,
        fingerprint,
        docSignature,
        exportSnapshot,
      );
    },
    [tabsRef, executeTarget],
  );

  const runStatementAtCursor = useCallback(
    async (tabId: string, target: string | "script"): Promise<boolean> => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (
        !tab ||
        isNonDataScriptTab(tab) ||
        tab.loading ||
        tab.loadError
      ) {
        return false;
      }

      if (target === "script" || isDataScriptSingleEditorTab(tab)) {
        const offset =
          editorHandlesRef.current.get(tab.scriptEditorId)?.getCursorOffset() ??
          0;
        const selected = selectStatementAtCursor(tab.scriptText, offset);
        return runScript(tabId, {
          mode: selected.mode,
          statementIndex:
            selected.mode === "statement" ? selected.statementIndex : undefined,
        });
      }

      const cell = tab.cells.find((c) => c.id === target);
      if (!cell || cell.kind !== "datascript") {
        return false;
      }
      const offset =
        editorHandlesRef.current.get(cell.id)?.getCursorOffset() ?? 0;
      const selected = selectStatementAtCursor(cell.text, offset);
      return runCell(tabId, cell.id, {
        mode: selected.mode,
        statementIndex:
          selected.mode === "statement" ? selected.statementIndex : undefined,
      });
    },
    [tabsRef, editorHandlesRef, runScript, runCell],
  );

  const cancelTarget = useCallback(
    (tabId: string, target: string | "script") => {
      // Only stop a running batch on this tab if cancelling the cell currently executing in it.
      if (
        target !== "script" &&
        activeBatchCellByTabRef.current.get(tabId) === target
      ) {
        batchTokenByTabRef.current.set(
          tabId,
          (batchTokenByTabRef.current.get(tabId) ?? 0) + 1,
        );
        activeBatchCellByTabRef.current.delete(tabId);
      }
      const targetKey = target === "script" ? SCRIPT_OUTPUT_KEY : target;
      const compoundKey = `${tabId}\0${targetKey}`;
      const entry = activeRunsRef.current.get(compoundKey);
      if (entry) {
        entry.handle.cancel();
      }
    },
    [],
  );

  const cancelTabRuns = useCallback((tabId: string) => {
    batchTokenByTabRef.current.set(
      tabId,
      (batchTokenByTabRef.current.get(tabId) ?? 0) + 1,
    );
    activeBatchCellByTabRef.current.delete(tabId);
    const prefix = `${tabId}\0`;
    for (const [key, entry] of [...activeRunsRef.current.entries()]) {
      if (key.startsWith(prefix)) {
        entry.handle.cancel();
      }
    }
  }, []);

  const runCellAndBelow = useCallback(
    async (tabId: string, startCellId: string): Promise<void> => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (
        !tab ||
        isDataScriptSingleEditorTab(tab) ||
        isNonDataScriptTab(tab) ||
        tab.loading ||
        tab.loadError
      ) {
        return;
      }
      const startIndex = tab.cells.findIndex((c) => c.id === startCellId);
      if (startIndex < 0) {
        return;
      }

      // Bump batch token so any prior batch on this tab stops cleanly.
      const batchToken = (batchTokenByTabRef.current.get(tabId) ?? 0) + 1;
      batchTokenByTabRef.current.set(tabId, batchToken);

      // One shared `nowMicros` clock across every cell in the batch (D-015, WEB_UI.md §3).
      const sharedNowMicros = Date.now() * 1_000;
      const targetCellIds = tab.cells
        .slice(startIndex)
        .filter((c) => c.kind === "datascript")
        .map((c) => c.id);

      try {
        for (const cellId of targetCellIds) {
          if (batchTokenByTabRef.current.get(tabId) !== batchToken) {
            return;
          }
          activeBatchCellByTabRef.current.set(tabId, cellId);
          const ok = await runCell(tabId, cellId, {
            mode: "cell",
            nowMicros: sharedNowMicros,
          });
          if (!ok) {
            // Stop at the first failing or cancelled cell so earlier outputs remain visible.
            return;
          }
        }
      } finally {
        if (batchTokenByTabRef.current.get(tabId) === batchToken) {
          activeBatchCellByTabRef.current.delete(tabId);
        }
      }
    },
    [tabsRef, runCell],
  );

  const runAll = useCallback(
    async (tabId: string): Promise<void> => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (
        !tab ||
        isNonDataScriptTab(tab) ||
        tab.loading ||
        tab.loadError
      ) {
        return;
      }
      if (isDataScriptSingleEditorTab(tab)) {
        await runScript(tabId, { mode: "cell" });
        return;
      }
      const firstDsCell = tab.cells.find((c) => c.kind === "datascript");
      if (!firstDsCell) {
        return;
      }
      await runCellAndBelow(tabId, firstDsCell.id);
    },
    [tabsRef, runScript, runCellAndBelow],
  );

  const clearCellOutput = useCallback(
    (tabId: string, cellId: string) => {
      // Cancel only this cell's own active run (if any); do not abort a running batch on
      // another cell in the same tab.
      const compoundKey = `${tabId}\0${cellId}`;
      const entry = activeRunsRef.current.get(compoundKey);
      if (entry) {
        entry.handle.cancel();
      }
      setCellOutput(tabId, cellId, () => undefined);
    },
    [setCellOutput],
  );

  const isTabRunning = useCallback(
    (tabId: string): boolean => {
      const tabOutputs = outputsByTabId[tabId];
      if (!tabOutputs) {
        return false;
      }
      return Object.values(tabOutputs).some((out) => out.status === "running");
    },
    [outputsByTabId],
  );

  return {
    outputsByTabId,
    isTabRunning,
    runCell,
    runScript,
    runStatementAtCursor,
    runCellAndBelow,
    runAll,
    cancelTarget,
    cancelTabRuns,
    clearCellOutput,
  };
}
