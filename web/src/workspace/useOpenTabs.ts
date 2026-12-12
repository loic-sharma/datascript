import type { EditorState } from "@codemirror/state";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  isRuntimeError,
  type CellDiagnostic,
  type CellKind,
  type FileDocument,
  type FileDocumentInput,
  type FileEntry,
  type Runtime,
  type SaveQueueState,
} from "../runtime/index.ts";
import type { CodeMirrorHandle } from "./CodeMirrorEditor.tsx";
import {
  applyCellStructureUndo,
  pushCellUndoEntry,
  type CellStructureUndoEntry,
} from "./cellStructureUndo.ts";
import {
  classifyFileOpenGuard,
  editableWarningThresholdFor,
  isClientLargeReadOnlyReason,
  isMarkdownFileName,
  MAX_EDITABLE_FILE_BYTES,
  type ConfirmLargeFileOptions,
  type LargeFileGate,
} from "./largeFileGuard.ts";
import { basenamePosix, dirnamePosix } from "./paths.ts";
import {
  applyAddCell,
  applyCellChange,
  applyConvertCellKind,
  applyDeleteCell,
  applyMoveCell,
  applySetCellEditing,
  applyTogglePinTab,
  canReplaceInitialScratchpad,
  createDataFileTab,
  createScratchpadTab,
  getClosableOtherTabIds,
  getClosableUnpinnedTabIds,
  isPristineScratchpad,
  nextClientId,
  removeTabOnClose,
  type PendingDiscardTab,
  type ShowToast,
} from "./tabHelpers.ts";
import {
  canOpenFileEntry,
  getTabDisplayPath,
  isNonDataScriptTab,
  isNotebookTab,
  isTextDocTab,
  type EditableCell,
  type OpenTab,
} from "./types.ts";
import { useSaveQueues, type SaveQueuesHandle } from "./useSaveQueues.ts";

interface FetchIntoTabOptions extends ConfirmLargeFileOptions {
  /** Close the tab and show an error toast on HTTP `422` (e.g. unprobed binary file). */
  readonly closeOn422?: boolean;
  /** Restrict accepted document kinds to `"text" | "markdown"` (closing + toasting otherwise). */
  readonly expectTextOrMarkdown?: "text" | "markdown";
  /** Notify `onFileOpened` with the loaded document path once loaded. */
  readonly notifyOpened?: boolean;
  /**
   * When `true`, check the loaded document's UTF-8 byte size against the responsiveness warning
   * thresholds before mounting an editor or rendering Markdown (safe fallback when
   * `handleRecheckTooLargeFile` could not obtain fresh metadata from `listFiles`).
   */
  readonly guardLoadedSize?: boolean;
}

function estimateLoadedDocumentBytes(doc: FileDocument): number {
  const encoder = new TextEncoder();
  if (doc.kind === "notebook") {
    return encoder.encode(JSON.stringify(doc.cells)).byteLength;
  }
  return encoder.encode(doc.text).byteLength;
}

export interface RequestTabCloseDeps {
  readonly getTabs: () => readonly OpenTab[];
  readonly saveQueues: Pick<SaveQueuesHandle, "get">;
  readonly closingTabIds: Set<string>;
  readonly setPendingDiscardTab: (pending: PendingDiscardTab | null) => void;
  readonly closeTabImmediately: (tabId: string) => void;
  readonly activateTab: (tabId: string) => void;
  readonly scrollTabToTop: (tabId: string) => void;
  readonly showToast: ShowToast;
}

/**
 * Closes a tab cleanly:
 * - Unsaved Scratchpads, tabs with failed auto-save init, or tabs in `conflict`/`error` open the
 *   discard confirmation dialog.
 * - Tabs with pending unsaved changes flush first before closing; duplicate close clicks are
 *   ignored, and re-selecting or reopening the tab mid-flush cancels the pending close.
 * - If the flush fails, the tab stays open, is activated and scrolled to the top, and an error
 *   toast is shown.
 */
export async function requestTabClose(
  tabId: string,
  deps: RequestTabCloseDeps,
): Promise<void> {
  const closing = deps.getTabs().find((t) => t.id === tabId);
  if (!closing || closing.pinned) {
    return;
  }
  if (closing.kind === "data" || closing.largeFileGate) {
    deps.closeTabImmediately(tabId);
    return;
  }
  if (closing.path === null && !isPristineScratchpad(closing)) {
    deps.setPendingDiscardTab({
      id: closing.id,
      title: closing.title,
      reason: "unsaved",
    });
    return;
  }

  if (closing.autoSaveInitError || closing.unsavedReadOnlyEdits) {
    deps.setPendingDiscardTab({
      id: closing.id,
      title: closing.title,
      reason: "error",
    });
    return;
  }

  const queue = deps.saveQueues.get(tabId);
  const state = queue?.getState();

  if (state && state.hasUnsavedChanges) {
    if (state.status === "conflict" || state.status === "error") {
      deps.setPendingDiscardTab({
        id: closing.id,
        title: closing.title,
        reason: state.status,
      });
      return;
    }

    // Keep the tab open until the pending auto-save flushes cleanly so a 409 conflict or
    // save failure never silently drops local edits.
    if (deps.closingTabIds.has(tabId)) {
      return;
    }
    deps.closingTabIds.add(tabId);
    try {
      const result = await queue!.flush();
      const latest = deps.getTabs().find((t) => t.id === tabId);
      if (!latest || latest.pinned) {
        return;
      }
      if (result.ok) {
        // Only close if the user did not reopen/reselect this tab during the flush.
        if (deps.closingTabIds.has(tabId)) {
          deps.closeTabImmediately(tabId);
        }
        return;
      }

      // Flush failed (e.g. 409 conflict or save error): keep the tab open and surface it.
      deps.activateTab(tabId);
      deps.scrollTabToTop(tabId);
      deps.showToast(
        result.status === "conflict"
          ? `Could not close ${closing.title}: file changed on disk.`
          : `Could not close ${closing.title}: ${result.error.message}`,
        "error",
      );
      return;
    } finally {
      deps.closingTabIds.delete(tabId);
    }
  }

  deps.closeTabImmediately(tabId);
}

/**
 * Closes a batch of unpinned tabs safely (used by "Close other tabs" and "Close unpinned tabs"):
 * - Pinned tabs are always skipped (even if pinned mid-flush).
 * - Clean saved tabs and pristine Scratchpads close immediately.
 * - Tabs with pending auto-save flush before closing; if flush fails or is cancelled, they stay open.
 * - Tabs with unsaved Scratchpad edits, auto-save init errors, conflicts, or save errors are kept
 *   open rather than silently discarded, and a summary toast reports how many were kept.
 */
export async function requestBatchCloseTabs(
  tabIds: readonly string[],
  deps: Pick<
    RequestTabCloseDeps,
    | "getTabs"
    | "saveQueues"
    | "closingTabIds"
    | "closeTabImmediately"
    | "showToast"
  >,
): Promise<void> {
  let keptUnsavedCount = 0;

  for (const tabId of tabIds) {
    const tab = deps.getTabs().find((t) => t.id === tabId);
    if (!tab || tab.pinned) {
      continue;
    }

    if (tab.kind === "data" || tab.largeFileGate) {
      deps.closeTabImmediately(tabId);
      continue;
    }
    if (tab.path === null && !isPristineScratchpad(tab)) {
      keptUnsavedCount += 1;
      continue;
    }
    if (tab.autoSaveInitError || tab.unsavedReadOnlyEdits) {
      keptUnsavedCount += 1;
      continue;
    }

    const queue = deps.saveQueues.get(tabId);
    const state = queue?.getState();
    if (state && state.hasUnsavedChanges) {
      if (state.status === "conflict" || state.status === "error") {
        keptUnsavedCount += 1;
        continue;
      }
      if (deps.closingTabIds.has(tabId)) {
        continue;
      }
      deps.closingTabIds.add(tabId);
      try {
        const result = await queue!.flush();
        const latest = deps.getTabs().find((t) => t.id === tabId);
        if (!latest || latest.pinned) {
          continue;
        }
        if (result.ok) {
          if (deps.closingTabIds.has(tabId)) {
            deps.closeTabImmediately(tabId);
          }
        } else {
          keptUnsavedCount += 1;
        }
      } finally {
        deps.closingTabIds.delete(tabId);
      }
      continue;
    }

    deps.closeTabImmediately(tabId);
  }

  if (keptUnsavedCount > 0) {
    deps.showToast(
      keptUnsavedCount === 1
        ? "Kept 1 tab with unsaved changes open."
        : `Kept ${keptUnsavedCount} tabs with unsaved changes open.`,
      "warning",
    );
  }
}

export interface OpenFileOptions {
  /**
   * When `true` (e.g. `Enter` in the File Explorer, M4-36), moves focus into the opened tab's
   * document right away (if already open or synchronous) or after `readFile` finishes loading
   * (unless the user moved focus elsewhere or switched tabs in the meantime, or the load fails).
   */
  readonly focusDocument?: boolean;
}

export interface UseOpenTabsOptions {
  readonly runtime: Runtime;
  readonly showToast: ShowToast;
  /** Optional callback invoked when a workspace file is successfully opened or focused. */
  readonly onFileOpened?: (path: string) => void;
  /** Optional callback invoked once when a new temporary data file tab is opened (M4-28 auto-run). */
  readonly onDataTabOpened?: (tab: OpenTab) => void;
  /** Optional callback invoked to move focus into an opened tab's document when `focusDocument` is requested (M4-36). */
  readonly onFocusTabDocument?: (tab: OpenTab) => void;
}

export interface SaveActiveTabOptions {
  readonly canSaveScratchpad: boolean;
  readonly onOpenSaveScratchpad: () => void;
}

export interface CellClipboardItem {
  readonly kind: CellKind;
  readonly text: string;
}

export interface AddCellOptions {
  /** Whether to focus the new cell's editor (`"editor"`, default) or keep Command Mode frame focus (`"frame"`). */
  readonly focusMode?: "editor" | "frame";
}

export interface ConvertCellKindOptions {
  /** Whether to focus the converted cell's editor (`"editor"`, default) or keep Command Mode frame focus (`"frame"`). */
  readonly focusMode?: "editor" | "frame";
  /** For conversions to Markdown: whether to open directly in edit mode (defaults to `true` for editor mode, `false` for frame mode). */
  readonly editing?: boolean;
}

export interface OpenTabsState {
  readonly tabs: readonly OpenTab[];
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly activeTabId: string;
  readonly activeTabIdRef: RefObject<string>;
  readonly activeTab: OpenTab;
  readonly pendingDiscardTab: PendingDiscardTab | null;
  readonly cellClipboard: CellClipboardItem | null;
  readonly canUndoCellStructure: (tabId: string) => boolean;
  readonly saveQueues: SaveQueuesHandle;
  readonly editorStateCacheRef: RefObject<Map<string, EditorState>>;
  readonly editorDiagnosticsCacheRef: RefObject<
    Map<string, readonly CellDiagnostic[]>
  >;
  readonly editorHandlesRef: RefObject<Map<string, CodeMirrorHandle>>;
  readonly scrollTopCacheRef: RefObject<Map<string, number>>;
  readonly canvasScrollRef: RefObject<HTMLDivElement | null>;
  readonly updateTabs: (updater: (prev: OpenTab[]) => OpenTab[]) => void;
  readonly activateTab: (tabId: string) => void;
  readonly disposeTabResources: (tab: OpenTab) => void;
  readonly clearCellUndoHistory: (tabId: string) => void;
  readonly fetchIntoTab: (tabId: string, filePath: string) => Promise<void>;
  /**
   * Quietly refreshes an open read-only text tab (or a clean text tab after a folder rename) from
   * disk without showing a manual-reload toast (M4-26).
   */
  readonly syncReadOnlyTabFromDisk: (
    tabId: string,
    expectedPath: string,
    options?: {
      readonly ignoreTransientErrors?: boolean;
      readonly allowWritable?: boolean;
    },
  ) => Promise<void>;
  /**
   * Marks an open read-only tab as removed from disk by setting its `loadError` state (M4-26).
   */
  readonly markReadOnlyTabRemoved: (
    tabId: string,
    expectedPath: string,
  ) => void;
  readonly requestEditorFocus: (editorId: string) => void;
  /** Records when focus lands inside an active tab's canvas (narrows deferred loading-tab focus tracking). */
  readonly noteDocumentFocusElement: (
    tabId: string,
    element: HTMLElement,
  ) => void;
  readonly scrollTabToTop: (tabId: string) => void;
  readonly handleSelectTab: (tabId: string) => void;
  readonly handleOpenFile: (entry: FileEntry, options?: OpenFileOptions) => void;
  readonly handleNewScratchpad: () => void;
  readonly handleCloseTab: (tabId: string) => Promise<void>;
  /** Closes a tab immediately without confirmation (e.g. after deleting the backing file; M4-16). */
  readonly closeTabImmediately: (tabId: string) => void;
  /** Updates open tabs and their save queues in place after a file or folder rename (M4-16). */
  readonly retargetTabsForRename: (
    oldPath: string,
    renamedEntry: FileEntry,
  ) => void;
  readonly handleTogglePinTab: (tabId: string) => void;
  readonly handleCloseOtherTabs: (keepTabId: string) => Promise<void>;
  readonly handleCloseUnpinnedTabs: () => Promise<void>;
  readonly confirmDiscardTab: () => void;
  readonly cancelDiscardTab: () => void;
  readonly handleCellChange: (
    tabId: string,
    cellId: string,
    nextText: string,
  ) => void;
  readonly handleScriptChange: (tabId: string, nextText: string) => void;
  readonly handleFocusCell: (tabId: string, cellId: string) => void;
  readonly handleAddCell: (
    tabId: string,
    kind: CellKind,
    afterIndex?: number,
    options?: AddCellOptions,
  ) => string | null;
  readonly handleDeleteCell: (tabId: string, cellId: string) => string | null;
  readonly handleMoveCell: (
    tabId: string,
    fromIndex: number,
    toIndex: number,
  ) => void;
  readonly handleConvertCellKind: (
    tabId: string,
    cellId: string,
    nextKind: CellKind,
    options?: ConvertCellKindOptions,
  ) => void;
  readonly handleCopyCell: (tabId: string, cellId: string) => CellKind | null;
  readonly handleCutCell: (tabId: string, cellId: string) => string | null;
  readonly handlePasteCell: (
    tabId: string,
    afterIndex?: number,
    options?: AddCellOptions,
  ) => string | null;
  readonly handleUndoCellStructure: (
    tabId: string,
  ) => { readonly focusCellId: string | null; readonly announcement: string } | null;
  readonly handleSetCellEditing: (
    tabId: string,
    cellId: string,
    editing: boolean,
  ) => void;
  readonly handleSetMarkdownEditing: (tabId: string, editing: boolean) => void;
  readonly handleDismissQuickPreview: (tabId: string) => void;
  readonly handleRegisterEditorHandle: (
    editorId: string,
    handle: CodeMirrorHandle | null,
  ) => void;
  readonly handleRetryLoad: (tabId: string) => void;
  /** Proceeds past an in-tab large-file warning (`confirm_open`) and fetches the file (M4-29). */
  readonly handleConfirmOpenLargeFile: (
    tabId: string,
    options?: ConfirmLargeFileOptions,
  ) => void;
  /** Re-checks a `too_large` (`> 16 MiB` / `413`) file in case it was trimmed on disk (M4-29). */
  readonly handleRecheckTooLargeFile: (tabId: string) => void;
  /** Clears the large data file auto-run warning banner on a temporary data tab (M4-29). */
  readonly handleDismissLargeDataWarning: (tabId: string) => void;
  readonly handleSaveActiveTab: (options: SaveActiveTabOptions) => void;
}

function isElementDocumentLoadingForTab(
  el: Element | null,
  tabId: string,
): boolean {
  if (
    !(el instanceof HTMLElement) ||
    el.dataset.testid !== "document-loading"
  ) {
    return false;
  }
  const canvas = el.closest('[data-testid="canvas-scroll"]');
  if (canvas instanceof HTMLElement && canvas.dataset.activeTabId) {
    return canvas.dataset.activeTabId === tabId;
  }
  // In unit tests without a surrounding NotebookCanvas, allow a bare `[data-testid="document-loading"]`.
  return true;
}

/**
 * Manages open workspace tabs, CodeMirror state/scroll caches, `FileSaveQueue` wiring,
 * debounced edits, cell structure mutations, and pending-close flush synchronization.
 */
export function useOpenTabs({
  runtime,
  showToast,
  onFileOpened,
  onDataTabOpened,
  onFocusTabDocument,
}: UseOpenTabsOptions): OpenTabsState {
  const onFileOpenedRef = useRef(onFileOpened);
  onFileOpenedRef.current = onFileOpened;
  const onDataTabOpenedRef = useRef(onDataTabOpened);
  onDataTabOpenedRef.current = onDataTabOpened;
  const onFocusTabDocumentRef = useRef(onFocusTabDocument);
  onFocusTabDocumentRef.current = onFocusTabDocument;
  // Tracks a pending focus-on-open request while `readFile` is in flight so focus moves into
  // the newly loaded tab unless the user moved focus elsewhere, switched tabs, or load failed.
  const pendingFocusOnOpenRef = useRef<{
    readonly tabId: string;
    readonly originElement: Element | null;
    /**
     * True while waiting for `[data-testid="document-loading"]` to mount after pressing `Enter`
     * on an already-open loading tab from another tab. Narrowed once the loading container takes focus.
     */
    readonly allowLoadingContainer?: boolean;
  } | null>(null);

  const armPendingFocusForLoadingTab = useCallback(
    (tabId: string, originElement: Element | null) => {
      const activeAfterFocus =
        typeof document !== "undefined" ? document.activeElement : null;
      if (isElementDocumentLoadingForTab(activeAfterFocus, tabId)) {
        pendingFocusOnOpenRef.current = {
          tabId,
          originElement: activeAfterFocus,
          allowLoadingContainer: false,
        };
      } else {
        pendingFocusOnOpenRef.current = {
          tabId,
          originElement,
          allowLoadingContainer: true,
        };
      }
    },
    [],
  );

  const noteDocumentFocusElement = useCallback(
    (tabId: string, element: HTMLElement) => {
      const pending = pendingFocusOnOpenRef.current;
      if (
        pending &&
        pending.tabId === tabId &&
        pending.allowLoadingContainer &&
        isElementDocumentLoadingForTab(element, tabId)
      ) {
        pendingFocusOnOpenRef.current = {
          tabId,
          originElement: element,
          allowLoadingContainer: false,
        };
      }
    },
    [],
  );

  const consumePendingFocusOnOpen = useCallback((tabId: string): boolean => {
    const pending = pendingFocusOnOpenRef.current;
    if (!pending || pending.tabId !== tabId) {
      return false;
    }
    pendingFocusOnOpenRef.current = null;
    if (activeTabIdRef.current !== tabId) {
      return false;
    }
    if (typeof document !== "undefined") {
      const active = document.activeElement;
      const onOrigin =
        pending.originElement === null || active === pending.originElement;
      const onLoadingContainer =
        Boolean(pending.allowLoadingContainer) &&
        isElementDocumentLoadingForTab(active, tabId);
      if (!onOrigin && !onLoadingContainer) {
        return false;
      }
    }
    return true;
  }, []);

  const clearPendingFocusOnOpenForTab = useCallback((tabId: string) => {
    if (pendingFocusOnOpenRef.current?.tabId === tabId) {
      pendingFocusOnOpenRef.current = null;
    }
  }, []);
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);
  // Open tabs state (starts with a Scratchpad per WEB_UI.md §2)
  const initialScratchpad = useMemo(() => createScratchpadTab(), []);
  const [tabs, setTabs] = useState<OpenTab[]>(() => [initialScratchpad]);
  const [activeTabId, setActiveTabId] = useState<string>(initialScratchpad.id);
  const tabsRef = useRef<OpenTab[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;

  const [pendingDiscardTab, setPendingDiscardTabState] =
    useState<PendingDiscardTab | null>(null);
  const pendingDiscardTabRef = useRef<PendingDiscardTab | null>(
    pendingDiscardTab,
  );
  pendingDiscardTabRef.current = pendingDiscardTab;

  const setPendingDiscardTab = useCallback(
    (next: PendingDiscardTab | null) => {
      pendingDiscardTabRef.current = next;
      setPendingDiscardTabState(next);
    },
    [],
  );

  // Track tabs currently flushing before close to ignore duplicate Close clicks.
  const closingTabIdsRef = useRef<Set<string>>(new Set());
  // Per-tab cell structure undo stacks (Command Mode `z`, WEB_UI.md §5).
  const cellUndoByTabRef = useRef<Map<string, CellStructureUndoEntry[]>>(
    new Map(),
  );
  const [cellUndoCountsByTab, setCellUndoCountsByTab] = useState<
    Readonly<Record<string, number>>
  >({});
  // In-memory cell clipboard shared across open notebook/scratchpad tabs (`x` / `c` / `v`).
  const [cellClipboard, setCellClipboardState] =
    useState<CellClipboardItem | null>(null);
  const cellClipboardRef = useRef<CellClipboardItem | null>(null);
  cellClipboardRef.current = cellClipboard;

  const setCellClipboard = useCallback((next: CellClipboardItem | null) => {
    cellClipboardRef.current = next;
    setCellClipboardState(next);
  }, []);

  const pushCellUndo = useCallback(
    (tabId: string, entry: CellStructureUndoEntry) => {
      const prev = cellUndoByTabRef.current.get(tabId) ?? [];
      const next = pushCellUndoEntry(prev, entry);
      cellUndoByTabRef.current.set(tabId, next);
      setCellUndoCountsByTab((counts) => ({ ...counts, [tabId]: next.length }));
    },
    [],
  );

  const clearCellUndoHistory = useCallback((tabId: string) => {
    cellUndoByTabRef.current.delete(tabId);
    setCellUndoCountsByTab((counts) => {
      if (!(tabId in counts)) {
        return counts;
      }
      const next = { ...counts };
      delete next[tabId];
      return next;
    });
  }, []);

  const canUndoCellStructure = useCallback(
    (tabId: string) => {
      if ((cellUndoCountsByTab[tabId] ?? 0) === 0) {
        return false;
      }
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const stack = cellUndoByTabRef.current.get(tabId);
      if (!tab || !isNotebookTab(tab) || !stack || stack.length === 0) {
        return false;
      }
      return stack.some(
        (entry) => applyCellStructureUndo(tab.cells, entry) !== null,
      );
    },
    [cellUndoCountsByTab],
  );
  // Per-tab load generation counter so superseded `fetchIntoTab` calls never overwrite or re-fetch.
  const loadGenByTabRef = useRef<Map<string, number>>(new Map());
  // Remembers the last `FetchIntoTabOptions` used for each tab so Retry preserves safe large-file options.
  const lastFetchOptionsByTabRef = useRef<Map<string, FetchIntoTabOptions>>(
    new Map(),
  );
  // Shared CodeMirror EditorState cache (preserves undo/redo history across tab switches)
  const editorStateCacheRef = useRef<Map<string, EditorState>>(new Map());
  // Tracks the last diagnostics array pushed into each CodeMirrorEditor (M4-32 carry-over)
  const editorDiagnosticsCacheRef = useRef<
    Map<string, readonly CellDiagnostic[]>
  >(new Map());
  // Shared scrollTop cache (preserves scroll position across tab switches)
  const scrollTopCacheRef = useRef<Map<string, number>>(new Map());
  // Ref to active scrollable canvas element
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  // Live imperative handles for currently mounted editors
  const editorHandlesRef = useRef<Map<string, CodeMirrorHandle>>(new Map());
  // Editor ID waiting to receive focus once mounted
  const pendingFocusEditorIdRef = useRef<string | null>(null);

  const requestEditorFocus = useCallback((editorId: string) => {
    const existing = editorHandlesRef.current.get(editorId);
    if (existing) {
      pendingFocusEditorIdRef.current = null;
      existing.focus();
      return;
    }
    pendingFocusEditorIdRef.current = editorId;
  }, []);

  // Synchronously updates `tabsRef.current` alongside React state so save queues always see
  // the exact latest cell/script list even under rapid consecutive edits.
  const updateTabs = useCallback((updater: (prev: OpenTab[]) => OpenTab[]) => {
    const next = updater(tabsRef.current);
    tabsRef.current = next;
    setTabs(next);
  }, []);

  const activateTab = useCallback((tabId: string) => {
    activeTabIdRef.current = tabId;
    setActiveTabId(tabId);
  }, []);

  const syncReadOnlyTabRef = useRef<
    | ((
        tabId: string,
        expectedPath: string,
        options?: {
          readonly ignoreTransientErrors?: boolean;
          readonly allowWritable?: boolean;
        },
      ) => Promise<void>)
    | null
  >(null);

  const handleSaveStateChange = useCallback(
    (tabId: string, nextSaveState: SaveQueueState) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, saveState: nextSaveState } : t,
        ),
      );
      // If a writable text or Markdown tab's auto-save fails with 403 (`forbidden`, e.g. file
      // became executable via `chmod +x` or moved under a hidden path), re-read metadata so the
      // tab flips to read-only with its reason note instead of staying stuck in "Save failed".
      if (
        nextSaveState.status === "error" &&
        nextSaveState.error?.kind === "forbidden"
      ) {
        const latest = tabsRef.current.find((t) => t.id === tabId);
        if (
          latest &&
          isNonDataScriptTab(latest) &&
          latest.path &&
          !latest.readOnly
        ) {
          void syncReadOnlyTabRef.current?.(tabId, latest.path, {
            ignoreTransientErrors: true,
            allowWritable: true,
          });
        }
      }
    },
    [updateTabs],
  );

  const hasOtherUnsavedTabs = useCallback(
    () =>
      tabsRef.current.some(
        (tab) =>
          (tab.kind === "scratchpad" &&
            tab.path === null &&
            !isPristineScratchpad(tab)) ||
          Boolean(tab.autoSaveInitError) ||
          Boolean(tab.unsavedReadOnlyEdits),
      ),
    [],
  );

  const saveQueues = useSaveQueues({
    runtime,
    onSaveStateChange: handleSaveStateChange,
    hasOtherUnsavedTabs,
    getActiveTabId: () => activeTabIdRef.current,
  });

  const scrollTabToTop = useCallback((tabId: string) => {
    scrollTopCacheRef.current.set(tabId, 0);
    if (canvasScrollRef.current) {
      canvasScrollRef.current.scrollTop = 0;
    }
  }, []);

  const disposeTabResources = useCallback(
    (tab: OpenTab) => {
      saveQueues.dispose(tab.id);
      closingTabIdsRef.current.delete(tab.id);
      clearCellUndoHistory(tab.id);
      loadGenByTabRef.current.set(
        tab.id,
        (loadGenByTabRef.current.get(tab.id) ?? 0) + 1,
      );
      lastFetchOptionsByTabRef.current.delete(tab.id);
      for (const cell of tab.cells) {
        editorStateCacheRef.current.delete(cell.id);
        editorDiagnosticsCacheRef.current.delete(cell.id);
      }
      editorStateCacheRef.current.delete(tab.scriptEditorId);
      editorDiagnosticsCacheRef.current.delete(tab.scriptEditorId);
      scrollTopCacheRef.current.delete(tab.id);
    },
    [saveQueues, clearCellUndoHistory],
  );

  // ---------------------------------------------------------------------------
  // Tab lifecycle: open, switch, close, create Scratchpad
  // ---------------------------------------------------------------------------

  const closeTabImmediately = useCallback(
    (tabId: string) => {
      const closed = removeTabOnClose(
        tabsRef.current,
        tabId,
        activeTabIdRef.current,
      );
      if (!closed) {
        return;
      }
      disposeTabResources(closed.closing);

      if (closed.nextActiveId === null) {
        const scratch = createScratchpadTab();
        updateTabs(() => [scratch]);
        activateTab(scratch.id);
        return;
      }

      updateTabs(() => closed.remaining);
      if (activeTabIdRef.current === tabId) {
        activateTab(closed.nextActiveId);
      }
    },
    [disposeTabResources, updateTabs, activateTab],
  );

  const markTabTooLarge = useCallback(
    (tabId: string, serverMessage?: string, sizeBytes?: number) => {
      const existing = tabsRef.current.find((t) => t.id === tabId);
      if (!existing) {
        return;
      }
      saveQueues.dispose(tabId);
      clearCellUndoHistory(tabId);
      lastFetchOptionsByTabRef.current.delete(tabId);
      for (const cell of existing.cells) {
        editorStateCacheRef.current.delete(cell.id);
        editorDiagnosticsCacheRef.current.delete(cell.id);
      }
      editorStateCacheRef.current.delete(existing.scriptEditorId);
      editorDiagnosticsCacheRef.current.delete(existing.scriptEditorId);
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                loading: false,
                loadError: null,
                largeFileGate: {
                  kind: "too_large",
                  ...(sizeBytes !== undefined ? { sizeBytes } : {}),
                  maxBytes: MAX_EDITABLE_FILE_BYTES,
                  ...(serverMessage ? { serverMessage } : {}),
                },
                readOnly: false,
                readOnlyReason: undefined,
                unsavedReadOnlyEdits: false,
                cells: [],
                scriptText: "",
                activeCellId: null,
                saveState: null,
              }
            : t,
        ),
      );
    },
    [saveQueues, clearCellUndoHistory, updateTabs],
  );

  const fetchIntoTab = useCallback(
    async (
      tabId: string,
      filePath: string,
      options?: FetchIntoTabOptions,
    ) => {
      const loadGen = (loadGenByTabRef.current.get(tabId) ?? 0) + 1;
      loadGenByTabRef.current.set(tabId, loadGen);
      if (options) {
        lastFetchOptionsByTabRef.current.set(tabId, options);
      } else {
        lastFetchOptionsByTabRef.current.delete(tabId);
      }
      clearCellUndoHistory(tabId);

      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, loading: true, loadError: null, largeFileGate: null }
            : t,
        ),
      );

      try {
        const doc = await runtime.readFile(filePath);
        // Ignore if superseded by a newer fetch (e.g. kind-changing rename) or if the tab closed.
        if (
          unmountedRef.current ||
          loadGenByTabRef.current.get(tabId) !== loadGen
        ) {
          return;
        }
        const latest = tabsRef.current.find((t) => t.id === tabId);
        if (!latest) {
          return;
        }
        if (latest.path && latest.path !== filePath) {
          void fetchIntoTab(tabId, latest.path, options);
          return;
        }
        if (
          options?.expectTextOrMarkdown &&
          doc.kind !== "text" &&
          doc.kind !== "markdown"
        ) {
          closeTabImmediately(tabId);
          showToast(
            `Could not open ${latest.title} as ${options.expectTextOrMarkdown === "markdown" ? "Markdown" : "plain text"}.`,
            "error",
          );
          return;
        }
        if (options?.guardLoadedSize) {
          const loadedBytes = estimateLoadedDocumentBytes(doc);
          if (loadedBytes > MAX_EDITABLE_FILE_BYTES) {
            markTabTooLarge(tabId, undefined, loadedBytes);
            return;
          }
          const thresholdBytes = editableWarningThresholdFor(doc.kind);
          if (loadedBytes > thresholdBytes) {
            saveQueues.dispose(tabId);
            lastFetchOptionsByTabRef.current.delete(tabId);
            updateTabs((prev) =>
              prev.map((t) =>
                t.id === tabId
                  ? {
                      ...t,
                      kind: doc.kind,
                      loading: false,
                      loadError: null,
                      largeFileGate: {
                        kind: "confirm_open",
                        fileKind: doc.kind,
                        sizeBytes: loadedBytes,
                        thresholdBytes,
                      },
                      readOnly: false,
                      readOnlyReason: undefined,
                      unsavedReadOnlyEdits: false,
                      cells: [],
                      scriptText: "",
                      activeCellId: null,
                      saveState: null,
                    }
                  : t,
              ),
            );
            return;
          }
        }

        if (doc.kind === "notebook") {
          const cells: EditableCell[] = doc.cells.map((c) => ({
            id: nextClientId("cell"),
            kind: c.kind,
            text: c.text,
          }));
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    kind: "notebook",
                    loading: false,
                    loadError: null,
                    largeFileGate: null,
                    readOnly: false,
                    readOnlyReason: undefined,
                    cells,
                    activeCellId: cells[0]?.id ?? null,
                    loadSeq: (t.loadSeq ?? 0) + 1,
                  }
                : t,
            ),
          );
          saveQueues.attach(tabId, doc.path, doc.version);
          if (options?.notifyOpened) {
            onFileOpenedRef.current?.(doc.path);
          }
        } else if (doc.kind === "script") {
          const scriptEditorId = nextClientId("script");
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    kind: "script",
                    loading: false,
                    loadError: null,
                    largeFileGate: null,
                    readOnly: false,
                    readOnlyReason: undefined,
                    scriptText: doc.text,
                    scriptEditorId,
                    loadSeq: (t.loadSeq ?? 0) + 1,
                  }
                : t,
            ),
          );
          saveQueues.attach(tabId, doc.path, doc.version);
          if (options?.notifyOpened) {
            onFileOpenedRef.current?.(doc.path);
          }
        } else if (doc.kind === "text" || doc.kind === "markdown") {
          const openAsPlainText =
            doc.kind === "markdown" && Boolean(options?.asPlainText);
          const resolvedKind = openAsPlainText ? "text" : doc.kind;
          const docEditorId = nextClientId(resolvedKind);
          const serverReadOnly = Boolean(doc.readOnly);
          const readOnly =
            serverReadOnly || openAsPlainText || Boolean(options?.readOnly);
          const readOnlyReason = serverReadOnly
            ? doc.readOnlyReason
            : openAsPlainText
              ? "largeMarkdown"
              : options?.readOnly
                ? "largeFile"
                : undefined;
          if (readOnly) {
            saveQueues.dispose(tabId);
          }
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    kind: resolvedKind,
                    loading: false,
                    loadError: null,
                    largeFileGate: null,
                    readOnly,
                    readOnlyReason,
                    unsavedReadOnlyEdits: false,
                    scriptText: doc.text,
                    scriptEditorId: docEditorId,
                    ...(resolvedKind === "markdown"
                      ? { markdownEditing: false }
                      : {}),
                    ...(readOnly ? { saveState: null } : {}),
                  }
                : t,
            ),
          );
          if (!readOnly) {
            saveQueues.attach(tabId, doc.path, doc.version);
          }
          if (options?.notifyOpened) {
            onFileOpenedRef.current?.(doc.path);
          }
        }
        const hadPendingFocus = consumePendingFocusOnOpen(tabId);
        const focusWasOnLoading =
          activeTabIdRef.current === tabId &&
          typeof document !== "undefined" &&
          isElementDocumentLoadingForTab(document.activeElement, tabId);
        if (hadPendingFocus || focusWasOnLoading) {
          const loadedTab = tabsRef.current.find((t) => t.id === tabId);
          if (loadedTab) {
            onFocusTabDocumentRef.current?.(loadedTab);
          }
        }
      } catch (err: unknown) {
        if (
          unmountedRef.current ||
          loadGenByTabRef.current.get(tabId) !== loadGen
        ) {
          return;
        }
        const focusWasOnLoading =
          activeTabIdRef.current === tabId &&
          typeof document !== "undefined" &&
          isElementDocumentLoadingForTab(document.activeElement, tabId);
        clearPendingFocusOnOpenForTab(tabId);
        const latest = tabsRef.current.find((t) => t.id === tabId);
        if (!latest) {
          return;
        }
        if (latest.path && latest.path !== filePath) {
          void fetchIntoTab(tabId, latest.path, options);
          return;
        }
        if (isRuntimeError(err) && err.kind === "payload_too_large") {
          markTabTooLarge(tabId, err.message);
          return;
        }
        if (
          options?.closeOn422 &&
          isRuntimeError(err) &&
          err.status === 422
        ) {
          closeTabImmediately(tabId);
          showToast(err.message, "error");
          return;
        }
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  loading: false,
                  largeFileGate: null,
                  loadError:
                    err instanceof Error ? err.message : String(err),
                }
              : t,
          ),
        );
        if (focusWasOnLoading) {
          const failedTab = tabsRef.current.find((t) => t.id === tabId);
          if (failedTab) {
            onFocusTabDocumentRef.current?.(failedTab);
          }
        }
      }
    },
    [
      runtime,
      updateTabs,
      saveQueues,
      clearCellUndoHistory,
      consumePendingFocusOnOpen,
      clearPendingFocusOnOpenForTab,
      markTabTooLarge,
      closeTabImmediately,
      showToast,
    ],
  );

  const syncReadOnlyTabFromDisk = useCallback(
    async (
      tabId: string,
      expectedPath: string,
      options?: {
        readonly ignoreTransientErrors?: boolean;
        readonly allowWritable?: boolean;
      },
    ) => {
      const initialTab = tabsRef.current.find((t) => t.id === tabId);
      if (
        !initialTab ||
        initialTab.path !== expectedPath ||
        initialTab.largeFileGate ||
        isClientLargeReadOnlyReason(initialTab.readOnlyReason)
      ) {
        return;
      }
      const loadGen = (loadGenByTabRef.current.get(tabId) ?? 0) + 1;
      loadGenByTabRef.current.set(tabId, loadGen);
      const initialScriptText = initialTab.scriptText;
      const hasPendingWritableEdits = (tab: OpenTab): boolean =>
        !tab.readOnly &&
        (Boolean(saveQueues.get(tabId)?.getState().hasUnsavedChanges) ||
          (initialScriptText !== undefined &&
            tab.scriptText !== initialScriptText));
      try {
        const doc = await runtime.readFile(expectedPath);
        if (
          unmountedRef.current ||
          loadGenByTabRef.current.get(tabId) !== loadGen
        ) {
          return;
        }
        const latest = tabsRef.current.find((t) => t.id === tabId);
        if (
          !latest ||
          latest.path !== expectedPath ||
          latest.largeFileGate ||
          isClientLargeReadOnlyReason(latest.readOnlyReason) ||
          latest.unsavedReadOnlyEdits ||
          (!latest.readOnly && !options?.allowWritable)
        ) {
          return;
        }
        const pendingEdits = hasPendingWritableEdits(latest);
        if (doc.kind !== "text" && doc.kind !== "markdown") {
          if (pendingEdits) {
            return;
          }
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    loading: false,
                    loadError: `Could not open ${t.title} as ${t.kind === "markdown" ? "Markdown" : "plain text"}.`,
                  }
                : t,
            ),
          );
          return;
        }
        const isReadOnly = Boolean(doc.readOnly);
        const readOnlyReason = isReadOnly ? doc.readOnlyReason : undefined;
        if (pendingEdits) {
          if (!isReadOnly) {
            return;
          }
          // File became read-only (e.g. `chmod +x` or parent folder renamed to a hidden path)
          // while the user has unsaved edits: flip to read-only and dispose the queue, keeping
          // the user's text on screen, marking `unsavedReadOnlyEdits` for close/unload guards,
          // and warning them so edits aren't lost silently.
          saveQueues.dispose(tabId);
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    loading: false,
                    loadError: null,
                    readOnly: true,
                    readOnlyReason,
                    unsavedReadOnlyEdits: true,
                    ...(t.kind === "markdown"
                      ? { markdownEditing: false }
                      : {}),
                    saveState: null,
                  }
                : t,
            ),
          );
          showToast(
            `${latest.title} is now read-only on disk; your unsaved edits could not be saved. Copy them before closing.`,
            "error",
          );
          return;
        }
        if (
          doc.kind === latest.kind &&
          doc.text === latest.scriptText &&
          isReadOnly === Boolean(latest.readOnly) &&
          readOnlyReason === latest.readOnlyReason &&
          !latest.loadError
        ) {
          return;
        }
        if (isReadOnly) {
          saveQueues.dispose(tabId);
        }
        editorStateCacheRef.current.delete(latest.scriptEditorId);
        editorDiagnosticsCacheRef.current.delete(latest.scriptEditorId);
        const freshEditorId = nextClientId(doc.kind);
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  kind: doc.kind,
                  loading: false,
                  loadError: null,
                  readOnly: isReadOnly,
                  readOnlyReason,
                  scriptText: doc.text,
                  scriptEditorId: freshEditorId,
                  ...(doc.kind === "markdown" && isReadOnly
                    ? { markdownEditing: false }
                    : {}),
                  ...(isReadOnly ? { saveState: null } : {}),
                }
              : t,
          ),
        );
        if (!isReadOnly) {
          const existingQueue = saveQueues.get(tabId);
          if (existingQueue) {
            existingQueue.resetFromDisk(doc.version);
          } else {
            saveQueues.attach(tabId, doc.path, doc.version);
          }
        }
      } catch (err: unknown) {
        if (
          unmountedRef.current ||
          loadGenByTabRef.current.get(tabId) !== loadGen
        ) {
          return;
        }
        if (
          isRuntimeError(err) &&
          (err.kind === "aborted" || err.kind === "disposed")
        ) {
          return;
        }
        if (
          options?.ignoreTransientErrors &&
          (!isRuntimeError(err) ||
            (err.kind !== "not_found" &&
              err.kind !== "bad_request" &&
              err.kind !== "forbidden" &&
              err.kind !== "payload_too_large"))
        ) {
          return;
        }
        const latest = tabsRef.current.find((t) => t.id === tabId);
        if (
          !latest ||
          latest.path !== expectedPath ||
          latest.largeFileGate ||
          isClientLargeReadOnlyReason(latest.readOnlyReason) ||
          latest.unsavedReadOnlyEdits ||
          (!latest.readOnly && !options?.allowWritable) ||
          hasPendingWritableEdits(latest)
        ) {
          return;
        }
        if (isRuntimeError(err) && err.kind === "payload_too_large") {
          markTabTooLarge(tabId, err.message);
          return;
        }
        const message =
          isRuntimeError(err) && err.kind === "not_found"
            ? "This file was removed from disk."
            : err instanceof Error
              ? err.message
              : String(err);
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  loading: false,
                  loadError: message,
                }
              : t,
          ),
        );
      }
    },
    [runtime, updateTabs, saveQueues, showToast, markTabTooLarge],
  );
  syncReadOnlyTabRef.current = syncReadOnlyTabFromDisk;

  const markReadOnlyTabRemoved = useCallback(
    (tabId: string, expectedPath: string) => {
      const loadGen = (loadGenByTabRef.current.get(tabId) ?? 0) + 1;
      loadGenByTabRef.current.set(tabId, loadGen);
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId && t.path === expectedPath && t.readOnly
            ? {
                ...t,
                loading: false,
                loadError: "This file was removed from disk.",
              }
            : t,
        ),
      );
    },
    [updateTabs],
  );

  const handleSelectTab = useCallback(
    (tabId: string) => {
      pendingFocusOnOpenRef.current = null;
      pendingFocusEditorIdRef.current = null;
      // Selecting a tab while its close flush is in flight cancels the pending close.
      closingTabIdsRef.current.delete(tabId);
      activateTab(tabId);
    },
    [activateTab],
  );

  const handleOpenFile = useCallback(
    (entry: FileEntry, options?: OpenFileOptions) => {
      if (!canOpenFileEntry(entry)) {
        return;
      }
      const focusDocument = Boolean(options?.focusDocument);
      const originElement =
        focusDocument && typeof document !== "undefined"
          ? document.activeElement
          : null;
      pendingFocusOnOpenRef.current = null;
      pendingFocusEditorIdRef.current = null;

      const existing = tabsRef.current.find(
        (t) => getTabDisplayPath(t) === entry.path,
      );
      if (existing) {
        // Reopening a tab whose close flush is still in flight cancels the pending close.
        closingTabIdsRef.current.delete(existing.id);
        activateTab(existing.id);
        onFileOpenedRef.current?.(getTabDisplayPath(existing) ?? entry.path);
        if (focusDocument) {
          onFocusTabDocumentRef.current?.(existing);
          if (existing.loading) {
            armPendingFocusForLoadingTab(existing.id, originElement);
          }
        }
        return;
      }

      const guardDecision = classifyFileOpenGuard(entry);

      // Data files open immediately as temporary, unsaved one-cell DataScript views (M4-28).
      // Above `LARGE_DATA_AUTORUN_BYTES` (50 MiB, M4-29), skip auto-run and show a warning banner
      // offering **Preview 100 rows** and **Run query** so wide/large-row files never stall the tab.
      if (entry.kind === "data") {
        const largeDataWarningBytes =
          guardDecision.kind === "warn_data"
            ? guardDecision.sizeBytes
            : undefined;
        const newTab = createDataFileTab(entry, { largeDataWarningBytes });
        const onlyPristineScratchpad = canReplaceInitialScratchpad(
          tabsRef.current,
        );
        if (onlyPristineScratchpad) {
          disposeTabResources(tabsRef.current[0]!);
          updateTabs(() => [newTab]);
        } else {
          updateTabs((prev) => [...prev, newTab]);
        }
        activateTab(newTab.id);
        onFileOpenedRef.current?.(entry.path);
        if (largeDataWarningBytes === undefined) {
          onDataTabOpenedRef.current?.(newTab);
        }
        if (focusDocument) {
          onFocusTabDocumentRef.current?.(newTab);
        }
        return;
      }

      // Pre-fetch size guard using `sizeBytes` from `GET /api/files` (M4-29):
      // - Above `MAX_EDITABLE_FILE_BYTES` (16 MiB): show a clear oversized-file screen without
      //   calling `GET /api/file` and without mounting an editor.
      // - Above the responsiveness warning threshold (2 MiB text/script/notebook; 256 KiB Markdown):
      //   show an in-tab confirmation card before fetching so the user can open read-only/plain text
      //   or cancel.
      if (
        guardDecision.kind === "too_large" ||
        guardDecision.kind === "warn_editable"
      ) {
        const initialKind =
          entry.kind === "notebook" ||
          entry.kind === "script" ||
          entry.kind === "markdown"
            ? entry.kind
            : guardDecision.kind === "warn_editable"
              ? guardDecision.fileKind
              : isMarkdownFileName(entry.name || entry.path)
                ? "markdown"
                : "text";
        const newTab: OpenTab = {
          id: nextClientId("tab"),
          kind: initialKind,
          path: entry.path,
          title: entry.name || basenamePosix(entry.path),
          loading: false,
          loadError: null,
          largeFileGate:
            guardDecision.kind === "too_large"
              ? {
                  kind: "too_large",
                  sizeBytes: guardDecision.sizeBytes,
                  maxBytes: guardDecision.maxBytes,
                }
              : {
                  kind: "confirm_open",
                  fileKind: guardDecision.fileKind,
                  sizeBytes: guardDecision.sizeBytes,
                  thresholdBytes: guardDecision.thresholdBytes,
                },
          readOnly: false,
          cells: [],
          scriptText: "",
          scriptEditorId: nextClientId(initialKind),
          markdownEditing: false,
          activeCellId: null,
          quickPreviewDismissed: true,
          pinned: false,
          saveState: null,
        };
        const onlyPristineScratchpad = canReplaceInitialScratchpad(
          tabsRef.current,
        );
        if (onlyPristineScratchpad) {
          disposeTabResources(tabsRef.current[0]!);
          updateTabs(() => [newTab]);
        } else {
          updateTabs((prev) => [...prev, newTab]);
        }
        activateTab(newTab.id);
        if (focusDocument) {
          onFocusTabDocumentRef.current?.(newTab);
        }
        return;
      }

      // Text, Markdown, and unprobed `other` entries (M4-26, M4-27, M4-31) validate whole-file
      // UTF-8/no-NUL on `GET /api/file`. Open a `loading: true` tab right away for immediate
      // feedback (e.g. slow cloud downloads) without replacing a pristine Scratchpad until the
      // fetch succeeds; if the user switches tabs while loading, keep their focus; if
      // `GET /api/file` fails (e.g. `422` binary refusal), remove the loading tab and show the
      // error toast so no editor or broken tab is ever left behind.
      if (
        entry.kind === "text" ||
        entry.kind === "markdown" ||
        entry.kind === "other"
      ) {
        const initialKind = entry.kind === "markdown" ? "markdown" : "text";
        const previousActiveTabId = activeTabIdRef.current;
        const scratchpadToReplaceId = canReplaceInitialScratchpad(
          tabsRef.current,
        )
          ? tabsRef.current[0]!.id
          : null;
        const newTab: OpenTab = {
          id: nextClientId("tab"),
          kind: initialKind,
          path: entry.path,
          title: entry.name || basenamePosix(entry.path),
          loading: true,
          loadError: null,
          readOnly: false,
          cells: [],
          scriptText: "",
          scriptEditorId: nextClientId(initialKind),
          markdownEditing: false,
          activeCellId: null,
          quickPreviewDismissed: true,
          pinned: false,
          saveState: null,
        };
        const loadGen = (loadGenByTabRef.current.get(newTab.id) ?? 0) + 1;
        loadGenByTabRef.current.set(newTab.id, loadGen);

        if (focusDocument) {
          pendingFocusOnOpenRef.current = {
            tabId: newTab.id,
            originElement,
          };
        }

        updateTabs((prev) => [...prev, newTab]);
        activateTab(newTab.id);

        const removeLoadingTabWithError = (message: string) => {
          const focusWasOnLoading =
            activeTabIdRef.current === newTab.id &&
            typeof document !== "undefined" &&
            isElementDocumentLoadingForTab(document.activeElement, newTab.id);
          clearPendingFocusOnOpenForTab(newTab.id);
          const current = tabsRef.current.find((t) => t.id === newTab.id);
          if (!current) {
            return;
          }
          const wasActive = activeTabIdRef.current === newTab.id;
          disposeTabResources(current);
          const remaining = tabsRef.current.filter((t) => t.id !== newTab.id);
          let nextFocusedTab: OpenTab | null = null;
          if (remaining.length === 0) {
            const fresh = createScratchpadTab();
            updateTabs(() => [fresh]);
            activateTab(fresh.id);
            nextFocusedTab = fresh;
          } else {
            updateTabs(() => remaining);
            if (wasActive) {
              const fallback =
                remaining.find((t) => t.id === previousActiveTabId) ??
                remaining[0]!;
              activateTab(fallback.id);
              nextFocusedTab = fallback;
            }
          }
          if (focusWasOnLoading && nextFocusedTab) {
            onFocusTabDocumentRef.current?.(nextFocusedTab);
          }
          showToast(message, "error");
        };

        void runtime
          .readFile(entry.path)
          .then((doc) => {
            if (
              unmountedRef.current ||
              loadGenByTabRef.current.get(newTab.id) !== loadGen
            ) {
              return;
            }
            const stillOpen = tabsRef.current.find((t) => t.id === newTab.id);
            if (!stillOpen) {
              clearPendingFocusOnOpenForTab(newTab.id);
              return;
            }
            if (doc.kind !== "text" && doc.kind !== "markdown") {
              removeLoadingTabWithError(
                `Could not open ${newTab.title} as ${initialKind === "markdown" ? "Markdown" : "plain text"}.`,
              );
              return;
            }
            const duplicate = tabsRef.current.find(
              (t) => t.id !== newTab.id && t.path === doc.path,
            );
            if (duplicate) {
              const hadPendingFocus = consumePendingFocusOnOpen(newTab.id);
              const focusWasOnLoading =
                activeTabIdRef.current === newTab.id &&
                typeof document !== "undefined" &&
                isElementDocumentLoadingForTab(
                  document.activeElement,
                  newTab.id,
                );
              const shouldFocus = hadPendingFocus || focusWasOnLoading;
              const wasActive = activeTabIdRef.current === newTab.id;
              disposeTabResources(stillOpen);
              updateTabs((prev) => prev.filter((t) => t.id !== newTab.id));
              closingTabIdsRef.current.delete(duplicate.id);
              if (wasActive) {
                activateTab(duplicate.id);
              }
              onFileOpenedRef.current?.(duplicate.path ?? doc.path);
              if (shouldFocus && wasActive) {
                const mergeOrigin =
                  typeof document !== "undefined"
                    ? document.activeElement
                    : null;
                onFocusTabDocumentRef.current?.(duplicate);
                if (duplicate.loading) {
                  armPendingFocusForLoadingTab(duplicate.id, mergeOrigin);
                }
              }
              return;
            }

            const readOnly = Boolean(doc.readOnly);
            const readOnlyReason = readOnly ? doc.readOnlyReason : undefined;
            const scratchpadTab =
              scratchpadToReplaceId !== null &&
              activeTabIdRef.current === newTab.id
                ? tabsRef.current.find(
                    (t) =>
                      t.id === scratchpadToReplaceId && isPristineScratchpad(t),
                  )
                : undefined;
            if (scratchpadTab) {
              disposeTabResources(scratchpadTab);
            }
            updateTabs((prev) =>
              prev
                .filter((t) => !scratchpadTab || t.id !== scratchpadTab.id)
                .map((t) =>
                  t.id === newTab.id
                    ? {
                        ...t,
                        kind: doc.kind,
                        path: doc.path,
                        loading: false,
                        loadError: null,
                        readOnly,
                        readOnlyReason,
                        scriptText: doc.text,
                        scriptEditorId: nextClientId(doc.kind),
                        markdownEditing: false,
                        saveState: null,
                      }
                    : t,
                ),
            );
            if (!readOnly) {
              saveQueues.attach(newTab.id, doc.path, doc.version);
            }
            onFileOpenedRef.current?.(doc.path);
            const hadPendingFocus = consumePendingFocusOnOpen(newTab.id);
            const focusWasOnLoading =
              activeTabIdRef.current === newTab.id &&
              typeof document !== "undefined" &&
              isElementDocumentLoadingForTab(document.activeElement, newTab.id);
            if (hadPendingFocus || focusWasOnLoading) {
              const loadedTab = tabsRef.current.find((t) => t.id === newTab.id);
              if (loadedTab) {
                onFocusTabDocumentRef.current?.(loadedTab);
              }
            }
          })
          .catch((err: unknown) => {
            if (
              unmountedRef.current ||
              loadGenByTabRef.current.get(newTab.id) !== loadGen
            ) {
              return;
            }
            if (isRuntimeError(err) && err.kind === "payload_too_large") {
              const scratchpadTab =
                scratchpadToReplaceId !== null &&
                activeTabIdRef.current === newTab.id
                  ? tabsRef.current.find(
                      (t) =>
                        t.id === scratchpadToReplaceId &&
                        isPristineScratchpad(t),
                    )
                  : undefined;
              if (scratchpadTab) {
                disposeTabResources(scratchpadTab);
                updateTabs((prev) =>
                  prev.filter((t) => t.id !== scratchpadTab.id),
                );
              }
              markTabTooLarge(
                newTab.id,
                err.message,
                entry.sizeBytes !== undefined &&
                  entry.sizeBytes > MAX_EDITABLE_FILE_BYTES
                  ? entry.sizeBytes
                  : undefined,
              );
              return;
            }
            const message = err instanceof Error ? err.message : String(err);
            removeLoadingTabWithError(message);
          });
        return;
      }

      if (entry.kind !== "notebook" && entry.kind !== "script") {
        return;
      }

      const newTab: OpenTab = {
        id: nextClientId("tab"),
        kind: entry.kind,
        path: entry.path,
        title: entry.name,
        loading: true,
        loadError: null,
        cells: [],
        scriptText: "",
        scriptEditorId: nextClientId("script"),
        activeCellId: null,
        quickPreviewDismissed: true,
        pinned: false,
        saveState: null,
      };

      // Replace a single unpinned, pristine untouched Scratchpad so the tab bar stays clean.
      const onlyPristineScratchpad = canReplaceInitialScratchpad(
        tabsRef.current,
      );

      if (onlyPristineScratchpad) {
        disposeTabResources(tabsRef.current[0]!);
        updateTabs(() => [newTab]);
      } else {
        updateTabs((prev) => [...prev, newTab]);
      }
      if (focusDocument) {
        pendingFocusOnOpenRef.current = {
          tabId: newTab.id,
          originElement,
        };
      }
      activateTab(newTab.id);
      onFileOpenedRef.current?.(entry.path);
      void fetchIntoTab(newTab.id, entry.path);
    },
    [
      runtime,
      disposeTabResources,
      updateTabs,
      activateTab,
      saveQueues,
      showToast,
      fetchIntoTab,
      armPendingFocusForLoadingTab,
      consumePendingFocusOnOpen,
      clearPendingFocusOnOpenForTab,
      markTabTooLarge,
    ],
  );

  const handleNewScratchpad = useCallback(() => {
    const scratch = createScratchpadTab();
    updateTabs((prev) => [...prev, scratch]);
    activateTab(scratch.id);
    if (scratch.activeCellId) {
      pendingFocusEditorIdRef.current = scratch.activeCellId;
    }
  }, [updateTabs, activateTab]);

  const handleCloseTab = useCallback(
    async (tabId: string) => {
      await requestTabClose(tabId, {
        getTabs: () => tabsRef.current,
        saveQueues,
        closingTabIds: closingTabIdsRef.current,
        setPendingDiscardTab,
        closeTabImmediately,
        activateTab,
        scrollTabToTop,
        showToast,
      });
    },
    [
      saveQueues,
      setPendingDiscardTab,
      closeTabImmediately,
      activateTab,
      scrollTabToTop,
      showToast,
    ],
  );

  const retargetTabsForRename = useCallback(
    (oldPath: string, renamedEntry: FileEntry) => {
      if (renamedEntry.kind === "directory") {
        const retargetOps: Array<{
          tabId: string;
          nextPath: string;
          isText: boolean;
          loading: boolean;
          skipSync: boolean;
        }> = [];
        const prefix = `${oldPath}/`;
        updateTabs((prev) =>
          prev.map((tab) => {
            if (!tab.path || !tab.path.startsWith(prefix)) {
              return tab;
            }
            const nextPath = `${renamedEntry.path}${tab.path.slice(oldPath.length)}`;
            retargetOps.push({
              tabId: tab.id,
              nextPath,
              isText: isNonDataScriptTab(tab),
              loading: tab.loading,
              skipSync:
                Boolean(tab.largeFileGate) ||
                isClientLargeReadOnlyReason(tab.readOnlyReason),
            });
            return { ...tab, path: nextPath };
          }),
        );
        // Apply save-queue retargeting AFTER `updateTabs` so synchronous `onSaveStateChange`
        // notifications are never overwritten by the outer `updateTabs` commit.
        for (const op of retargetOps) {
          saveQueues.retarget(op.tabId, op.nextPath);
          if (
            op.isText &&
            !op.loading &&
            !op.skipSync &&
            !saveQueues.get(op.tabId)?.getState().hasUnsavedChanges
          ) {
            void syncReadOnlyTabFromDisk(op.tabId, op.nextPath, {
              ignoreTransientErrors: true,
              allowWritable: true,
            });
          }
        }
        return;
      }

      const nextKind =
        renamedEntry.kind === "script"
          ? "script"
          : renamedEntry.kind === "text"
            ? "text"
            : renamedEntry.kind === "markdown"
              ? "markdown"
              : "notebook";
      const toDispose: OpenTab[] = [];
      const retargetOps: Array<{
        tabId: string;
        nextPath: string;
        diskVersion?: string;
        fallbackTab: OpenTab;
      }> = [];
      const reloadTargets: Array<{ tabId: string; newPath: string }> = [];

      updateTabs((prev) =>
        prev.map((tab) => {
          if (tab.path !== oldPath) {
            return tab;
          }
          const nextTitle =
            renamedEntry.name || basenamePosix(renamedEntry.path);
          if (tab.kind !== nextKind) {
            // Gated tabs (`confirm_open` / `too_large`) have not been confirmed/loaded yet:
            // update their path, title, kind, and gate metadata in place without fetching.
            if (tab.largeFileGate) {
              const nextGate: LargeFileGate =
                tab.largeFileGate.kind === "confirm_open"
                  ? (() => {
                      const nextThreshold =
                        editableWarningThresholdFor(nextKind);
                      return {
                        ...tab.largeFileGate,
                        fileKind: nextKind,
                        thresholdBytes:
                          tab.largeFileGate.sizeBytes > nextThreshold
                            ? nextThreshold
                            : tab.largeFileGate.thresholdBytes,
                      };
                    })()
                  : tab.largeFileGate;
              return {
                ...tab,
                kind: nextKind,
                path: renamedEntry.path,
                title: nextTitle,
                largeFileGate: nextGate,
                markdownEditing: nextKind === "markdown" ? false : undefined,
              };
            }
            const isTextMarkdownSwitch =
              (tab.kind === "text" && nextKind === "markdown") ||
              (tab.kind === "markdown" && nextKind === "text");
            // Keep large-file read-only / plain-text Markdown mode on rename instead of
            // refetching multi-MiB files or switching back to rendered Markdown.
            if (
              isTextMarkdownSwitch &&
              isClientLargeReadOnlyReason(tab.readOnlyReason)
            ) {
              return {
                ...tab,
                path: renamedEntry.path,
                title: nextTitle,
              };
            }
            if (
              isTextMarkdownSwitch &&
              saveQueues.get(tab.id)?.getState().hasUnsavedChanges
            ) {
              // Both `"text"` and `"markdown"` are `{ text }` documents, so retarget in place
              // and preserve unsaved edits + the active save queue rather than reloading.
              const updatedTab: OpenTab = {
                ...tab,
                kind: nextKind,
                path: renamedEntry.path,
                title: nextTitle,
                markdownEditing: nextKind === "markdown" ? true : undefined,
              };
              retargetOps.push({
                tabId: tab.id,
                nextPath: renamedEntry.path,
                diskVersion: renamedEntry.version,
                fallbackTab: updatedTab,
              });
              return updatedTab;
            }
            toDispose.push(tab);
            reloadTargets.push({ tabId: tab.id, newPath: renamedEntry.path });
            return {
              ...tab,
              kind: nextKind,
              path: renamedEntry.path,
              title: nextTitle,
              markdownEditing: nextKind === "markdown" ? false : undefined,
              saveState: null,
            };
          }
          const updatedTab: OpenTab = {
            ...tab,
            path: renamedEntry.path,
            title: nextTitle,
          };
          retargetOps.push({
            tabId: tab.id,
            nextPath: renamedEntry.path,
            diskVersion: renamedEntry.version,
            fallbackTab: updatedTab,
          });
          return updatedTab;
        }),
      );

      for (const tab of toDispose) {
        disposeTabResources(tab);
      }
      for (const op of retargetOps) {
        // Retarget the path only, keeping the queue's existing base version. If the file changed
        // on disk externally before the rename, `renamedEntry.version` differs from the queue's
        // version — surface an external conflict instead of silently adopting the diverged version.
        saveQueues.retarget(op.tabId, op.nextPath);
        if (op.diskVersion !== undefined) {
          const queue = saveQueues.get(op.tabId);
          if (queue && queue.getState().version !== op.diskVersion) {
            const latestTab =
              tabsRef.current.find((t) => t.id === op.tabId) ?? op.fallbackTab;
            const currentDoc: FileDocumentInput = isTextDocTab(latestTab)
              ? { text: latestTab.scriptText }
              : {
                  cells: latestTab.cells.map(({ kind, text }) => ({
                    kind,
                    text,
                  })),
                };
            queue.markExternalConflict(currentDoc, op.diskVersion);
          }
        }
      }
      for (const item of reloadTargets) {
        void fetchIntoTab(item.tabId, item.newPath);
      }
    },
    [
      updateTabs,
      saveQueues,
      disposeTabResources,
      fetchIntoTab,
      syncReadOnlyTabFromDisk,
    ],
  );

  const handleTogglePinTab = useCallback(
    (tabId: string) => {
      const target = tabsRef.current.find((t) => t.id === tabId);
      if (!target) {
        return;
      }
      if (!target.pinned) {
        // Pinning a tab whose close flush is in flight cancels the pending close.
        closingTabIdsRef.current.delete(tabId);
      }
      updateTabs((prev) => applyTogglePinTab(prev, tabId) ?? prev);
    },
    [updateTabs],
  );

  const handleCloseOtherTabs = useCallback(
    async (keepTabId: string) => {
      const targets = getClosableOtherTabIds(tabsRef.current, keepTabId);
      await requestBatchCloseTabs(targets, {
        getTabs: () => tabsRef.current,
        saveQueues,
        closingTabIds: closingTabIdsRef.current,
        closeTabImmediately,
        showToast,
      });
    },
    [saveQueues, closeTabImmediately, showToast],
  );

  const handleCloseUnpinnedTabs = useCallback(async () => {
    const targets = getClosableUnpinnedTabIds(tabsRef.current);
    await requestBatchCloseTabs(targets, {
      getTabs: () => tabsRef.current,
      saveQueues,
      closingTabIds: closingTabIdsRef.current,
      closeTabImmediately,
      showToast,
    });
  }, [saveQueues, closeTabImmediately, showToast]);

  const cancelDiscardTab = useCallback(() => {
    setPendingDiscardTab(null);
  }, [setPendingDiscardTab]);

  const confirmDiscardTab = useCallback(() => {
    const target = pendingDiscardTabRef.current;
    setPendingDiscardTab(null);
    if (target) {
      closeTabImmediately(target.id);
    }
  }, [setPendingDiscardTab, closeTabImmediately]);

  // ---------------------------------------------------------------------------
  // Document edits, cell structure mutations & auto-save queue wiring
  // ---------------------------------------------------------------------------

  const handleCellChange = useCallback(
    (tabId: string, cellId: string, nextText: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || tab.largeFileGate) {
        return;
      }
      const nextCells = applyCellChange(tab.cells, cellId, nextText);
      updateTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, cells: nextCells } : t)),
      );
      saveQueues.enqueueNotebook(tabId, nextCells);
    },
    [updateTabs, saveQueues],
  );

  const handleScriptChange = useCallback(
    (tabId: string, nextText: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || tab.readOnly || tab.largeFileGate) {
        return;
      }
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, scriptText: nextText } : t,
        ),
      );
      if (tab.kind !== "data") {
        saveQueues.enqueueScript(tabId, nextText);
      }
    },
    [updateTabs, saveQueues],
  );

  const handleFocusCell = useCallback(
    (tabId: string, cellId: string) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId && t.activeCellId !== cellId
            ? { ...t, activeCellId: cellId }
            : t,
        ),
      );
    },
    [updateTabs],
  );

  const handleAddCell = useCallback(
    (
      tabId: string,
      kind: CellKind,
      afterIndex?: number,
      options?: AddCellOptions,
    ): string | null => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || !isNotebookTab(tab) || tab.largeFileGate) {
        return null;
      }
      const { nextCells, newCell } = applyAddCell(tab.cells, kind, afterIndex);
      pushCellUndo(tabId, {
        kind: "insert",
        cellId: newCell.id,
        prevActiveCellId: tab.activeCellId,
        initialText: newCell.text,
      });
      if ((options?.focusMode ?? "editor") === "editor") {
        pendingFocusEditorIdRef.current = newCell.id;
      }
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, cells: nextCells, activeCellId: newCell.id }
            : t,
        ),
      );
      saveQueues.enqueueNotebook(tabId, nextCells);
      return newCell.id;
    },
    [pushCellUndo, updateTabs, saveQueues],
  );

  const handleDeleteCell = useCallback(
    (tabId: string, cellId: string): string | null => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return null;
      }
      const idx = tab.cells.findIndex((c) => c.id === cellId);
      const deletedCell = idx >= 0 ? tab.cells[idx] : undefined;
      const result = applyDeleteCell(tab.cells, tab.activeCellId, cellId);
      if (!result || !deletedCell) {
        return null;
      }
      pushCellUndo(tabId, {
        kind: "delete",
        cell: deletedCell,
        index: idx,
        prevActiveCellId: tab.activeCellId,
      });
      editorStateCacheRef.current.delete(cellId);
      editorDiagnosticsCacheRef.current.delete(cellId);
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                cells: result.nextCells,
                activeCellId: result.nextActiveCellId,
              }
            : t,
        ),
      );
      saveQueues.enqueueNotebook(tabId, result.nextCells);
      return result.nextActiveCellId;
    },
    [pushCellUndo, updateTabs, saveQueues],
  );

  const handleMoveCell = useCallback(
    (tabId: string, fromIndex: number, toIndex: number) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      const nextCells = applyMoveCell(tab.cells, fromIndex, toIndex);
      if (!nextCells) {
        return;
      }
      const movedCell = nextCells[toIndex];
      if (movedCell) {
        pushCellUndo(tabId, {
          kind: "move",
          cellId: movedCell.id,
          fromIndex,
          toIndex,
        });
      }
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                cells: nextCells,
                activeCellId: movedCell?.id ?? t.activeCellId,
              }
            : t,
        ),
      );
      saveQueues.enqueueNotebook(tabId, nextCells);
    },
    [pushCellUndo, updateTabs, saveQueues],
  );

  const handleConvertCellKind = useCallback(
    (
      tabId: string,
      cellId: string,
      nextKind: CellKind,
      options?: ConvertCellKindOptions,
    ) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      const existing = tab.cells.find((c) => c.id === cellId);
      if (!existing || existing.kind === nextKind) {
        return;
      }
      const focusMode = options?.focusMode ?? "editor";
      const editing = options?.editing ?? focusMode === "editor";
      const nextCells = applyConvertCellKind(tab.cells, cellId, nextKind, {
        editing,
      });
      if (!nextCells) {
        return;
      }
      pushCellUndo(tabId, {
        kind: "convert",
        cellId,
        prevKind: existing.kind,
      });
      if (focusMode === "editor") {
        // Keep editor focus after converting between DataScript and Markdown from buttons/menus.
        pendingFocusEditorIdRef.current = cellId;
      }
      updateTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, cells: nextCells } : t)),
      );
      saveQueues.enqueueNotebook(tabId, nextCells);
    },
    [pushCellUndo, updateTabs, saveQueues],
  );

  const handleCopyCell = useCallback(
    (tabId: string, cellId: string): CellKind | null => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const cell = tab?.cells.find((c) => c.id === cellId);
      if (!cell) {
        return null;
      }
      setCellClipboard({ kind: cell.kind, text: cell.text });
      return cell.kind;
    },
    [setCellClipboard],
  );

  const handleCutCell = useCallback(
    (tabId: string, cellId: string): string | null => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const cell = tab?.cells.find((c) => c.id === cellId);
      if (!cell) {
        return null;
      }
      setCellClipboard({ kind: cell.kind, text: cell.text });
      return handleDeleteCell(tabId, cellId);
    },
    [setCellClipboard, handleDeleteCell],
  );

  const handlePasteCell = useCallback(
    (
      tabId: string,
      afterIndex?: number,
      options?: AddCellOptions,
    ): string | null => {
      const clip = cellClipboardRef.current;
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!clip || !tab || !isNotebookTab(tab) || tab.largeFileGate) {
        return null;
      }
      const newCell: EditableCell = {
        id: nextClientId("cell"),
        kind: clip.kind,
        text: clip.text,
        ...(clip.kind === "markdown" ? { editing: false } : {}),
      };
      const insertAt =
        afterIndex !== undefined
          ? Math.max(0, Math.min(afterIndex + 1, tab.cells.length))
          : tab.cells.length;
      const nextCells = [
        ...tab.cells.slice(0, insertAt),
        newCell,
        ...tab.cells.slice(insertAt),
      ];
      pushCellUndo(tabId, {
        kind: "insert",
        cellId: newCell.id,
        prevActiveCellId: tab.activeCellId,
        initialText: newCell.text,
      });
      if ((options?.focusMode ?? "frame") === "editor") {
        pendingFocusEditorIdRef.current = newCell.id;
      }
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, cells: nextCells, activeCellId: newCell.id }
            : t,
        ),
      );
      saveQueues.enqueueNotebook(tabId, nextCells);
      return newCell.id;
    },
    [pushCellUndo, updateTabs, saveQueues],
  );

  const handleUndoCellStructure = useCallback(
    (
      tabId: string,
    ): {
      readonly focusCellId: string | null;
      readonly announcement: string;
    } | null => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || !isNotebookTab(tab)) {
        return null;
      }
      const stack = cellUndoByTabRef.current.get(tabId);
      if (!stack || stack.length === 0) {
        return null;
      }
      const remaining = [...stack];
      while (remaining.length > 0) {
        const entry = remaining.pop()!;
        const applied = applyCellStructureUndo(tab.cells, entry);
        if (applied) {
          cellUndoByTabRef.current.set(tabId, remaining);
          setCellUndoCountsByTab((counts) => ({
            ...counts,
            [tabId]: remaining.length,
          }));
          if (entry.kind === "insert") {
            editorStateCacheRef.current.delete(entry.cellId);
            editorDiagnosticsCacheRef.current.delete(entry.cellId);
          }
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    cells: applied.nextCells,
                    activeCellId: applied.nextActiveCellId,
                  }
                : t,
            ),
          );
          saveQueues.enqueueNotebook(tabId, applied.nextCells);
          return {
            focusCellId: applied.focusCellId,
            announcement: applied.announcement,
          };
        }
      }
      cellUndoByTabRef.current.set(tabId, []);
      setCellUndoCountsByTab((counts) => ({ ...counts, [tabId]: 0 }));
      return null;
    },
    [updateTabs, saveQueues],
  );

  const handleSetCellEditing = useCallback(
    (tabId: string, cellId: string, editing: boolean) => {
      if (editing) {
        pendingFocusEditorIdRef.current = cellId;
      }
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                cells: applySetCellEditing(t.cells, cellId, editing),
                ...(editing ? { activeCellId: cellId } : {}),
              }
            : t,
        ),
      );
    },
    [updateTabs],
  );

  const handleSetMarkdownEditing = useCallback(
    (tabId: string, editing: boolean) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId && t.kind === "markdown"
            ? { ...t, markdownEditing: editing && !t.readOnly }
            : t,
        ),
      );
    },
    [updateTabs],
  );

  const handleDismissQuickPreview = useCallback(
    (tabId: string) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, quickPreviewDismissed: true } : t,
        ),
      );
    },
    [updateTabs],
  );

  const handleRegisterEditorHandle = useCallback(
    (editorId: string, handle: CodeMirrorHandle | null) => {
      if (handle) {
        editorHandlesRef.current.set(editorId, handle);
        if (pendingFocusEditorIdRef.current === editorId) {
          pendingFocusEditorIdRef.current = null;
          handle.focus();
        }
      } else {
        editorHandlesRef.current.delete(editorId);
      }
    },
    [],
  );

  const handleRetryLoad = useCallback(
    (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab?.path) {
        return;
      }
      const recorded = lastFetchOptionsByTabRef.current.get(tabId);
      if (recorded) {
        void fetchIntoTab(tab.id, tab.path, recorded);
        return;
      }
      if (isClientLargeReadOnlyReason(tab.readOnlyReason)) {
        void fetchIntoTab(tab.id, tab.path, {
          readOnly: true,
          asPlainText: tab.readOnlyReason === "largeMarkdown",
          closeOn422: true,
          notifyOpened: true,
        });
        return;
      }
      const isTextOrMarkdown = tab.kind === "text" || tab.kind === "markdown";
      void fetchIntoTab(tab.id, tab.path, {
        guardLoadedSize: true,
        closeOn422: isTextOrMarkdown,
        notifyOpened: isTextOrMarkdown,
      });
    },
    [fetchIntoTab],
  );

  const handleConfirmOpenLargeFile = useCallback(
    (tabId: string, options?: ConfirmLargeFileOptions) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab?.path || tab.largeFileGate?.kind !== "confirm_open") {
        return;
      }
      const targetPath = tab.path;
      const gateKind = tab.largeFileGate.fileKind;
      if (gateKind === "notebook" || gateKind === "script") {
        onFileOpenedRef.current?.(targetPath);
        void fetchIntoTab(tab.id, targetPath, options);
        return;
      }
      void fetchIntoTab(tab.id, targetPath, {
        ...options,
        closeOn422: true,
        expectTextOrMarkdown: gateKind,
        notifyOpened: true,
      });
    },
    [fetchIntoTab],
  );

  const recheckTooLargeTab = useCallback(
    async (tabId: string, targetPath: string): Promise<void> => {
      const loadGen = (loadGenByTabRef.current.get(tabId) ?? 0) + 1;
      loadGenByTabRef.current.set(tabId, loadGen);

      if (runtime.capabilities.workspaceFiles) {
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === tabId ? { ...t, loading: true, loadError: null } : t,
          ),
        );
        try {
          const entries = await runtime.listFiles(dirnamePosix(targetPath), {
            includeHidden: true,
          });
          if (
            unmountedRef.current ||
            loadGenByTabRef.current.get(tabId) !== loadGen
          ) {
            return;
          }
          const latest = tabsRef.current.find((t) => t.id === tabId);
          if (!latest) {
            return;
          }
          if (latest.path && latest.path !== targetPath) {
            void recheckTooLargeTab(tabId, latest.path);
            return;
          }
          const entry = entries.find((e) => e.path === targetPath);
          if (entry) {
            const decision = classifyFileOpenGuard(entry);
            if (decision.kind === "too_large") {
              markTabTooLarge(tabId, undefined, decision.sizeBytes);
              return;
            }
            if (decision.kind === "warn_editable") {
              saveQueues.dispose(tabId);
              clearCellUndoHistory(tabId);
              updateTabs((prev) =>
                prev.map((t) =>
                  t.id === tabId
                    ? {
                        ...t,
                        kind: decision.fileKind,
                        loading: false,
                        loadError: null,
                        largeFileGate: {
                          kind: "confirm_open",
                          fileKind: decision.fileKind,
                          sizeBytes: decision.sizeBytes,
                          thresholdBytes: decision.thresholdBytes,
                        },
                        readOnly: false,
                        readOnlyReason: undefined,
                        unsavedReadOnlyEdits: false,
                        cells: [],
                        scriptText: "",
                        activeCellId: null,
                        saveState: null,
                      }
                    : t,
                ),
              );
              return;
            }
          }
        } catch {
          if (
            unmountedRef.current ||
            loadGenByTabRef.current.get(tabId) !== loadGen
          ) {
            return;
          }
          const latest = tabsRef.current.find((t) => t.id === tabId);
          if (!latest) {
            return;
          }
          if (latest.path && latest.path !== targetPath) {
            void recheckTooLargeTab(tabId, latest.path);
            return;
          }
        }
      }

      const latest = tabsRef.current.find((t) => t.id === tabId);
      if (!latest) {
        return;
      }
      const resolvedPath = latest.path ?? targetPath;
      const isTextOrMarkdown =
        latest.kind === "text" || latest.kind === "markdown";
      void fetchIntoTab(tabId, resolvedPath, {
        guardLoadedSize: true,
        closeOn422: isTextOrMarkdown,
        notifyOpened: true,
      });
    },
    [
      runtime,
      updateTabs,
      markTabTooLarge,
      saveQueues,
      clearCellUndoHistory,
      fetchIntoTab,
    ],
  );

  const handleRecheckTooLargeFile = useCallback(
    (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (
        !tab?.path ||
        tab.loading ||
        tab.largeFileGate?.kind !== "too_large"
      ) {
        return;
      }
      void recheckTooLargeTab(tab.id, tab.path);
    },
    [recheckTooLargeTab],
  );

  const handleDismissLargeDataWarning = useCallback(
    (tabId: string) => {
      updateTabs((prev) => {
        if (
          !prev.some(
            (t) => t.id === tabId && t.largeDataWarningBytes !== undefined,
          )
        ) {
          return prev;
        }
        return prev.map((t) =>
          t.id === tabId && t.largeDataWarningBytes !== undefined
            ? { ...t, largeDataWarningBytes: undefined }
            : t,
        );
      });
    },
    [updateTabs],
  );

  const handleSaveActiveTab = useCallback(
    ({ canSaveScratchpad, onOpenSaveScratchpad }: SaveActiveTabOptions) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab || tab.readOnly || tab.largeFileGate) {
        return;
      }
      if (tab.kind === "data") {
        showToast("Data views aren't saved.", "info");
        return;
      }
      if (tab.path === null) {
        if (canSaveScratchpad) {
          onOpenSaveScratchpad();
        }
        return;
      }
      const queue = saveQueues.get(tab.id);
      if (!queue) {
        return;
      }
      if (queue.getState().status === "conflict") {
        scrollTabToTop(tab.id);
        return;
      }
      void queue.flush();
    },
    [saveQueues, scrollTabToTop, showToast],
  );

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]!;

  return {
    tabs,
    tabsRef,
    activeTabId,
    activeTabIdRef,
    activeTab,
    pendingDiscardTab,
    cellClipboard,
    canUndoCellStructure,
    saveQueues,
    editorStateCacheRef,
    editorDiagnosticsCacheRef,
    editorHandlesRef,
    scrollTopCacheRef,
    canvasScrollRef,
    updateTabs,
    activateTab,
    disposeTabResources,
    clearCellUndoHistory,
    fetchIntoTab,
    syncReadOnlyTabFromDisk,
    markReadOnlyTabRemoved,
    requestEditorFocus,
    noteDocumentFocusElement,
    scrollTabToTop,
    handleSelectTab,
    handleOpenFile,
    handleNewScratchpad,
    handleCloseTab,
    closeTabImmediately,
    retargetTabsForRename,
    handleTogglePinTab,
    handleCloseOtherTabs,
    handleCloseUnpinnedTabs,
    confirmDiscardTab,
    cancelDiscardTab,
    handleCellChange,
    handleScriptChange,
    handleFocusCell,
    handleAddCell,
    handleDeleteCell,
    handleMoveCell,
    handleConvertCellKind,
    handleCopyCell,
    handleCutCell,
    handlePasteCell,
    handleUndoCellStructure,
    handleSetCellEditing,
    handleSetMarkdownEditing,
    handleDismissQuickPreview,
    handleRegisterEditorHandle,
    handleRetryLoad,
    handleConfirmOpenLargeFile,
    handleRecheckTooLargeFile,
    handleDismissLargeDataWarning,
    handleSaveActiveTab,
  };
}
