import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  FileSaveQueue,
  type Runtime,
  type SaveQueueState,
} from "../runtime/index.ts";
import type { EditableCell } from "./types.ts";

export const AUTO_SAVE_DEBOUNCE_MS = 500;

export interface SaveQueueEntry {
  readonly queue: FileSaveQueue;
  readonly unsubscribe: () => void;
}

/**
 * Flushes all active save queues that have unsaved changes and are not in a `conflict` or `error`
 * state, and reports whether the workspace still has any unsaved work (including dirty Scratchpads
 * or failed auto-save initializations via `hasOtherUnsaved`).
 */
export function flushPendingSaveQueues(
  queues: Iterable<SaveQueueEntry>,
  hasOtherUnsaved: () => boolean,
  options?: { readonly keepalive?: boolean },
): boolean {
  let anyUnsaved = false;
  for (const entry of queues) {
    const state = entry.queue.getState();
    if (state.hasUnsavedChanges) {
      anyUnsaved = true;
      if (state.status !== "conflict" && state.status !== "error") {
        void entry.queue.flush(
          options?.keepalive ? { keepalive: true } : undefined,
        );
      }
    }
  }
  if (hasOtherUnsaved()) {
    anyUnsaved = true;
  }
  return anyUnsaved;
}

/**
 * Unsubscribes and disposes all save queues on unmount, flushing any pending non-conflict edits
 * before disposal rather than discarding them silently.
 */
export function disposeSaveQueuesOnUnmount(
  queues: Map<string, SaveQueueEntry>,
): void {
  for (const entry of queues.values()) {
    entry.unsubscribe();
    const state = entry.queue.getState();
    if (state.hasUnsavedChanges && state.status !== "conflict") {
      void entry.queue.flush().finally(() => {
        entry.queue.dispose();
      });
    } else {
      entry.queue.dispose();
    }
  }
  queues.clear();
}

export interface UseSaveQueuesOptions {
  readonly runtime: Runtime;
  readonly onSaveStateChange: (tabId: string, state: SaveQueueState) => void;
  readonly hasOtherUnsavedTabs: () => boolean;
  /** Optional getter for the active tab id so unload flushes prioritize it for the keepalive budget. */
  readonly getActiveTabId?: () => string | null;
  readonly debounceMs?: number;
}

export interface SaveQueuesHandle {
  readonly attach: (
    tabId: string,
    filePath: string,
    initialVersion: string,
  ) => FileSaveQueue;
  readonly get: (tabId: string) => FileSaveQueue | undefined;
  readonly has: (tabId: string) => boolean;
  readonly dispose: (tabId: string) => void;
  /** Retargets a tab's save queue to a new path (and optional disk version) after rename (M4-16). */
  readonly retarget: (
    tabId: string,
    newPath: string,
    newVersion?: string,
  ) => void;
  readonly enqueueNotebook: (
    tabId: string,
    cells: readonly EditableCell[],
  ) => void;
  readonly enqueueScript: (tabId: string, nextText: string) => void;
}

/**
 * Owns per-tab `FileSaveQueue` instances, subscribes tab state updates to queue snapshots,
 * flushes pending edits on unmount, and wires `beforeunload`/`pagehide` unload protection.
 */
export function useSaveQueues({
  runtime,
  onSaveStateChange,
  hasOtherUnsavedTabs,
  getActiveTabId,
  debounceMs = AUTO_SAVE_DEBOUNCE_MS,
}: UseSaveQueuesOptions): SaveQueuesHandle {
  const saveQueuesRef = useRef<Map<string, SaveQueueEntry>>(new Map());
  const onSaveStateChangeRef = useRef(onSaveStateChange);
  onSaveStateChangeRef.current = onSaveStateChange;
  const hasOtherUnsavedRef = useRef(hasOtherUnsavedTabs);
  hasOtherUnsavedRef.current = hasOtherUnsavedTabs;
  const getActiveTabIdRef = useRef(getActiveTabId);
  getActiveTabIdRef.current = getActiveTabId;

  // Flush pending debounced edits on unmount rather than discarding them silently.
  useEffect(() => {
    const queues = saveQueuesRef.current;
    return () => {
      disposeSaveQueuesOnUnmount(queues);
    };
  }, []);

  // Warn before page unload and flush pending saves when any file has unsaved changes.
  useEffect(() => {
    const prioritizedQueues = (): SaveQueueEntry[] => {
      const activeId = getActiveTabIdRef.current?.() ?? null;
      const ordered: SaveQueueEntry[] = [];
      if (activeId) {
        const activeEntry = saveQueuesRef.current.get(activeId);
        if (activeEntry) {
          ordered.push(activeEntry);
        }
      }
      for (const [id, entry] of saveQueuesRef.current) {
        if (id !== activeId) {
          ordered.push(entry);
        }
      }
      return ordered;
    };

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (
        flushPendingSaveQueues(
          prioritizedQueues(),
          () => hasOtherUnsavedRef.current(),
          { keepalive: true },
        )
      ) {
        event.preventDefault();
        event.returnValue = "";
      }
    };

    const handlePageHide = () => {
      flushPendingSaveQueues(
        prioritizedQueues(),
        () => hasOtherUnsavedRef.current(),
        { keepalive: true },
      );
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, []);

  const attach = useCallback(
    (tabId: string, filePath: string, initialVersion: string) => {
      const existing = saveQueuesRef.current.get(tabId);
      if (existing) {
        existing.unsubscribe();
        existing.queue.dispose();
      }
      const queue = new FileSaveQueue({
        runtime,
        path: filePath,
        initialVersion,
        debounceMs,
      });
      const unsubscribe = queue.subscribe((nextSaveState) => {
        onSaveStateChangeRef.current(tabId, nextSaveState);
      });
      saveQueuesRef.current.set(tabId, { queue, unsubscribe });
      onSaveStateChangeRef.current(tabId, queue.getState());
      return queue;
    },
    [runtime, debounceMs],
  );

  const get = useCallback(
    (tabId: string) => saveQueuesRef.current.get(tabId)?.queue,
    [],
  );

  const has = useCallback(
    (tabId: string) => saveQueuesRef.current.has(tabId),
    [],
  );

  const dispose = useCallback((tabId: string) => {
    const queueEntry = saveQueuesRef.current.get(tabId);
    if (queueEntry) {
      queueEntry.unsubscribe();
      saveQueuesRef.current.delete(tabId);
      queueEntry.queue.dispose();
    }
  }, []);

  const retarget = useCallback(
    (tabId: string, newPath: string, newVersion?: string) => {
      const queue = saveQueuesRef.current.get(tabId)?.queue;
      if (queue) {
        queue.retargetPath(newPath, newVersion);
      }
    },
    [],
  );

  const enqueueNotebook = useCallback(
    (tabId: string, cells: readonly EditableCell[]) => {
      const queue = saveQueuesRef.current.get(tabId)?.queue;
      if (!queue) {
        return;
      }
      queue.enqueue({
        cells: cells.map(({ kind, text }) => ({ kind, text })),
      });
    },
    [],
  );

  const enqueueScript = useCallback((tabId: string, nextText: string) => {
    const queue = saveQueuesRef.current.get(tabId)?.queue;
    if (!queue) {
      return;
    }
    queue.enqueue({ text: nextText });
  }, []);

  return useMemo(
    () => ({
      attach,
      get,
      has,
      dispose,
      retarget,
      enqueueNotebook,
      enqueueScript,
    }),
    [attach, get, has, dispose, retarget, enqueueNotebook, enqueueScript],
  );
}
