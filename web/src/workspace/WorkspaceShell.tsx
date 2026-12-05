import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  extractNotebookOutline,
  extractScriptOutline,
  findLetStatementSpan,
  type NotebookCellOutlineItem,
  type NotebookHeadingOutlineItem,
  type ScriptOutlineItem,
} from "../components/inspector/index.ts";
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
  type FileEntry,
  type IdeRequest,
  type LetSummary,
  type RenderKind,
  type RunMode,
  type Runtime,
  type WorkspaceInfo,
} from "../runtime/index.ts";
import type { EditorIdeProvider } from "./CodeMirrorEditor.tsx";
import { useTheme } from "../theme/index.ts";
import {
  applyTextRangeEdits,
  planMultiCellSuggestionEdits,
} from "./diagnosticMapping.ts";
import {
  ConfirmDeleteDialog,
  ConfirmDiscardTabDialog,
  NewFolderDialog,
  NewNotebookDialog,
  RenameEntryDialog,
  SaveScratchpadDialog,
} from "./Dialogs.tsx";
import { FileTreePane } from "./FileTreePane.tsx";
import { InspectorPane } from "./InspectorPane.tsx";
import { NotebookCanvas } from "./NotebookCanvas.tsx";
import { TabBar } from "./TabBar.tsx";
import type { SelectedSource } from "./types.ts";
import {
  SCRIPT_OUTPUT_KEY,
  useCellExecution,
} from "./useCellExecution.ts";
import { useConflictResolution } from "./useConflictResolution.ts";
import { useFileCreation } from "./useFileCreation.ts";
import { useFileManagement } from "./useFileManagement.ts";
import { useGlobalShortcuts } from "./useGlobalShortcuts.ts";
import {
  DEFAULT_INSPECTOR_WIDTH,
  useInspectorState,
} from "./useInspectorState.ts";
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

  // Left pane layout state (right-pane Contextual Inspector state lives in `useInspectorState`)
  const [leftOpen, setLeftOpen] = useState(true);
  const [leftWidth, setLeftWidth] = useState(DEFAULT_LEFT_WIDTH);

  // Dialogs & toast feedback
  const [newNotebookOpen, setNewNotebookOpen] = useState(false);
  const [newNotebookInitialFolder, setNewNotebookInitialFolder] = useState<
    string | undefined
  >(undefined);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderInitialParent, setNewFolderInitialParent] = useState<
    string | undefined
  >(undefined);
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FileEntry | null>(null);
  const [saveScratchpadOpen, setSaveScratchpadOpen] = useState(false);
  const [gridFullscreenOpen, setGridFullscreenOpen] = useState(false);
  const fileTreeFocusRowRef = useRef<((path: string) => boolean) | null>(null);
  const dialogReturnFocusPathRef = useRef<string | null>(null);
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

  const inspector = useInspectorState({
    tabs: tabsState.tabs,
    activeTab: tabsState.activeTab,
    tabsRef: tabsState.tabsRef,
    handleFocusCell: tabsState.handleFocusCell,
    execution,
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
    onRunCellAfterPreview: inspector.withProfileFocusReset(
      (tabId, cellId, cellsOverride) => {
        void execution.runCell(tabId, cellId, { mode: "cell", cellsOverride });
      },
    ),
    onRunScriptAfterSnippet: inspector.withProfileFocusReset(
      (tabId, scriptTextOverride, mode, statementIndex) => {
        void execution.runScript(tabId, {
          mode,
          statementIndex,
          scriptTextOverride,
        });
      },
    ),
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

  const fileManagement = useFileManagement({
    runtime,
    tabsRef: tabsState.tabsRef,
    saveQueues: tabsState.saveQueues,
    closeTabImmediately: tabsState.closeTabImmediately,
    retargetTabsForRename: tabsState.retargetTabsForRename,
    cancelTabRuns: execution.cancelTabRuns,
    expandAndRefreshParentChain: tree.expandAndRefreshParentChain,
    loadDirectory: tree.loadDirectory,
    handleFolderRenamed: tree.handleFolderRenamed,
    handlePathsDeleted: tree.handlePathsDeleted,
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

  // Live workspace sync over WS /api/ws (M4-09, M4-16 cold-start carry-over)
  useWorkspaceSync({
    runtime,
    enabled:
      connection.status === "ready" &&
      connection.info.capabilities.workspaceFiles,
    tabsRef: tabsState.tabsRef,
    activeTabIdRef: tabsState.activeTabIdRef,
    saveQueues: tabsState.saveQueues,
    renamingTabIdsRef: fileManagement.renamingTabIdsRef,
    scanWorkspaceTree: tree.scanWorkspaceTree,
    refreshDirsForChanges: tree.refreshDirsForChanges,
    triggerImmediateCheck: liveCheck.triggerImmediateCheck,
    hasInitialScanCompleted: tree.hasInitialScanCompleted,
    onWorkspaceChanged: inspector.handleWorkspaceChanged,
  });

  const {
    tabsRef,
    activeTabIdRef,
    canvasScrollRef,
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

  // Outline & Scope navigation helpers (M4-17): scroll the center canvas deterministically
  // to a heading or cell without shifting sidebars or leaving the Outline/Scope tab.
  const scrollCanvasToElement = useCallback(
    (targetEl: Element | null) => {
      const container = canvasScrollRef.current;
      if (!container || !targetEl) {
        return;
      }
      const containerRect = container.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const nextTop = Math.max(
        0,
        container.scrollTop + (targetRect.top - containerRect.top) - 16,
      );
      container.scrollTop = nextTop;
    },
    [canvasScrollRef],
  );

  const findCellElement = useCallback(
    (cellId: string): Element | null => {
      const container = canvasScrollRef.current;
      if (!container) {
        return null;
      }
      const cells = container.querySelectorAll('[data-testid="notebook-cell"]');
      for (const el of cells) {
        if (el.getAttribute("data-cell-id") === cellId) {
          return el;
        }
      }
      return null;
    },
    [canvasScrollRef],
  );

  const {
    handleFocusCellWithInspector,
    runKeepingInspectorMode,
  } = inspector;

  const handleJumpToHeading = useCallback(
    (item: NotebookHeadingOutlineItem) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab || tab.kind === "script") {
        return;
      }
      const targetCell = tab.cells.find((c) => c.id === item.cellId);
      if (!targetCell) {
        return;
      }
      handleFocusCellWithInspector(tab.id, targetCell.id);

      if (targetCell.kind === "markdown" && targetCell.editing) {
        const handle = editorHandlesRef.current.get(targetCell.id);
        if (handle) {
          handle.selectRange(item.offset, item.offset);
          return;
        }
      }

      const cellEl = findCellElement(targetCell.id);
      if (!cellEl) {
        return;
      }
      const headings = cellEl.querySelectorAll(
        '[data-testid="markdown-rendered"] h1, [data-testid="markdown-rendered"] h2, [data-testid="markdown-rendered"] h3, [data-testid="markdown-rendered"] h4, [data-testid="markdown-rendered"] h5, [data-testid="markdown-rendered"] h6',
      );
      const headingEl = headings[item.headingIndexInCell] ?? cellEl;
      scrollCanvasToElement(headingEl);
    },
    [
      tabsRef,
      activeTabIdRef,
      handleFocusCellWithInspector,
      editorHandlesRef,
      findCellElement,
      scrollCanvasToElement,
    ],
  );

  const handleJumpToOutlineCell = useCallback(
    (item: NotebookCellOutlineItem) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab || tab.kind === "script") {
        return;
      }
      const targetCell = tab.cells.find((c) => c.id === item.cellId);
      if (!targetCell) {
        return;
      }
      handleFocusCellWithInspector(tab.id, targetCell.id);
      scrollCanvasToElement(findCellElement(targetCell.id));
      editorHandlesRef.current.get(targetCell.id)?.focus();
    },
    [
      tabsRef,
      activeTabIdRef,
      handleFocusCellWithInspector,
      scrollCanvasToElement,
      findCellElement,
      editorHandlesRef,
    ],
  );

  const handleJumpToScriptStatement = useCallback(
    (item: ScriptOutlineItem) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab || tab.kind !== "script") {
        return;
      }
      editorHandlesRef.current
        .get(tab.scriptEditorId)
        ?.selectRange(item.start, item.end);
    },
    [tabsRef, activeTabIdRef, editorHandlesRef],
  );

  const handleJumpToLet = useCallback(
    (letSummary: LetSummary) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab) {
        return;
      }
      // Reject stale jumps whose cell indices predate a reorder, insert, delete, or failed check.
      if (!canApplySuggestionForTab(tab, checkByTabIdRef.current[tab.id])) {
        return;
      }
      if (tab.kind === "script") {
        const handle = editorHandlesRef.current.get(tab.scriptEditorId);
        if (!handle) {
          return;
        }
        const span = findLetStatementSpan(tab.scriptText, letSummary.name);
        if (span) {
          handle.selectRange(span.start, span.end);
        } else {
          handle.focus();
        }
        return;
      }

      const targetCell = tab.cells[letSummary.cellIndex];
      if (!targetCell || targetCell.kind !== "datascript") {
        return;
      }
      handleFocusCellWithInspector(tab.id, targetCell.id);
      scrollCanvasToElement(findCellElement(targetCell.id));

      const handle = editorHandlesRef.current.get(targetCell.id);
      if (handle) {
        const span = findLetStatementSpan(targetCell.text, letSummary.name);
        if (span) {
          handle.selectRange(span.start, span.end);
        } else {
          handle.focus();
        }
      }
    },
    [
      tabsRef,
      activeTabIdRef,
      editorHandlesRef,
      handleFocusCellWithInspector,
      scrollCanvasToElement,
      findCellElement,
    ],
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

  // Per-editor IDE provider (completion, hover, signature help) backed by `Runtime` and live tab
  // snapshots so cross-cell `let`s and edits are always reflected without remounting CodeMirror.
  const getIdeProvider = useCallback(
    (tabId: string, target: string | "script"): EditorIdeProvider => {
      const buildRequest = (
        offset: number,
        docText: string,
      ): IdeRequest | null => {
        const tab = tabsRef.current.find((t) => t.id === tabId);
        if (!tab) {
          return null;
        }
        if (target === "script" || tab.kind === "script") {
          return {
            path: tab.path,
            cells: [{ kind: "datascript", text: docText }],
            targetCellIndex: 0,
            offset,
          };
        }
        const targetCellIndex = tab.cells.findIndex((c) => c.id === target);
        if (targetCellIndex === -1) {
          return null;
        }
        const cells = tab.cells.map((c, idx) => ({
          kind: c.kind,
          text: idx === targetCellIndex ? docText : c.text,
        }));
        return {
          path: tab.path,
          cells,
          targetCellIndex,
          offset,
        };
      };

      return {
        async complete(offset, docText, signal) {
          const req = buildRequest(offset, docText);
          if (!req) {
            return { from: offset, to: offset, items: [] };
          }
          return runtime.complete(req, { signal });
        },
        async hover(offset, docText, signal) {
          const req = buildRequest(offset, docText);
          if (!req) {
            return null;
          }
          return runtime.hover(req, { signal });
        },
        async signatureHelp(offset, docText, signal) {
          const req = buildRequest(offset, docText);
          if (!req) {
            return null;
          }
          return runtime.signatureHelp(req, { signal });
        },
      };
    },
    [runtime, tabsRef],
  );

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

  const handleRegisterFocusTreeRow = useCallback(
    (fn: ((path: string) => boolean) | null) => {
      fileTreeFocusRowRef.current = fn;
    },
    [],
  );

  const handleDialogCloseAutoFocus = useCallback((event: Event) => {
    const path = dialogReturnFocusPathRef.current;
    dialogReturnFocusPathRef.current = null;
    if (path && fileTreeFocusRowRef.current?.(path)) {
      event.preventDefault();
    }
  }, []);

  // Dialog openers (trigger deeper folder discovery on demand when truncated)
  const openNewNotebookDialog = useCallback(
    (initialFolder?: string) => {
      dialogReturnFocusPathRef.current = initialFolder ?? null;
      setNewNotebookInitialFolder(initialFolder);
      setNewNotebookOpen(true);
      if (treeScanTruncated) {
        void scanFoldersForPicker();
      }
    },
    [treeScanTruncated, scanFoldersForPicker],
  );

  const openNewFolderDialog = useCallback(
    (initialFolder?: string) => {
      dialogReturnFocusPathRef.current = initialFolder ?? null;
      setNewFolderInitialParent(initialFolder);
      setNewFolderOpen(true);
      if (treeScanTruncated) {
        void scanFoldersForPicker();
      }
    },
    [treeScanTruncated, scanFoldersForPicker],
  );

  const openRenameDialog = useCallback(
    (entry: FileEntry) => {
      dialogReturnFocusPathRef.current = entry.path;
      setRenameTarget(entry);
      if (treeScanTruncated) {
        void scanFoldersForPicker();
      }
    },
    [treeScanTruncated, scanFoldersForPicker],
  );

  const openDeleteDialog = useCallback((entry: FileEntry) => {
    dialogReturnFocusPathRef.current = entry.path;
    setDeleteTarget(entry);
  }, []);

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
      newFolderOpen ||
      renameTarget !== null ||
      deleteTarget !== null ||
      saveScratchpadOpen ||
      gridFullscreenOpen ||
      tabsState.pendingDiscardTab !== null,
    onToggleLeftPane: () => setLeftOpen((v) => !v),
    onToggleRightPane: inspector.handleToggleRightPane,
    onSave: () => {
      tabsState.handleSaveActiveTab({
        canSaveScratchpad:
          connection.status === "ready" &&
          connection.info.capabilities.workspaceFiles,
        onOpenSaveScratchpad: openSaveScratchpadDialog,
      });
    },
    onRunAll: () =>
      inspector.handleRunAllWithInspector(tabsState.activeTabIdRef.current),
    onCancelRun: () => {
      execution.cancelTabRuns(tabsState.activeTabIdRef.current);
    },
  });

  // Outline & Scope payloads for the active tab (M4-17)
  const activeTabForInspector = tabsState.activeTab;
  const activeTabCheckState =
    liveCheck.checkByTabId[activeTabForInspector.id] ?? EMPTY_TAB_CHECK_STATE;
  const activeTabOutputsForOutline =
    execution.outputsByTabId[activeTabForInspector.id];

  const activeCellIndex = useMemo(() => {
    if (activeTabForInspector.kind === "script") {
      return -1;
    }
    if (activeTabForInspector.activeCellId) {
      const idx = activeTabForInspector.cells.findIndex(
        (c) => c.id === activeTabForInspector.activeCellId,
      );
      if (idx >= 0) {
        return idx;
      }
    }
    return activeTabForInspector.cells.length > 0 ? 0 : -1;
  }, [activeTabForInspector]);

  const activeCell =
    activeCellIndex >= 0
      ? (activeTabForInspector.cells[activeCellIndex] ?? null)
      : null;

  const notebookOutlineItems = useMemo(() => {
    if (
      !inspector.rightOpen ||
      inspector.inspectorTab !== "outline" ||
      activeTabForInspector.kind === "script"
    ) {
      return [];
    }
    const renderTitleByCellId: Record<string, string | undefined> = {};
    if (activeTabOutputsForOutline) {
      for (const cell of activeTabForInspector.cells) {
        if (cell.kind !== "datascript" || cell.text.trim().length === 0) {
          continue;
        }
        const output = activeTabOutputsForOutline[cell.id];
        if (!output || output.cellTextSnapshot !== cell.text) {
          continue;
        }
        const firstTitled = output.results.find((r) => r.render?.title?.trim());
        const title = firstTitled?.render?.title?.trim();
        if (title) {
          renderTitleByCellId[cell.id] = title;
        }
      }
    }
    const errorCountByCellId: Record<string, number> = {};
    for (const [cellId, diags] of Object.entries(
      activeTabCheckState.diagnosticsByCellId,
    )) {
      let errors = 0;
      for (const d of diags) {
        if (d.severity === "error") {
          errors += 1;
        }
      }
      if (errors > 0) {
        errorCountByCellId[cellId] = errors;
      }
    }
    return extractNotebookOutline(activeTabForInspector.cells, {
      renderTitleByCellId,
      errorCountByCellId,
    });
  }, [
    inspector.rightOpen,
    inspector.inspectorTab,
    activeTabForInspector.kind,
    activeTabForInspector.cells,
    activeTabOutputsForOutline,
    activeTabCheckState.diagnosticsByCellId,
  ]);

  const scriptOutlineItems = useMemo(() => {
    if (
      !inspector.rightOpen ||
      inspector.inspectorTab !== "outline" ||
      activeTabForInspector.kind !== "script"
    ) {
      return [];
    }
    return extractScriptOutline(activeTabForInspector.scriptText);
  }, [
    inspector.rightOpen,
    inspector.inspectorTab,
    activeTabForInspector.kind,
    activeTabForInspector.scriptText,
  ]);

  const scopeContextLabel =
    activeTabForInspector.kind === "script"
      ? "script"
      : activeCellIndex >= 0
        ? `cell ${activeCellIndex + 1}`
        : "notebook";

  const scopeLets = useMemo(() => {
    if (activeTabForInspector.kind === "script") {
      return activeTabCheckState.scriptInScopeLets;
    }
    if (!activeCell || activeCell.kind !== "datascript") {
      return [];
    }
    return activeTabCheckState.inScopeLetsByCellId[activeCell.id] ?? [];
  }, [activeTabForInspector.kind, activeTabCheckState, activeCell]);

  const scopeCheckStale =
    !activeTabForInspector.loading &&
    activeTabForInspector.loadError === null &&
    !canApplySuggestionForTab(activeTabForInspector, activeTabCheckState);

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
            fileManagementEnabled={fileManagement.canManageFiles}
            treeScanTruncated={tree.treeScanTruncated}
            treeError={tree.treeError}
            activeFilePath={activeTab.path}
            selectedSource={inspector.selectedSource}
            hostTables={info.hostTables}
            onToggleDir={tree.handleToggleDir}
            onCollapseAll={tree.handleCollapseAll}
            onToggleHidden={tree.handleToggleHidden}
            onNewNotebook={openNewNotebookDialog}
            onNewFolder={openNewFolderDialog}
            onRequestRename={openRenameDialog}
            onRequestDelete={openDeleteDialog}
            onRetryLoad={() => void tree.scanWorkspaceTree()}
            onOpenFile={(entry) => {
              inspector.clearFocusedColumn();
              tabsState.handleOpenFile(entry);
            }}
            onSelectSource={inspector.handleSelectSource}
            onInsertDataFile={handleInsertDataFileKeepingMode}
            onInsertHostTable={handleInsertHostTableKeepingMode}
            onRegisterFocusRow={handleRegisterFocusTreeRow}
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
          rightOpen={inspector.rightOpen}
          resolvedTheme={resolvedTheme}
          isActiveTabRunning={execution.isTabRunning(activeTab.id)}
          onSelectTab={(id) => {
            inspector.clearFocusedColumn();
            tabsState.handleSelectTab(id);
          }}
          onCloseTab={(id) => {
            inspector.clearFocusedColumn();
            void tabsState.handleCloseTab(id);
          }}
          onTogglePinTab={tabsState.handleTogglePinTab}
          onCloseOtherTabs={(keepId) => {
            inspector.clearFocusedColumn();
            void tabsState.handleCloseOtherTabs(keepId);
          }}
          onCloseUnpinnedTabs={() => {
            inspector.clearFocusedColumn();
            void tabsState.handleCloseUnpinnedTabs();
          }}
          onNewScratchpad={() => {
            inspector.clearFocusedColumn();
            tabsState.handleNewScratchpad();
          }}
          onSaveScratchpad={openSaveScratchpadDialog}
          onRunAll={() => inspector.handleRunAllWithInspector(activeTab.id)}
          onCancelActiveTab={() => execution.cancelTabRuns(activeTab.id)}
          onToggleLeft={() => setLeftOpen((v) => !v)}
          onToggleRight={inspector.handleToggleRightPane}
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
          activeSubTabByTarget={inspector.activeTabSubTabs}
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
          onFocusCell={inspector.handleFocusCellWithInspector}
          onAddCell={tabsState.handleAddCell}
          onDeleteCell={tabsState.handleDeleteCell}
          onMoveCell={tabsState.handleMoveCell}
          onConvertCellKind={tabsState.handleConvertCellKind}
          onSetCellEditing={tabsState.handleSetCellEditing}
          onApplyFix={handleApplyFix}
          onJumpToSpan={handleJumpToSpan}
          onJumpToSpanFromRun={handleJumpToSpanFromRun}
          onRunCell={inspector.handleRunCellWithInspector}
          onRunStatementAtCursor={
            inspector.handleRunStatementAtCursorWithInspector
          }
          onRunCellAndBelow={inspector.handleRunCellAndBelowWithInspector}
          onRunScript={inspector.handleRunScriptWithInspector}
          onCancelRun={execution.cancelTarget}
          onClearCellOutput={inspector.handleClearCellOutput}
          onSortInQuery={handleSortInQuery}
          onVisualizeQuery={handleVisualizeQuery}
          onInspectColumn={inspector.handleInspectColumn}
          onActiveSubTabChange={inspector.handleActiveSubTabChange}
          onChangeRowLimit={handleChangeRowLimit}
          onGridFullscreenChange={setGridFullscreenOpen}
          onPreviewDataFile={snippets.handlePreviewDataFile}
          onDismissQuickPreview={tabsState.handleDismissQuickPreview}
          onReloadFromDisk={(id) => void conflict.handleReloadFromDisk(id)}
          onOverwriteDisk={(id) => void conflict.handleOverwriteDisk(id)}
          onRetrySave={(id) => void conflict.handleRetrySave(id)}
          onRetryLoad={tabsState.handleRetryLoad}
          onRetryCheck={liveCheck.triggerImmediateCheck}
          getIdeProvider={getIdeProvider}
        />
      </main>

      {/* Right pane + splitter (collapsed by default) */}
      {inspector.rightOpen && (
        <>
          <Splitter
            aria-label="Resize inspector sidebar"
            inverted
            value={inspector.rightWidth}
            min={MIN_RIGHT_WIDTH}
            max={MAX_RIGHT_WIDTH}
            onResize={inspector.setRightWidth}
            onReset={() => inspector.setRightWidth(DEFAULT_INSPECTOR_WIDTH)}
          />
          <InspectorPane
            runtime={runtime}
            width={inspector.rightWidth}
            activeTab={inspector.inspectorTab}
            onActiveTabChange={inspector.setInspectorTab}
            mode={inspector.inspectorMode}
            onModeChange={inspector.setInspectorMode}
            selectedSource={inspector.selectedSource}
            schemaRefreshNonce={inspector.schemaRefreshNonce}
            activeProfileContext={inspector.activeProfileContext}
            focusedColumn={inspector.focusedProfileColumn}
            onConsumeFocusedColumn={inspector.clearFocusedColumn}
            activeTabId={activeTab.id}
            activeFilePath={activeTab.path}
            activeTabKind={activeTab.kind}
            activeTabLoading={activeTab.loading}
            activeTabLoadError={activeTab.loadError}
            activeTabActionsDisabled={
              activeTab.loading || activeTab.loadError !== null
            }
            notebookOutlineItems={notebookOutlineItems}
            scriptOutlineItems={scriptOutlineItems}
            activeCellId={activeCell?.id ?? null}
            activeCellIndex={activeCellIndex}
            activeCellKind={activeCell?.kind ?? null}
            scopeContextLabel={scopeContextLabel}
            scopeLets={scopeLets}
            scopeChecking={activeTabCheckState.checking}
            scopeCheckStale={scopeCheckStale}
            scopeCheckError={activeTabCheckState.checkError}
            onJumpToHeading={handleJumpToHeading}
            onJumpToCell={handleJumpToOutlineCell}
            onJumpToScriptStatement={handleJumpToScriptStatement}
            onJumpToLet={handleJumpToLet}
            onRetryScopeCheck={() =>
              liveCheck.triggerImmediateCheck(activeTab.id)
            }
            onClose={inspector.handleCloseRightPane}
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
        initialFolder={newNotebookInitialFolder}
        foldersTruncated={tree.treeScanTruncated}
        onCreate={async (fullPath) => {
          await fileCreation.handleCreateNotebook(fullPath);
          dialogReturnFocusPathRef.current = null;
        }}
        onCloseAutoFocus={handleDialogCloseAutoFocus}
      />

      <NewFolderDialog
        open={newFolderOpen}
        onOpenChange={setNewFolderOpen}
        folders={tree.workspaceFolders}
        initialFolder={newFolderInitialParent}
        foldersTruncated={tree.treeScanTruncated}
        onCreate={fileManagement.handleCreateFolder}
        onCloseAutoFocus={handleDialogCloseAutoFocus}
      />

      <RenameEntryDialog
        entry={renameTarget}
        onClose={() => setRenameTarget(null)}
        folders={tree.workspaceFolders}
        foldersTruncated={tree.treeScanTruncated}
        onRename={async (entry, targetPath) => {
          const renamed = await fileManagement.handleRenameEntry(
            entry,
            targetPath,
          );
          dialogReturnFocusPathRef.current = renamed.path;
        }}
        onCloseAutoFocus={handleDialogCloseAutoFocus}
      />

      <ConfirmDeleteDialog
        entry={deleteTarget}
        affectedTabs={
          deleteTarget ? fileManagement.getAffectedOpenTabs(deleteTarget) : []
        }
        onClose={() => setDeleteTarget(null)}
        onConfirmDelete={fileManagement.handleDeleteEntry}
        onCloseAutoFocus={handleDialogCloseAutoFocus}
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
