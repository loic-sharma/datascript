import type { EditorState } from "@codemirror/state";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  CircleAlert,
  Eye,
  FileCode,
  GripVertical,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { DiagnosticCard } from "../components/diagnostics/index.ts";
import { MarkdownEditable } from "../components/markdown/index.ts";
import { cn } from "../components/ui/cn.ts";
import {
  Banner,
  Button,
  EmptyState,
  ExtLabel,
  FileIcon,
  Icon,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Tooltip,
  splitFileExtension,
} from "../components/ui/index.ts";
import type {
  CellDiagnostic,
  CellKind,
  CellSuggestion,
  CellUtf16Span,
  FileEntry,
} from "../runtime/types.ts";
import {
  CodeMirrorEditor,
  type CodeMirrorHandle,
} from "./CodeMirrorEditor.tsx";
import { countDiagnosticsBySeverity } from "./diagnosticMapping.ts";
import { formatBytes, formatDataFileSnippet } from "./paths.ts";
import { resolveDragMove } from "./tabHelpers.ts";
import type { OpenTab } from "./types.ts";
import {
  EMPTY_TAB_CHECK_STATE,
  canApplySuggestionForTab,
  type TabCheckState,
} from "./useLiveCheck.ts";

const EMPTY_CELL_DIAGNOSTICS: readonly CellDiagnostic[] = [];

export interface NotebookCanvasProps {
  tab: OpenTab;
  rootName: string;
  /** Discovered workspace data files for the Scratchpad quick-preview strip. */
  workspaceDataFiles: readonly FileEntry[];
  /** Live check results (`POST /api/check`) for the active tab. */
  checkState?: TabCheckState;
  /** Shared CodeMirror `EditorState` cache across tab switches (preserves undo history). */
  editorStateCache: Map<string, EditorState>;
  /** Shared scroll-top map keyed by tab ID (preserves scroll position across tab switches). */
  scrollTopCache: Map<string, number>;
  /** Optional ref exposing the scrollable canvas container to the parent shell. */
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  /** True while a conflict resolution action (`Reload` / `Overwrite`) is in flight. */
  resolvingConflict: "reload" | "overwrite" | null;
  onRegisterEditorHandle: (
    editorId: string,
    handle: CodeMirrorHandle | null,
  ) => void;
  onCellChange: (tabId: string, cellId: string, nextText: string) => void;
  onScriptChange: (tabId: string, nextText: string) => void;
  onFocusCell: (tabId: string, cellId: string) => void;
  onAddCell: (tabId: string, kind: CellKind, afterIndex?: number) => void;
  onDeleteCell: (tabId: string, cellId: string) => void;
  onMoveCell: (tabId: string, fromIndex: number, toIndex: number) => void;
  onConvertCellKind: (tabId: string, cellId: string, nextKind: CellKind) => void;
  onSetCellEditing: (tabId: string, cellId: string, editing: boolean) => void;
  onApplyFix: (tabId: string, suggestion: CellSuggestion) => void;
  onJumpToSpan: (tabId: string, span: CellUtf16Span) => void;
  onPreviewDataFile: (entry: FileEntry) => void;
  onDismissQuickPreview: (tabId: string) => void;
  onReloadFromDisk: (tabId: string) => void;
  onOverwriteDisk: (tabId: string) => void;
  onRetrySave: (tabId: string) => void;
  onRetryLoad: (tabId: string) => void;
  onRetryCheck?: (tabId: string) => void;
}

interface ActiveDragState {
  readonly cellId: string;
  readonly fromIndex: number;
  readonly dropSlot: number;
}

const DRAG_THRESHOLD_PX = 4;

function InsertDivider({
  alwaysVisible = false,
  hiddenForDrag = false,
  positionLabel,
  onAdd,
  testIdPrefix,
}: {
  alwaysVisible?: boolean;
  hiddenForDrag?: boolean;
  positionLabel: string;
  onAdd: (kind: CellKind) => void;
  testIdPrefix?: string;
}) {
  return (
    <div
      data-testid={testIdPrefix ? `${testIdPrefix}-divider` : "insert-divider"}
      className={cn(
        "group/insert grid grid-cols-[28px_minmax(0,1fr)]",
        alwaysVisible
          ? "mt-1"
          : "-mt-2 mb-2 opacity-0 hover:opacity-100 focus-within:opacity-100 transition-opacity duration-100",
        hiddenForDrag && "invisible pointer-events-none",
      )}
    >
      <span aria-hidden="true" />
      <div className="relative h-6 flex items-center justify-center gap-2">
        <span
          aria-hidden="true"
          className="absolute inset-x-0 top-1/2 h-px bg-border-default group-hover/insert:bg-accent group-focus-within/insert:bg-accent transition-colors duration-100"
        />
        <Button
          variant="secondary"
          size="sm"
          aria-label={`Insert DataScript cell ${positionLabel}`}
          data-testid={testIdPrefix ? `${testIdPrefix}-datascript` : undefined}
          leadingIcon={<Icon icon={Plus} size={12} />}
          onClick={() => onAdd("datascript")}
          className="relative bg-surface-base text-text-secondary hover:text-text-primary"
        >
          DataScript
        </Button>
        <Button
          variant="secondary"
          size="sm"
          aria-label={`Insert Markdown cell ${positionLabel}`}
          data-testid={testIdPrefix ? `${testIdPrefix}-markdown` : undefined}
          leadingIcon={<Icon icon={Plus} size={12} />}
          onClick={() => onAdd("markdown")}
          className="relative bg-surface-base text-text-secondary hover:text-text-primary"
        >
          Markdown
        </Button>
      </div>
    </div>
  );
}

function DropIndicatorLine() {
  return (
    <div
      aria-hidden="true"
      className="relative h-0 pointer-events-none z-20"
    >
      <div className="absolute inset-x-0 -top-2 grid grid-cols-[28px_minmax(0,1fr)]">
        <span />
        <div
          data-testid="cell-drop-indicator"
          className="h-[2px] rounded-full bg-accent"
        />
      </div>
    </div>
  );
}

function DiagnosticStatusSummary({
  diagnostics,
}: {
  diagnostics: readonly CellDiagnostic[];
}) {
  const counts = countDiagnosticsBySeverity(diagnostics);
  if (counts.errors === 0 && counts.warnings === 0) {
    return null;
  }

  return (
    <span
      data-testid="cell-diagnostic-summary"
      className="inline-flex items-center gap-2 font-mono text-[12px] leading-4 tabular-nums select-none"
    >
      {counts.errors > 0 && (
        <span className="inline-flex items-center gap-1 text-error">
          <Icon icon={CircleAlert} size={12} />
          <span>
            {counts.errors} {counts.errors === 1 ? "error" : "errors"}
          </span>
        </span>
      )}
      {counts.warnings > 0 && (
        <span className="inline-flex items-center gap-1 text-warning">
          <Icon icon={AlertTriangle} size={12} />
          <span>
            {counts.warnings} {counts.warnings === 1 ? "warning" : "warnings"}
          </span>
        </span>
      )}
    </span>
  );
}

/**
 * Center pane scrollable document canvas for `.dsnb` notebooks, `.ds` scripts, and Scratchpads.
 * Supports GFM Markdown cells (DOMPurify + CodeMirror), DataScript highlighting (D-026),
 * whole-notebook live checking with inline squiggles & rustc-style diagnostic cards,
 * drag-and-drop & keyboard cell reordering, and per-tab scroll/undo preservation.
 */
export function NotebookCanvas({
  tab,
  rootName,
  workspaceDataFiles,
  checkState = EMPTY_TAB_CHECK_STATE,
  editorStateCache,
  scrollTopCache,
  scrollContainerRef,
  resolvingConflict,
  onRegisterEditorHandle,
  onCellChange,
  onScriptChange,
  onFocusCell,
  onAddCell,
  onDeleteCell,
  onMoveCell,
  onConvertCellKind,
  onSetCellEditing,
  onApplyFix,
  onJumpToSpan,
  onPreviewDataFile,
  onDismissQuickPreview,
  onReloadFromDisk,
  onOverwriteDisk,
  onRetrySave,
  onRetryLoad,
  onRetryCheck,
}: NotebookCanvasProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const restoringScrollRef = useRef(false);
  const cellNodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const dragHandleRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocusHandleCellIdRef = useRef<string | null>(null);

  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  // Keep latest tab/callbacks in refs for window pointer listeners during cell dragging.
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const onMoveCellRef = useRef(onMoveCell);
  onMoveCellRef.current = onMoveCell;

  const setScrollNode = (el: HTMLDivElement | null) => {
    scrollRef.current = el;
    if (scrollContainerRef) {
      scrollContainerRef.current = el;
    }
  };

  // Restore saved scroll position whenever the active tab switches, suppressing browser-clamped
  // scroll events until child CodeMirror editors finish laying out.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    restoringScrollRef.current = true;
    el.scrollTop = scrollTopCache.get(tab.id) ?? 0;
  }, [tab.id, scrollTopCache]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const target = scrollTopCache.get(tab.id) ?? 0;
    if (el.scrollTop !== target) {
      el.scrollTop = target;
    }
    const rafId = requestAnimationFrame(() => {
      if (scrollRef.current && scrollRef.current.scrollTop !== target) {
        scrollRef.current.scrollTop = target;
      }
      restoringScrollRef.current = false;
    });
    return () => {
      cancelAnimationFrame(rafId);
      restoringScrollRef.current = false;
    };
  }, [tab.id, tab.loading, scrollTopCache]);

  // Keep keyboard focus on the moved cell's drag handle after keyboard reordering.
  useEffect(() => {
    const targetId = pendingFocusHandleCellIdRef.current;
    if (!targetId) {
      return;
    }
    pendingFocusHandleCellIdRef.current = null;
    dragHandleRefs.current.get(targetId)?.focus();
  }, [tab.cells]);

  const handleScroll = () => {
    if (restoringScrollRef.current) {
      return;
    }
    const el = scrollRef.current;
    if (el) {
      scrollTopCache.set(tab.id, el.scrollTop);
    }
  };

  const focusCellFrame = useCallback((cellId: string) => {
    // Wait one animation frame so transitioning from edit -> rendered mounts cleanly.
    requestAnimationFrame(() => {
      cellNodeRefs.current.get(cellId)?.focus();
    });
  }, []);

  const handleAdvanceFromCell = useCallback(
    (currentIndex: number) => {
      const currentTab = tabRef.current;
      const nextCell = currentTab.cells[currentIndex + 1];
      if (!nextCell) {
        // At the bottom of the notebook: insert a new DataScript cell and focus it (WEB_UI.md §3).
        onAddCell(currentTab.id, "datascript", currentIndex);
        return;
      }
      onFocusCell(currentTab.id, nextCell.id);
      if (nextCell.kind === "datascript") {
        // Focus the next DataScript cell's CodeMirror editor directly.
        requestAnimationFrame(() => {
          const node = cellNodeRefs.current.get(nextCell.id);
          const cm = node?.querySelector<HTMLElement>(".cm-content");
          if (cm) {
            cm.focus();
          } else {
            node?.focus();
          }
        });
      } else {
        focusCellFrame(nextCell.id);
      }
    },
    [onAddCell, onFocusCell, focusCellFrame],
  );

  // Compute the insertion slot (`0..cells.length`) for a given pointer Y coordinate.
  const computeDropSlot = useCallback((clientY: number): number => {
    const cells = tabRef.current.cells;
    for (let i = 0; i < cells.length; i++) {
      const node = cellNodeRefs.current.get(cells[i]!.id);
      if (!node) {
        continue;
      }
      const rect = node.getBoundingClientRect();
      const midpoint = rect.top + rect.height / 2;
      if (clientY < midpoint) {
        return i;
      }
    }
    return cells.length;
  }, []);

  // Pointer-based drag-and-drop reordering on the 28px cell gutter handle.
  const activeDragCleanupRef = useRef<(() => void) | null>(null);

  // Cancel any in-progress pointer drag if the user switches tabs or unmounts.
  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
    };
  }, [tab.id]);

  const handleDragHandlePointerDown = useCallback(
    (
      e: ReactPointerEvent<HTMLButtonElement>,
      cellId: string,
      fromIndex: number,
    ) => {
      if (e.button !== 0 || tabRef.current.cells.length < 2) {
        return;
      }
      activeDragCleanupRef.current?.();

      const startTabId = tabRef.current.id;
      const startY = e.clientY;
      let started = false;
      let latestDropSlot = fromIndex;

      const onPointerMove = (moveEvent: PointerEvent) => {
        if (tabRef.current.id !== startTabId) {
          finish(false);
          return;
        }
        if (!started) {
          if (Math.abs(moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) {
            return;
          }
          started = true;
          document.body.style.userSelect = "none";
        }
        const liveFromIndex = tabRef.current.cells.findIndex(
          (c) => c.id === cellId,
        );
        if (liveFromIndex === -1) {
          finish(false);
          return;
        }
        const slot = computeDropSlot(moveEvent.clientY);
        latestDropSlot = slot;
        setDragState({ cellId, fromIndex: liveFromIndex, dropSlot: slot });
      };

      const finish = (commit: boolean) => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerCancel);
        window.removeEventListener("keydown", onKeyDown);
        document.body.style.userSelect = "";
        activeDragCleanupRef.current = null;
        setDragState(null);

        if (commit && started) {
          const currentTab = tabRef.current;
          if (currentTab.id !== startTabId) {
            return;
          }
          const move = resolveDragMove(
            currentTab.cells,
            cellId,
            latestDropSlot,
          );
          if (move) {
            onMoveCellRef.current(
              currentTab.id,
              move.fromIndex,
              move.toIndex,
            );
            setLiveAnnouncement(
              `Moved cell to position ${move.toIndex + 1} of ${currentTab.cells.length}.`,
            );
          }
        }
      };

      const onPointerUp = () => finish(true);
      const onPointerCancel = () => finish(false);
      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === "Escape") {
          finish(false);
        }
      };

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerCancel);
      window.addEventListener("keydown", onKeyDown);

      activeDragCleanupRef.current = () => finish(false);
    },
    [computeDropSlot],
  );

  const handleDragHandleKeyDown = useCallback(
    (
      e: ReactKeyboardEvent<HTMLButtonElement>,
      cellId: string,
      index: number,
      total: number,
    ) => {
      if (e.key === "ArrowUp" && index > 0) {
        e.preventDefault();
        pendingFocusHandleCellIdRef.current = cellId;
        onMoveCell(tab.id, index, index - 1);
        setLiveAnnouncement(`Moved cell to position ${index} of ${total}.`);
      } else if (e.key === "ArrowDown" && index < total - 1) {
        e.preventDefault();
        pendingFocusHandleCellIdRef.current = cellId;
        onMoveCell(tab.id, index, index + 1);
        setLiveAnnouncement(
          `Moved cell to position ${index + 2} of ${total}.`,
        );
      }
    },
    [onMoveCell, tab.id],
  );

  const isNotebookLike = tab.kind === "notebook" || tab.kind === "scratchpad";
  const isConflict = tab.saveState?.status === "conflict";
  const isSaveError = tab.saveState?.status === "error";

  const showQuickPreview =
    tab.kind === "scratchpad" &&
    !tab.quickPreviewDismissed &&
    workspaceDataFiles.length > 0 &&
    tab.cells.length === 1 &&
    tab.cells[0]!.kind === "datascript" &&
    tab.cells[0]!.text.trim().length === 0;

  const firstDataFile = workspaceDataFiles[0]?.path;
  const scratchpadPlaceholder = firstDataFile
    ? formatDataFileSnippet(null, firstDataFile, { preview: true })
    : "from 'orders.csv' | take 100";

  const allScriptDiagnostics = [
    ...checkState.scriptDiagnostics,
    ...checkState.unattachedDiagnostics,
  ];
  const scriptDiagCounts = countDiagnosticsBySeverity(allScriptDiagnostics);
  const canApplyFix = canApplySuggestionForTab(tab, checkState);

  return (
    <div
      ref={setScrollNode}
      id={`tabpanel-${tab.id}`}
      role="tabpanel"
      aria-labelledby={`tab-${tab.id}`}
      data-testid="canvas-scroll"
      data-active-tab-id={tab.id}
      onScroll={handleScroll}
      className="flex-1 min-h-0 overflow-y-auto bg-surface-base"
    >
      {/* Screen-reader live region for cell reorder announcements */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      <div className="pt-6 pr-8 pb-12 pl-4">
        <div className="max-w-[1120px] mx-auto">
          {/* 409 Conflict Banner */}
          {isConflict && (
            <div
              data-testid="conflict-banner"
              className={cn("mb-4", isNotebookLike && "ml-7")}
            >
              <Banner
                severity="warning"
                title={`${tab.title} changed on disk.`}
                description="Auto-save is paused, so neither version has been overwritten."
                actions={
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="conflict-reload-button"
                      loading={resolvingConflict === "reload"}
                      disabled={resolvingConflict === "overwrite"}
                      leadingIcon={<Icon icon={RefreshCw} size={12} />}
                      onClick={() => onReloadFromDisk(tab.id)}
                    >
                      Reload from disk
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      tone="danger"
                      data-testid="conflict-overwrite-button"
                      loading={resolvingConflict === "overwrite"}
                      disabled={resolvingConflict === "reload"}
                      onClick={() => onOverwriteDisk(tab.id)}
                    >
                      Overwrite disk
                    </Button>
                  </>
                }
              />
            </div>
          )}

          {/* Terminal Save Error or Auto-save Init Failure Banner */}
          {(isSaveError || Boolean(tab.autoSaveInitError)) && (
            <div
              data-testid="save-error-banner"
              className={cn("mb-4", isNotebookLike && "ml-7")}
            >
              <Banner
                severity="error"
                title={
                  tab.autoSaveInitError
                    ? `Created ${tab.title}, but could not start auto-save.`
                    : `Could not save ${tab.title}.`
                }
                description={
                  tab.autoSaveInitError ??
                  tab.saveState?.error?.message ??
                  "Edits are kept in this tab until saving succeeds."
                }
                actions={
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="retry-save-button"
                    onClick={() => onRetrySave(tab.id)}
                  >
                    Retry now
                  </Button>
                }
              />
            </div>
          )}

          {/* Live check transport/version error banner (if any) */}
          {checkState.checkError && (
            <div
              data-testid="check-error-banner"
              className={cn("mb-4", isNotebookLike && "ml-7")}
            >
              <Banner
                severity="warning"
                title="Live checking unavailable."
                description={checkState.checkError}
                actions={
                  onRetryCheck && (
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="retry-check-button"
                      leadingIcon={<Icon icon={RefreshCw} size={12} />}
                      onClick={() => onRetryCheck(tab.id)}
                    >
                      Retry
                    </Button>
                  )
                }
              />
            </div>
          )}

          {/* File load states */}
          {tab.loading ? (
            <div
              data-testid="document-loading"
              className="py-12 text-center text-[13px] text-text-tertiary"
            >
              Loading {tab.title}…
            </div>
          ) : tab.loadError ? (
            <div className={cn(isNotebookLike && "ml-7")}>
              <Banner
                severity="error"
                title={`Could not open ${tab.title}.`}
                description={tab.loadError}
                actions={
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon={<Icon icon={RefreshCw} size={12} />}
                    onClick={() => onRetryLoad(tab.id)}
                  >
                    Retry
                  </Button>
                }
              />
            </div>
          ) : tab.kind === "script" ? (
            /* Plain `.ds` script editor */
            <div
              data-testid="script-editor-card"
              className={cn(
                "relative rounded-md border bg-surface-raised overflow-hidden transition-[border-color] duration-100 ease-ds",
                scriptDiagCounts.errors > 0
                  ? "border-error-border"
                  : "border-border-default focus-within:border-border-strong",
              )}
            >
              <div className="h-8 flex items-center gap-2 pl-3 pr-2 border-b border-border-subtle">
                <Icon
                  icon={FileCode}
                  size={12}
                  className="text-text-tertiary"
                />
                <span className="font-sans text-[11px] font-medium leading-4 text-text-tertiary">
                  DataScript script
                </span>
                <DiagnosticStatusSummary diagnostics={allScriptDiagnostics} />
              </div>
              <CodeMirrorEditor
                editorId={tab.scriptEditorId}
                initialDoc={tab.scriptText}
                stateCache={editorStateCache}
                ariaLabel={`Script editor for ${tab.title}`}
                language="datascript"
                placeholder="from 'orders.csv' | take 100"
                diagnostics={checkState.scriptDiagnostics}
                onApplySuggestion={(suggestion) =>
                  onApplyFix(tab.id, suggestion)
                }
                canApplySuggestion={canApplyFix}
                onDocChange={(nextText) => onScriptChange(tab.id, nextText)}
                registerHandle={onRegisterEditorHandle}
                className="min-h-[240px]"
              />
              {allScriptDiagnostics.length > 0 && (
                <div
                  data-testid="script-diagnostics"
                  className="px-3 pb-3 space-y-2"
                >
                  {checkState.scriptDiagnostics.map((diag, idx) => (
                    <DiagnosticCard
                      key={`${diag.code}-${diag.primary?.span.start ?? idx}-${idx}`}
                      diagnostic={diag}
                      cellText={
                        checkState.checkedSignature !== null
                          ? checkState.checkedScriptText
                          : tab.scriptText
                      }
                      cellIndex={0}
                      isNotebook={false}
                      canApplyFix={canApplyFix}
                      onApplyFix={(suggestion) =>
                        onApplyFix(tab.id, suggestion)
                      }
                      onJumpToSpan={(span) => onJumpToSpan(tab.id, span)}
                    />
                  ))}
                  {checkState.unattachedDiagnostics.map((diag, idx) => (
                    <DiagnosticCard
                      key={`${diag.code}-unattached-${idx}`}
                      diagnostic={diag}
                      cellText=""
                      cellIndex={null}
                      isNotebook={false}
                      canApplyFix={canApplyFix}
                      onApplyFix={(suggestion) =>
                        onApplyFix(tab.id, suggestion)
                      }
                      onJumpToSpan={(span) => onJumpToSpan(tab.id, span)}
                    />
                  ))}
                </div>
              )}
            </div>
          ) : (
            /* `.dsnb` notebook or Scratchpad cell list */
            <div>
              {tab.cells.length === 0 ? (
                <div className="ml-7 mb-4 rounded-md border border-border-subtle bg-surface-base">
                  <EmptyState
                    icon={FileCode}
                    title="Empty notebook"
                    description="Add a DataScript cell to query local files or a Markdown cell for notes."
                    action={
                      <div className="flex items-center gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          leadingIcon={<Icon icon={Plus} size={12} />}
                          onClick={() => onAddCell(tab.id, "datascript")}
                        >
                          DataScript cell
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          leadingIcon={<Icon icon={Plus} size={12} />}
                          onClick={() => onAddCell(tab.id, "markdown")}
                        >
                          Markdown cell
                        </Button>
                      </div>
                    }
                  />
                </div>
              ) : (
                <>
                  {/* Subtle top insert divider (hover or keyboard focus) */}
                  <InsertDivider
                    hiddenForDrag={dragState !== null}
                    positionLabel="at top of notebook"
                    testIdPrefix="insert-top"
                    onAdd={(kind) => onAddCell(tab.id, kind, -1)}
                  />

                  {tab.cells.map((cell, index) => {
                    const isFocused = tab.activeCellId === cell.id;
                    const isDragging = dragState?.cellId === cell.id;
                    const isMarkdown = cell.kind === "markdown";
                    const isMarkdownEditing = isMarkdown && Boolean(cell.editing);
                    const kindLabel = isMarkdown ? "Markdown" : "DataScript";
                    const otherKind: CellKind = isMarkdown
                      ? "datascript"
                      : "markdown";
                    const otherKindLabel = isMarkdown
                      ? "DataScript"
                      : "Markdown";

                    const cellDiagnostics =
                      checkState.diagnosticsByCellId[cell.id] ??
                      EMPTY_CELL_DIAGNOSTICS;
                    const diagCounts =
                      countDiagnosticsBySeverity(cellDiagnostics);
                    const hasErrors = !isMarkdown && diagCounts.errors > 0;

                    const cellPlaceholder =
                      cell.kind === "datascript"
                        ? tab.kind === "scratchpad" && index === 0
                          ? scratchpadPlaceholder
                          : "from 'data/orders.csv' | take 100"
                        : "# Heading or notes…";

                    const showDropBefore =
                      dragState !== null &&
                      dragState.dropSlot === index &&
                      dragState.fromIndex !== index &&
                      dragState.fromIndex + 1 !== index;

                    const cellOverflowMenu = (
                      <Menu>
                        <MenuTrigger asChild>
                          <IconButton
                            aria-label={`More actions for cell ${index + 1}`}
                            data-testid="cell-more-button"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <Icon icon={MoreHorizontal} size={16} />
                          </IconButton>
                        </MenuTrigger>
                        <MenuContent align="end">
                          <MenuItem
                            disabled={index === 0}
                            icon={<Icon icon={ArrowUp} size={16} />}
                            onSelect={() =>
                              onMoveCell(tab.id, index, index - 1)
                            }
                          >
                            Move cell up
                          </MenuItem>
                          <MenuItem
                            disabled={index === tab.cells.length - 1}
                            icon={<Icon icon={ArrowDown} size={16} />}
                            onSelect={() =>
                              onMoveCell(tab.id, index, index + 1)
                            }
                          >
                            Move cell down
                          </MenuItem>
                          <MenuSeparator />
                          <MenuItem
                            icon={<Icon icon={ArrowLeftRight} size={16} />}
                            onSelect={() =>
                              onConvertCellKind(tab.id, cell.id, otherKind)
                            }
                          >
                            Convert to {otherKindLabel}
                          </MenuItem>
                          <MenuItem
                            icon={<Icon icon={Plus} size={16} />}
                            onSelect={() =>
                              onAddCell(tab.id, "datascript", index)
                            }
                          >
                            Add DataScript cell below
                          </MenuItem>
                          <MenuItem
                            icon={<Icon icon={Plus} size={16} />}
                            onSelect={() =>
                              onAddCell(tab.id, "markdown", index)
                            }
                          >
                            Add Markdown cell below
                          </MenuItem>
                          <MenuSeparator />
                          <MenuItem
                            tone="danger"
                            icon={<Icon icon={Trash2} size={16} />}
                            onSelect={() => onDeleteCell(tab.id, cell.id)}
                          >
                            Delete cell
                          </MenuItem>
                        </MenuContent>
                      </Menu>
                    );

                    const kindSwitchButton = (
                      <Tooltip
                        content={`Switch to ${otherKindLabel} cell`}
                        side="top"
                      >
                        <button
                          type="button"
                          data-testid="cell-kind-switch"
                          aria-label={`Switch cell ${index + 1} to ${otherKindLabel}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onConvertCellKind(tab.id, cell.id, otherKind);
                          }}
                          className="h-6 px-1.5 rounded-sm font-sans text-[11px] font-medium leading-4 text-text-tertiary hover:text-text-primary hover:bg-fill-hover active:bg-fill-selected transition-colors duration-100 cursor-pointer"
                        >
                          {kindLabel}
                        </button>
                      </Tooltip>
                    );

                    return (
                      <div key={cell.id}>
                        {index > 0 && (
                          <InsertDivider
                            hiddenForDrag={dragState !== null}
                            positionLabel={`between cell ${index} and cell ${index + 1}`}
                            onAdd={(kind) =>
                              onAddCell(tab.id, kind, index - 1)
                            }
                          />
                        )}
                        {showDropBefore && <DropIndicatorLine />}

                        <article
                          ref={(el: HTMLDivElement | null) => {
                            if (el) {
                              cellNodeRefs.current.set(cell.id, el);
                            } else {
                              cellNodeRefs.current.delete(cell.id);
                            }
                          }}
                          tabIndex={isMarkdown && !isMarkdownEditing ? 0 : -1}
                          aria-label={`Cell ${index + 1}: ${kindLabel}`}
                          data-testid="notebook-cell"
                          data-cell-id={cell.id}
                          data-cell-kind={cell.kind}
                          data-cell-index={index}
                          data-cell-editing={
                            isMarkdown
                              ? isMarkdownEditing
                                ? "true"
                                : "false"
                              : "true"
                          }
                          data-focused={isFocused ? "true" : undefined}
                          data-has-errors={hasErrors ? "true" : undefined}
                          data-dragging={isDragging ? "true" : undefined}
                          className={cn(
                            "group/cell relative grid grid-cols-[28px_minmax(0,1fr)] mb-4 rounded-md focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1",
                            isDragging && "opacity-50",
                          )}
                          onMouseDown={() => {
                            if (!isFocused) {
                              onFocusCell(tab.id, cell.id);
                            }
                          }}
                          onFocus={() => {
                            if (!isFocused) {
                              onFocusCell(tab.id, cell.id);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) {
                              return;
                            }
                            if (e.key === "Enter") {
                              e.preventDefault();
                              if (isMarkdown && !isMarkdownEditing) {
                                onSetCellEditing(tab.id, cell.id, true);
                              } else {
                                const cm =
                                  e.currentTarget.querySelector<HTMLElement>(
                                    ".cm-content",
                                  );
                                cm?.focus();
                              }
                            }
                          }}
                        >
                          {/* 28px quiet cell gutter with pointer & keyboard drag handle (DESIGN.md §6) */}
                          <div className="flex flex-col items-center pt-1 select-none">
                            <Tooltip
                              content="Drag to reorder (or press ↑ / ↓)"
                              side="left"
                            >
                              <button
                                ref={(el) => {
                                  if (el) {
                                    dragHandleRefs.current.set(cell.id, el);
                                  } else {
                                    dragHandleRefs.current.delete(cell.id);
                                  }
                                }}
                                type="button"
                                data-testid="cell-drag-handle"
                                aria-label={`Reorder cell ${index + 1} (${kindLabel})`}
                                aria-roledescription="sortable cell handle"
                                onPointerDown={(e) =>
                                  handleDragHandlePointerDown(e, cell.id, index)
                                }
                                onKeyDown={(e) =>
                                  handleDragHandleKeyDown(
                                    e,
                                    cell.id,
                                    index,
                                    tab.cells.length,
                                  )
                                }
                                className={cn(
                                  "w-5 h-6 inline-grid place-items-center rounded-sm text-text-tertiary hover:text-text-primary hover:bg-fill-hover active:bg-fill-selected transition-opacity duration-100 touch-none",
                                  tab.cells.length > 1
                                    ? "cursor-grab active:cursor-grabbing"
                                    : "cursor-default",
                                  isFocused || isDragging
                                    ? "opacity-100"
                                    : "opacity-0 group-hover/cell:opacity-100 group-focus-within/cell:opacity-100 focus-visible:opacity-100",
                                )}
                              >
                                <Icon icon={GripVertical} size={16} />
                              </button>
                            </Tooltip>
                          </div>

                          {/* Cell body */}
                          {isMarkdown ? (
                            <div
                              className={cn(
                                "relative min-w-0 rounded-md border transition-[border-color,background-color] duration-100 ease-ds",
                                isMarkdownEditing
                                  ? cn(
                                      "overflow-hidden bg-surface-raised",
                                      isFocused
                                        ? "border-border-strong"
                                        : "border-border-subtle group-hover/cell:border-border-default",
                                    )
                                  : cn(
                                      "bg-transparent",
                                      isFocused
                                        ? "border-border-subtle"
                                        : "border-transparent group-hover/cell:border-border-subtle",
                                    ),
                              )}
                            >
                              {/* 2px accent bar while editing a focused Markdown cell */}
                              {isMarkdownEditing && isFocused && (
                                <span
                                  aria-hidden="true"
                                  className="absolute left-0 top-0 bottom-0 w-[2px] bg-accent pointer-events-none"
                                />
                              )}

                              <MarkdownEditable
                                value={cell.text}
                                editing={isMarkdownEditing}
                                onEditingChange={(nextEditing) =>
                                  onSetCellEditing(tab.id, cell.id, nextEditing)
                                }
                                onChange={(nextText) =>
                                  onCellChange(tab.id, cell.id, nextText)
                                }
                                editorId={cell.id}
                                stateCache={editorStateCache}
                                ariaLabel={`Markdown cell ${index + 1}`}
                                placeholder={cellPlaceholder}
                                isFocused={isFocused}
                                onFocus={() => onFocusCell(tab.id, cell.id)}
                                onEscapeToView={() => focusCellFrame(cell.id)}
                                onRenderAndAdvance={() =>
                                  handleAdvanceFromCell(index)
                                }
                                registerHandle={onRegisterEditorHandle}
                                editToolbarActions={
                                  <>
                                    {kindSwitchButton}
                                    <Tooltip content="Delete cell" side="top">
                                      <IconButton
                                        aria-label={`Delete cell ${index + 1}`}
                                        data-testid="delete-cell-button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onDeleteCell(tab.id, cell.id);
                                        }}
                                      >
                                        <Icon icon={Trash2} size={16} />
                                      </IconButton>
                                    </Tooltip>
                                    {cellOverflowMenu}
                                  </>
                                }
                                viewToolbarActions={
                                  <>
                                    <Tooltip content="Delete cell" side="top">
                                      <IconButton
                                        aria-label={`Delete cell ${index + 1}`}
                                        data-testid="delete-cell-button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onDeleteCell(tab.id, cell.id);
                                        }}
                                      >
                                        <Icon icon={Trash2} size={16} />
                                      </IconButton>
                                    </Tooltip>
                                    {cellOverflowMenu}
                                  </>
                                }
                              />
                            </div>
                          ) : (
                            /* DataScript cell card */
                            <div
                              className={cn(
                                "relative min-w-0 overflow-hidden rounded-md border bg-surface-raised transition-[border-color] duration-100 ease-ds",
                                hasErrors
                                  ? "border-error-border"
                                  : isFocused
                                    ? "border-border-strong"
                                    : "border-border-subtle group-hover/cell:border-border-default",
                              )}
                            >
                              {/* 2px accent bar clipped cleanly by the card's --r-md corners */}
                              {isFocused && (
                                <span
                                  aria-hidden="true"
                                  className="absolute left-0 top-0 bottom-0 w-[2px] bg-accent pointer-events-none"
                                />
                              )}

                              {/* 32px cell header */}
                              <div className="h-8 flex items-center gap-2 pl-3 pr-2">
                                {diagCounts.errors > 0 ||
                                diagCounts.warnings > 0 ? (
                                  <DiagnosticStatusSummary
                                    diagnostics={cellDiagnostics}
                                  />
                                ) : (
                                  <span
                                    className={cn(
                                      "font-sans text-[11px] font-medium leading-4 text-text-tertiary select-none transition-opacity duration-100",
                                      isFocused
                                        ? "opacity-0"
                                        : "opacity-100 group-hover/cell:opacity-0 group-focus-within/cell:opacity-0",
                                    )}
                                  >
                                    DataScript
                                  </span>
                                )}
                                <span className="flex-1" />
                                <div
                                  className={cn(
                                    "flex items-center gap-0.5 transition-opacity duration-100",
                                    isFocused
                                      ? "opacity-100"
                                      : "opacity-0 group-hover/cell:opacity-100 group-focus-within/cell:opacity-100",
                                  )}
                                >
                                  {kindSwitchButton}
                                  <Tooltip content="Delete cell" side="top">
                                    <IconButton
                                      aria-label={`Delete cell ${index + 1}`}
                                      data-testid="delete-cell-button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onDeleteCell(tab.id, cell.id);
                                      }}
                                    >
                                      <Icon icon={Trash2} size={16} />
                                    </IconButton>
                                  </Tooltip>
                                  {cellOverflowMenu}
                                </div>
                              </div>

                              {/* DataScript CodeMirror 6 editor with syntax highlighting & lint squiggles */}
                              <CodeMirrorEditor
                                editorId={cell.id}
                                initialDoc={cell.text}
                                stateCache={editorStateCache}
                                ariaLabel={`DataScript cell ${index + 1}`}
                                language="datascript"
                                placeholder={cellPlaceholder}
                                diagnostics={cellDiagnostics}
                                onApplySuggestion={(suggestion) =>
                                  onApplyFix(tab.id, suggestion)
                                }
                                canApplySuggestion={canApplyFix}
                                onDocChange={(nextText) =>
                                  onCellChange(tab.id, cell.id, nextText)
                                }
                                onFocus={() => onFocusCell(tab.id, cell.id)}
                                onEscape={() => {
                                  focusCellFrame(cell.id);
                                  return true;
                                }}
                                registerHandle={onRegisterEditorHandle}
                              />

                              {/* Rustc / Claude-Code-style diagnostic cards */}
                              {cellDiagnostics.length > 0 && (
                                <div
                                  data-testid="cell-diagnostics"
                                  className="px-3 pb-3 space-y-2"
                                >
                                  {cellDiagnostics.map((diag, diagIdx) => (
                                    <DiagnosticCard
                                      key={`${diag.code}-${diag.primary?.span.start ?? diagIdx}-${diagIdx}`}
                                      diagnostic={diag}
                                      cellText={
                                        checkState.checkedTextByCellId[
                                          cell.id
                                        ] ?? cell.text
                                      }
                                      cellIndex={index}
                                      isNotebook
                                      canApplyFix={canApplyFix}
                                      onApplyFix={(suggestion) =>
                                        onApplyFix(tab.id, suggestion)
                                      }
                                      onJumpToSpan={(span) =>
                                        onJumpToSpan(tab.id, span)
                                      }
                                    />
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </article>
                      </div>
                    );
                  })}

                  {/* Drop indicator at the very bottom when dragging below the last cell */}
                  {dragState !== null &&
                    dragState.dropSlot === tab.cells.length &&
                    dragState.fromIndex !== tab.cells.length - 1 && (
                      <DropIndicatorLine />
                    )}

                  {/* Unattached diagnostics (if any) */}
                  {checkState.unattachedDiagnostics.length > 0 && (
                    <div
                      data-testid="unattached-diagnostics"
                      className="ml-7 mb-4 space-y-2"
                    >
                      {checkState.unattachedDiagnostics.map((diag, idx) => (
                        <DiagnosticCard
                          key={`${diag.code}-unattached-${idx}`}
                          diagnostic={diag}
                          cellText=""
                          cellIndex={null}
                          isNotebook
                          canApplyFix={canApplyFix}
                          onApplyFix={(suggestion) =>
                            onApplyFix(tab.id, suggestion)
                          }
                          onJumpToSpan={(span) => onJumpToSpan(tab.id, span)}
                        />
                      ))}
                    </div>
                  )}
                </>
              )}

              {/* Scratchpad Quick-Preview Strip (WEB_UI.md §2, DESIGN.md §6) */}
              {showQuickPreview && (
                <section
                  aria-label={`Data files in ${rootName}`}
                  data-testid="quick-preview-strip"
                  className="ml-7 mb-4 rounded-md border border-border-subtle bg-surface-base overflow-hidden"
                >
                  <div className="h-9 flex items-center gap-2 pl-3 pr-2 border-b border-border-subtle">
                    <span className="font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary">
                      Data files in {rootName}
                    </span>
                    <span className="text-[12px] leading-4 text-text-tertiary truncate">
                      · Preview inserts{" "}
                      <code className="font-mono text-[12px]">
                        from &apos;…&apos; | take 100
                      </code>
                    </span>
                    <span className="flex-1" />
                    <Tooltip content="Dismiss" side="top">
                      <IconButton
                        aria-label="Dismiss quick preview"
                        data-testid="dismiss-quick-preview"
                        onClick={() => onDismissQuickPreview(tab.id)}
                      >
                        <Icon icon={X} size={16} />
                      </IconButton>
                    </Tooltip>
                  </div>
                  <div>
                    {workspaceDataFiles.map((file) => {
                      const { extension } = splitFileExtension(
                        file.name,
                        "data",
                      );
                      return (
                        <div
                          key={file.path}
                          data-testid={`quick-preview-row-${file.path}`}
                          className="h-9 grid grid-cols-[16px_minmax(0,1fr)_56px_72px_auto] items-center gap-3 pl-3 pr-2 border-b border-border-subtle last:border-b-0 hover:bg-fill-hover transition-colors duration-100"
                        >
                          <FileIcon
                            kind="data"
                            className="text-text-tertiary"
                          />
                          <Tooltip
                            content={file.path}
                            side="top"
                            align="start"
                          >
                            <span className="min-w-0 truncate font-mono text-[12px] leading-4 text-text-primary">
                              {file.path}
                            </span>
                          </Tooltip>
                          <span className="text-right">
                            {extension && <ExtLabel>{extension}</ExtLabel>}
                          </span>
                          <span className="font-mono text-[12px] leading-4 text-text-tertiary text-right tabular-nums">
                            {formatBytes(file.sizeBytes)}
                          </span>
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid={`preview-file-${file.path}`}
                            leadingIcon={<Icon icon={Eye} size={12} />}
                            onClick={() => onPreviewDataFile(file)}
                          >
                            Preview
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Bottom insert divider (always visible) */}
              {tab.cells.length > 0 && (
                <InsertDivider
                  alwaysVisible
                  hiddenForDrag={dragState !== null}
                  positionLabel="at end of notebook"
                  testIdPrefix="add-cell"
                  onAdd={(kind) => onAddCell(tab.id, kind)}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
