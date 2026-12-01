import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FocusedProfilerColumn } from "../components/inspector/index.ts";
import {
  rewriteQueryWithRender,
  rewriteQueryWithSort,
  type SortDirection,
} from "../components/results/index.ts";
import {
  Banner,
  Button,
  Icon,
  Splitter,
  Toast,
  type ToastVariant,
} from "../components/ui/index.ts";
import {
  isRuntimeError,
  type CellSuggestion,
  type CellUtf16Span,
  type RenderKind,
  type RunMode,
  type Runtime,
  type WorkspaceInfo,
} from "../runtime/index.ts";
import { useTheme } from "../theme/index.ts";
import {
  applyTextRangeEdits,
  planMultiCellSuggestionEdits,
} from "./diagnosticMapping.ts";
import {
  ConfirmDiscardTabDialog,
  NewNotebookDialog,
  SaveScratchpadDialog,
} from "./Dialogs.tsx";
import { FileTreePane } from "./FileTreePane.tsx";
import {
  InspectorPane,
  type ActiveProfileContext,
  type InspectorMode,
  type ProfileEmptyReason,
} from "./InspectorPane.tsx";
import { NotebookCanvas } from "./NotebookCanvas.tsx";
import { TabBar } from "./TabBar.tsx";
import type { SelectedSource } from "./types.ts";
import {
  SCRIPT_OUTPUT_KEY,
  useCellExecution,
} from "./useCellExecution.ts";
import { useConflictResolution } from "./useConflictResolution.ts";
import { useFileCreation } from "./useFileCreation.ts";
import { useGlobalShortcuts } from "./useGlobalShortcuts.ts";
import {
  EMPTY_TAB_CHECK_STATE,
  canApplySuggestionForTab,
  computeCheckSignature,
  useLiveCheck,
} from "./useLiveCheck.ts";
import { useOpenTabs } from "./useOpenTabs.ts";
import { useSnippetInsertion } from "./useSnippetInsertion.ts";
import { useWorkspaceSync } from "./useWorkspaceSync.ts";
import { useWorkspaceTree } from "./useWorkspaceTree.ts";

const DEFAULT_LEFT_WIDTH = 256;
const MIN_LEFT_WIDTH = 180;
const MAX_LEFT_WIDTH = 480;

const DEFAULT_RIGHT_WIDTH = 320;
const MIN_RIGHT_WIDTH = 240;
const MAX_RIGHT_WIDTH = 520;

interface ToastMessage {
  readonly id: number;
  readonly variant: ToastVariant;
  readonly text: string;
}

type ConnectionState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly info: WorkspaceInfo }
  | { readonly status: "error"; readonly message: string; readonly kind: string };

export interface WorkspaceShellProps {
  runtime: Runtime;
}

/**
 * M4 v1 three-pane workspace shell:
 * - Left pane: working-directory tree, live filter, hidden toggle, New Notebook, Attached Tables
 * - Center pane: multi-file tab bar (D-069), cell list / script editor, Scratchpad quick-preview,
 *   debounced auto-save via `FileSaveQueue`, and 409 conflict banner
 * - Right pane: collapsible Contextual Inspector (Result Profiler & Source Schema, starts collapsed)
 */
export function WorkspaceShell({ runtime }: WorkspaceShellProps) {
  const { resolved: resolvedTheme, setTheme } = useTheme();

  // Connection & workspace metadata
  const [connection, setConnection] = useState<ConnectionState>({
    status: "loading",
  });
  const [connectAttempt, setConnectAttempt] = useState(0);

  // Pane layout state (right pane starts collapsed per WEB_UI.md §4)
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(false);
  const [leftWidth, setLeftWidth] = useState(DEFAULT_LEFT_WIDTH);
  const [rightWidth, setRightWidth] = useState(DEFAULT_RIGHT_WIDTH);
  const [selectedSource, setSelectedSource] = useState<SelectedSource | null>(
    null,
  );
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>("profile");
  const [focusedProfileColumn, setFocusedProfileColumn] =
    useState<FocusedProfilerColumn | null>(null);
  const [activeSubTabByOutputKey, setActiveSubTabByOutputKey] = useState<
    Record<string, number>
  >({});
  const [schemaRefreshNonce, setSchemaRefreshNonce] = useState(0);
  const selectedSourceRef = useRef<SelectedSource | null>(null);
  selectedSourceRef.current = selectedSource;
  const suppressInspectorFocusSwitchRef = useRef(false);

  // Dialogs & toast feedback
  const [newNotebookOpen, setNewNotebookOpen] = useState(false);
  const [saveScratchpadOpen, setSaveScratchpadOpen] = useState(false);
  const [gridFullscreenOpen, setGridFullscreenOpen] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== undefined) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const showToast = useCallback(
    (text: string, variant: ToastVariant = "success") => {
      if (toastTimerRef.current !== undefined) {
        clearTimeout(toastTimerRef.current);
      }
      const id = Date.now();
      setToast({ id, variant, text });
      toastTimerRef.current = setTimeout(() => {
        setToast((cur) => (cur?.id === id ? null : cur));
      }, 4_000);
    },
    [],
  );

  // Domain hooks: workspace tree, open tabs & save queues, snippet insertion,
  // file creation, and 409 conflict resolution
  const tree = useWorkspaceTree({ runtime, showToast });

  const tabsState = useOpenTabs({
    runtime,
    showToast,
  });

  const defaultRowLimit =
    connection.status === "ready" ? connection.info.prefs.rowLimit : 10_000;

  const execution = useCellExecution({
    runtime,
    tabs: tabsState.tabs,
    tabsRef: tabsState.tabsRef,
    editorHandlesRef: tabsState.editorHandlesRef,
    defaultRowLimit,
  });

  const snippets = useSnippetInsertion({
    tabsRef: tabsState.tabsRef,
    activeTabIdRef: tabsState.activeTabIdRef,
    editorHandlesRef: tabsState.editorHandlesRef,
    updateTabs: tabsState.updateTabs,
    saveQueues: tabsState.saveQueues,
    requestEditorFocus: tabsState.requestEditorFocus,
    handleCellChange: tabsState.handleCellChange,
    handleScriptChange: tabsState.handleScriptChange,
    onRunCellAfterPreview: (tabId, cellId, cellsOverride) => {
      setFocusedProfileColumn(null);
      setInspectorMode("profile");
      void execution.runCell(tabId, cellId, { mode: "cell", cellsOverride });
    },
    onRunScriptAfterSnippet: (tabId, scriptTextOverride, mode, statementIndex) => {
      setFocusedProfileColumn(null);
      setInspectorMode("profile");
      void execution.runScript(tabId, {
        mode,
        statementIndex,
        scriptTextOverride,
      });
    },
  });

  const fileCreation = useFileCreation({
    runtime,
    tabsRef: tabsState.tabsRef,
    activeTabIdRef: tabsState.activeTabIdRef,
    updateTabs: tabsState.updateTabs,
    activateTab: tabsState.activateTab,
    disposeTabResources: tabsState.disposeTabResources,
    expandAndRefreshParentChain: tree.expandAndRefreshParentChain,
    saveQueues: tabsState.saveQueues,
    fetchIntoTab: tabsState.fetchIntoTab,
    requestEditorFocus: tabsState.requestEditorFocus,
    showToast,
  });

  const conflict = useConflictResolution({
    runtime,
    tabsRef: tabsState.tabsRef,
    updateTabs: tabsState.updateTabs,
    saveQueues: tabsState.saveQueues,
    editorStateCacheRef: tabsState.editorStateCacheRef,
    editorDiagnosticsCacheRef: tabsState.editorDiagnosticsCacheRef,
    showToast,
  });

  const liveCheck = useLiveCheck({
    runtime,
    tabs: tabsState.tabs,
    activeTabId: tabsState.activeTabId,
  });

  // Live workspace sync over WS /api/ws (M4-09)
  useWorkspaceSync({
    runtime,
    enabled:
      connection.status === "ready" &&
      connection.info.capabilities.workspaceFiles,
    tabsRef: tabsState.tabsRef,
    activeTabIdRef: tabsState.activeTabIdRef,
    saveQueues: tabsState.saveQueues,
    scanWorkspaceTree: tree.scanWorkspaceTree,
    refreshDirsForChanges: tree.refreshDirsForChanges,
    triggerImmediateCheck: liveCheck.triggerImmediateCheck,
    onWorkspaceChanged: (ev) => {
      const cur = selectedSourceRef.current;
      if (!cur || cur.kind !== "file") {
        return;
      }
      if (
        ev.rescan ||
        ev.changes.some((c) => c.path === cur.entry.path)
      ) {
        setSchemaRefreshNonce((n) => n + 1);
      }
    },
  });

  const {
    tabsRef,
    editorHandlesRef,
    editorStateCacheRef,
    editorDiagnosticsCacheRef,
    handleScriptChange,
    handleFocusCell,
    handleCellChange,
    handleSetCellEditing,
  } = tabsState;
  const checkByTabIdRef = useRef(liveCheck.checkByTabId);
  checkByTabIdRef.current = liveCheck.checkByTabId;

  // One-click Apply fix from diagnostic cards or inline squiggle hover tooltips.
  // Rejects stale suggestions whose diagnostics predate the current document signature, and
  // keeps focus on the originating cell when a suggestion edits multiple cells (M4-32 carry-over).
  const handleApplyFix = useCallback(
    (tabId: string, suggestion: CellSuggestion, originCellIndex?: number) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || suggestion.edits.length === 0) {
        return;
      }
      const tabCheck = checkByTabIdRef.current[tabId];
      if (!canApplySuggestionForTab(tab, tabCheck)) {
        return;
      }

      if (tab.kind === "script") {
        const edits = suggestion.edits.map((e) => ({
          from: e.span.start,
          to: e.span.end,
          insert: e.replacement,
        }));
        const handle = editorHandlesRef.current.get(tab.scriptEditorId);
        if (handle) {
          handle.applyEdits(edits);
        } else {
          editorStateCacheRef.current.delete(tab.scriptEditorId);
          editorDiagnosticsCacheRef.current.delete(tab.scriptEditorId);
          handleScriptChange(tabId, applyTextRangeEdits(tab.scriptText, edits));
        }
        return;
      }

      const plan = planMultiCellSuggestionEdits(suggestion, originCellIndex);
      for (const item of plan) {
        const cell = tab.cells[item.cellIndex];
        if (!cell || cell.kind !== "datascript") {
          continue;
        }
        if (item.focus) {
          handleFocusCell(tabId, cell.id);
        }
        const handle = editorHandlesRef.current.get(cell.id);
        if (handle) {
          handle.applyEdits(item.edits, { focus: item.focus });
        } else {
          editorStateCacheRef.current.delete(cell.id);
          editorDiagnosticsCacheRef.current.delete(cell.id);
          handleCellChange(
            tabId,
            cell.id,
            applyTextRangeEdits(cell.text, item.edits),
          );
        }
      }
    },
    [
      tabsRef,
      editorHandlesRef,
      editorStateCacheRef,
      editorDiagnosticsCacheRef,
      handleScriptChange,
      handleFocusCell,
      handleCellChange,
    ],
  );

  // Shared span-jump helper used by both live-check diagnostics and run diagnostics (DS1085).
  const jumpToSpanUnchecked = useCallback(
    (tabId: string, span: CellUtf16Span) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }

      if (tab.kind === "script") {
        editorHandlesRef.current
          .get(tab.scriptEditorId)
          ?.selectRange(span.start, span.end);
        return;
      }

      const targetCell = tab.cells[span.cellIndex];
      if (!targetCell) {
        return;
      }
      handleFocusCell(tabId, targetCell.id);
      if (targetCell.kind === "markdown" && !targetCell.editing) {
        handleSetCellEditing(tabId, targetCell.id, true);
      }

      const selectTarget = () => {
        const handle = editorHandlesRef.current.get(targetCell.id);
        if (handle) {
          handle.selectRange(span.start, span.end);
        }
      };
      if (editorHandlesRef.current.has(targetCell.id)) {
        selectTarget();
      } else {
        requestAnimationFrame(selectTarget);
      }
    },
    [tabsRef, editorHandlesRef, handleFocusCell, handleSetCellEditing],
  );

  // Defense-in-depth staleness check for run-diagnostic jump links (e.g. DS1085): even though
  // DiagnosticCard disables stale buttons, also verify the tab's current document signature here.
  const handleJumpToSpanFromRun = useCallback(
    (tabId: string, span: CellUtf16Span, runDocumentSignature?: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      if (
        runDocumentSignature !== undefined &&
        computeCheckSignature(tab) !== runDocumentSignature
      ) {
        return;
      }
      jumpToSpanUnchecked(tabId, span);
    },
    [tabsRef, jumpToSpanUnchecked],
  );

  // Cross-cell / intra-cell jump link from live-check secondary diagnostic labels (e.g. DS1003).
  // Rejects stale jumps whose cell indices predate a reorder or edit.
  const handleJumpToSpan = useCallback(
    (tabId: string, span: CellUtf16Span) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      if (!canApplySuggestionForTab(tab, checkByTabIdRef.current[tabId])) {
        return;
      }
      jumpToSpanUnchecked(tabId, span);
    },
    [tabsRef, jumpToSpanUnchecked],
  );

  // Sort in query (D-066): rewrites `| sort by <col> asc|desc` before any trailing `| render`
  // or updates an existing `sort` in place, then re-runs over all rows (preserving `mode: "statement"`
  // when the result came from Run statement at cursor).
  // Rejects stale results whose source text changed since the run (`expectedCellText`).
  const handleSortInQuery = useCallback(
    (
      tabId: string,
      target: string | "script",
      statementIndex: number,
      columnName: string,
      direction: SortDirection,
      expectedCellText?: string,
      runMode: RunMode = "cell",
      runStatementIndex?: number,
    ) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }

      const rerunMode: RunMode =
        runMode === "statement" ? "statement" : "cell";
      const rerunStatementIndex =
        rerunMode === "statement"
          ? (runStatementIndex ?? statementIndex)
          : undefined;

      if (target === "script" || tab.kind === "script") {
        if (
          expectedCellText !== undefined &&
          tab.scriptText !== expectedCellText
        ) {
          return;
        }
        const rewritten = rewriteQueryWithSort(
          tab.scriptText,
          columnName,
          direction,
          statementIndex,
        );
        if (!rewritten.changed) {
          return;
        }
        const handle = editorHandlesRef.current.get(tab.scriptEditorId);
        if (handle) {
          handle.replaceDoc(rewritten.nextText);
        } else {
          editorStateCacheRef.current.delete(tab.scriptEditorId);
          editorDiagnosticsCacheRef.current.delete(tab.scriptEditorId);
          handleScriptChange(tabId, rewritten.nextText);
        }
        void execution.runScript(tabId, {
          mode: rerunMode,
          statementIndex: rerunStatementIndex,
          scriptTextOverride: rewritten.nextText,
        });
        return;
      }

      const cell = tab.cells.find((c) => c.id === target);
      if (!cell || cell.kind !== "datascript") {
        return;
      }
      if (expectedCellText !== undefined && cell.text !== expectedCellText) {
        return;
      }
      const rewritten = rewriteQueryWithSort(
        cell.text,
        columnName,
        direction,
        statementIndex,
      );
      if (!rewritten.changed) {
        return;
      }
      const nextCells = tab.cells.map((c) =>
        c.id === cell.id ? { ...c, text: rewritten.nextText } : c,
      );
      const handle = editorHandlesRef.current.get(cell.id);
      if (handle) {
        handle.replaceDoc(rewritten.nextText);
      } else {
        editorStateCacheRef.current.delete(cell.id);
        editorDiagnosticsCacheRef.current.delete(cell.id);
        handleCellChange(tabId, cell.id, rewritten.nextText);
      }
      void execution.runCell(tabId, cell.id, {
        mode: rerunMode,
        statementIndex: rerunStatementIndex,
        cellsOverride: nextCells,
      });
    },
    [
      tabsRef,
      editorHandlesRef,
      editorStateCacheRef,
      editorDiagnosticsCacheRef,
      handleScriptChange,
      handleCellChange,
      execution,
    ],
  );

  // Visualize helper (D-064, M4-03): appends `| render <kind>` (or replaces trailing `| render`)
  // on a plain table query and re-runs immediately so code remains the single source of truth.
  const handleVisualizeQuery = useCallback(
    (
      tabId: string,
      target: string | "script",
      statementIndex: number,
      kind: Exclude<RenderKind, "table">,
      expectedCellText?: string,
      runMode: RunMode = "cell",
      runStatementIndex?: number,
    ) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }

      const rerunMode: RunMode =
        runMode === "statement" ? "statement" : "cell";
      const rerunStatementIndex =
        rerunMode === "statement"
          ? (runStatementIndex ?? statementIndex)
          : undefined;

      if (target === "script" || tab.kind === "script") {
        if (
          expectedCellText !== undefined &&
          tab.scriptText !== expectedCellText
        ) {
          return;
        }
        const rewritten = rewriteQueryWithRender(
          tab.scriptText,
          kind,
          statementIndex,
        );
        if (!rewritten.changed) {
          return;
        }
        const handle = editorHandlesRef.current.get(tab.scriptEditorId);
        if (handle) {
          handle.replaceDoc(rewritten.nextText);
        } else {
          editorStateCacheRef.current.delete(tab.scriptEditorId);
          editorDiagnosticsCacheRef.current.delete(tab.scriptEditorId);
          handleScriptChange(tabId, rewritten.nextText);
        }
        void execution.runScript(tabId, {
          mode: rerunMode,
          statementIndex: rerunStatementIndex,
          scriptTextOverride: rewritten.nextText,
        });
        return;
      }

      const cell = tab.cells.find((c) => c.id === target);
      if (!cell || cell.kind !== "datascript") {
        return;
      }
      if (expectedCellText !== undefined && cell.text !== expectedCellText) {
        return;
      }
      const rewritten = rewriteQueryWithRender(
        cell.text,
        kind,
        statementIndex,
      );
      if (!rewritten.changed) {
        return;
      }
      const nextCells = tab.cells.map((c) =>
        c.id === cell.id ? { ...c, text: rewritten.nextText } : c,
      );
      const handle = editorHandlesRef.current.get(cell.id);
      if (handle) {
        handle.replaceDoc(rewritten.nextText);
      } else {
        editorStateCacheRef.current.delete(cell.id);
        editorDiagnosticsCacheRef.current.delete(cell.id);
        handleCellChange(tabId, cell.id, rewritten.nextText);
      }
      void execution.runCell(tabId, cell.id, {
        mode: rerunMode,
        statementIndex: rerunStatementIndex,
        cellsOverride: nextCells,
      });
    },
    [
      tabsRef,
      editorHandlesRef,
      editorStateCacheRef,
      editorDiagnosticsCacheRef,
      handleScriptChange,
      handleCellChange,
      execution,
    ],
  );

  // Workspace row_limit preference change (carried over from M4-02, WEB_UI.md §3)
  const handleChangeRowLimit = useCallback(
    (nextLimit: number) => {
      void runtime
        .updatePrefs({ rowLimit: nextLimit })
        .then((updatedPrefs) => {
          setConnection((prev) =>
            prev.status === "ready"
              ? {
                  ...prev,
                  info: { ...prev.info, prefs: updatedPrefs },
                }
              : prev,
          );
          showToast(
            `Row limit updated to ${updatedPrefs.rowLimit.toLocaleString("en-US")} rows. Re-run to apply.`,
          );
        })
        .catch((err: unknown) => {
          showToast(
            `Could not update row limit: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        });
    },
    [runtime, showToast],
  );

  const outputsByTabIdRef = useRef(execution.outputsByTabId);
  outputsByTabIdRef.current = execution.outputsByTabId;

  // Prune persisted multi-statement sub-tab selections when tabs close or cells are deleted.
  useEffect(() => {
    const validTabMap = new Map(tabsState.tabs.map((t) => [t.id, t]));
    setActiveSubTabByOutputKey((prev) => {
      let changed = false;
      const next: Record<string, number> = {};
      for (const [compoundKey, idx] of Object.entries(prev)) {
        const sep = compoundKey.indexOf("\0");
        const tabId = compoundKey.slice(0, sep);
        const targetKey = compoundKey.slice(sep + 1);
        const tab = validTabMap.get(tabId);
        const stillExists =
          tab !== undefined &&
          (targetKey === SCRIPT_OUTPUT_KEY
            ? tab.kind === "script"
            : tab.cells.some((c) => c.id === targetKey));
        if (stillExists) {
          next[compoundKey] = idx;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [tabsState.tabs]);

  const handleToggleRightPane = useCallback(() => {
    setRightOpen((prev) => {
      if (prev) {
        setFocusedProfileColumn(null);
      }
      return !prev;
    });
  }, []);

  const handleCloseRightPane = useCallback(() => {
    setFocusedProfileColumn(null);
    setRightOpen(false);
  }, []);

  const handleSelectSource = useCallback((source: SelectedSource) => {
    setFocusedProfileColumn(null);
    setSelectedSource(source);
    setInspectorMode("source");
    setRightOpen(true);
  }, []);

  const runKeepingInspectorMode = useCallback((fn: () => void) => {
    suppressInspectorFocusSwitchRef.current = true;
    try {
      fn();
    } finally {
      suppressInspectorFocusSwitchRef.current = false;
    }
  }, []);

  const handleInsertSelectedSourceKeepingMode = useCallback(
    (source: SelectedSource) => {
      runKeepingInspectorMode(() => snippets.handleInsertSelectedSource(source));
    },
    [runKeepingInspectorMode, snippets],
  );

  const handleInsertDataFileKeepingMode = useCallback(
    (entry: Parameters<typeof snippets.handleInsertDataFile>[0]) => {
      runKeepingInspectorMode(() => snippets.handleInsertDataFile(entry));
    },
    [runKeepingInspectorMode, snippets],
  );

  const handleInsertHostTableKeepingMode = useCallback(
    (tableName: string) => {
      runKeepingInspectorMode(() => snippets.handleInsertHostTable(tableName));
    },
    [runKeepingInspectorMode, snippets],
  );

  const handleClearCellOutput = useCallback(
    (tabId: string, cellId: string) => {
      execution.clearCellOutput(tabId, cellId);
      const key = `${tabId}\0${cellId}`;
      setActiveSubTabByOutputKey((prev) => {
        if (!(key in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[key];
        return next;
      });
    },
    [execution],
  );

  const handleInspectColumn = useCallback(
    (
      tabId: string,
      target: string | "script",
      statementIndex: number,
      columnName: string,
      colIndex: number,
    ) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (tab && tab.kind !== "script" && target !== "script") {
        handleFocusCell(tabId, target);
      }
      const targetKey = target === "script" ? SCRIPT_OUTPUT_KEY : target;
      const output = outputsByTabIdRef.current[tabId]?.[targetKey];
      if (output) {
        const subTabIdx = output.results.findIndex(
          (r) => r.statementIndex === statementIndex,
        );
        if (subTabIdx >= 0) {
          setActiveSubTabByOutputKey((prev) => ({
            ...prev,
            [`${tabId}\0${targetKey}`]: subTabIdx,
          }));
        }
      }
      setFocusedProfileColumn((prev) => ({
        name: columnName,
        colIndex,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
      setInspectorMode("profile");
      setRightOpen(true);
    },
    [tabsRef, handleFocusCell],
  );

  const handleActiveSubTabChange = useCallback(
    (tabId: string, target: string | "script", subTabIndex: number) => {
      const targetKey = target === "script" ? SCRIPT_OUTPUT_KEY : target;
      const key = `${tabId}\0${targetKey}`;
      setActiveSubTabByOutputKey((prev) =>
        prev[key] === subTabIndex ? prev : { ...prev, [key]: subTabIndex },
      );
    },
    [],
  );

  // Focusing a different cell switches the Contextual Inspector to Result Profile when that cell
  // has results (without auto-opening the right pane if collapsed; WEB_UI.md §4.3).
  const handleFocusCellWithInspector = useCallback(
    (tabId: string, cellId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const changed = tab?.activeCellId !== cellId;
      handleFocusCell(tabId, cellId);
      if (changed && !suppressInspectorFocusSwitchRef.current) {
        setFocusedProfileColumn(null);
        const cellOutput = outputsByTabIdRef.current[tabId]?.[cellId];
        if (cellOutput && cellOutput.results.length > 0) {
          setInspectorMode("profile");
        }
      }
    },
    [tabsRef, handleFocusCell],
  );

  const handleRunAllWithInspector = useCallback(
    (tabId: string) => {
      setFocusedProfileColumn(null);
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (tab) {
        const activeCell =
          tab.kind === "script"
            ? null
            : tab.cells.find((c) => c.id === tab.activeCellId) ?? tab.cells[0];
        if (tab.kind === "script" || activeCell?.kind === "datascript") {
          setInspectorMode("profile");
        }
      }
      void execution.runAll(tabId);
    },
    [tabsRef, execution],
  );

  const handleRunCellWithInspector = useCallback(
    (tabId: string, cellId: string) => {
      setFocusedProfileColumn(null);
      setInspectorMode("profile");
      void execution.runCell(tabId, cellId);
    },
    [execution],
  );

  const handleRunStatementAtCursorWithInspector = useCallback(
    (tabId: string, target: string | "script") => {
      setFocusedProfileColumn(null);
      setInspectorMode("profile");
      void execution.runStatementAtCursor(tabId, target);
    },
    [execution],
  );

  const handleRunCellAndBelowWithInspector = useCallback(
    (tabId: string, cellId: string) => {
      setFocusedProfileColumn(null);
      setInspectorMode("profile");
      void execution.runCellAndBelow(tabId, cellId);
    },
    [execution],
  );

  const handleRunScriptWithInspector = useCallback(
    (tabId: string) => {
      setFocusedProfileColumn(null);
      setInspectorMode("profile");
      void execution.runScript(tabId);
    },
    [execution],
  );

  // Compute the contextual Result Profile payload for the currently focused cell or `.ds` script.
  const activeTabForProfile = tabsState.activeTab;
  const activeTabOutputs = execution.outputsByTabId[activeTabForProfile.id];
  const activeProfileContext = useMemo<ActiveProfileContext | null>(() => {
    const tab = activeTabForProfile;
    if (tab.kind === "script") {
      const out = activeTabOutputs?.[SCRIPT_OUTPUT_KEY] ?? null;
      const subTabKey = `${tab.id}\0${SCRIPT_OUTPUT_KEY}`;
      if (!out) {
        return {
          label: "script",
          resultKey: "script:none",
          result: null,
          rowLimit: defaultRowLimit,
          streaming: false,
          emptyReason: "no_results",
        };
      }
      if (out.results.length > 0) {
        const rawIdx = activeSubTabByOutputKey[subTabKey] ?? 0;
        const idx = Math.min(rawIdx, out.results.length - 1);
        const res = out.results[idx]!;
        const subTitle =
          out.results.length > 1
            ? (res.render?.title?.trim() || `Result ${idx + 1}`)
            : null;
        return {
          label: subTitle ? `script · ${subTitle}` : "script",
          resultKey: `${out.runId}:${res.statementIndex}`,
          result: res,
          rowLimit: out.rowLimit,
          streaming: !res.done && out.status === "running",
          emptyReason: "no_results",
        };
      }
      const emptyReason: ProfileEmptyReason =
        out.status === "running"
          ? "running"
          : out.status === "error"
            ? "error"
            : out.status === "cancelled"
              ? "cancelled"
              : out.ok && out.bindingsCount > 0
                ? "let_only"
                : "no_results";
      return {
        label: "script",
        resultKey: `${out.runId}:empty`,
        result: null,
        rowLimit: out.rowLimit,
        streaming: out.status === "running",
        emptyReason,
      };
    }

    const activeCellIndex = tab.activeCellId
      ? tab.cells.findIndex((c) => c.id === tab.activeCellId)
      : tab.cells.length > 0
        ? 0
        : -1;
    if (activeCellIndex < 0) {
      return {
        label: "notebook",
        resultKey: "notebook:none",
        result: null,
        rowLimit: defaultRowLimit,
        streaming: false,
        emptyReason: "no_cell",
      };
    }

    const cell = tab.cells[activeCellIndex]!;
    const cellLabel = `cell ${activeCellIndex + 1}`;
    if (cell.kind === "markdown") {
      return {
        label: cellLabel,
        resultKey: `${cell.id}:markdown`,
        result: null,
        rowLimit: defaultRowLimit,
        streaming: false,
        emptyReason: "markdown",
      };
    }

    const out = activeTabOutputs?.[cell.id] ?? null;
    if (!out) {
      return {
        label: cellLabel,
        resultKey: `${cell.id}:none`,
        result: null,
        rowLimit: defaultRowLimit,
        streaming: false,
        emptyReason: "no_results",
      };
    }

    if (out.results.length > 0) {
      const subTabKey = `${tab.id}\0${cell.id}`;
      const rawIdx = activeSubTabByOutputKey[subTabKey] ?? 0;
      const idx = Math.min(rawIdx, out.results.length - 1);
      const res = out.results[idx]!;
      const subTitle =
        out.results.length > 1
          ? (res.render?.title?.trim() || `Result ${idx + 1}`)
          : null;
      return {
        label: subTitle ? `${cellLabel} · ${subTitle}` : cellLabel,
        resultKey: `${out.runId}:${res.statementIndex}`,
        result: res,
        rowLimit: out.rowLimit,
        streaming: !res.done && out.status === "running",
        emptyReason: "no_results",
      };
    }

    const emptyReason: ProfileEmptyReason =
      out.status === "running"
        ? "running"
        : out.status === "error"
          ? "error"
          : out.status === "cancelled"
            ? "cancelled"
            : out.ok && out.bindingsCount > 0
              ? "let_only"
              : "no_results";
    return {
      label: cellLabel,
      resultKey: `${out.runId}:empty`,
      result: null,
      rowLimit: out.rowLimit,
      streaming: out.status === "running",
      emptyReason,
    };
  }, [activeTabForProfile, activeTabOutputs, activeSubTabByOutputKey, defaultRowLimit]);

  const activeTabSubTabs = useMemo<Record<string, number>>(() => {
    const prefix = `${activeTabForProfile.id}\0`;
    const map: Record<string, number> = {};
    for (const [compoundKey, idx] of Object.entries(activeSubTabByOutputKey)) {
      if (compoundKey.startsWith(prefix)) {
        const targetKey = compoundKey.slice(prefix.length);
        map[targetKey === SCRIPT_OUTPUT_KEY ? "script" : targetKey] = idx;
      }
    }
    return map;
  }, [activeTabForProfile.id, activeSubTabByOutputKey]);

  // Initial workspace connection
  const { scanWorkspaceTree, scanFoldersForPicker, treeScanTruncated } = tree;
  useEffect(() => {
    let active = true;
    setConnection({ status: "loading" });

    runtime
      .getInfo()
      .then((info) => {
        if (!active) {
          return;
        }
        setTheme(info.prefs.theme);
        setConnection({ status: "ready", info });
        if (info.capabilities.workspaceFiles) {
          void scanWorkspaceTree();
        }
      })
      .catch((err: unknown) => {
        if (!active) {
          return;
        }
        if (isRuntimeError(err)) {
          setConnection({
            status: "error",
            message: err.message,
            kind: err.kind,
          });
        } else {
          setConnection({
            status: "error",
            message: err instanceof Error ? err.message : String(err),
            kind: "unknown",
          });
        }
      });

    return () => {
      active = false;
    };
  }, [runtime, setTheme, scanWorkspaceTree, connectAttempt]);

  // Theme toggle (persists via `runtime.updatePrefs`)
  const handleToggleTheme = useCallback(() => {
    const next = resolvedTheme === "dark" ? "light" : "dark";
    setTheme(next);
    void runtime.updatePrefs({ theme: next }).catch((err: unknown) => {
      showToast(
        `Could not save theme preference: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    });
  }, [resolvedTheme, setTheme, runtime, showToast]);

  // Dialog openers (trigger deeper folder discovery on demand when truncated)
  const openNewNotebookDialog = useCallback(() => {
    setNewNotebookOpen(true);
    if (treeScanTruncated) {
      void scanFoldersForPicker();
    }
  }, [treeScanTruncated, scanFoldersForPicker]);

  const openSaveScratchpadDialog = useCallback(() => {
    setSaveScratchpadOpen(true);
    if (treeScanTruncated) {
      void scanFoldersForPicker();
    }
  }, [treeScanTruncated, scanFoldersForPicker]);

  // Global keyboard shortcuts (Cmd/Ctrl+B, Cmd/Ctrl+Shift+B, Cmd/Ctrl+S, Cmd/Ctrl+Shift+Enter, Cmd/Ctrl+.)
  useGlobalShortcuts({
    isReady: connection.status === "ready",
    isModalOpen:
      newNotebookOpen ||
      saveScratchpadOpen ||
      gridFullscreenOpen ||
      tabsState.pendingDiscardTab !== null,
    onToggleLeftPane: () => setLeftOpen((v) => !v),
    onToggleRightPane: handleToggleRightPane,
    onSave: () => {
      tabsState.handleSaveActiveTab({
        canSaveScratchpad:
          connection.status === "ready" &&
          connection.info.capabilities.workspaceFiles,
        onOpenSaveScratchpad: openSaveScratchpadDialog,
      });
    },
    onRunAll: () => handleRunAllWithInspector(tabsState.activeTabIdRef.current),
    onCancelRun: () => {
      execution.cancelTabRuns(tabsState.activeTabIdRef.current);
    },
  });

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  if (connection.status === "loading") {
    return (
      <main className="h-screen w-screen bg-surface-base text-text-primary flex items-center justify-center p-6">
        <p
          data-testid="session-status"
          data-status="loading"
          className="m-0 text-[13px] text-text-secondary"
        >
          Connecting to workspace…
        </p>
      </main>
    );
  }

  if (connection.status === "error") {
    return (
      <main className="h-screen w-screen bg-surface-base text-text-primary flex items-center justify-center p-6">
        <div
          data-testid="session-status"
          data-status="error"
          data-error-kind={connection.kind}
          className="w-full max-w-xl"
        >
          <Banner
            severity="error"
            title="Failed to connect to ds ui."
            description={connection.message}
            actions={
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<Icon icon={RefreshCw} size={12} />}
                onClick={() => setConnectAttempt((n) => n + 1)}
              >
                Retry
              </Button>
            }
          />
        </div>
      </main>
    );
  }

  const { info } = connection;
  const { activeTab } = tabsState;

  return (
    <div
      data-testid="workspace-shell"
      className="h-screen w-screen overflow-hidden flex bg-surface-base text-text-primary"
    >
      {/* Left pane + splitter */}
      {leftOpen && (
        <>
          <FileTreePane
            rootName={info.rootName}
            width={leftWidth}
            entriesByDir={tree.entriesByDir}
            loadingDirs={tree.loadingDirs}
            expandedDirs={tree.expandedDirs}
            showHidden={tree.showHidden}
            workspaceFilesEnabled={info.capabilities.workspaceFiles}
            treeScanTruncated={tree.treeScanTruncated}
            treeError={tree.treeError}
            activeFilePath={activeTab.path}
            selectedSource={selectedSource}
            hostTables={info.hostTables}
            onToggleDir={tree.handleToggleDir}
            onCollapseAll={tree.handleCollapseAll}
            onToggleHidden={tree.handleToggleHidden}
            onNewNotebook={openNewNotebookDialog}
            onRetryLoad={() => void tree.scanWorkspaceTree()}
            onOpenFile={(entry) => {
              setFocusedProfileColumn(null);
              tabsState.handleOpenFile(entry);
            }}
            onSelectSource={handleSelectSource}
            onInsertDataFile={handleInsertDataFileKeepingMode}
            onInsertHostTable={handleInsertHostTableKeepingMode}
          />
          <Splitter
            aria-label="Resize files sidebar"
            value={leftWidth}
            min={MIN_LEFT_WIDTH}
            max={MAX_LEFT_WIDTH}
            onResize={setLeftWidth}
            onReset={() => setLeftWidth(DEFAULT_LEFT_WIDTH)}
          />
        </>
      )}

      {/* Center pane */}
      <main className="flex-1 min-w-0 min-h-0 flex flex-col bg-surface-base">
        <TabBar
          tabs={tabsState.tabs}
          activeTabId={activeTab.id}
          leftOpen={leftOpen}
          rightOpen={rightOpen}
          resolvedTheme={resolvedTheme}
          isActiveTabRunning={execution.isTabRunning(activeTab.id)}
          onSelectTab={(id) => {
            setFocusedProfileColumn(null);
            tabsState.handleSelectTab(id);
          }}
          onCloseTab={(id) => {
            setFocusedProfileColumn(null);
            void tabsState.handleCloseTab(id);
          }}
          onNewScratchpad={() => {
            setFocusedProfileColumn(null);
            tabsState.handleNewScratchpad();
          }}
          onSaveScratchpad={openSaveScratchpadDialog}
          onRunAll={() => handleRunAllWithInspector(activeTab.id)}
          onCancelActiveTab={() => execution.cancelTabRuns(activeTab.id)}
          onToggleLeft={() => setLeftOpen((v) => !v)}
          onToggleRight={handleToggleRightPane}
          onToggleTheme={handleToggleTheme}
        />

        <NotebookCanvas
          tab={activeTab}
          rootName={info.rootName}
          workspaceDataFiles={tree.workspaceDataFiles}
          checkState={
            liveCheck.checkByTabId[activeTab.id] ?? EMPTY_TAB_CHECK_STATE
          }
          outputsByCellId={execution.outputsByTabId[activeTab.id]}
          scriptOutput={
            execution.outputsByTabId[activeTab.id]?.[SCRIPT_OUTPUT_KEY] ?? null
          }
          activeSubTabByTarget={activeTabSubTabs}
          workspaceRowLimit={info.prefs.rowLimit}
          editorStateCache={tabsState.editorStateCacheRef.current}
          editorDiagnosticsCache={tabsState.editorDiagnosticsCacheRef.current}
          scrollTopCache={tabsState.scrollTopCacheRef.current}
          scrollContainerRef={tabsState.canvasScrollRef}
          resolvingConflict={
            conflict.resolvingConflictByTab[activeTab.id] ?? null
          }
          onRegisterEditorHandle={tabsState.handleRegisterEditorHandle}
          onCellChange={tabsState.handleCellChange}
          onScriptChange={tabsState.handleScriptChange}
          onFocusCell={handleFocusCellWithInspector}
          onAddCell={tabsState.handleAddCell}
          onDeleteCell={tabsState.handleDeleteCell}
          onMoveCell={tabsState.handleMoveCell}
          onConvertCellKind={tabsState.handleConvertCellKind}
          onSetCellEditing={tabsState.handleSetCellEditing}
          onApplyFix={handleApplyFix}
          onJumpToSpan={handleJumpToSpan}
          onJumpToSpanFromRun={handleJumpToSpanFromRun}
          onRunCell={handleRunCellWithInspector}
          onRunStatementAtCursor={handleRunStatementAtCursorWithInspector}
          onRunCellAndBelow={handleRunCellAndBelowWithInspector}
          onRunScript={handleRunScriptWithInspector}
          onCancelRun={execution.cancelTarget}
          onClearCellOutput={handleClearCellOutput}
          onSortInQuery={handleSortInQuery}
          onVisualizeQuery={handleVisualizeQuery}
          onInspectColumn={handleInspectColumn}
          onActiveSubTabChange={handleActiveSubTabChange}
          onChangeRowLimit={handleChangeRowLimit}
          onGridFullscreenChange={setGridFullscreenOpen}
          onPreviewDataFile={snippets.handlePreviewDataFile}
          onDismissQuickPreview={tabsState.handleDismissQuickPreview}
          onReloadFromDisk={(id) => void conflict.handleReloadFromDisk(id)}
          onOverwriteDisk={(id) => void conflict.handleOverwriteDisk(id)}
          onRetrySave={(id) => void conflict.handleRetrySave(id)}
          onRetryLoad={tabsState.handleRetryLoad}
          onRetryCheck={liveCheck.triggerImmediateCheck}
        />
      </main>

      {/* Right pane + splitter (collapsed by default) */}
      {rightOpen && (
        <>
          <Splitter
            aria-label="Resize inspector sidebar"
            inverted
            value={rightWidth}
            min={MIN_RIGHT_WIDTH}
            max={MAX_RIGHT_WIDTH}
            onResize={setRightWidth}
            onReset={() => setRightWidth(DEFAULT_RIGHT_WIDTH)}
          />
          <InspectorPane
            runtime={runtime}
            width={rightWidth}
            mode={inspectorMode}
            onModeChange={setInspectorMode}
            selectedSource={selectedSource}
            schemaRefreshNonce={schemaRefreshNonce}
            activeProfileContext={activeProfileContext}
            focusedColumn={focusedProfileColumn}
            onConsumeFocusedColumn={() => setFocusedProfileColumn(null)}
            activeFilePath={activeTab.path}
            activeTabKind={activeTab.kind}
            activeTabActionsDisabled={
              activeTab.loading || activeTab.loadError !== null
            }
            onClose={handleCloseRightPane}
            onInsertSelectedSource={handleInsertSelectedSourceKeepingMode}
            onPreviewSelectedSource={snippets.handlePreviewSelectedSource}
            onDescribeSelectedSource={snippets.handleDescribeSelectedSource}
          />
        </>
      )}

      {/* Dialogs */}
      <NewNotebookDialog
        open={newNotebookOpen}
        onOpenChange={setNewNotebookOpen}
        folders={tree.workspaceFolders}
        foldersTruncated={tree.treeScanTruncated}
        onCreate={fileCreation.handleCreateNotebook}
      />

      <SaveScratchpadDialog
        open={saveScratchpadOpen}
        onOpenChange={setSaveScratchpadOpen}
        folders={tree.workspaceFolders}
        foldersTruncated={tree.treeScanTruncated}
        cells={activeTab.cells}
        onSave={fileCreation.handleSaveScratchpad}
      />

      <ConfirmDiscardTabDialog
        tabTitle={tabsState.pendingDiscardTab?.title ?? null}
        reason={tabsState.pendingDiscardTab?.reason ?? "conflict"}
        onCancel={tabsState.cancelDiscardTab}
        onConfirmDiscard={tabsState.confirmDiscardTab}
      />

      {/* Floating toast notification */}
      {toast && (
        <div className="fixed right-4 bottom-4 z-50">
          <Toast
            key={toast.id}
            variant={toast.variant}
            onDismiss={() => setToast(null)}
          >
            {toast.text}
          </Toast>
        </div>
      )}
    </div>
  );
}
