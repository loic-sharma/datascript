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
import { CommandPaletteModal } from "./CommandPaletteModal.tsx";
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
import { FileTreePane, type FileTreeFocusControl } from "./FileTreePane.tsx";
import { InspectorPane } from "./InspectorPane.tsx";
import {
  NotebookCanvas,
  hasCollapsibleCellOutput,
  type FocusCellFrameOptions,
  type FocusTabContentTarget,
} from "./NotebookCanvas.tsx";
import { formatDataFileSnippet } from "./paths.ts";
import { QuickOpenModal } from "./QuickOpenModal.tsx";
import { ShortcutsCheatSheetModal } from "./ShortcutsCheatSheetModal.tsx";
import { TabBar } from "./TabBar.tsx";
import {
  canReplaceInitialScratchpad,
  getClosableOtherTabIds,
  getClosableUnpinnedTabIds,
} from "./tabHelpers.ts";
import {
  getTabDisplayPath,
  isDataScriptSingleEditorTab,
  isNonDataScriptTab,
  isNotebookTab,
  type OpenTab,
  type SelectedSource,
} from "./types.ts";
import {
  SCRIPT_OUTPUT_KEY,
  useCellExecution,
} from "./useCellExecution.ts";
import { useCellExport } from "./useCellExport.ts";
import { useConflictResolution } from "./useConflictResolution.ts";
import { useFileCreation } from "./useFileCreation.ts";
import { useFileManagement } from "./useFileManagement.ts";
import {
  useGlobalShortcuts,
  type ActiveShortcutOverlay,
} from "./useGlobalShortcuts.ts";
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
import { useOpenTabs, type OpenFileOptions } from "./useOpenTabs.ts";
import { fileRowKey } from "./treeKeyboard.ts";
import { useSnippetInsertion } from "./useSnippetInsertion.ts";
import { useWorkspaceSync } from "./useWorkspaceSync.ts";
import { useWorkspaceTree } from "./useWorkspaceTree.ts";
import { buildWorkspaceCommands } from "./workspaceCommands.ts";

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
  const leftOpenRef = useRef(leftOpen);
  leftOpenRef.current = leftOpen;
  const [leftWidth, setLeftWidth] = useState(DEFAULT_LEFT_WIDTH);
  // Persisted in WorkspaceShell so roving focus survives left-sidebar collapse/remount (M4-36).
  const [treeLastFocusedKey, setTreeLastFocusedKey] = useState<string | null>(
    null,
  );
  const [pendingTreeFocusNonce, setPendingTreeFocusNonce] = useState(0);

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
  const [activeOverlay, setActiveOverlay] =
    useState<ActiveShortcutOverlay>(null);
  const activeOverlayRef = useRef<ActiveShortcutOverlay>(null);
  activeOverlayRef.current = activeOverlay;
  const overlayReturnFocusRef = useRef<HTMLElement | null>(null);
  const [recentItemKeys, setRecentItemKeys] = useState<string[]>([]);
  const [collapsedOutputsByTab, setCollapsedOutputsByTab] = useState<
    Readonly<Record<string, ReadonlySet<string>>>
  >({});
  const fileTreeFocusControlRef = useRef<FileTreeFocusControl | null>(null);
  const focusCellFrameRef = useRef<
    ((cellId: string | null, options?: FocusCellFrameOptions) => void) | null
  >(null);
  const focusTabContentRef = useRef<
    | ((target: FocusTabContentTarget, options?: FocusCellFrameOptions) => void)
    | null
  >(null);
  const lastDocumentFocusByTabRef = useRef<Map<string, HTMLElement>>(new Map());
  const dialogReturnFocusRef = useRef<
    | { readonly type: "row"; readonly key: string }
    | { readonly type: "fallback" }
    | { readonly type: "document" }
    | null
  >(null);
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

  const recordRecentItem = useCallback((key: string) => {
    setRecentItemKeys((prev) => [key, ...prev.filter((k) => k !== key)].slice(0, 30));
  }, []);

  // Domain hooks: workspace tree, open tabs & save queues, snippet insertion,
  // file creation, and 409 conflict resolution
  const tree = useWorkspaceTree({ runtime, showToast });

  const handleFileOpened = useCallback(
    (path: string) => {
      recordRecentItem(`file:${path}`);
    },
    [recordRecentItem],
  );

  // Ref bridging newly opened data file tabs to `execution.runScript` so the one-time
  // auto-run starts immediately on open without flipping Inspector away from Source Schema.
  const runDataTabOnOpenRef = useRef<((tab: OpenTab) => void) | null>(null);
  const handleDataTabOpened = useCallback((tab: OpenTab) => {
    runDataTabOnOpenRef.current?.(tab);
  }, []);

  // Ref bridging focus-on-open (`Enter` in File Explorer, M4-36) to `focusTabDocument`.
  const focusTabDocumentRef = useRef<((tab: OpenTab) => void) | null>(null);
  const handleFocusTabDocument = useCallback((tab: OpenTab) => {
    focusTabDocumentRef.current?.(tab);
  }, []);

  const tabsState = useOpenTabs({
    runtime,
    showToast,
    onFileOpened: handleFileOpened,
    onDataTabOpened: handleDataTabOpened,
    onFocusTabDocument: handleFocusTabDocument,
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

  runDataTabOnOpenRef.current = (tab: OpenTab) => {
    void execution.runScript(tab.id, {
      mode: "cell",
      scriptTextOverride: tab.scriptText,
    });
  };

  const cellExport = useCellExport({
    runtime,
    outputsByTabId: execution.outputsByTabId,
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
        tabsState.handleDismissLargeDataWarning(tabId);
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
    refreshDirs: tree.refreshDirs,
    refreshDirsForChanges: tree.refreshDirsForChanges,
    remapExpandedDirsForChanges: tree.remapExpandedDirsForChanges,
    triggerImmediateCheck: liveCheck.triggerImmediateCheck,
    hasInitialScanCompleted: tree.hasInitialScanCompleted,
    getInitialScanListedDirs: tree.getInitialScanListedDirs,
    onInitialScanFinish: tree.onInitialScanFinish,
    syncReadOnlyTabFromDisk: tabsState.syncReadOnlyTabFromDisk,
    markReadOnlyTabRemoved: tabsState.markReadOnlyTabRemoved,
    retargetTabsForRename: tabsState.retargetTabsForRename,
    cancelTabRuns: execution.cancelTabRuns,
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
    noteDocumentFocusElement,
  } = tabsState;
  const checkByTabIdRef = useRef(liveCheck.checkByTabId);
  checkByTabIdRef.current = liveCheck.checkByTabId;

  // One-click Apply fix from diagnostic cards or inline squiggle hover tooltips.
  // Rejects stale suggestions whose diagnostics predate the current document signature, and
  // keeps focus on the originating cell when a suggestion edits multiple cells (M4-32 carry-over).
  const handleApplyFix = useCallback(
    (tabId: string, suggestion: CellSuggestion, originCellIndex?: number) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || isNonDataScriptTab(tab) || suggestion.edits.length === 0) {
        return;
      }
      const tabCheck = checkByTabIdRef.current[tabId];
      if (!canApplySuggestionForTab(tab, tabCheck)) {
        return;
      }

      if (isDataScriptSingleEditorTab(tab)) {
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
      if (!tab || isNonDataScriptTab(tab)) {
        return;
      }

      if (isDataScriptSingleEditorTab(tab)) {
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
      if (!tab || isNonDataScriptTab(tab)) {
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
      if (!tab || isNonDataScriptTab(tab)) {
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
      if (!tab) {
        return;
      }
      if (tab.kind === "markdown") {
        if (tab.markdownEditing && !tab.readOnly) {
          const handle = editorHandlesRef.current.get(tab.scriptEditorId);
          if (handle) {
            // `GET /api/file` keeps disk CRLF line endings in `tab.scriptText` until the first
            // edit, whereas CodeMirror normalizes `\r\n` to `\n`. Map `item.offset` to LF so
            // jumping to a lower heading before editing lands at the exact heading start.
            const lfOffset = tab.scriptText
              .slice(0, item.offset)
              .replace(/\r\n/g, "\n").length;
            handle.selectRange(lfOffset, lfOffset);
            return;
          }
        }
        const container = canvasScrollRef.current;
        if (!container) {
          return;
        }
        const headings = container.querySelectorAll(
          '[data-testid="markdown-file-card"] [data-testid="markdown-rendered"] h1, [data-testid="markdown-file-card"] [data-testid="markdown-rendered"] h2, [data-testid="markdown-file-card"] [data-testid="markdown-rendered"] h3, [data-testid="markdown-file-card"] [data-testid="markdown-rendered"] h4, [data-testid="markdown-file-card"] [data-testid="markdown-rendered"] h5, [data-testid="markdown-file-card"] [data-testid="markdown-rendered"] h6',
        );
        const headingEl = headings[item.headingIndexInCell] ?? null;
        scrollCanvasToElement(headingEl);
        return;
      }
      if (!isNotebookTab(tab)) {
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
      canvasScrollRef,
      handleFocusCellWithInspector,
      editorHandlesRef,
      findCellElement,
      scrollCanvasToElement,
    ],
  );

  const handleJumpToOutlineCell = useCallback(
    (item: NotebookCellOutlineItem) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab || !isNotebookTab(tab)) {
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
      if (!tab || !isDataScriptSingleEditorTab(tab)) {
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
      if (!tab || isNonDataScriptTab(tab)) {
        return;
      }
      // Reject stale jumps whose cell indices predate a reorder, insert, delete, or failed check.
      if (!canApplySuggestionForTab(tab, checkByTabIdRef.current[tab.id])) {
        return;
      }
      if (isDataScriptSingleEditorTab(tab)) {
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
      if (!tab || isNonDataScriptTab(tab)) {
        return;
      }

      const rerunMode: RunMode =
        runMode === "statement" ? "statement" : "cell";
      const rerunStatementIndex =
        rerunMode === "statement"
          ? (runStatementIndex ?? statementIndex)
          : undefined;

      if (target === "script" || isDataScriptSingleEditorTab(tab)) {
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
      if (!tab || isNonDataScriptTab(tab)) {
        return;
      }

      const rerunMode: RunMode =
        runMode === "statement" ? "statement" : "cell";
      const rerunStatementIndex =
        rerunMode === "statement"
          ? (runStatementIndex ?? statementIndex)
          : undefined;

      if (target === "script" || isDataScriptSingleEditorTab(tab)) {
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
        if (target === "script" || isDataScriptSingleEditorTab(tab)) {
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

  const handleRegisterFocusTreeControl = useCallback(
    (control: FileTreeFocusControl | null) => {
      fileTreeFocusControlRef.current = control;
    },
    [],
  );

  const handleRegisterFocusTabContent = useCallback(
    (
      fn:
        | ((
            target: FocusTabContentTarget,
            options?: FocusCellFrameOptions,
          ) => void)
        | null,
    ) => {
      focusTabContentRef.current = fn;
    },
    [],
  );

  const handleDocumentFocus = useCallback(
    (tabId: string, element: HTMLElement) => {
      lastDocumentFocusByTabRef.current.set(tabId, element);
      noteDocumentFocusElement(tabId, element);
    },
    [noteDocumentFocusElement],
  );

  const focusTabDocument = useCallback(
    (tab: OpenTab) => {
      const renderedTab = tabsState.activeTab;
      const isAlreadyRendered =
        renderedTab.id === tab.id &&
        renderedTab.kind === tab.kind &&
        renderedTab.loading === tab.loading &&
        renderedTab.loadError === tab.loadError &&
        Boolean(renderedTab.readOnly) === Boolean(tab.readOnly) &&
        Boolean(renderedTab.markdownEditing) === Boolean(tab.markdownEditing);
      if (tab.loading) {
        focusTabContentRef.current?.("loading", {
          defer: !isAlreadyRendered,
          tabId: tab.id,
        });
        return;
      }
      if (tab.loadError !== null) {
        focusTabContentRef.current?.("load-error", {
          defer: !isAlreadyRendered,
          tabId: tab.id,
        });
        return;
      }
      if (isNotebookTab(tab)) {
        if (tab.cells.length === 0) {
          focusCellFrameRef.current?.(null, {
            defer: !(isAlreadyRendered && renderedTab.cells.length === 0),
            tabId: tab.id,
          });
          return;
        }
        const targetCell =
          (tab.activeCellId
            ? tab.cells.find((c) => c.id === tab.activeCellId)
            : undefined) ?? tab.cells[0]!;
        focusCellFrameRef.current?.(targetCell.id, {
          defer: !isAlreadyRendered,
          tabId: tab.id,
        });
        return;
      }
      if (tab.kind === "markdown") {
        if (tab.markdownEditing && !tab.readOnly) {
          tabsState.requestEditorFocus(tab.scriptEditorId);
        } else {
          focusTabContentRef.current?.("markdown-card", {
            defer: !isAlreadyRendered,
            tabId: tab.id,
          });
        }
        return;
      }
      if (tab.kind === "text" && tab.readOnly) {
        focusTabContentRef.current?.("text-card", {
          defer: !isAlreadyRendered,
          tabId: tab.id,
        });
        return;
      }
      // `.ds` script, temporary `data` file tab, or writable plain `text` file tab
      tabsState.requestEditorFocus(tab.scriptEditorId);
    },
    [tabsState],
  );
  focusTabDocumentRef.current = focusTabDocument;

  const returnFocusToActiveDocument = useCallback(() => {
    const activeTab = tabsRef.current.find(
      (t) => t.id === activeTabIdRef.current,
    );
    if (!activeTab) {
      return;
    }
    const savedEl = lastDocumentFocusByTabRef.current.get(activeTab.id);
    if (
      savedEl &&
      savedEl.isConnected &&
      savedEl.closest('[data-testid="canvas-scroll"]') !== null
    ) {
      savedEl.focus();
      if (
        typeof document !== "undefined" &&
        document.activeElement instanceof Node &&
        (document.activeElement === savedEl ||
          savedEl.contains(document.activeElement))
      ) {
        return;
      }
    }
    focusTabDocument(activeTab);
  }, [tabsRef, activeTabIdRef, focusTabDocument]);

  const handleToggleLeftPane = useCallback(() => {
    const wasOpen = leftOpenRef.current;
    const focusWasInLeftPane =
      wasOpen &&
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement.closest('[data-testid="left-pane"]') !== null;
    leftOpenRef.current = !wasOpen;
    setLeftOpen(!wasOpen);
    if (focusWasInLeftPane) {
      returnFocusToActiveDocument();
    }
  }, [returnFocusToActiveDocument]);

  const handleFocusFileExplorer = useCallback(() => {
    if (!leftOpenRef.current) {
      leftOpenRef.current = true;
      setLeftOpen(true);
    }
    setPendingTreeFocusNonce((n) => n + 1);
  }, []);

  const handleConsumePendingTreeFocus = useCallback(() => {
    setPendingTreeFocusNonce(0);
  }, []);

  const handleDialogCloseAutoFocus = useCallback(
    (event: Event) => {
      const target = dialogReturnFocusRef.current;
      dialogReturnFocusRef.current = null;
      if (!target) {
        return;
      }
      if (target.type === "document") {
        event.preventDefault();
        returnFocusToActiveDocument();
        return;
      }
      if (target.type === "row") {
        if (
          fileTreeFocusControlRef.current?.focusRow(target.key) ||
          fileTreeFocusControlRef.current?.focusFallback()
        ) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        returnFocusToActiveDocument();
        return;
      }
      if (fileTreeFocusControlRef.current?.focusFallback()) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      returnFocusToActiveDocument();
    },
    [returnFocusToActiveDocument],
  );

  // Dialog openers (trigger deeper folder discovery on demand when truncated)
  const openNewNotebookDialog = useCallback(
    (initialFolder?: string) => {
      dialogReturnFocusRef.current = initialFolder
        ? { type: "row", key: fileRowKey(initialFolder) }
        : null;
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
      dialogReturnFocusRef.current = initialFolder
        ? { type: "row", key: fileRowKey(initialFolder) }
        : null;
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
      const key = fileRowKey(entry.path);
      dialogReturnFocusRef.current = fileTreeFocusControlRef.current?.hasRow(
        key,
      )
        ? { type: "row", key }
        : { type: "document" };
      setRenameTarget(entry);
      if (treeScanTruncated) {
        void scanFoldersForPicker();
      }
    },
    [treeScanTruncated, scanFoldersForPicker],
  );

  const openDeleteDialog = useCallback((entry: FileEntry) => {
    const key = fileRowKey(entry.path);
    dialogReturnFocusRef.current = fileTreeFocusControlRef.current?.hasRow(key)
      ? { type: "row", key }
      : { type: "document" };
    setDeleteTarget(entry);
  }, []);

  const openSaveScratchpadDialog = useCallback(() => {
    setSaveScratchpadOpen(true);
    if (treeScanTruncated) {
      void scanFoldersForPicker();
    }
  }, [treeScanTruncated, scanFoldersForPicker]);

  const handleOpenFileTracked = useCallback(
    (entry: FileEntry, options?: OpenFileOptions) => {
      inspector.clearFocusedColumn();
      if (entry.kind === "data") {
        inspector.handleSelectSource({ kind: "file", entry });
      }
      tabsState.handleOpenFile(entry, options);
    },
    [inspector, tabsState],
  );

  const handleSelectSourceTracked = useCallback(
    (source: SelectedSource) => {
      recordRecentItem(
        source.kind === "file"
          ? `file:${source.entry.path}`
          : `table:${source.name}`,
      );
      inspector.handleSelectSource(source);
    },
    [recordRecentItem, inspector],
  );

  const handleRegisterFocusCellFrame = useCallback(
    (
      fn:
        | ((cellId: string | null, options?: FocusCellFrameOptions) => void)
        | null,
    ) => {
      focusCellFrameRef.current = fn;
    },
    [],
  );

  // Prune collapsed output entries and saved document focus refs for tabs that have been closed.
  useEffect(() => {
    const openIds = new Set(tabsState.tabs.map((t) => t.id));
    for (const id of lastDocumentFocusByTabRef.current.keys()) {
      if (!openIds.has(id)) {
        lastDocumentFocusByTabRef.current.delete(id);
      }
    }
    setCollapsedOutputsByTab((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => openIds.has(id))) {
        return prev;
      }
      const next: Record<string, ReadonlySet<string>> = {};
      for (const id of keys) {
        if (openIds.has(id)) {
          next[id] = prev[id]!;
        }
      }
      return next;
    });
  }, [tabsState.tabs]);

  const handleToggleCollapseOutput = useCallback(
    (tabId: string, cellId: string) => {
      setCollapsedOutputsByTab((prev) => {
        const cur = prev[tabId];
        const nextSet = new Set(cur ?? []);
        if (nextSet.has(cellId)) {
          nextSet.delete(cellId);
        } else {
          nextSet.add(cellId);
        }
        return { ...prev, [tabId]: nextSet };
      });
    },
    [],
  );

  const expandCellOutput = useCallback((tabId: string, cellId: string) => {
    setCollapsedOutputsByTab((prev) => {
      const cur = prev[tabId];
      if (!cur || !cur.has(cellId)) {
        return prev;
      }
      const nextSet = new Set(cur);
      nextSet.delete(cellId);
      return { ...prev, [tabId]: nextSet };
    });
  }, []);

  const handleRunCellWithExpand = useCallback(
    (tabId: string, cellId: string) => {
      expandCellOutput(tabId, cellId);
      inspector.handleRunCellWithInspector(tabId, cellId);
    },
    [expandCellOutput, inspector],
  );

  const handleRunStatementAtCursorWithExpand = useCallback(
    (tabId: string, target: string | "script") => {
      tabsState.handleDismissLargeDataWarning(tabId);
      if (target !== "script") {
        expandCellOutput(tabId, target);
      }
      inspector.handleRunStatementAtCursorWithInspector(tabId, target);
    },
    [tabsState, expandCellOutput, inspector],
  );

  const handleRunCellAndBelowWithExpand = useCallback(
    (tabId: string, cellId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const targetIndex = tab
        ? tab.cells.findIndex((c) => c.id === cellId)
        : -1;
      if (tab && targetIndex >= 0) {
        const affectedIds = new Set(
          tab.cells.slice(targetIndex).map((c) => c.id),
        );
        setCollapsedOutputsByTab((prev) => {
          const cur = prev[tabId];
          if (!cur) {
            return prev;
          }
          let changed = false;
          const nextSet = new Set<string>();
          for (const id of cur) {
            if (affectedIds.has(id)) {
              changed = true;
            } else {
              nextSet.add(id);
            }
          }
          if (!changed) {
            return prev;
          }
          if (nextSet.size === 0) {
            const next = { ...prev };
            delete next[tabId];
            return next;
          }
          return { ...prev, [tabId]: nextSet };
        });
      }
      inspector.handleRunCellAndBelowWithInspector(tabId, cellId);
    },
    [tabsRef, inspector],
  );

  const handleRunAllWithExpand = useCallback(
    (tabId: string) => {
      tabsState.handleDismissLargeDataWarning(tabId);
      setCollapsedOutputsByTab((prev) => {
        if (!(tabId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
      inspector.handleRunAllWithInspector(tabId);
    },
    [tabsState, inspector],
  );

  const handleRunScriptWithDismiss = useCallback(
    (tabId: string) => {
      tabsState.handleDismissLargeDataWarning(tabId);
      inspector.handleRunScriptWithInspector(tabId);
    },
    [tabsState, inspector],
  );

  const handlePreviewLargeDataFile = useCallback(
    (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || tab.kind !== "data" || !tab.sourceEntry) {
        return;
      }
      const previewQuery = formatDataFileSnippet(null, tab.sourceEntry.path, {
        preview: true,
      });
      tabsState.handleDismissLargeDataWarning(tabId);
      const handle = editorHandlesRef.current.get(tab.scriptEditorId);
      if (handle) {
        handle.replaceDoc(previewQuery);
      } else {
        editorStateCacheRef.current.delete(tab.scriptEditorId);
        editorDiagnosticsCacheRef.current.delete(tab.scriptEditorId);
        handleScriptChange(tabId, previewQuery);
      }
      inspector.withProfileFocusReset(() => {
        void execution.runScript(tabId, {
          mode: "cell",
          scriptTextOverride: previewQuery,
        });
      })();
    },
    [
      tabsRef,
      tabsState,
      editorHandlesRef,
      editorStateCacheRef,
      editorDiagnosticsCacheRef,
      handleScriptChange,
      inspector,
      execution,
    ],
  );

  const handleRunLargeDataFile = useCallback(
    (tabId: string) => {
      tabsState.handleDismissLargeDataWarning(tabId);
      inspector.handleRunScriptWithInspector(tabId);
    },
    [tabsState, inspector],
  );

  const handleClearCellOutputWithExpand = useCallback(
    (tabId: string, cellId: string) => {
      expandCellOutput(tabId, cellId);
      inspector.handleClearCellOutput(tabId, cellId);
    },
    [expandCellOutput, inspector],
  );

  // When Quick Open or Command Palette opens on a truncated workspace tree, trigger deeper scan
  // outside state updater functions so React StrictMode double-invocations stay pure.
  useEffect(() => {
    if (
      (activeOverlay === "quick-open" ||
        activeOverlay === "command-palette") &&
      treeScanTruncated
    ) {
      void scanFoldersForPicker();
    }
  }, [activeOverlay, treeScanTruncated, scanFoldersForPicker]);

  // Centralized overlay transitions preserve the pre-overlay focused element across direct
  // overlay-to-overlay switches (`Cmd+P` <-> `Cmd+K`, `?` -> `Cmd+K`, Palette -> Quick Open)
  // and prevent an outgoing modal's delayed `onCloseAutoFocus` from bouncing focus.
  const setOverlay = useCallback(
    (
      nextOrUpdater:
        | ActiveShortcutOverlay
        | ((cur: ActiveShortcutOverlay) => ActiveShortcutOverlay),
    ) => {
      const prev = activeOverlayRef.current;
      const next =
        typeof nextOrUpdater === "function"
          ? nextOrUpdater(prev)
          : nextOrUpdater;
      if (prev === null && next !== null) {
        const active = document.activeElement;
        overlayReturnFocusRef.current =
          active instanceof HTMLElement && active !== document.body
            ? active
            : null;
      }
      activeOverlayRef.current = next;
      setActiveOverlay(next);
    },
    [],
  );

  const handleOverlayCloseAutoFocus = useCallback(
    (event: Event, skipRestore: boolean) => {
      event.preventDefault();
      // Another shortcut overlay is now active; keep `overlayReturnFocusRef` intact and do not bounce focus.
      if (activeOverlayRef.current !== null) {
        return;
      }
      const prevEl = overlayReturnFocusRef.current;
      overlayReturnFocusRef.current = null;
      if (skipRestore) {
        return;
      }
      if (prevEl && prevEl.isConnected) {
        prevEl.focus();
      } else if (prevEl && !prevEl.isConnected) {
        returnFocusToActiveDocument();
      }
    },
    [returnFocusToActiveDocument],
  );

  const openQuickOpen = useCallback(() => {
    setOverlay("quick-open");
  }, [setOverlay]);

  const toggleQuickOpen = useCallback(() => {
    setOverlay((cur) => (cur === "quick-open" ? null : "quick-open"));
  }, [setOverlay]);

  const openCommandPalette = useCallback(() => {
    setOverlay("command-palette");
  }, [setOverlay]);

  const toggleCommandPalette = useCallback(() => {
    setOverlay((cur) => (cur === "command-palette" ? null : "command-palette"));
  }, [setOverlay]);

  const openShortcutsSheet = useCallback(() => {
    setOverlay("shortcuts");
  }, [setOverlay]);

  // Global keyboard shortcuts (Cmd/Ctrl+K, Cmd/Ctrl+Shift+P, Cmd/Ctrl+P, Cmd/Ctrl+B,
  // Cmd/Ctrl+Shift+B, Cmd/Ctrl+Shift+E, Cmd/Ctrl+S, Cmd/Ctrl+Shift+Enter, Cmd/Ctrl+., Alt+W, Alt+N, ?)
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
    activeOverlay,
    onToggleLeftPane: handleToggleLeftPane,
    onToggleRightPane: inspector.handleToggleRightPane,
    onFocusFileExplorer: handleFocusFileExplorer,
    onSave: () => {
      tabsState.handleSaveActiveTab({
        canSaveScratchpad:
          connection.status === "ready" &&
          connection.info.capabilities.workspaceFiles,
        onOpenSaveScratchpad: openSaveScratchpadDialog,
      });
    },
    onRunAll: () => handleRunAllWithExpand(tabsState.activeTabIdRef.current),
    onCancelRun: () => {
      execution.cancelTabRuns(tabsState.activeTabIdRef.current);
    },
    onOpenCommandPalette: toggleCommandPalette,
    onOpenQuickOpen: toggleQuickOpen,
    onOpenShortcutsSheet: openShortcutsSheet,
    onCloseActiveTab: () => {
      const active = tabsRef.current.find(
        (t) => t.id === tabsState.activeTabIdRef.current,
      );
      if (!active || active.pinned) {
        return;
      }
      inspector.clearFocusedColumn();
      void tabsState.handleCloseTab(active.id);
    },
    onNewScratchpad: () => {
      inspector.clearFocusedColumn();
      tabsState.handleNewScratchpad();
    },
  });

  // Outline & Scope payloads for the active tab (M4-17)
  const activeTabForInspector = tabsState.activeTab;
  const activeTabCheckState =
    liveCheck.checkByTabId[activeTabForInspector.id] ?? EMPTY_TAB_CHECK_STATE;
  const activeTabOutputsForOutline =
    execution.outputsByTabId[activeTabForInspector.id];

  const activeCellIndex = useMemo(() => {
    if (!isNotebookTab(activeTabForInspector)) {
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
      activeTabForInspector.largeFileGate
    ) {
      return [];
    }
    if (activeTabForInspector.kind === "markdown") {
      return extractNotebookOutline([
        {
          id: activeTabForInspector.scriptEditorId,
          kind: "markdown",
          text: activeTabForInspector.scriptText,
        },
      ]);
    }
    if (!isNotebookTab(activeTabForInspector)) {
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
    activeTabForInspector.largeFileGate,
    activeTabForInspector.kind,
    activeTabForInspector.cells,
    activeTabForInspector.scriptEditorId,
    activeTabForInspector.scriptText,
    activeTabOutputsForOutline,
    activeTabCheckState.diagnosticsByCellId,
  ]);

  const scriptOutlineItems = useMemo(() => {
    if (
      !inspector.rightOpen ||
      inspector.inspectorTab !== "outline" ||
      activeTabForInspector.largeFileGate ||
      !isDataScriptSingleEditorTab({ kind: activeTabForInspector.kind })
    ) {
      return [];
    }
    return extractScriptOutline(activeTabForInspector.scriptText);
  }, [
    inspector.rightOpen,
    inspector.inspectorTab,
    activeTabForInspector.largeFileGate,
    activeTabForInspector.kind,
    activeTabForInspector.scriptText,
  ]);

  const scopeContextLabel =
    activeTabForInspector.kind === "text"
      ? "text file"
      : activeTabForInspector.kind === "markdown"
        ? "Markdown file"
        : activeTabForInspector.kind === "script"
          ? "script"
          : activeTabForInspector.kind === "data"
            ? "data view"
            : activeCellIndex >= 0
              ? `cell ${activeCellIndex + 1}`
              : "notebook";

  const scopeLets = useMemo(() => {
    if (isNonDataScriptTab(activeTabForInspector)) {
      return [];
    }
    if (isDataScriptSingleEditorTab({ kind: activeTabForInspector.kind })) {
      return activeTabCheckState.scriptInScopeLets;
    }
    if (!activeCell || activeCell.kind !== "datascript") {
      return [];
    }
    return activeTabCheckState.inScopeLetsByCellId[activeCell.id] ?? [];
  }, [activeTabForInspector.kind, activeTabCheckState, activeCell]);

  const scopeCheckStale =
    !isNonDataScriptTab(activeTabForInspector) &&
    !activeTabForInspector.loading &&
    !activeTabForInspector.largeFileGate &&
    activeTabForInspector.loadError === null &&
    !canApplySuggestionForTab(activeTabForInspector, activeTabCheckState);

  const openFilePaths = useMemo(() => {
    const paths = new Set<string>();
    for (const t of tabsState.tabs) {
      const displayPath = getTabDisplayPath(t);
      if (displayPath) {
        paths.add(displayPath);
      }
    }
    return paths;
  }, [tabsState.tabs]);

  // All manageable entries (`.dsnb`, `.ds`, folders) for Command Palette's Rename/Delete pickers.
  const manageableEntries = useMemo(() => {
    const seen = new Set<string>();
    const list: FileEntry[] = [];
    const visit = (dir: string) => {
      const entries = tree.entriesByDir[dir];
      if (!entries) {
        return;
      }
      for (const entry of entries) {
        if (
          entry.kind === "directory" ||
          entry.kind === "notebook" ||
          entry.kind === "script"
        ) {
          if (!seen.has(entry.path)) {
            seen.add(entry.path);
            list.push(entry);
          }
        }
        if (entry.kind === "directory") {
          visit(entry.path);
        }
      }
    };
    visit("");
    list.sort((a, b) => a.path.localeCompare(b.path));
    return list;
  }, [tree.entriesByDir]);

  const activeFileEntry = useMemo(() => {
    if (
      !activeTabForInspector.path ||
      (activeTabForInspector.kind !== "notebook" &&
        activeTabForInspector.kind !== "script")
    ) {
      return null;
    }
    const found = manageableEntries.find(
      (e) => e.path === activeTabForInspector.path,
    );
    if (found) {
      return found;
    }
    return {
      name: activeTabForInspector.title,
      path: activeTabForInspector.path,
      kind:
        activeTabForInspector.kind === "script"
          ? ("script" as const)
          : ("notebook" as const),
      sizeBytes: 0,
      isHidden: activeTabForInspector.path
        .split("/")
        .some((seg) => seg.startsWith(".")),
    };
  }, [activeTabForInspector, manageableEntries]);

  const activeTabCollapsedOutputs =
    collapsedOutputsByTab[activeTabForInspector.id];
  const activeCellOutput =
    activeCell && activeCell.kind === "datascript"
      ? (activeTabOutputsForOutline?.[activeCell.id] ?? null)
      : null;
  const activeCellLiveDiagnostics =
    activeCell && activeCell.kind === "datascript"
      ? (activeTabCheckState.diagnosticsByCellId[activeCell.id] ?? [])
      : [];
  const activeCellHasClearableOutput = activeCellOutput !== null;
  const activeCellHasCollapsibleOutput = hasCollapsibleCellOutput(
    activeCellOutput,
    activeCellLiveDiagnostics,
  );
  const activeCellOutputCollapsed = Boolean(
    activeCell &&
      activeCellHasCollapsibleOutput &&
      activeTabCollapsedOutputs?.has(activeCell.id),
  );

  const canCloseOtherTabs =
    getClosableOtherTabIds(tabsState.tabs, activeTabForInspector.id).length > 0;
  const canCloseUnpinnedTabs =
    !canReplaceInitialScratchpad(tabsState.tabs) &&
    getClosableUnpinnedTabIds(tabsState.tabs).length > 0;

  const workspaceFilesCapability =
    connection.status === "ready" &&
    connection.info.capabilities.workspaceFiles;
  const outputCacheCapability =
    connection.status === "ready" &&
    connection.info.capabilities.outputCache !== false &&
    typeof runtime.clearCachedOutputs === "function";

  const handleClearOutputCache = useCallback(() => {
    if (typeof runtime.clearCachedOutputs !== "function") {
      return;
    }
    void runtime
      .clearCachedOutputs()
      .then((res) => {
        execution.clearCachedOutputsInMemory();
        if (res.clearedEntries > 0) {
          const suffix =
            res.clearedEntries === 1
              ? "1 cached entry"
              : `${res.clearedEntries} cached entries`;
          showToast(`Cleared local output cache (${suffix}).`, "success");
        } else {
          showToast("Local output cache is already empty.", "info");
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`Failed to clear local output cache: ${msg}`, "error");
      });
  }, [runtime, execution, showToast]);

  const workspaceCommands = useMemo(
    () =>
      buildWorkspaceCommands({
        activeTab: activeTabForInspector,
        tabs: tabsState.tabs,
        activeCell,
        activeCellIndex,
        activeCellHasCollapsibleOutput,
        activeCellHasClearableOutput,
        activeCellOutputCollapsed,
        isActiveTabRunning: execution.isTabRunning(activeTabForInspector.id),
        workspaceFilesEnabled: workspaceFilesCapability,
        fileManagementEnabled: fileManagement.canManageFiles,
        outputCacheEnabled: outputCacheCapability,
        hasManageableEntries: manageableEntries.length > 0,
        showHidden: tree.showHidden,
        hasExpandedDirs: tree.expandedDirs.size > 0,
        canCloseOtherTabs,
        canCloseUnpinnedTabs,
        hasCellClipboard: tabsState.cellClipboard !== null,
        canUndoCellStructure: tabsState.canUndoCellStructure(
          activeTabForInspector.id,
        ),
        resolvedTheme,
        leftOpen,
        rightOpen: inspector.rightOpen,
        onOpenQuickOpen: openQuickOpen,
        onNewNotebook: () => openNewNotebookDialog(),
        onNewScratchpad: () => {
          inspector.clearFocusedColumn();
          tabsState.handleNewScratchpad();
        },
        onNewFolder: () => openNewFolderDialog(),
        onRenameActiveFile: () => {
          if (activeFileEntry) {
            openRenameDialog(activeFileEntry);
          }
        },
        onDeleteActiveFile: () => {
          if (activeFileEntry) {
            openDeleteDialog(activeFileEntry);
          }
        },
        onSave: () => {
          tabsState.handleSaveActiveTab({
            canSaveScratchpad: workspaceFilesCapability,
            onOpenSaveScratchpad: openSaveScratchpadDialog,
          });
        },
        onToggleHidden: tree.handleToggleHidden,
        onCollapseAllFolders: tree.handleCollapseAll,
        onCloseActiveTab: () => {
          if (activeTabForInspector.pinned) {
            return;
          }
          inspector.clearFocusedColumn();
          void tabsState.handleCloseTab(activeTabForInspector.id);
        },
        onTogglePinActiveTab: () =>
          tabsState.handleTogglePinTab(activeTabForInspector.id),
        onCloseOtherTabs: () => {
          inspector.clearFocusedColumn();
          void tabsState.handleCloseOtherTabs(activeTabForInspector.id);
        },
        onCloseUnpinnedTabs: () => {
          inspector.clearFocusedColumn();
          void tabsState.handleCloseUnpinnedTabs();
        },
        onSelectNextTab: () => {
          const idx = tabsState.tabs.findIndex(
            (t) => t.id === activeTabForInspector.id,
          );
          const next = tabsState.tabs[(idx + 1) % tabsState.tabs.length];
          if (next) {
            inspector.clearFocusedColumn();
            tabsState.handleSelectTab(next.id);
          }
        },
        onSelectPrevTab: () => {
          const idx = tabsState.tabs.findIndex(
            (t) => t.id === activeTabForInspector.id,
          );
          const prev =
            tabsState.tabs[
              (idx - 1 + tabsState.tabs.length) % tabsState.tabs.length
            ];
          if (prev) {
            inspector.clearFocusedColumn();
            tabsState.handleSelectTab(prev.id);
          }
        },
        onRunActiveCellOrScript: () => {
          if (isNonDataScriptTab(activeTabForInspector)) {
            return;
          }
          if (isDataScriptSingleEditorTab(activeTabForInspector)) {
            handleRunScriptWithDismiss(activeTabForInspector.id);
          } else if (activeCell) {
            if (activeCell.kind === "markdown") {
              tabsState.handleSetCellEditing(
                activeTabForInspector.id,
                activeCell.id,
                false,
              );
            } else {
              handleRunCellWithExpand(activeTabForInspector.id, activeCell.id);
            }
          }
        },
        onRunCellAndAdvance: () => {
          if (!activeCell || activeCellIndex < 0) {
            return;
          }
          if (activeCell.kind === "markdown") {
            tabsState.handleSetCellEditing(
              activeTabForInspector.id,
              activeCell.id,
              false,
            );
          } else {
            handleRunCellWithExpand(activeTabForInspector.id, activeCell.id);
          }
          const nextCell = activeTabForInspector.cells[activeCellIndex + 1];
          if (!nextCell) {
            tabsState.handleAddCell(
              activeTabForInspector.id,
              "datascript",
              activeCellIndex,
            );
          } else {
            inspector.handleFocusCellWithInspector(
              activeTabForInspector.id,
              nextCell.id,
            );
            if (nextCell.kind === "datascript") {
              tabsState.requestEditorFocus(nextCell.id);
            } else {
              focusCellFrameRef.current?.(nextCell.id);
            }
          }
        },
        onRunStatementAtCursor: () => {
          if (isNonDataScriptTab(activeTabForInspector)) {
            return;
          }
          if (isDataScriptSingleEditorTab(activeTabForInspector)) {
            handleRunStatementAtCursorWithExpand(
              activeTabForInspector.id,
              "script",
            );
          } else if (activeCell && activeCell.kind === "datascript") {
            handleRunStatementAtCursorWithExpand(
              activeTabForInspector.id,
              activeCell.id,
            );
          }
        },
        onRunCellAndBelow: () => {
          if (activeCell && activeCell.kind === "datascript") {
            handleRunCellAndBelowWithExpand(
              activeTabForInspector.id,
              activeCell.id,
            );
          }
        },
        onRunAll: () => handleRunAllWithExpand(activeTabForInspector.id),
        onCancelRun: () => execution.cancelTabRuns(activeTabForInspector.id),
        onClearOutputCache: handleClearOutputCache,
        onToggleCollapseOutput: () => {
          if (activeCell && activeCell.kind === "datascript") {
            handleToggleCollapseOutput(activeTabForInspector.id, activeCell.id);
          }
        },
        onClearCellOutput: () => {
          if (activeCell && activeCell.kind === "datascript") {
            handleClearCellOutputWithExpand(
              activeTabForInspector.id,
              activeCell.id,
            );
          }
        },
        onInsertDataScriptAbove: () => {
          tabsState.handleAddCell(
            activeTabForInspector.id,
            "datascript",
            activeCellIndex >= 0 ? activeCellIndex - 1 : -1,
          );
        },
        onInsertDataScriptBelow: () => {
          tabsState.handleAddCell(
            activeTabForInspector.id,
            "datascript",
            activeCellIndex >= 0 ? activeCellIndex : undefined,
          );
        },
        onInsertMarkdownAbove: () => {
          tabsState.handleAddCell(
            activeTabForInspector.id,
            "markdown",
            activeCellIndex >= 0 ? activeCellIndex - 1 : -1,
          );
        },
        onInsertMarkdownBelow: () => {
          tabsState.handleAddCell(
            activeTabForInspector.id,
            "markdown",
            activeCellIndex >= 0 ? activeCellIndex : undefined,
          );
        },
        onMoveCellUp: () => {
          if (activeCell && activeCellIndex > 0) {
            tabsState.handleMoveCell(
              activeTabForInspector.id,
              activeCellIndex,
              activeCellIndex - 1,
            );
            focusCellFrameRef.current?.(activeCell.id, { defer: true });
          }
        },
        onMoveCellDown: () => {
          if (
            activeCell &&
            activeCellIndex >= 0 &&
            activeCellIndex < activeTabForInspector.cells.length - 1
          ) {
            tabsState.handleMoveCell(
              activeTabForInspector.id,
              activeCellIndex,
              activeCellIndex + 1,
            );
            focusCellFrameRef.current?.(activeCell.id, { defer: true });
          }
        },
        onConvertToMarkdown: () => {
          if (activeCell) {
            tabsState.handleConvertCellKind(
              activeTabForInspector.id,
              activeCell.id,
              "markdown",
            );
          }
        },
        onConvertToDataScript: () => {
          if (activeCell) {
            tabsState.handleConvertCellKind(
              activeTabForInspector.id,
              activeCell.id,
              "datascript",
            );
          }
        },
        onCutCell: () => {
          if (activeCell) {
            const nextId = tabsState.handleCutCell(
              activeTabForInspector.id,
              activeCell.id,
            );
            focusCellFrameRef.current?.(nextId, { defer: true });
          }
        },
        onCopyCell: () => {
          if (activeCell) {
            const copiedKind = tabsState.handleCopyCell(
              activeTabForInspector.id,
              activeCell.id,
            );
            if (copiedKind) {
              showToast(
                copiedKind === "markdown"
                  ? "Copied Markdown cell."
                  : "Copied DataScript cell.",
              );
            }
          }
        },
        onPasteCell: () => {
          const pastedId = tabsState.handlePasteCell(
            activeTabForInspector.id,
            activeCellIndex >= 0 ? activeCellIndex : undefined,
            { focusMode: "frame" },
          );
          if (pastedId) {
            focusCellFrameRef.current?.(pastedId, { defer: true });
          }
        },
        onDeleteCell: () => {
          if (activeCell) {
            const nextId = tabsState.handleDeleteCell(
              activeTabForInspector.id,
              activeCell.id,
            );
            focusCellFrameRef.current?.(nextId, { defer: true });
          }
        },
        onUndoCellStructure: () => {
          const res = tabsState.handleUndoCellStructure(
            activeTabForInspector.id,
          );
          if (res) {
            focusCellFrameRef.current?.(res.focusCellId, { defer: true });
          }
        },
        onEnterCommandMode: () => {
          if (activeCell) {
            if (activeCell.kind === "markdown" && activeCell.editing) {
              tabsState.handleSetCellEditing(
                activeTabForInspector.id,
                activeCell.id,
                false,
              );
            }
            focusCellFrameRef.current?.(activeCell.id);
          }
        },
        onEnterEditMode: () => {
          if (activeCell) {
            if (activeCell.kind === "markdown" && !activeCell.editing) {
              tabsState.handleSetCellEditing(
                activeTabForInspector.id,
                activeCell.id,
                true,
              );
            } else {
              tabsState.requestEditorFocus(activeCell.id);
            }
          }
        },
        onToggleLeftPane: handleToggleLeftPane,
        onToggleRightPane: inspector.handleToggleRightPane,
        onFocusFileExplorer: handleFocusFileExplorer,
        onShowInspectorProfile: () => {
          if (!inspector.rightOpen) {
            inspector.handleToggleRightPane();
          }
          inspector.setInspectorTab("inspector");
        },
        onShowInspectorOutline: () => {
          if (!inspector.rightOpen) {
            inspector.handleToggleRightPane();
          }
          inspector.setInspectorTab("outline");
        },
        onShowInspectorScope: () => {
          if (!inspector.rightOpen) {
            inspector.handleToggleRightPane();
          }
          inspector.setInspectorTab("scope");
        },
        onToggleTheme: handleToggleTheme,
        onOpenShortcutsSheet: openShortcutsSheet,
      }),
    [
      activeTabForInspector,
      tabsState,
      activeCell,
      activeCellIndex,
      activeCellHasCollapsibleOutput,
      activeCellHasClearableOutput,
      activeCellOutputCollapsed,
      execution,
      workspaceFilesCapability,
      fileManagement.canManageFiles,
      outputCacheCapability,
      handleClearOutputCache,
      manageableEntries.length,
      tree.showHidden,
      tree.expandedDirs.size,
      tree.handleToggleHidden,
      tree.handleCollapseAll,
      canCloseOtherTabs,
      canCloseUnpinnedTabs,
      resolvedTheme,
      leftOpen,
      inspector,
      openQuickOpen,
      openNewNotebookDialog,
      openNewFolderDialog,
      activeFileEntry,
      openRenameDialog,
      openDeleteDialog,
      openSaveScratchpadDialog,
      handleRunCellWithExpand,
      handleRunScriptWithDismiss,
      handleRunStatementAtCursorWithExpand,
      handleRunCellAndBelowWithExpand,
      handleRunAllWithExpand,
      handleToggleCollapseOutput,
      handleClearCellOutputWithExpand,
      handleToggleTheme,
      handleToggleLeftPane,
      handleFocusFileExplorer,
      openShortcutsSheet,
      showToast,
    ],
  );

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
            activeFilePath={getTabDisplayPath(activeTab)}
            selectedSource={inspector.selectedSource}
            hostTables={info.hostTables}
            lastFocusedKey={treeLastFocusedKey}
            onLastFocusedKeyChange={setTreeLastFocusedKey}
            pendingFocusNonce={pendingTreeFocusNonce}
            onConsumePendingFocus={handleConsumePendingTreeFocus}
            onToggleDir={tree.handleToggleDir}
            onCollapseAll={tree.handleCollapseAll}
            onToggleHidden={tree.handleToggleHidden}
            onNewNotebook={openNewNotebookDialog}
            onNewFolder={openNewFolderDialog}
            onRequestRename={openRenameDialog}
            onRequestDelete={openDeleteDialog}
            onRetryLoad={() => void tree.scanWorkspaceTree()}
            onOpenFile={handleOpenFileTracked}
            onSelectSource={handleSelectSourceTracked}
            onInsertHostTable={handleInsertHostTableKeepingMode}
            onEscapeTree={returnFocusToActiveDocument}
            onRegisterFocusControl={handleRegisterFocusTreeControl}
            onOpenQuickOpen={openQuickOpen}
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
          onRunAll={
            isNonDataScriptTab(activeTab) || Boolean(activeTab.largeFileGate)
              ? undefined
              : () => handleRunAllWithExpand(activeTab.id)
          }
          onCancelActiveTab={() => execution.cancelTabRuns(activeTab.id)}
          onToggleLeft={handleToggleLeftPane}
          onToggleRight={inspector.handleToggleRightPane}
          onToggleTheme={handleToggleTheme}
          onOpenCommandPalette={openCommandPalette}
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
          exportFormats={
            info.capabilities.streamingExport
              ? info.capabilities.exportFormats
              : []
          }
          cellExport={cellExport}
          editorStateCache={tabsState.editorStateCacheRef.current}
          editorDiagnosticsCache={tabsState.editorDiagnosticsCacheRef.current}
          scrollTopCache={tabsState.scrollTopCacheRef.current}
          scrollContainerRef={tabsState.canvasScrollRef}
          collapsedOutputCellIds={collapsedOutputsByTab[activeTab.id]}
          resolvingConflict={
            conflict.resolvingConflictByTab[activeTab.id] ?? null
          }
          onRegisterEditorHandle={tabsState.handleRegisterEditorHandle}
          onRegisterFocusCellFrame={handleRegisterFocusCellFrame}
          onRegisterFocusTabContent={handleRegisterFocusTabContent}
          onDocumentFocus={handleDocumentFocus}
          onCellChange={tabsState.handleCellChange}
          onScriptChange={tabsState.handleScriptChange}
          onFocusCell={inspector.handleFocusCellWithInspector}
          onAddCell={tabsState.handleAddCell}
          onDeleteCell={tabsState.handleDeleteCell}
          onMoveCell={tabsState.handleMoveCell}
          onConvertCellKind={tabsState.handleConvertCellKind}
          onCopyCell={tabsState.handleCopyCell}
          onCutCell={tabsState.handleCutCell}
          onPasteCell={tabsState.handlePasteCell}
          onUndoCellStructure={tabsState.handleUndoCellStructure}
          onToggleCollapseOutput={handleToggleCollapseOutput}
          onOpenShortcutsSheet={openShortcutsSheet}
          onSetCellEditing={tabsState.handleSetCellEditing}
          onSetMarkdownEditing={tabsState.handleSetMarkdownEditing}
          onApplyFix={handleApplyFix}
          onJumpToSpan={handleJumpToSpan}
          onJumpToSpanFromRun={handleJumpToSpanFromRun}
          onRunCell={handleRunCellWithExpand}
          onRunStatementAtCursor={handleRunStatementAtCursorWithExpand}
          onRunCellAndBelow={handleRunCellAndBelowWithExpand}
          onRunScript={handleRunScriptWithDismiss}
          onCancelRun={execution.cancelTarget}
          onClearCellOutput={handleClearCellOutputWithExpand}
          onSortInQuery={handleSortInQuery}
          onVisualizeQuery={handleVisualizeQuery}
          onInspectColumn={inspector.handleInspectColumn}
          onActiveSubTabChange={inspector.handleActiveSubTabChange}
          onChangeRowLimit={handleChangeRowLimit}
          onGridFullscreenChange={setGridFullscreenOpen}
          onPreviewDataFile={snippets.handlePreviewDataFile}
          onDismissQuickPreview={tabsState.handleDismissQuickPreview}
          onReloadFromDisk={(id) => {
            void conflict.handleReloadFromDisk(id).then((reloaded) => {
              if (!reloaded) {
                return;
              }
              tabsState.clearCellUndoHistory(id);
              setCollapsedOutputsByTab((prev) => {
                if (!(id in prev)) {
                  return prev;
                }
                const next = { ...prev };
                delete next[id];
                return next;
              });
            });
          }}
          onOverwriteDisk={(id) => void conflict.handleOverwriteDisk(id)}
          onRetrySave={(id) => void conflict.handleRetrySave(id)}
          onRetryLoad={tabsState.handleRetryLoad}
          onRetryCheck={liveCheck.triggerImmediateCheck}
          onConfirmOpenLargeFile={tabsState.handleConfirmOpenLargeFile}
          onRecheckTooLargeFile={tabsState.handleRecheckTooLargeFile}
          onCloseTab={(id) => {
            inspector.clearFocusedColumn();
            void tabsState.handleCloseTab(id);
          }}
          onPreviewLargeDataFile={handlePreviewLargeDataFile}
          onRunLargeDataFile={handleRunLargeDataFile}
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
              activeTab.loading ||
              activeTab.loadError !== null ||
              Boolean(activeTab.largeFileGate) ||
              isNonDataScriptTab(activeTab)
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
          dialogReturnFocusRef.current = null;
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
          const hadVisibleRow =
            fileTreeFocusControlRef.current?.hasRow(fileRowKey(entry.path)) ??
            false;
          const renamed = await fileManagement.handleRenameEntry(
            entry,
            targetPath,
          );
          dialogReturnFocusRef.current = hadVisibleRow
            ? { type: "row", key: fileRowKey(renamed.path) }
            : { type: "document" };
        }}
        onCloseAutoFocus={handleDialogCloseAutoFocus}
      />

      <ConfirmDeleteDialog
        entry={deleteTarget}
        affectedTabs={
          deleteTarget ? fileManagement.getAffectedOpenTabs(deleteTarget) : []
        }
        onClose={() => setDeleteTarget(null)}
        onConfirmDelete={async (entry) => {
          const hadVisibleRow =
            fileTreeFocusControlRef.current?.hasRow(fileRowKey(entry.path)) ??
            false;
          const nextFocusKey = hadVisibleRow
            ? (fileTreeFocusControlRef.current?.getNextFocusAfterDelete(
                entry.path,
                entry.kind === "directory",
              ) ?? null)
            : null;
          await fileManagement.handleDeleteEntry(entry);
          dialogReturnFocusRef.current = hadVisibleRow
            ? nextFocusKey !== null
              ? { type: "row", key: nextFocusKey }
              : { type: "fallback" }
            : { type: "document" };
        }}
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

      {/* Quick Open (Cmd/Ctrl+P), Command Palette (Cmd/Ctrl+K) & Keyboard Shortcuts (?) */}
      <QuickOpenModal
        open={activeOverlay === "quick-open"}
        onOpenChange={(nextOpen) =>
          setOverlay((cur) =>
            nextOpen ? "quick-open" : cur === "quick-open" ? null : cur,
          )
        }
        entriesByDir={tree.entriesByDir}
        hostTables={info.hostTables}
        openFilePaths={openFilePaths}
        recentItemKeys={recentItemKeys}
        activeFilePath={activeTab.path}
        showHidden={tree.showHidden}
        treeScanTruncated={tree.treeScanTruncated}
        onOpenFile={handleOpenFileTracked}
        onInsertDataFile={handleInsertDataFileKeepingMode}
        onSelectHostTable={(name) =>
          handleSelectSourceTracked({ kind: "table", name })
        }
        onInsertHostTable={handleInsertHostTableKeepingMode}
        onOverlayCloseAutoFocus={handleOverlayCloseAutoFocus}
      />

      <CommandPaletteModal
        open={activeOverlay === "command-palette"}
        onOpenChange={(nextOpen) =>
          setOverlay((cur) =>
            nextOpen
              ? "command-palette"
              : cur === "command-palette"
                ? null
                : cur,
          )
        }
        commands={workspaceCommands}
        manageableEntries={manageableEntries}
        onPickRenameEntry={openRenameDialog}
        onPickDeleteEntry={openDeleteDialog}
        onOverlayCloseAutoFocus={handleOverlayCloseAutoFocus}
      />

      <ShortcutsCheatSheetModal
        open={activeOverlay === "shortcuts"}
        onOpenChange={(nextOpen) =>
          setOverlay((cur) =>
            nextOpen ? "shortcuts" : cur === "shortcuts" ? null : cur,
          )
        }
        onOverlayCloseAutoFocus={handleOverlayCloseAutoFocus}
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
