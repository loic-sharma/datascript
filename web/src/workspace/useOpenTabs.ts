import type { EditorState } from "@codemirror/state";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type {
  CellDiagnostic,
  CellKind,
  FileDocumentInput,
  FileEntry,
  Runtime,
  SaveQueueState,
} from "../runtime/index.ts";
import type { CodeMirrorHandle } from "./CodeMirrorEditor.tsx";
import { basenamePosix } from "./paths.ts";
import {
  applyAddCell,
  applyCellChange,
  applyConvertCellKind,
  applyDeleteCell,
  applyMoveCell,
  applySetCellEditing,
  applyTogglePinTab,
  canReplaceInitialScratchpad,
  createScratchpadTab,
  getClosableOtherTabIds,
  getClosableUnpinnedTabIds,
  isPristineScratchpad,
  nextClientId,
  removeTabOnClose,
  type PendingDiscardTab,
  type ShowToast,
} from "./tabHelpers.ts";
import type { EditableCell, OpenTab } from "./types.ts";
import { useSaveQueues, type SaveQueuesHandle } from "./useSaveQueues.ts";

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
  if (closing.path === null && !isPristineScratchpad(closing)) {
    deps.setPendingDiscardTab({
      id: closing.id,
      title: closing.title,
      reason: "unsaved",
    });
    return;
  }

  if (closing.autoSaveInitError) {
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

    if (tab.path === null && !isPristineScratchpad(tab)) {
      keptUnsavedCount += 1;
      continue;
    }
    if (tab.autoSaveInitError) {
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

export interface UseOpenTabsOptions {
  readonly runtime: Runtime;
  readonly showToast: ShowToast;
}

export interface SaveActiveTabOptions {
  readonly canSaveScratchpad: boolean;
  readonly onOpenSaveScratchpad: () => void;
}

export interface OpenTabsState {
  readonly tabs: readonly OpenTab[];
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly activeTabId: string;
  readonly activeTabIdRef: RefObject<string>;
  readonly activeTab: OpenTab;
  readonly pendingDiscardTab: PendingDiscardTab | null;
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
  readonly fetchIntoTab: (tabId: string, filePath: string) => Promise<void>;
  readonly requestEditorFocus: (editorId: string) => void;
  readonly scrollTabToTop: (tabId: string) => void;
  readonly handleSelectTab: (tabId: string) => void;
  readonly handleOpenFile: (entry: FileEntry) => void;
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
  ) => void;
  readonly handleDeleteCell: (tabId: string, cellId: string) => void;
  readonly handleMoveCell: (
    tabId: string,
    fromIndex: number,
    toIndex: number,
  ) => void;
  readonly handleConvertCellKind: (
    tabId: string,
    cellId: string,
    nextKind: CellKind,
  ) => void;
  readonly handleSetCellEditing: (
    tabId: string,
    cellId: string,
    editing: boolean,
  ) => void;
  readonly handleDismissQuickPreview: (tabId: string) => void;
  readonly handleRegisterEditorHandle: (
    editorId: string,
    handle: CodeMirrorHandle | null,
  ) => void;
  readonly handleRetryLoad: (tabId: string) => void;
  readonly handleSaveActiveTab: (options: SaveActiveTabOptions) => void;
}

/**
 * Manages open workspace tabs, CodeMirror state/scroll caches, `FileSaveQueue` wiring,
 * debounced edits, cell structure mutations, and pending-close flush synchronization.
 */
export function useOpenTabs({
  runtime,
  showToast,
}: UseOpenTabsOptions): OpenTabsState {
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
  // Per-tab load generation counter so superseded `fetchIntoTab` calls never overwrite or re-fetch.
  const loadGenByTabRef = useRef<Map<string, number>>(new Map());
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

  const handleSaveStateChange = useCallback(
    (tabId: string, nextSaveState: SaveQueueState) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, saveState: nextSaveState } : t,
        ),
      );
    },
    [updateTabs],
  );

  const hasOtherUnsavedTabs = useCallback(
    () =>
      tabsRef.current.some(
        (tab) =>
          (tab.path === null && !isPristineScratchpad(tab)) ||
          Boolean(tab.autoSaveInitError),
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
      loadGenByTabRef.current.set(
        tab.id,
        (loadGenByTabRef.current.get(tab.id) ?? 0) + 1,
      );
      for (const cell of tab.cells) {
        editorStateCacheRef.current.delete(cell.id);
        editorDiagnosticsCacheRef.current.delete(cell.id);
      }
      editorStateCacheRef.current.delete(tab.scriptEditorId);
      editorDiagnosticsCacheRef.current.delete(tab.scriptEditorId);
      scrollTopCacheRef.current.delete(tab.id);
    },
    [saveQueues],
  );

  // ---------------------------------------------------------------------------
  // Tab lifecycle: open, switch, close, create Scratchpad
  // ---------------------------------------------------------------------------

  const fetchIntoTab = useCallback(
    async (tabId: string, filePath: string) => {
      const loadGen = (loadGenByTabRef.current.get(tabId) ?? 0) + 1;
      loadGenByTabRef.current.set(tabId, loadGen);

      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, loading: true, loadError: null } : t,
        ),
      );

      try {
        const doc = await runtime.readFile(filePath);
        // Ignore if superseded by a newer fetch (e.g. kind-changing rename) or if the tab closed.
        if (loadGenByTabRef.current.get(tabId) !== loadGen) {
          return;
        }
        const latest = tabsRef.current.find((t) => t.id === tabId);
        if (!latest) {
          return;
        }
        if (latest.path && latest.path !== filePath) {
          void fetchIntoTab(tabId, latest.path);
          return;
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
                    cells,
                    activeCellId: cells[0]?.id ?? null,
                  }
                : t,
            ),
          );
          saveQueues.attach(tabId, doc.path, doc.version);
        } else {
          const scriptEditorId = nextClientId("script");
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    kind: "script",
                    loading: false,
                    loadError: null,
                    scriptText: doc.text,
                    scriptEditorId,
                  }
                : t,
            ),
          );
          saveQueues.attach(tabId, doc.path, doc.version);
        }
      } catch (err: unknown) {
        if (loadGenByTabRef.current.get(tabId) !== loadGen) {
          return;
        }
        const latest = tabsRef.current.find((t) => t.id === tabId);
        if (!latest) {
          return;
        }
        if (latest.path && latest.path !== filePath) {
          void fetchIntoTab(tabId, latest.path);
          return;
        }
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  loading: false,
                  loadError:
                    err instanceof Error ? err.message : String(err),
                }
              : t,
          ),
        );
      }
    },
    [runtime, updateTabs, saveQueues],
  );

  const handleSelectTab = useCallback(
    (tabId: string) => {
      // Selecting a tab while its close flush is in flight cancels the pending close.
      closingTabIdsRef.current.delete(tabId);
      activateTab(tabId);
    },
    [activateTab],
  );

  const handleOpenFile = useCallback(
    (entry: FileEntry) => {
      if (entry.kind !== "notebook" && entry.kind !== "script") {
        return;
      }
      const existing = tabsRef.current.find((t) => t.path === entry.path);
      if (existing) {
        // Reopening a tab whose close flush is still in flight cancels the pending close.
        closingTabIdsRef.current.delete(existing.id);
        activateTab(existing.id);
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
      activateTab(newTab.id);
      void fetchIntoTab(newTab.id, entry.path);
    },
    [disposeTabResources, updateTabs, activateTab, fetchIntoTab],
  );

  const handleNewScratchpad = useCallback(() => {
    const scratch = createScratchpadTab();
    updateTabs((prev) => [...prev, scratch]);
    activateTab(scratch.id);
    if (scratch.activeCellId) {
      pendingFocusEditorIdRef.current = scratch.activeCellId;
    }
  }, [updateTabs, activateTab]);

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
        const retargetOps: Array<{ tabId: string; nextPath: string }> = [];
        const prefix = `${oldPath}/`;
        updateTabs((prev) =>
          prev.map((tab) => {
            if (!tab.path || !tab.path.startsWith(prefix)) {
              return tab;
            }
            const nextPath = `${renamedEntry.path}${tab.path.slice(oldPath.length)}`;
            retargetOps.push({ tabId: tab.id, nextPath });
            return { ...tab, path: nextPath };
          }),
        );
        // Apply save-queue retargeting AFTER `updateTabs` so synchronous `onSaveStateChange`
        // notifications are never overwritten by the outer `updateTabs` commit.
        for (const op of retargetOps) {
          saveQueues.retarget(op.tabId, op.nextPath);
        }
        return;
      }

      const nextKind = renamedEntry.kind === "script" ? "script" : "notebook";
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
            toDispose.push(tab);
            reloadTargets.push({ tabId: tab.id, newPath: renamedEntry.path });
            return {
              ...tab,
              kind: nextKind,
              path: renamedEntry.path,
              title: nextTitle,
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
            const currentDoc: FileDocumentInput =
              latestTab.kind === "script"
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
    [updateTabs, saveQueues, disposeTabResources, fetchIntoTab],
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
      if (!tab) {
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
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, scriptText: nextText } : t,
        ),
      );
      saveQueues.enqueueScript(tabId, nextText);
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
    (tabId: string, kind: CellKind, afterIndex?: number) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      const { nextCells, newCell } = applyAddCell(tab.cells, kind, afterIndex);
      pendingFocusEditorIdRef.current = newCell.id;
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, cells: nextCells, activeCellId: newCell.id }
            : t,
        ),
      );
      saveQueues.enqueueNotebook(tabId, nextCells);
    },
    [updateTabs, saveQueues],
  );

  const handleDeleteCell = useCallback(
    (tabId: string, cellId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      const result = applyDeleteCell(tab.cells, tab.activeCellId, cellId);
      if (!result) {
        return;
      }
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
    },
    [updateTabs, saveQueues],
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
    [updateTabs, saveQueues],
  );

  const handleConvertCellKind = useCallback(
    (tabId: string, cellId: string, nextKind: CellKind) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      const nextCells = applyConvertCellKind(tab.cells, cellId, nextKind);
      if (!nextCells) {
        return;
      }
      // Keep editor focus after converting between DataScript and Markdown.
      pendingFocusEditorIdRef.current = cellId;
      updateTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, cells: nextCells } : t)),
      );
      saveQueues.enqueueNotebook(tabId, nextCells);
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
      if (tab?.path) {
        void fetchIntoTab(tab.id, tab.path);
      }
    },
    [fetchIntoTab],
  );

  const handleSaveActiveTab = useCallback(
    ({ canSaveScratchpad, onOpenSaveScratchpad }: SaveActiveTabOptions) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab) {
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
    [saveQueues, scrollTabToTop],
  );

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]!;

  return {
    tabs,
    tabsRef,
    activeTabId,
    activeTabIdRef,
    activeTab,
    pendingDiscardTab,
    saveQueues,
    editorStateCacheRef,
    editorDiagnosticsCacheRef,
    editorHandlesRef,
    scrollTopCacheRef,
    canvasScrollRef,
    updateTabs,
    activateTab,
    disposeTabResources,
    fetchIntoTab,
    requestEditorFocus,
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
    handleSetCellEditing,
    handleDismissQuickPreview,
    handleRegisterEditorHandle,
    handleRetryLoad,
    handleSaveActiveTab,
  };
}
