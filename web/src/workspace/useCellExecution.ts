import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  appendArrowIpcBatch,
  createEmptyArrowStore,
  type CellRunOutput,
  type ExportSnapshot,
  type StatementResultState,
} from "../components/results/index.ts";
import {
  MAX_CACHE_ENTRY_BYTES,
  sha256Hex,
  type CachedOutputLookupCell,
  type CachedOutputMatch,
  type CachedOutputPutRequest,
  type Cell,
  type RunEvent,
  type RunHandle,
  type RunMode,
  type RunRequest,
  type Runtime,
} from "../runtime/index.ts";
import type { CodeMirrorHandle } from "./CodeMirrorEditor.tsx";
import {
  computeAllCellRunFingerprints,
  computeCellRunFingerprint,
  selectStatementAtCursor,
  splitStatements,
} from "./statementAnalysis.ts";
import {
  isDataScriptSingleEditorTab,
  isNonDataScriptTab,
  type EditableCell,
  type OpenTab,
} from "./types.ts";
import { computeCheckSignature } from "./useLiveCheck.ts";

export const SCRIPT_OUTPUT_KEY = "__script__";

function isBindingsOnlyCell(cellText: string): boolean {
  const split = splitStatements(cellText);
  return (
    !split.unsplit &&
    split.statements.length > 0 &&
    split.statements.every((stmt) => stmt.kind === "let")
  );
}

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
  readonly runtime: Pick<
    Runtime,
    "run" | "putCachedOutput" | "lookupCachedOutputs" | "clearCachedOutputs"
  >;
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
  /** Removes all hydrated `fromCache` outputs from in-memory state across open tabs (M4-07). */
  readonly clearCachedOutputsInMemory: () => void;
}

/**
 * Reconstructs a `CellRunOutput` from a cached `CachedOutputMatch`, marking `fromCache: true` so
 * the cell renders with a **Stale** badge until re-run (M4-07). Returns `null` if any stored Arrow
 * IPC batch fails to decode.
 */
export function hydrateCachedMatchToOutput(
  match: CachedOutputMatch,
  runId: string,
  cellTextSnapshot: string,
  runFingerprint: string,
  documentSignature: string,
  exportSnapshot: ExportSnapshot,
): CellRunOutput | null {
  const { meta, chunks } = match;
  const results: StatementResultState[] = [];

  for (const resMeta of meta.results) {
    let store = createEmptyArrowStore(resMeta.columns);
    const start = resMeta.batchChunkStart;
    const end = start + resMeta.batchChunkCount;
    try {
      for (let i = start; i < end; i += 1) {
        const chunk = chunks[i];
        if (!chunk) {
          return null;
        }
        store = appendArrowIpcBatch(store, chunk);
      }
    } catch {
      return null;
    }
    results.push({
      statementIndex: resMeta.statementIndex,
      sourceCount: resMeta.sourceCount,
      store,
      ...(resMeta.render !== undefined ? { render: resMeta.render } : {}),
      rows: resMeta.rows,
      truncated: resMeta.truncated,
      durationMs: resMeta.durationMs,
      done: true,
      diagnostics: resMeta.diagnostics,
    });
  }

  return {
    runId,
    mode: meta.mode,
    ...(meta.statementIndex !== undefined
      ? { statementIndex: meta.statementIndex }
      : {}),
    status: "done",
    nowMicros: meta.nowMicros,
    rowLimit: meta.rowLimit,
    durationMs: meta.durationMs,
    ok: true,
    bindingsCount: meta.bindingsCount,
    results,
    diagnostics: meta.diagnostics,
    transportError: null,
    cellTextSnapshot,
    runFingerprint,
    documentSignature,
    exportSnapshot,
    fromCache: true,
    cachedCellIndex: meta.cellIndex,
  };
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
  // Tracks the last `(path, loadSeq)` hydrated from local output cache per tab so normal edits
  // never re-trigger cache hydration while initial opens and disk reloads hydrate once (M4-07).
  const hydratedLoadKeyByTabRef = useRef<Map<string, string>>(new Map());
  // Tracks the last loaded `(scriptEditorId, loadSeq)` per single-editor tab so reloading a `.ds`
  // script from disk prunes its stale `SCRIPT_OUTPUT_KEY` output before re-hydrating from cache.
  const lastScriptLoadKeyByTabRef = useRef<Map<string, string>>(new Map());
  // Monotonic clear generations guarding against an in-flight `lookupCachedOutputs` resurrecting
  // outputs cleared by "Clear Local Output Cache" or `clearCellOutput`.
  const cacheClearGenRef = useRef(0);
  const cellClearGenRef = useRef<Map<string, number>>(new Map());
  const cachedRunSeqRef = useRef(0);
  const outputsByTabIdRef = useRef(outputsByTabId);
  outputsByTabIdRef.current = outputsByTabId;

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

  // Prune outputs & cancel active runs for closed tabs, deleted cells, or reloaded `.ds` scripts.
  useEffect(() => {
    const openTabMap = new Map<string, OpenTab>();
    for (const t of tabs) {
      openTabMap.set(t.id, t);
    }

    // Detect single-editor `.ds` script tabs that reloaded from disk (`scriptEditorId`/`loadSeq`
    // changed) so their `SCRIPT_OUTPUT_KEY` output is pruned just like freshly minted notebook
    // `cell.id`s.
    const reloadedScriptTabIds = new Set<string>();
    for (const tabId of [...lastScriptLoadKeyByTabRef.current.keys()]) {
      const tab = openTabMap.get(tabId);
      if (!tab || !isDataScriptSingleEditorTab(tab)) {
        lastScriptLoadKeyByTabRef.current.delete(tabId);
      }
    }
    for (const tab of tabs) {
      if (
        !isDataScriptSingleEditorTab(tab) ||
        tab.loading ||
        tab.loadError !== null ||
        tab.largeFileGate
      ) {
        continue;
      }
      const nextKey = `${tab.scriptEditorId}\0${tab.loadSeq ?? 0}`;
      const prevKey = lastScriptLoadKeyByTabRef.current.get(tab.id);
      if (prevKey !== undefined && prevKey !== nextKey) {
        reloadedScriptTabIds.add(tab.id);
      }
      lastScriptLoadKeyByTabRef.current.set(tab.id, nextKey);
    }

    // Prune per-cell clear generation entries for closed tabs.
    for (const compoundKey of [...cellClearGenRef.current.keys()]) {
      const sep = compoundKey.indexOf("\0");
      const tabId = compoundKey.slice(0, sep);
      if (!openTabMap.has(tabId)) {
        cellClearGenRef.current.delete(compoundKey);
      }
    }

    // Cancel runs belonging to closed tabs, deleted cells, or reloaded scripts.
    for (const [compoundKey, entry] of [...activeRunsRef.current.entries()]) {
      const sep = compoundKey.indexOf("\0");
      const tabId = compoundKey.slice(0, sep);
      const targetKey = compoundKey.slice(sep + 1);
      const tab = openTabMap.get(tabId);
      const stillExists =
        tab !== undefined &&
        (targetKey === SCRIPT_OUTPUT_KEY
          ? isDataScriptSingleEditorTab(tab) && !reloadedScriptTabIds.has(tabId)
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
          if (
            reloadedScriptTabIds.has(tabId) &&
            SCRIPT_OUTPUT_KEY in tabOutputs
          ) {
            changed = true;
            const filtered = { ...tabOutputs };
            delete filtered[SCRIPT_OUTPUT_KEY];
            next[tabId] = filtered;
          } else {
            next[tabId] = tabOutputs;
          }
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

  // Hydrate matching cells from local output cache when a disk-backed notebook or script loads
  // (M4-07). Restored outputs are marked `fromCache: true` (Stale badge) and never overwrite live
  // or currently running outputs.
  useEffect(() => {
    const openIds = new Set(tabs.map((t) => t.id));
    for (const tabId of [...hydratedLoadKeyByTabRef.current.keys()]) {
      if (!openIds.has(tabId)) {
        hydratedLoadKeyByTabRef.current.delete(tabId);
      }
    }

    const lookupCachedOutputs = runtime.lookupCachedOutputs;
    if (typeof lookupCachedOutputs !== "function") {
      return;
    }

    for (const tab of tabs) {
      if (
        (tab.kind !== "notebook" && tab.kind !== "script") ||
        tab.path === null ||
        tab.loading ||
        tab.loadError !== null ||
        tab.largeFileGate
      ) {
        continue;
      }

      const loadSeq = tab.loadSeq ?? 0;
      const loadKey = `${tab.path}\0${loadSeq}`;
      if (hydratedLoadKeyByTabRef.current.get(tab.id) === loadKey) {
        continue;
      }
      hydratedLoadKeyByTabRef.current.set(tab.id, loadKey);

      const wireCells: Cell[] =
        tab.kind === "script"
          ? [{ kind: "datascript", text: tab.scriptText }]
          : tab.cells.map(({ kind, text }) => ({ kind, text }));
      const fingerprints = computeAllCellRunFingerprints(wireCells);
      const lookupCells: CachedOutputLookupCell[] = [];
      for (let i = 0; i < wireCells.length; i += 1) {
        if (wireCells[i]!.kind === "datascript") {
          lookupCells.push({
            cellIndex: i,
            fingerprintHash: sha256Hex(fingerprints[i]!),
          });
        }
      }
      if (lookupCells.length === 0) {
        continue;
      }

      const tabId = tab.id;
      const tabPath = tab.path;
      const tabKind = tab.kind;
      const clearGenAtStart = cacheClearGenRef.current;
      const cellClearGenAtStart = new Map<string, number>();
      if (tab.kind === "script") {
        cellClearGenAtStart.set(
          SCRIPT_OUTPUT_KEY,
          cellClearGenRef.current.get(`${tabId}\0${SCRIPT_OUTPUT_KEY}`) ?? 0,
        );
      } else {
        for (const c of tab.cells) {
          if (c.kind === "datascript") {
            cellClearGenAtStart.set(
              c.id,
              cellClearGenRef.current.get(`${tabId}\0${c.id}`) ?? 0,
            );
          }
        }
      }

      void lookupCachedOutputs
        .call(runtime, { path: tabPath, cells: lookupCells })
        .then((matches) => {
          if (
            matches.length === 0 ||
            cacheClearGenRef.current !== clearGenAtStart
          ) {
            return;
          }
          const latestTab = tabsRef.current.find((t) => t.id === tabId);
          if (
            !latestTab ||
            latestTab.kind !== tabKind ||
            latestTab.path !== tabPath ||
            (latestTab.loadSeq ?? 0) !== loadSeq ||
            latestTab.loading ||
            latestTab.loadError !== null
          ) {
            return;
          }

          const latestWireCells: Cell[] =
            latestTab.kind === "script"
              ? [{ kind: "datascript", text: latestTab.scriptText }]
              : latestTab.cells.map(({ kind, text }) => ({ kind, text }));
          const latestFingerprints =
            computeAllCellRunFingerprints(latestWireCells);

          const hydratedByTarget: Record<string, CellRunOutput> = {};
          for (const match of matches) {
            const cellIdx = match.cellIndex;
            const liveWireCell = latestWireCells[cellIdx];
            if (!liveWireCell || liveWireCell.kind !== "datascript") {
              continue;
            }
            const liveFp = latestFingerprints[cellIdx] ?? "";
            if (sha256Hex(liveFp) !== match.meta.fingerprintHash) {
              // Cell or upstream `let` changed while the lookup was in flight.
              continue;
            }

            const targetKey =
              latestTab.kind === "script"
                ? SCRIPT_OUTPUT_KEY
                : latestTab.cells[cellIdx]?.id;
            if (!targetKey) {
              continue;
            }
            const currentCellClearGen =
              cellClearGenRef.current.get(`${tabId}\0${targetKey}`) ?? 0;
            if (
              currentCellClearGen !== (cellClearGenAtStart.get(targetKey) ?? 0)
            ) {
              // Cell output was explicitly cleared while the lookup was in flight.
              continue;
            }

            cachedRunSeqRef.current += 1;
            const runId = `cached-${cachedRunSeqRef.current}`;
            const exportSnapshot: ExportSnapshot = {
              path: latestTab.path,
              cells: latestWireCells.map((c) => ({ kind: c.kind, text: c.text })),
              targetCellIndex: cellIdx,
            };
            // Leave `documentSignature` empty on hydrated outputs: persisted diagnostics carry the
            // original run's `cellIndex` spans, which may no longer match shifted/reordered cells.
            const hydrated = hydrateCachedMatchToOutput(
              match,
              runId,
              liveWireCell.text,
              liveFp,
              "",
              exportSnapshot,
            );
            if (hydrated) {
              hydratedByTarget[targetKey] = hydrated;
            }
          }

          if (Object.keys(hydratedByTarget).length === 0) {
            return;
          }

          setOutputsByTabId((prev) => {
            const existingTabOutputs = prev[tabId] ?? {};
            let added = false;
            const merged = { ...existingTabOutputs };
            for (const [targetKey, output] of Object.entries(hydratedByTarget)) {
              // Never overwrite a live or in-progress run output.
              if (merged[targetKey] === undefined) {
                merged[targetKey] = output;
                added = true;
              }
            }
            if (!added) {
              return prev;
            }
            return { ...prev, [tabId]: merged };
          });
        })
        .catch(() => {
          // Graceful fallback: cache lookup errors never interrupt opening a notebook.
        });
    }
  }, [tabs, runtime, tabsRef]);

  // Cancel all active runs on unmount.
  useEffect(() => {
    const runs = activeRunsRef.current;
    const batches = batchTokenByTabRef.current;
    return () => {
      batches.clear();
      const entries = [...runs.values()];
      runs.clear();
      for (const entry of entries) {
        if (!entry.settled) {
          entry.settled = true;
          entry.resolve(false);
        }
        entry.handle.cancel();
      }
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
      cachePath: string | null,
      activeCellIndicesForFingerprint: readonly number[],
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

      // Only whole-cell runs (`mode === "cell"`, or `mode === "bindings"` on a cell with no query
      // statements) may write or invalidate the cell's local output cache entry; single-statement
      // cursor runs must not overwrite a multi-statement cell's cached output.
      const isWholeCellRun =
        req.mode === "cell" ||
        (req.mode === "bindings" && isBindingsOnlyCell(cellTextSnapshot));
      const canPersistCache =
        isWholeCellRun &&
        cachePath !== null &&
        typeof runtime.putCachedOutput === "function";

      const priorOutput = outputsByTabIdRef.current[tabId]?.[targetKey];
      const inheritedCachedCellIndex =
        priorOutput?.runFingerprint === runFingerprint
          ? priorOutput.cachedCellIndex
          : undefined;

      return new Promise<boolean>((resolve) => {
        let activeRunId = "";
        let entryRef: ActiveRunEntry | null = null;
        let initialized = false;
        let currentOutput: CellRunOutput | null = null;
        const earlyEvents: RunEvent[] = [];
        // Transient Arrow IPC chunk buffer retained only while streaming; freed on done/cancel/overflow.
        const rawBatchesByStmt = new Map<number, Uint8Array[]>();
        let accumulatedBatchBytes = 0;
        let tooLargeToCache = false;

        const deleteStaleCachedEntry = () => {
          if (
            !isWholeCellRun ||
            cachePath === null ||
            typeof runtime.clearCachedOutputs !== "function"
          ) {
            return;
          }
          if (!entryRef || activeRunsRef.current.get(compoundKey) !== entryRef) {
            return;
          }
          const knownCachedIndex =
            currentOutput?.cachedCellIndex ??
            (activeCellIndicesForFingerprint.length > 1
              ? req.targetCellIndex
              : undefined);
          void runtime
            .clearCachedOutputs({
              path: cachePath,
              fingerprintHash: sha256Hex(runFingerprint),
              ...(knownCachedIndex !== undefined
                ? { cellIndex: knownCachedIndex }
                : {}),
            })
            .catch(() => {});
        };

        const finish = (ok: boolean) => {
          rawBatchesByStmt.clear();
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

          if (canPersistCache && !tooLargeToCache) {
            if (ev.type === "resultStarted") {
              rawBatchesByStmt.set(ev.statementIndex, []);
            } else if (ev.type === "batch") {
              if (
                accumulatedBatchBytes + ev.payload.byteLength >
                MAX_CACHE_ENTRY_BYTES
              ) {
                tooLargeToCache = true;
                rawBatchesByStmt.clear();
              } else {
                accumulatedBatchBytes += ev.payload.byteLength;
                const copy =
                  ev.payload.byteOffset === 0 &&
                  ev.payload.byteLength === ev.payload.buffer.byteLength
                    ? ev.payload
                    : ev.payload.slice();
                let list = rawBatchesByStmt.get(ev.statementIndex);
                if (!list) {
                  list = [];
                  rawBatchesByStmt.set(ev.statementIndex, list);
                }
                list.push(copy);
              }
            }
          }

          currentOutput = applyRunEvent(currentOutput, ev);
          const shouldPersistCache =
            ev.type === "done" &&
            canPersistCache &&
            !tooLargeToCache &&
            currentOutput.ok &&
            (currentOutput.results.length > 0 || currentOutput.bindingsCount > 0);
          if (shouldPersistCache) {
            currentOutput = {
              ...currentOutput,
              cachedCellIndex: req.targetCellIndex,
            };
          }
          const snapshot = currentOutput;
          setCellOutput(tabId, targetKey, (prev) => {
            if (!prev || prev.runId !== activeRunId) {
              return prev;
            }
            return snapshot;
          });

          if (ev.type === "done") {
            if (shouldPersistCache) {
              const putReq: CachedOutputPutRequest = {
                path: cachePath!,
                fingerprintHash: sha256Hex(runFingerprint),
                cellIndex: req.targetCellIndex,
                ...(activeCellIndicesForFingerprint.length > 0
                  ? { activeCellIndices: activeCellIndicesForFingerprint }
                  : {}),
                cachedAtMs: Date.now(),
                mode: snapshot.mode,
                ...(snapshot.statementIndex !== undefined
                  ? { statementIndex: snapshot.statementIndex }
                  : {}),
                nowMicros: snapshot.nowMicros,
                rowLimit: snapshot.rowLimit,
                durationMs: snapshot.durationMs,
                bindingsCount: snapshot.bindingsCount,
                diagnostics: snapshot.diagnostics,
                results: snapshot.results.map((r) => ({
                  statementIndex: r.statementIndex,
                  sourceCount: r.sourceCount,
                  columns: r.store.columns,
                  ...(r.render !== undefined ? { render: r.render } : {}),
                  rows: r.rows,
                  truncated: r.truncated,
                  durationMs: r.durationMs,
                  diagnostics: r.diagnostics,
                  batches: rawBatchesByStmt.get(r.statementIndex) ?? [],
                })),
              };
              void runtime.putCachedOutput!(putReq).catch(() => {
                // Graceful fallback: cache persistence errors never disturb live execution.
              });
            } else {
              deleteStaleCachedEntry();
            }
            finish(snapshot.ok);
          } else if (ev.type === "cancelled" || ev.type === "error") {
            deleteStaleCachedEntry();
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
          ...(inheritedCachedCellIndex !== undefined
            ? { cachedCellIndex: inheritedCachedCellIndex }
            : {}),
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
        tab.loadError ||
        tab.largeFileGate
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
      const allFingerprints = computeAllCellRunFingerprints(wireCells);
      const fingerprint = allFingerprints[targetCellIndex] ?? computeCellRunFingerprint(wireCells, targetCellIndex);
      const activeCellIndicesForFingerprint: number[] = [];
      for (let i = 0; i < wireCells.length; i += 1) {
        if (wireCells[i]!.kind === "datascript" && allFingerprints[i] === fingerprint) {
          activeCellIndicesForFingerprint.push(i);
        }
      }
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
        tab.kind === "notebook" ? tab.path : null,
        activeCellIndicesForFingerprint,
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
        tab.loadError ||
        tab.largeFileGate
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
        tab.kind === "script" ? tab.path : null,
        [0],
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
        tab.loadError ||
        tab.largeFileGate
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
        tab.loadError ||
        tab.largeFileGate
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
        tab.loadError ||
        tab.largeFileGate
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
      cellClearGenRef.current.set(
        compoundKey,
        (cellClearGenRef.current.get(compoundKey) ?? 0) + 1,
      );
      const entry = activeRunsRef.current.get(compoundKey);
      if (entry) {
        activeRunsRef.current.delete(compoundKey);
        entry.handle.cancel();
      }
      const existingOutput = outputsByTabIdRef.current[tabId]?.[cellId];
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (
        tab &&
        tab.path !== null &&
        (tab.kind === "notebook" || tab.kind === "script") &&
        typeof runtime.clearCachedOutputs === "function"
      ) {
        const cellIndex =
          cellId === SCRIPT_OUTPUT_KEY
            ? 0
            : tab.cells.findIndex((c) => c.id === cellId);
        if (cellIndex >= 0) {
          const wireCells: Cell[] =
            tab.kind === "script"
              ? [{ kind: "datascript", text: tab.scriptText }]
              : tab.cells.map(({ kind, text }) => ({ kind, text }));
          const allFingerprints = computeAllCellRunFingerprints(wireCells);
          const fingerprint =
            existingOutput?.runFingerprint ??
            allFingerprints[cellIndex] ??
            computeCellRunFingerprint(wireCells, cellIndex);
          const duplicateCount =
            tab.kind === "script"
              ? 1
              : wireCells.reduce(
                  (acc, c, i) =>
                    c.kind === "datascript" && allFingerprints[i] === fingerprint
                      ? acc + 1
                      : acc,
                  0,
                );
          // Use the known cached index when available. Otherwise, omit `cellIndex` whenever no
          // duplicate cell shares this fingerprint so clearing a moved cell still removes its
          // shifted cache entry; keep `cellIndex` when duplicate cells exist to avoid clearing a
          // sibling duplicate's output.
          const targetCellIndex =
            existingOutput?.cachedCellIndex !== undefined
              ? existingOutput.cachedCellIndex
              : duplicateCount > 1
                ? cellIndex
                : undefined;
          void runtime
            .clearCachedOutputs({
              path: tab.path,
              fingerprintHash: sha256Hex(fingerprint),
              ...(targetCellIndex !== undefined
                ? { cellIndex: targetCellIndex }
                : {}),
            })
            .catch(() => {});
        }
      }
      setCellOutput(tabId, cellId, () => undefined);
    },
    [runtime, tabsRef, setCellOutput],
  );

  const clearCachedOutputsInMemory = useCallback(() => {
    cacheClearGenRef.current += 1;
    setOutputsByTabId((prev) => {
      let changed = false;
      const next: Record<string, Record<string, CellRunOutput>> = {};
      for (const [tabId, tabOutputs] of Object.entries(prev)) {
        let tabChanged = false;
        const filtered: Record<string, CellRunOutput> = {};
        for (const [key, output] of Object.entries(tabOutputs)) {
          if (output.fromCache) {
            tabChanged = true;
          } else {
            filtered[key] = output;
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
  }, []);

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
    clearCachedOutputsInMemory,
  };
}
