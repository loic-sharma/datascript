import { useCallback, type RefObject } from "react";
import type { Cell, Runtime } from "../runtime/index.ts";
import { basenamePosix, dirnamePosix } from "./paths.ts";
import {
  canReplaceInitialScratchpad,
  cellsEqual,
  nextClientId,
  type ShowToast,
} from "./tabHelpers.ts";
import type { EditableCell, OpenTab } from "./types.ts";
import type { SaveQueuesHandle } from "./useSaveQueues.ts";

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
  if (!tab || tab.kind !== "scratchpad" || tab.path !== null) {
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

export interface UseFileCreationOptions {
  readonly runtime: Pick<Runtime, "createFile" | "readFile">;
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly activeTabIdRef: RefObject<string>;
  readonly updateTabs: (updater: (prev: OpenTab[]) => OpenTab[]) => void;
  readonly activateTab: (tabId: string) => void;
  readonly disposeTabResources: (tab: OpenTab) => void;
  readonly expandAndRefreshParentChain: (filePath: string) => Promise<void>;
  readonly saveQueues: Pick<SaveQueuesHandle, "attach">;
  readonly fetchIntoTab: (tabId: string, filePath: string) => Promise<void>;
  readonly requestEditorFocus: (editorId: string) => void;
  readonly showToast: ShowToast;
}

export interface FileCreationActions {
  readonly handleCreateNotebook: (fullPath: string) => Promise<void>;
  readonly handleSaveScratchpad: (fullPath: string) => Promise<void>;
}

/**
 * Handles creating new `.dsnb` notebooks on disk and converting unsaved Scratchpad tabs into
 * saved notebooks with auto-save reconciliation.
 */
export function useFileCreation({
  runtime,
  tabsRef,
  activeTabIdRef,
  updateTabs,
  activateTab,
  disposeTabResources,
  expandAndRefreshParentChain,
  saveQueues,
  fetchIntoTab,
  requestEditorFocus,
  showToast,
}: UseFileCreationOptions): FileCreationActions {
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
        pinned: false,
        saveState: null,
      };
      requestEditorFocus(firstCell.id);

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

      if (created.version) {
        saveQueues.attach(newTab.id, created.path, created.version);
      } else {
        void fetchIntoTab(newTab.id, created.path);
      }
      showToast(`Created ${created.path}.`);
    },
    [
      runtime,
      tabsRef,
      expandAndRefreshParentChain,
      disposeTabResources,
      updateTabs,
      activateTab,
      saveQueues,
      fetchIntoTab,
      requestEditorFocus,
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
    [
      runtime,
      tabsRef,
      activeTabIdRef,
      updateTabs,
      expandAndRefreshParentChain,
      saveQueues,
      showToast,
    ],
  );

  return {
    handleCreateNotebook,
    handleSaveScratchpad,
  };
}
