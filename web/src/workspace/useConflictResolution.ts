import type { EditorState } from "@codemirror/state";
import { useCallback, useState, type RefObject } from "react";
import type { CellDiagnostic, Runtime } from "../runtime/index.ts";
import { nextClientId, type ShowToast } from "./tabHelpers.ts";
import { isTextDocTab, type EditableCell, type OpenTab } from "./types.ts";
import type { SaveQueuesHandle } from "./useSaveQueues.ts";

export type ConflictResolutionAction = "reload" | "overwrite";

export interface ConflictResolutionDeps {
  readonly runtime: Pick<Runtime, "readFile">;
  readonly getTabs: () => readonly OpenTab[];
  readonly updateTabs: (updater: (prev: OpenTab[]) => OpenTab[]) => void;
  readonly saveQueues: Pick<SaveQueuesHandle, "get" | "has" | "attach"> &
    Partial<Pick<SaveQueuesHandle, "dispose">>;
  readonly editorStateCache: Map<string, EditorState>;
  readonly editorDiagnosticsCache?: Map<string, readonly CellDiagnostic[]>;
  readonly setTabConflictBusy: (
    tabId: string,
    action: ConflictResolutionAction | null,
  ) => void;
  readonly showToast: ShowToast;
}

/**
 * Reloads a tab's contents from disk, clears cached CodeMirror `EditorState` entries so fresh
 * content mounts cleanly, and resets (or attaches) its `FileSaveQueue` to the new disk version.
 */
export async function reloadTabFromDisk(
  tabId: string,
  deps: ConflictResolutionDeps,
): Promise<boolean> {
  const initialTab = deps.getTabs().find((t) => t.id === tabId);
  if (!initialTab || !initialTab.path) {
    return false;
  }
  const filePath = initialTab.path;
  deps.setTabConflictBusy(tabId, "reload");
  try {
    const freshDoc = await deps.runtime.readFile(filePath);
    const latestTab = deps.getTabs().find((t) => t.id === tabId);
    if (!latestTab) {
      return false;
    }

    // Clear cached EditorStates using the latest tab cells so no entries leak.
    for (const cell of latestTab.cells) {
      deps.editorStateCache.delete(cell.id);
      deps.editorDiagnosticsCache?.delete(cell.id);
    }
    deps.editorStateCache.delete(latestTab.scriptEditorId);
    deps.editorDiagnosticsCache?.delete(latestTab.scriptEditorId);

    const isReadOnly =
      (freshDoc.kind === "text" || freshDoc.kind === "markdown") &&
      Boolean(freshDoc.readOnly);
    const readOnlyReason = isReadOnly ? freshDoc.readOnlyReason : undefined;
    if (freshDoc.kind === "notebook") {
      const freshCells: EditableCell[] = freshDoc.cells.map((c) => ({
        id: nextClientId("cell"),
        kind: c.kind,
        text: c.text,
      }));
      deps.updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                readOnly: false,
                readOnlyReason: undefined,
                cells: freshCells,
                activeCellId: freshCells[0]?.id ?? null,
                loadSeq: (t.loadSeq ?? 0) + 1,
              }
            : t,
        ),
      );
    } else {
      const freshScriptEditorId = nextClientId(
        freshDoc.kind === "markdown"
          ? "markdown"
          : freshDoc.kind === "text"
            ? "text"
            : "script",
      );
      if (isReadOnly) {
        deps.saveQueues.dispose?.(tabId);
      }
      deps.updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                readOnly: isReadOnly,
                readOnlyReason,
                unsavedReadOnlyEdits: false,
                scriptText: freshDoc.text,
                scriptEditorId: freshScriptEditorId,
                ...(freshDoc.kind === "markdown" && isReadOnly
                  ? { markdownEditing: false }
                  : {}),
                ...(freshDoc.kind === "script"
                  ? { loadSeq: (t.loadSeq ?? 0) + 1 }
                  : {}),
                ...(isReadOnly ? { saveState: null } : {}),
              }
            : t,
        ),
      );
    }

    if (!isReadOnly) {
      const queue = deps.saveQueues.get(tabId);
      if (queue) {
        queue.resetFromDisk(freshDoc.version);
      } else {
        deps.saveQueues.attach(tabId, freshDoc.path, freshDoc.version);
      }
    }
    deps.showToast(`Reloaded ${latestTab.title} from disk.`);
    return true;
  } catch (err: unknown) {
    const latestTab = deps.getTabs().find((t) => t.id === tabId);
    if (latestTab) {
      deps.showToast(
        `Could not reload ${latestTab.title}: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
    return false;
  } finally {
    deps.setTabConflictBusy(tabId, null);
  }
}

/**
 * Overwrites a `409` conflicted file on disk with the tab's local edits by fetching the latest
 * on-disk version and delegating to `FileSaveQueue.resolveConflictWithVersion`.
 */
export async function overwriteTabOnDisk(
  tabId: string,
  deps: Pick<
    ConflictResolutionDeps,
    "runtime" | "getTabs" | "saveQueues" | "setTabConflictBusy" | "showToast"
  >,
): Promise<void> {
  const initialTab = deps.getTabs().find((t) => t.id === tabId);
  if (!initialTab || !initialTab.path || !deps.saveQueues.has(tabId)) {
    return;
  }
  const filePath = initialTab.path;
  deps.setTabConflictBusy(tabId, "overwrite");
  try {
    // Fetch the current on-disk version without overwriting local editor state.
    const freshDoc = await deps.runtime.readFile(filePath);
    const latestTab = deps.getTabs().find((t) => t.id === tabId);
    const latestQueue = deps.saveQueues.get(tabId);
    if (
      !latestTab ||
      !latestQueue ||
      latestQueue.getState().status !== "conflict"
    ) {
      return;
    }
    if (
      (freshDoc.kind === "text" || freshDoc.kind === "markdown") &&
      freshDoc.readOnly
    ) {
      deps.showToast(
        `Could not overwrite ${latestTab.title}: this file is now read-only on disk. Reload from disk to view the latest version.`,
        "error",
      );
      return;
    }
    const result = await latestQueue.resolveConflictWithVersion(
      freshDoc.version,
    );
    if (!deps.getTabs().some((t) => t.id === tabId)) {
      return;
    }
    if (result.ok) {
      deps.showToast(`Overwrote ${latestTab.title} on disk.`);
    } else if (result.status === "conflict") {
      deps.showToast(
        `${latestTab.title} changed on disk again. Review before overwriting.`,
        "info",
      );
    } else {
      deps.showToast(
        `Could not overwrite ${latestTab.title}: ${result.error.message}`,
        "error",
      );
    }
  } catch (err: unknown) {
    const latestTab = deps.getTabs().find((t) => t.id === tabId);
    if (latestTab) {
      deps.showToast(
        `Could not overwrite ${latestTab.title}: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  } finally {
    deps.setTabConflictBusy(tabId, null);
  }
}

/**
 * Retries a failed save: flushes an existing save queue, or recovers from a post-`createFile`
 * auto-save initialization failure by fetching the current version, attaching a save queue,
 * enqueueing the latest local edits, and flushing.
 */
export async function retryTabSave(
  tabId: string,
  deps: Pick<
    ConflictResolutionDeps,
    "runtime" | "getTabs" | "updateTabs" | "saveQueues"
  > &
    Partial<Pick<ConflictResolutionDeps, "showToast">>,
): Promise<void> {
  const queue = deps.saveQueues.get(tabId);
  if (queue) {
    void queue.flush();
    return;
  }

  // Recover from a post-`createFile` version-fetch failure without losing local edits.
  const tab = deps.getTabs().find((t) => t.id === tabId);
  if (!tab || !tab.path || tab.readOnly) {
    return;
  }
  try {
    const fresh = await deps.runtime.readFile(tab.path);
    const latestTab = deps.getTabs().find((t) => t.id === tabId);
    if (
      !latestTab ||
      !latestTab.path ||
      latestTab.readOnly ||
      deps.saveQueues.has(tabId)
    ) {
      return;
    }
    if (
      (fresh.kind === "text" || fresh.kind === "markdown") &&
      fresh.readOnly
    ) {
      deps.saveQueues.dispose?.(tabId);
      deps.updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                readOnly: true,
                readOnlyReason: fresh.readOnlyReason,
                unsavedReadOnlyEdits: true,
                autoSaveInitError: null,
                ...(t.kind === "markdown" ? { markdownEditing: false } : {}),
                saveState: null,
              }
            : t,
        ),
      );
      deps.showToast?.(
        `${latestTab.title} is now read-only on disk; your unsaved edits could not be saved. Copy them before closing.`,
        "error",
      );
      return;
    }
    const attached = deps.saveQueues.attach(
      tabId,
      latestTab.path,
      fresh.version,
    );
    deps.updateTabs((prev) =>
      prev.map((t) =>
        t.id === tabId ? { ...t, autoSaveInitError: null } : t,
      ),
    );
    if (isTextDocTab(latestTab)) {
      attached.enqueue({ text: latestTab.scriptText });
    } else {
      attached.enqueue({
        cells: latestTab.cells.map(({ kind, text }) => ({ kind, text })),
      });
    }
    void attached.flush();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    deps.updateTabs((prev) =>
      prev.map((t) =>
        t.id === tabId ? { ...t, autoSaveInitError: message } : t,
      ),
    );
  }
}

export interface UseConflictResolutionOptions {
  readonly runtime: Runtime;
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly updateTabs: (updater: (prev: OpenTab[]) => OpenTab[]) => void;
  readonly saveQueues: SaveQueuesHandle;
  readonly editorStateCacheRef: RefObject<Map<string, EditorState>>;
  readonly editorDiagnosticsCacheRef?: RefObject<
    Map<string, readonly CellDiagnostic[]>
  >;
  readonly showToast: ShowToast;
}

export interface ConflictResolutionState {
  readonly resolvingConflictByTab: Readonly<
    Record<string, ConflictResolutionAction>
  >;
  readonly handleReloadFromDisk: (tabId: string) => Promise<boolean>;
  readonly handleOverwriteDisk: (tabId: string) => Promise<void>;
  readonly handleRetrySave: (tabId: string) => Promise<void>;
}

/**
 * Coordinates `409` conflict resolution actions (reload from disk / overwrite disk) and
 * retry recovery for failed saves or failed auto-save initialization.
 */
export function useConflictResolution({
  runtime,
  tabsRef,
  updateTabs,
  saveQueues,
  editorStateCacheRef,
  editorDiagnosticsCacheRef,
  showToast,
}: UseConflictResolutionOptions): ConflictResolutionState {
  const [resolvingConflictByTab, setResolvingConflictByTab] = useState<
    Record<string, ConflictResolutionAction>
  >({});

  const setTabConflictBusy = useCallback(
    (tabId: string, action: ConflictResolutionAction | null) => {
      setResolvingConflictByTab((prev) => {
        if (action === null) {
          if (!(tabId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[tabId];
          return next;
        }
        return { ...prev, [tabId]: action };
      });
    },
    [],
  );

  const handleReloadFromDisk = useCallback(
    async (tabId: string): Promise<boolean> => {
      return reloadTabFromDisk(tabId, {
        runtime,
        getTabs: () => tabsRef.current,
        updateTabs,
        saveQueues,
        editorStateCache: editorStateCacheRef.current,
        editorDiagnosticsCache: editorDiagnosticsCacheRef?.current,
        setTabConflictBusy,
        showToast,
      });
    },
    [
      runtime,
      tabsRef,
      updateTabs,
      saveQueues,
      editorStateCacheRef,
      editorDiagnosticsCacheRef,
      setTabConflictBusy,
      showToast,
    ],
  );

  const handleOverwriteDisk = useCallback(
    async (tabId: string) => {
      await overwriteTabOnDisk(tabId, {
        runtime,
        getTabs: () => tabsRef.current,
        saveQueues,
        setTabConflictBusy,
        showToast,
      });
    },
    [runtime, tabsRef, saveQueues, setTabConflictBusy, showToast],
  );

  const handleRetrySave = useCallback(
    async (tabId: string) => {
      await retryTabSave(tabId, {
        runtime,
        getTabs: () => tabsRef.current,
        updateTabs,
        saveQueues,
        showToast,
      });
    },
    [runtime, tabsRef, updateTabs, saveQueues, showToast],
  );

  return {
    resolvingConflictByTab,
    handleReloadFromDisk,
    handleOverwriteDisk,
    handleRetrySave,
  };
}
