import type { EditorState } from "@codemirror/state";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type {
  Cell,
  CellKind,
  FileEntry,
  Runtime,
  SaveQueueState,
} from "../runtime/index.ts";
import type { CodeMirrorHandle } from "./CodeMirrorEditor.tsx";
import {
  basenamePosix,
  dirnamePosix,
  formatDataFileSnippet,
  isHostTablePosition,
  isTablePosition,
} from "./paths.ts";
import {
  applyAddCell,
  applyCellChange,
  applyDeleteCell,
  cellsEqual,
  createScratchpadTab,
  findSnippetTargetCell,
  isPristineScratchpad,
  nextClientId,
  selectNextActiveTabOnClose,
  type PendingDiscardTab,
  type ShowToast,
} from "./tabHelpers.ts";
import type { EditableCell, OpenTab, SelectedSource } from "./types.ts";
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
  if (!closing) {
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
      if (!deps.getTabs().some((t) => t.id === tabId)) {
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

export interface ConvertScratchpadToFileDeps {
  readonly runtime: Pick<Runtime, "createFile" | "readFile">;
  readonly getTabs: () => readonly OpenTab[];
  readonly getActiveTabId: () => string;
  readonly updateTabs: (updater: (prev: OpenTab[]) => OpenTab[]) => void;
  readonly expandAndRefreshParentChain: (filePath: string) => Promise<void>;
  readonly attachSaveQueue: SaveQueuesHandle["attach"];
  readonly showToast: ShowToast;
}

/**
 * Persists the active Scratchpad tab to `fullPath`, converts the tab in place to a saved
 * notebook, attaches its `FileSaveQueue`, and reconciles any edits made while `createFile` or
 * directory refreshes were in flight.
 */
export async function convertScratchpadToFile(
  fullPath: string,
  deps: ConvertScratchpadToFileDeps,
): Promise<void> {
  const tab = deps.getTabs().find((t) => t.id === deps.getActiveTabId());
  if (!tab || tab.path !== null) {
    return;
  }
  const targetTabId = tab.id;
  const sentCells: Cell[] = tab.cells.map(({ kind, text }) => ({
    kind,
    text,
  }));

  const created = await deps.runtime.createFile(fullPath, {
    cells: sentCells,
  });

  await deps.expandAndRefreshParentChain(created.path);

  // Guard in case the tab was somehow closed before completion.
  if (!deps.getTabs().some((t) => t.id === targetTabId)) {
    return;
  }

  // File now exists on disk: always convert the tab to point to it so we never leave an
  // orphaned file behind an unsaved Scratchpad. If the fallback version read fails, surface
  // an explicit auto-save init error banner with a Retry button (and never report "Saved").
  deps.updateTabs((prev) =>
    prev.map((t) =>
      t.id === targetTabId
        ? {
            ...t,
            kind: "notebook",
            path: created.path,
            title: created.name || basenamePosix(created.path),
            quickPreviewDismissed: true,
            autoSaveInitError: null,
          }
        : t,
    ),
  );

  let initialVersion: string;
  try {
    initialVersion =
      created.version ?? (await deps.runtime.readFile(created.path)).version;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    deps.updateTabs((prev) =>
      prev.map((t) =>
        t.id === targetTabId ? { ...t, autoSaveInitError: message } : t,
      ),
    );
    deps.showToast(
      `Created ${created.path}, but could not initialize auto-save.`,
      "error",
    );
    return;
  }

  if (!deps.getTabs().some((t) => t.id === targetTabId)) {
    return;
  }

  const queue = deps.attachSaveQueue(targetTabId, created.path, initialVersion);

  // Reconcile any edits made while `createFile` / directory refresh was in flight.
  const latestTab = deps.getTabs().find((t) => t.id === targetTabId);
  if (latestTab) {
    const latestCells: Cell[] = latestTab.cells.map(({ kind, text }) => ({
      kind,
      text,
    }));
    if (!cellsEqual(sentCells, latestCells)) {
      queue.enqueue({ cells: latestCells });
    }
  }

  const savedDir = dirnamePosix(created.path);
  deps.showToast(
    savedDir
      ? `Saved to ${created.path}. Relative paths now resolve from ${savedDir}/.`
      : `Saved to ${created.path}.`,
  );
}

export interface UseOpenTabsOptions {
  readonly runtime: Runtime;
  readonly showToast: ShowToast;
  readonly expandAndRefreshParentChain: (filePath: string) => Promise<void>;
  readonly onTabDisposed?: (tabId: string) => void;
}

export interface SaveActiveTabOptions {
  readonly canSaveScratchpad: boolean;
  readonly onOpenSaveScratchpad: () => void;
}

export interface OpenTabsState {
  readonly tabs: readonly OpenTab[];
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly activeTabId: string;
  readonly activeTab: OpenTab;
  readonly pendingDiscardTab: PendingDiscardTab | null;
  readonly saveQueues: SaveQueuesHandle;
  readonly editorStateCacheRef: RefObject<Map<string, EditorState>>;
  readonly scrollTopCacheRef: RefObject<Map<string, number>>;
  readonly canvasScrollRef: RefObject<HTMLDivElement | null>;
  readonly updateTabs: (updater: (prev: OpenTab[]) => OpenTab[]) => void;
  readonly scrollTabToTop: (tabId: string) => void;
  readonly handleSelectTab: (tabId: string) => void;
  readonly handleOpenFile: (entry: FileEntry) => void;
  readonly handleNewScratchpad: () => void;
  readonly handleCloseTab: (tabId: string) => Promise<void>;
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
  readonly handleDismissQuickPreview: (tabId: string) => void;
  readonly handleRegisterEditorHandle: (
    editorId: string,
    handle: CodeMirrorHandle | null,
  ) => void;
  readonly handleRetryLoad: (tabId: string) => void;
  readonly handleInsertDataFile: (entry: FileEntry) => void;
  readonly handleInsertHostTable: (tableName: string) => void;
  readonly handleInsertSelectedSource: (source: SelectedSource) => void;
  readonly handlePreviewDataFile: (entry: FileEntry) => void;
  readonly handleCreateNotebook: (fullPath: string) => Promise<void>;
  readonly handleSaveScratchpad: (fullPath: string) => Promise<void>;
  readonly handleSaveActiveTab: (options: SaveActiveTabOptions) => void;
}

/**
 * Manages open workspace tabs, CodeMirror state/scroll caches, `FileSaveQueue` wiring,
 * debounced edits, pending-close flush synchronization, Scratchpad creation/conversion,
 * and notebook-relative snippet insertion.
 */
export function useOpenTabs({
  runtime,
  showToast,
  expandAndRefreshParentChain,
  onTabDisposed,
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
  // Shared CodeMirror EditorState cache (preserves undo/redo history across tab switches)
  const editorStateCacheRef = useRef<Map<string, EditorState>>(new Map());
  // Shared scrollTop cache (preserves scroll position across tab switches)
  const scrollTopCacheRef = useRef<Map<string, number>>(new Map());
  // Ref to active scrollable canvas element
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  // Live imperative handles for currently mounted editors
  const editorHandlesRef = useRef<Map<string, CodeMirrorHandle>>(new Map());
  // Editor ID waiting to receive focus once mounted
  const pendingFocusEditorIdRef = useRef<string | null>(null);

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
      for (const cell of tab.cells) {
        editorStateCacheRef.current.delete(cell.id);
      }
      editorStateCacheRef.current.delete(tab.scriptEditorId);
      scrollTopCacheRef.current.delete(tab.id);
      onTabDisposed?.(tab.id);
    },
    [saveQueues, onTabDisposed],
  );

  // ---------------------------------------------------------------------------
  // Tab lifecycle: open, switch, close, create Scratchpad
  // ---------------------------------------------------------------------------

  const fetchIntoTab = useCallback(
    async (tabId: string, filePath: string) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, loading: true, loadError: null } : t,
        ),
      );

      try {
        const doc = await runtime.readFile(filePath);
        // Ignore if the tab was closed while loading.
        if (!tabsRef.current.some((t) => t.id === tabId)) {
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
        if (!tabsRef.current.some((t) => t.id === tabId)) {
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
        saveState: null,
      };

      // Replace a single pristine untouched Scratchpad so the tab bar stays clean.
      const onlyPristineScratchpad =
        tabsRef.current.length === 1 &&
        isPristineScratchpad(tabsRef.current[0]!);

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
      const current = tabsRef.current;
      const idx = current.findIndex((t) => t.id === tabId);
      if (idx === -1) {
        return;
      }
      const closing = current[idx]!;
      disposeTabResources(closing);

      const remaining = current.filter((t) => t.id !== tabId);
      const nextActiveId = selectNextActiveTabOnClose(
        current,
        idx,
        activeTabIdRef.current,
      );
      if (remaining.length === 0 || nextActiveId === null) {
        const scratch = createScratchpadTab();
        updateTabs(() => [scratch]);
        activateTab(scratch.id);
        return;
      }

      updateTabs(() => remaining);
      if (activeTabIdRef.current === tabId) {
        activateTab(nextActiveId);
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
  // Document edits & auto-save queue wiring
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

  // ---------------------------------------------------------------------------
  // Data-file & attached-table snippet insertion (notebook-relative paths)
  // ---------------------------------------------------------------------------

  const insertSnippetIntoActiveEditor = useCallback(
    (
      buildSnippet: (
        activeDocPath: string | null,
        docText: string,
        cursorOffset: number,
      ) => string,
    ) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab || tab.loading || tab.loadError) {
        return;
      }

      if (tab.kind === "script") {
        const handle = editorHandlesRef.current.get(tab.scriptEditorId);
        if (handle) {
          handle.insertSnippet((docText, offset) =>
            buildSnippet(tab.path, docText, offset),
          );
        }
        return;
      }

      // Notebook or Scratchpad: prefer active cell if DataScript, else last DataScript cell.
      const targetCell = findSnippetTargetCell(tab);
      if (targetCell) {
        const handle = editorHandlesRef.current.get(targetCell.id);
        if (handle) {
          handle.insertSnippet((docText, offset) =>
            buildSnippet(tab.path, docText, offset),
          );
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tab.id ? { ...t, activeCellId: targetCell.id } : t,
            ),
          );
          return;
        }
      }

      // No DataScript cell exists yet: create one pre-populated with the snippet.
      const snippet = buildSnippet(tab.path, "", 0);
      const newCell: EditableCell = {
        id: nextClientId("cell"),
        kind: "datascript",
        text: snippet,
      };
      const nextCells = [...tab.cells, newCell];
      pendingFocusEditorIdRef.current = newCell.id;
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tab.id
            ? { ...t, cells: nextCells, activeCellId: newCell.id }
            : t,
        ),
      );
      saveQueues.enqueueNotebook(tab.id, nextCells);
    },
    [updateTabs, saveQueues],
  );

  const handleInsertDataFile = useCallback(
    (entry: FileEntry) => {
      insertSnippetIntoActiveEditor((docPath, docText, offset) =>
        formatDataFileSnippet(docPath, entry.path, {
          tablePosition: isTablePosition(docText, offset),
        }),
      );
    },
    [insertSnippetIntoActiveEditor],
  );

  const handleInsertHostTable = useCallback(
    (tableName: string) => {
      insertSnippetIntoActiveEditor((_docPath, docText, offset) =>
        isHostTablePosition(docText, offset) ? tableName : `from ${tableName}`,
      );
    },
    [insertSnippetIntoActiveEditor],
  );

  const handleInsertSelectedSource = useCallback(
    (source: SelectedSource) => {
      if (source.kind === "file") {
        handleInsertDataFile(source.entry);
      } else {
        handleInsertHostTable(source.name);
      }
    },
    [handleInsertDataFile, handleInsertHostTable],
  );

  const handlePreviewDataFile = useCallback(
    (entry: FileEntry) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab || tab.kind !== "scratchpad") {
        return;
      }
      const snippet = formatDataFileSnippet(tab.path, entry.path, {
        preview: true,
      });
      const firstCell = tab.cells[0];
      if (firstCell && firstCell.kind === "datascript") {
        const handle = editorHandlesRef.current.get(firstCell.id);
        if (handle) {
          handle.replaceDoc(snippet);
          return;
        }
        handleCellChange(tab.id, firstCell.id, snippet);
      }
    },
    [handleCellChange],
  );

  // ---------------------------------------------------------------------------
  // Creating a new notebook & saving a Scratchpad
  // ---------------------------------------------------------------------------

  const handleCreateNotebook = useCallback(
    async (fullPath: string) => {
      const initialCells = [{ kind: "datascript" as const, text: "" }];
      const created = await runtime.createFile(fullPath, {
        cells: initialCells,
      });

      await expandAndRefreshParentChain(created.path);

      const firstCell: EditableCell = {
        id: nextClientId("cell"),
        kind: "datascript",
        text: "",
      };
      const newTab: OpenTab = {
        id: nextClientId("tab"),
        kind: "notebook",
        path: created.path,
        title: created.name || basenamePosix(created.path),
        loading: false,
        loadError: null,
        cells: [firstCell],
        scriptText: "",
        scriptEditorId: nextClientId("script"),
        activeCellId: firstCell.id,
        quickPreviewDismissed: true,
        saveState: null,
      };
      pendingFocusEditorIdRef.current = firstCell.id;

      const onlyPristineScratchpad =
        tabsRef.current.length === 1 &&
        isPristineScratchpad(tabsRef.current[0]!);
      if (onlyPristineScratchpad) {
        disposeTabResources(tabsRef.current[0]!);
        updateTabs(() => [newTab]);
      } else {
        updateTabs((prev) => [...prev, newTab]);
      }
      activateTab(newTab.id);

      if (created.version) {
        saveQueues.attach(newTab.id, created.path, created.version);
      } else {
        void fetchIntoTab(newTab.id, created.path);
      }
      showToast(`Created ${created.path}.`);
    },
    [
      runtime,
      expandAndRefreshParentChain,
      disposeTabResources,
      updateTabs,
      activateTab,
      saveQueues,
      fetchIntoTab,
      showToast,
    ],
  );

  const handleSaveScratchpad = useCallback(
    async (fullPath: string) => {
      await convertScratchpadToFile(fullPath, {
        runtime,
        getTabs: () => tabsRef.current,
        getActiveTabId: () => activeTabIdRef.current,
        updateTabs,
        expandAndRefreshParentChain,
        attachSaveQueue: saveQueues.attach,
        showToast,
      });
    },
    [runtime, updateTabs, expandAndRefreshParentChain, saveQueues, showToast],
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
    activeTab,
    pendingDiscardTab,
    saveQueues,
    editorStateCacheRef,
    scrollTopCacheRef,
    canvasScrollRef,
    updateTabs,
    scrollTabToTop,
    handleSelectTab,
    handleOpenFile,
    handleNewScratchpad,
    handleCloseTab,
    confirmDiscardTab,
    cancelDiscardTab,
    handleCellChange,
    handleScriptChange,
    handleFocusCell,
    handleAddCell,
    handleDeleteCell,
    handleDismissQuickPreview,
    handleRegisterEditorHandle,
    handleRetryLoad,
    handleInsertDataFile,
    handleInsertHostTable,
    handleInsertSelectedSource,
    handlePreviewDataFile,
    handleCreateNotebook,
    handleSaveScratchpad,
    handleSaveActiveTab,
  };
}
