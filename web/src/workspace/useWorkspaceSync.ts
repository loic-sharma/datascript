import { useEffect, useRef, type RefObject } from "react";
import {
  isRuntimeError,
  type FileDocumentInput,
  type FileEntry,
  type FileEntryKind,
  type Runtime,
  type WorkspaceEvent,
  type WorkspaceFileChange,
} from "../runtime/index.ts";
import { basenamePosix } from "./paths.ts";
import { isClientLargeReadOnlyReason } from "./largeFileGuard.ts";
import { isNonDataScriptTab, isTextDocTab, type OpenTab } from "./types.ts";
import type { SaveQueuesHandle } from "./useSaveQueues.ts";

export interface UseWorkspaceSyncOptions {
  readonly runtime: Pick<Runtime, "subscribeWorkspace" | "readFile">;
  readonly enabled: boolean;
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly activeTabIdRef: RefObject<string>;
  readonly saveQueues: Pick<SaveQueuesHandle, "get">;
  /** Tab IDs with a UI rename currently in flight (so rescan 404s on old paths do not raise false conflicts). */
  readonly renamingTabIdsRef?: RefObject<ReadonlySet<string>>;
  readonly scanWorkspaceTree: () => Promise<void>;
  /** Refreshes a specific set of directories (used for scoped mid-scan cold-start catch-up). */
  readonly refreshDirs?: (dirs: readonly string[]) => Promise<void>;
  readonly refreshDirsForChanges: (
    changes: readonly WorkspaceFileChange[],
  ) => Promise<void>;
  /**
   * Synchronously remaps `expandedDirs` from any `renamedFrom` entries in `changes` before
   * `scanWorkspaceTree()` runs on `rescan: true` large folder renames (M4-37).
   */
  readonly remapExpandedDirsForChanges?: (
    changes: readonly WorkspaceFileChange[],
  ) => void;
  readonly triggerImmediateCheck: (tabId: string) => void;
  /**
   * Returns `true` when the initial `GET /api/files` tree scan has already finished.
   * When `WS /api/ws` finishes opening AFTER the initial scan completes, `useWorkspaceSync`
   * triggers one rescan so any file created on disk in that cold-start gap is never missed
   * (without double-scanning on normal startup where WS opens first; M4-09 carry-over).
   */
  readonly hasInitialScanCompleted?: () => boolean;
  /**
   * Returns directories already listed by an in-flight initial scan (M4-35). When `WS /api/ws`
   * opens mid-scan after one or more folders were already listed, `useWorkspaceSync` waits for
   * `onInitialScanFinish` and runs a catch-up refresh for those folders.
   */
  readonly getInitialScanListedDirs?: () => readonly string[];
  /**
   * Registers a callback invoked when the current in-flight initial scan settles (`true` on
   * normal completion, `false` if superseded or failed). Returns an unsubscribe function.
   */
  readonly onInitialScanFinish?: (
    listener: (completed: boolean) => void,
  ) => () => void;
  /** Optional listener invoked on every `workspaceChanged` event (e.g. to refresh Source Schema). */
  readonly onWorkspaceChanged?: (ev: WorkspaceEvent) => void;
  /**
   * Quietly refreshes an open read-only text tab when its file changes on disk or after a rescan
   * (M4-26). Read-only tabs have no save queue, so they are synced directly without a conflict banner.
   */
  readonly syncReadOnlyTabFromDisk?: (
    tabId: string,
    expectedPath: string,
    options?: {
      readonly ignoreTransientErrors?: boolean;
      readonly allowWritable?: boolean;
    },
  ) => Promise<void>;
  /**
   * Marks an open read-only tab as removed when its file or parent folder is deleted on disk
   * (M4-26).
   */
  readonly markReadOnlyTabRemoved?: (
    tabId: string,
    expectedPath: string,
  ) => void;
  /**
   * Remaps open tabs (and their save queues) when another window renames a file or folder via
   * `PATCH /api/file` (M4-37).
   */
  readonly retargetTabsForRename?: (
    oldPath: string,
    renamedEntry: FileEntry,
  ) => void;
  /**
   * Cancels in-flight runs on a tab before a cross-window `.dsnb` <-> `.ds` rename reloads it
   * under the new kind (M4-37).
   */
  readonly cancelTabRuns?: (tabId: string) => void;
}

function tabToDocInput(tab: OpenTab): FileDocumentInput {
  if (isTextDocTab(tab)) {
    return { text: tab.scriptText };
  }
  return {
    cells: tab.cells.map(({ kind, text }) => ({ kind, text })),
  };
}

function isHiddenName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    name.startsWith(".") ||
    name === "node_modules" ||
    name === "target" ||
    lower === "thumbs.db" ||
    lower === "desktop.ini"
  );
}

function inferRenamedFileEntryKind(
  filePath: string,
  fallbackTabKind: OpenTab["kind"],
): FileEntryKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".dsnb")) {
    return "notebook";
  }
  if (lower.endsWith(".ds")) {
    return "script";
  }
  const base = basenamePosix(lower);
  if (base.endsWith(".md") && base !== ".md") {
    return "markdown";
  }
  if (fallbackTabKind === "scratchpad") {
    return "notebook";
  }
  if (fallbackTabKind === "markdown") {
    return "text";
  }
  return fallbackTabKind;
}

function entryKindToTabKind(kind: FileEntryKind): OpenTab["kind"] {
  if (kind === "script") {
    return "script";
  }
  if (kind === "text") {
    return "text";
  }
  if (kind === "markdown") {
    return "markdown";
  }
  return "notebook";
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
  renamingTabIdsRef,
  scanWorkspaceTree,
  refreshDirs,
  refreshDirsForChanges,
  remapExpandedDirsForChanges,
  triggerImmediateCheck,
  hasInitialScanCompleted,
  getInitialScanListedDirs,
  onInitialScanFinish,
  onWorkspaceChanged,
  syncReadOnlyTabFromDisk,
  markReadOnlyTabRemoved,
  retargetTabsForRename,
  cancelTabRuns,
}: UseWorkspaceSyncOptions): void {
  const callbacksRef = useRef({
    scanWorkspaceTree,
    refreshDirs,
    refreshDirsForChanges,
    remapExpandedDirsForChanges,
    triggerImmediateCheck,
    hasInitialScanCompleted,
    getInitialScanListedDirs,
    onInitialScanFinish,
    onWorkspaceChanged,
    syncReadOnlyTabFromDisk,
    markReadOnlyTabRemoved,
    retargetTabsForRename,
    cancelTabRuns,
  });
  callbacksRef.current = {
    scanWorkspaceTree,
    refreshDirs,
    refreshDirsForChanges,
    remapExpandedDirsForChanges,
    triggerImmediateCheck,
    hasInitialScanCompleted,
    getInitialScanListedDirs,
    onInitialScanFinish,
    onWorkspaceChanged,
    syncReadOnlyTabFromDisk,
    markReadOnlyTabRemoved,
    retargetTabsForRename,
    cancelTabRuns,
  };

  useEffect(() => {
    if (!enabled || !runtime.subscribeWorkspace) {
      return;
    }

    let active = true;
    let handledInitialOpen = false;
    let cancelPendingCatchUp: (() => void) | undefined;

    const handleInitialWsOpen = () => {
      if (!active || handledInitialOpen) {
        return;
      }
      handledInitialOpen = true;
      // Case 1: initial `GET /api/files` tree scan already completed BEFORE `WS /api/ws` finished
      // opening (M4-09 carry-over) -> trigger one immediate catch-up rescan.
      if (callbacksRef.current.hasInitialScanCompleted?.()) {
        void callbacksRef.current.scanWorkspaceTree();
        callbacksRef.current.triggerImmediateCheck(activeTabIdRef.current);
        return;
      }
      // Case 2: `WS /api/ws` opened mid-initial-scan AFTER one or more directories were already
      // listed (M4-35) -> wait for the initial scan to finish, then catch up those folders so any
      // file created between listing them and opening the socket is never missed (without double-
      // scanning on normal startup where no directory was listed yet).
      const listedBeforeOpen =
        callbacksRef.current.getInitialScanListedDirs?.() ?? [];
      if (
        listedBeforeOpen.length > 0 &&
        callbacksRef.current.onInitialScanFinish
      ) {
        const dirsSnapshot = [...listedBeforeOpen];
        cancelPendingCatchUp = callbacksRef.current.onInitialScanFinish(
          (completed) => {
            cancelPendingCatchUp = undefined;
            if (!active || !completed) {
              return;
            }
            if (callbacksRef.current.refreshDirs) {
              void callbacksRef.current.refreshDirs(dirsSnapshot);
            } else {
              void callbacksRef.current.scanWorkspaceTree();
            }
            callbacksRef.current.triggerImmediateCheck(activeTabIdRef.current);
          },
        );
      }
    };

    const handleWorkspaceEvent = (ev: WorkspaceEvent) => {
      if (!active) {
        return;
      }

      callbacksRef.current.onWorkspaceChanged?.(ev);

      // Apply server-emitted rename provenance (`renamedFrom`, M4-37) BEFORE rescan or conflict
      // checks so open tabs (including nested tabs under a renamed folder) remap to their new
      // paths and keep their save queues intact rather than raising deleted-on-disk conflicts.
      const remappedTabIds = new Set<string>();
      const folderRemappedTabIds = new Set<string>();
      const retarget = callbacksRef.current.retargetTabsForRename;
      if (retarget && ev.changes.length > 0) {
        const renameByOldPath = new Map<
          string,
          WorkspaceFileChange & { readonly renamedFrom: string }
        >();
        for (const change of ev.changes) {
          if (
            change.kind === "created" &&
            typeof change.renamedFrom === "string" &&
            change.renamedFrom.length > 0 &&
            change.renamedFrom !== change.path
          ) {
            renameByOldPath.set(change.renamedFrom, {
              ...change,
              renamedFrom: change.renamedFrom,
            });
          }
        }

        if (renameByOldPath.size > 0) {
          // Pass 1: Direct file renames (exact `tab.path === change.renamedFrom`). Running exact
          // matches before ancestor-folder matches ensures per-file `version` tokens are checked
          // against each tab's save queue.
          const exactRenames: Array<{
            readonly oldPath: string;
            readonly entry: FileEntry;
            readonly cancelTabIds: string[];
          }> = [];
          const exactByOldPath = new Map<
            string,
            {
              readonly oldPath: string;
              readonly entry: FileEntry;
              readonly cancelTabIds: string[];
            }
          >();

          for (const tab of [...tabsRef.current]) {
            if (!tab.path || renamingTabIdsRef?.current.has(tab.id)) {
              continue;
            }
            const exact = renameByOldPath.get(tab.path);
            if (!exact) {
              continue;
            }
            const nextEntryKind = inferRenamedFileEntryKind(exact.path, tab.kind);
            const nextTabKind = entryKindToTabKind(nextEntryKind);
            const isKindChange = tab.kind !== nextTabKind;
            const isTextMarkdownSwitch =
              (tab.kind === "text" && nextTabKind === "markdown") ||
              (tab.kind === "markdown" && nextTabKind === "text");
            if (
              isKindChange &&
              !isTextMarkdownSwitch &&
              saveQueues.get(tab.id)?.getState().hasUnsavedChanges
            ) {
              // Do not silently reload over unsaved edits when another window changes the file
              // extension across `.dsnb` <-> `.ds`; let conflict handling keep those edits safe.
              continue;
            }
            remappedTabIds.add(tab.id);
            const shouldCancelRuns = isKindChange && !isTextMarkdownSwitch;
            const existingOp = exactByOldPath.get(exact.renamedFrom);
            if (existingOp) {
              if (shouldCancelRuns) {
                existingOp.cancelTabIds.push(tab.id);
              }
            } else {
              const name = basenamePosix(exact.path);
              const op = {
                oldPath: exact.renamedFrom,
                entry: {
                  name,
                  path: exact.path,
                  kind: nextEntryKind,
                  isHidden: isHiddenName(name),
                  ...(exact.version !== undefined
                    ? { version: exact.version }
                    : {}),
                },
                cancelTabIds: shouldCancelRuns ? [tab.id] : [],
              };
              exactByOldPath.set(exact.renamedFrom, op);
              exactRenames.push(op);
            }
          }

          for (const op of exactRenames) {
            for (const cancelId of op.cancelTabIds) {
              callbacksRef.current.cancelTabRuns?.(cancelId);
            }
            retarget(op.oldPath, op.entry);
          }

          // Pass 2: Ancestor folder renames for any remaining open tabs under a renamed folder
          // (e.g. large folder renames collapsed to `rescan: true` with top-level folder provenance,
          // or non-editable clutter text tabs inside a renamed folder).
          const folderRenamesToApply = new Map<
            string,
            WorkspaceFileChange & { readonly renamedFrom: string }
          >();
          for (const tab of [...tabsRef.current]) {
            if (
              !tab.path ||
              remappedTabIds.has(tab.id) ||
              renamingTabIdsRef?.current.has(tab.id)
            ) {
              continue;
            }
            let bestMatch:
              | (WorkspaceFileChange & { readonly renamedFrom: string })
              | undefined;
            for (const candidate of renameByOldPath.values()) {
              if (tab.path.startsWith(`${candidate.renamedFrom}/`)) {
                if (
                  !bestMatch ||
                  candidate.renamedFrom.length > bestMatch.renamedFrom.length
                ) {
                  bestMatch = candidate;
                }
              }
            }
            if (bestMatch) {
              remappedTabIds.add(tab.id);
              folderRemappedTabIds.add(tab.id);
              folderRenamesToApply.set(bestMatch.renamedFrom, bestMatch);
            }
          }

          for (const folderChange of folderRenamesToApply.values()) {
            const name = basenamePosix(folderChange.path);
            retarget(folderChange.renamedFrom, {
              name,
              path: folderChange.path,
              kind: "directory",
              isHidden: isHiddenName(name),
            });
          }
        }
      }

      if (ev.rescan) {
        if (ev.changes.length > 0) {
          callbacksRef.current.remapExpandedDirsForChanges?.(ev.changes);
        }
        void callbacksRef.current.scanWorkspaceTree();
        // Verify every open disk-backed tab's on-disk version after a watcher overflow/reconnect.
        for (const tab of tabsRef.current) {
          if (!tab.path || tab.loading || tab.largeFileGate) {
            continue;
          }
          if (tab.readOnly) {
            // Skip duplicate fetch for read-only text tabs whose ancestor-folder retarget above
            // already triggered `syncReadOnlyTabFromDisk`, and skip client-side large-file
            // read-only tabs so reconnects never re-fetch multi-MiB files or revert plain-text
            // large Markdown back to rendered Markdown.
            if (
              !isClientLargeReadOnlyReason(tab.readOnlyReason) &&
              !renamingTabIdsRef?.current.has(tab.id) &&
              !(isNonDataScriptTab(tab) && folderRemappedTabIds.has(tab.id))
            ) {
              void callbacksRef.current.syncReadOnlyTabFromDisk?.(
                tab.id,
                tab.path,
                { ignoreTransientErrors: true },
              );
            }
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
                latestTab.path === filePath &&
                latestQueue === queue &&
                latestQueue.getVersionSeq() === capturedVersionSeq
              ) {
                if (
                  (fresh.kind === "text" || fresh.kind === "markdown") &&
                  fresh.readOnly
                ) {
                  void callbacksRef.current.syncReadOnlyTabFromDisk?.(
                    tabId,
                    filePath,
                    { ignoreTransientErrors: true, allowWritable: true },
                  );
                } else {
                  latestQueue.markExternalConflict(
                    tabToDocInput(latestTab),
                    fresh.version,
                    capturedVersion,
                  );
                }
              }
            },
            (err: unknown) => {
              // Only flag conflict when the file was genuinely removed on disk; ignore transient
              // network/timeout/5xx errors during reconnect rescan, and ignore 404s for tabs whose
              // path was retargeted or has a rename currently in flight.
              if (!active || !isRuntimeError(err) || err.kind !== "not_found") {
                return;
              }
              if (renamingTabIdsRef?.current.has(tabId)) {
                return;
              }
              const latestTab = tabsRef.current.find((t) => t.id === tabId);
              const latestQueue = saveQueues.get(tabId);
              if (
                latestTab &&
                latestTab.path === filePath &&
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
        if (remappedTabIds.has(tab.id)) {
          continue;
        }
        const match =
          changeByPath.get(tab.path) ??
          ev.changes.find(
            (c) => c.kind === "removed" && tab.path!.startsWith(`${c.path}/`),
          );
        if (!match || tab.loading || tab.largeFileGate) {
          continue;
        }
        if (tab.readOnly) {
          if (renamingTabIdsRef?.current.has(tab.id)) {
            continue;
          }
          if (match.kind === "removed") {
            callbacksRef.current.markReadOnlyTabRemoved?.(tab.id, tab.path);
          } else if (!isClientLargeReadOnlyReason(tab.readOnlyReason)) {
            void callbacksRef.current.syncReadOnlyTabFromDisk?.(
              tab.id,
              tab.path,
            );
          }
          continue;
        }
        const queue = saveQueues.get(tab.id);
        if (!queue) {
          continue;
        }
        // `watcher.rs` always includes `version` for normal writable text edits, and only omits it
        // on `modified` when the file became non-writable/non-text (e.g. unsaved `chmod +x`,
        // binary/invalid UTF-8 -> 422, oversized -> 413, or dataless). Re-syncing clean text tabs
        // directly transitions them to read-only or `loadError` (for files previously saved in this
        // session, `chmod +x` is suppressed by `has_last_written` and handled on 403 save failure).
        if (
          isNonDataScriptTab(tab) &&
          match.kind !== "removed" &&
          match.version === undefined &&
          !queue.getState().hasUnsavedChanges &&
          !renamingTabIdsRef?.current.has(tab.id)
        ) {
          void callbacksRef.current.syncReadOnlyTabFromDisk?.(
            tab.id,
            tab.path,
            { ignoreTransientErrors: true, allowWritable: true },
          );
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

    const unsubscribe = runtime.subscribeWorkspace(handleWorkspaceEvent, {
      onOpen: handleInitialWsOpen,
    });
    return () => {
      active = false;
      cancelPendingCatchUp?.();
      cancelPendingCatchUp = undefined;
      unsubscribe();
    };
  }, [runtime, enabled, tabsRef, activeTabIdRef, saveQueues, renamingTabIdsRef]);
}
