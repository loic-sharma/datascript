import { useEffect, useRef, type RefObject } from "react";
import {
  isRuntimeError,
  type FileDocumentInput,
  type Runtime,
  type WorkspaceEvent,
  type WorkspaceFileChange,
} from "../runtime/index.ts";
import type { OpenTab } from "./types.ts";
import type { SaveQueuesHandle } from "./useSaveQueues.ts";

export interface UseWorkspaceSyncOptions {
  readonly runtime: Pick<Runtime, "subscribeWorkspace" | "readFile">;
  readonly enabled: boolean;
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly activeTabIdRef: RefObject<string>;
  readonly saveQueues: Pick<SaveQueuesHandle, "get">;
  readonly scanWorkspaceTree: () => Promise<void>;
  readonly refreshDirsForChanges: (
    changes: readonly WorkspaceFileChange[],
  ) => Promise<void>;
  readonly triggerImmediateCheck: (tabId: string) => void;
  /** Optional listener invoked on every `workspaceChanged` event (e.g. to refresh Source Schema). */
  readonly onWorkspaceChanged?: (ev: WorkspaceEvent) => void;
}

function tabToDocInput(tab: OpenTab): FileDocumentInput {
  if (tab.kind === "script") {
    return { text: tab.scriptText };
  }
  return {
    cells: tab.cells.map(({ kind, text }) => ({ kind, text })),
  };
}

/**
 * Subscribes to `WS /api/ws` `workspaceChanged` events (`Runtime.subscribeWorkspace`, M4-09) to:
 * 1. Refresh affected file-tree directories immediately on file additions, renames, and deletions.
 * 2. Show the "changed on disk" conflict banner immediately when an open file changes externally
 *    (without waiting for a save), while ignoring the server's own auto-saves.
 * 3. Re-trigger live checking when workspace data/source files change on disk so schema errors
 *    reflect the latest disk state.
 */
export function useWorkspaceSync({
  runtime,
  enabled,
  tabsRef,
  activeTabIdRef,
  saveQueues,
  scanWorkspaceTree,
  refreshDirsForChanges,
  triggerImmediateCheck,
  onWorkspaceChanged,
}: UseWorkspaceSyncOptions): void {
  const callbacksRef = useRef({
    scanWorkspaceTree,
    refreshDirsForChanges,
    triggerImmediateCheck,
    onWorkspaceChanged,
  });
  callbacksRef.current = {
    scanWorkspaceTree,
    refreshDirsForChanges,
    triggerImmediateCheck,
    onWorkspaceChanged,
  };

  useEffect(() => {
    if (!enabled || !runtime.subscribeWorkspace) {
      return;
    }

    let active = true;

    const handleWorkspaceEvent = (ev: WorkspaceEvent) => {
      if (!active) {
        return;
      }

      callbacksRef.current.onWorkspaceChanged?.(ev);

      if (ev.rescan) {
        void callbacksRef.current.scanWorkspaceTree();
        // Verify every open disk-backed tab's on-disk version after a watcher overflow/reconnect.
        for (const tab of tabsRef.current) {
          if (!tab.path || tab.loading) {
            continue;
          }
          const queue = saveQueues.get(tab.id);
          if (!queue) {
            continue;
          }
          const tabId = tab.id;
          const filePath = tab.path;
          const capturedVersion = queue.getState().version;
          const capturedVersionSeq = queue.getVersionSeq();
          void runtime.readFile(filePath).then(
            (fresh) => {
              if (!active) {
                return;
              }
              const latestTab = tabsRef.current.find((t) => t.id === tabId);
              const latestQueue = saveQueues.get(tabId);
              if (
                latestTab &&
                latestQueue === queue &&
                latestQueue.getVersionSeq() === capturedVersionSeq
              ) {
                latestQueue.markExternalConflict(
                  tabToDocInput(latestTab),
                  fresh.version,
                  capturedVersion,
                );
              }
            },
            (err: unknown) => {
              // Only flag conflict when the file was genuinely removed on disk; ignore transient
              // network/timeout/5xx errors during reconnect rescan.
              if (!active || !isRuntimeError(err) || err.kind !== "not_found") {
                return;
              }
              const latestTab = tabsRef.current.find((t) => t.id === tabId);
              const latestQueue = saveQueues.get(tabId);
              if (
                latestTab &&
                latestQueue === queue &&
                latestQueue.getVersionSeq() === capturedVersionSeq
              ) {
                latestQueue.markExternalConflict(
                  tabToDocInput(latestTab),
                  undefined,
                  capturedVersion,
                );
              }
            },
          );
        }
        callbacksRef.current.triggerImmediateCheck(activeTabIdRef.current);
        return;
      }

      if (ev.changes.length === 0) {
        return;
      }

      // 1. Refresh affected tree directories for additions, renames, deletions, and modifications.
      void callbacksRef.current.refreshDirsForChanges(ev.changes);

      // 2. Immediately mark any open tab whose file changed externally as conflicted.
      const changeByPath = new Map<string, WorkspaceFileChange>();
      for (const change of ev.changes) {
        changeByPath.set(change.path, change);
      }

      let anyNonOpenFileChanged = false;
      const openPaths = new Set<string>();
      for (const tab of tabsRef.current) {
        if (!tab.path) {
          continue;
        }
        openPaths.add(tab.path);
        const match = changeByPath.get(tab.path);
        if (!match || tab.loading) {
          continue;
        }
        const queue = saveQueues.get(tab.id);
        if (!queue) {
          continue;
        }
        queue.markExternalConflict(
          tabToDocInput(tab),
          match.kind === "removed" ? undefined : match.version,
        );
      }

      for (const change of ev.changes) {
        if (!openPaths.has(change.path)) {
          anyNonOpenFileChanged = true;
          break;
        }
      }

      // 3. Re-check the active tab when a source/data file changes on disk so schemas refresh.
      if (anyNonOpenFileChanged) {
        callbacksRef.current.triggerImmediateCheck(activeTabIdRef.current);
      }
    };

    const unsubscribe = runtime.subscribeWorkspace(handleWorkspaceEvent);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [runtime, enabled, tabsRef, activeTabIdRef, saveQueues]);
}
