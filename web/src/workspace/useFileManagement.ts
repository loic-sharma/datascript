import { useCallback, useRef, type RefObject } from "react";
import {
  isRuntimeError,
  type FileEntry,
  type Runtime,
} from "../runtime/index.ts";
import { dirnamePosix } from "./paths.ts";
import type { ShowToast } from "./tabHelpers.ts";
import type { OpenTab } from "./types.ts";
import type { SaveQueuesHandle } from "./useSaveQueues.ts";

export interface UseFileManagementOptions {
  readonly runtime: Pick<Runtime, "createDir" | "renameFile" | "deleteFile">;
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly saveQueues: Pick<SaveQueuesHandle, "get">;
  readonly closeTabImmediately: (tabId: string) => void;
  readonly retargetTabsForRename: (
    oldPath: string,
    renamedEntry: FileEntry,
  ) => void;
  readonly cancelTabRuns: (tabId: string) => void;
  readonly expandAndRefreshParentChain: (filePath: string) => Promise<void>;
  readonly loadDirectory: (dirPath: string) => Promise<void>;
  readonly handleFolderRenamed: (
    oldPath: string,
    newPath: string,
  ) => Promise<void>;
  readonly handlePathsDeleted: (
    deletedPaths: readonly string[],
    extraRefreshDirs?: readonly string[],
  ) => Promise<void>;
  readonly showToast: ShowToast;
}

export interface FileManagementActions {
  readonly canManageFiles: boolean;
  /** Tab IDs whose backing file/folder currently has an in-flight rename request. */
  readonly renamingTabIdsRef: RefObject<ReadonlySet<string>>;
  readonly handleCreateFolder: (fullPath: string) => Promise<void>;
  readonly handleRenameEntry: (
    entry: FileEntry,
    targetPath: string,
  ) => Promise<FileEntry>;
  readonly handleDeleteEntry: (entry: FileEntry) => Promise<void>;
  readonly getAffectedOpenTabs: (entry: FileEntry) => OpenTab[];
}

function isTabUnderEntry(tab: OpenTab, entry: FileEntry): boolean {
  if (!tab.path) {
    return false;
  }
  if (entry.kind === "directory") {
    return tab.path.startsWith(`${entry.path}/`);
  }
  return tab.path === entry.path;
}

/**
 * Orchestrates safe workspace folder creation, no-clobber file/folder renaming, and verify-then-delete
 * removals (WEB_UI.md §4.1, M4-16), keeping open tabs, save queues, and the file tree synchronized
 * without triggering false "changed on disk" conflict banners.
 */
export function useFileManagement({
  runtime,
  tabsRef,
  saveQueues,
  closeTabImmediately,
  retargetTabsForRename,
  cancelTabRuns,
  expandAndRefreshParentChain,
  loadDirectory,
  handleFolderRenamed,
  handlePathsDeleted,
  showToast,
}: UseFileManagementOptions): FileManagementActions {
  const canManageFiles = Boolean(
    runtime.createDir && runtime.renameFile && runtime.deleteFile,
  );
  const renamingTabIdsRef = useRef<Set<string>>(new Set());

  const getAffectedOpenTabs = useCallback(
    (entry: FileEntry): OpenTab[] =>
      tabsRef.current.filter((tab) => isTabUnderEntry(tab, entry)),
    [tabsRef],
  );

  const handleCreateFolder = useCallback(
    async (fullPath: string) => {
      if (!runtime.createDir) {
        throw new Error("Folder creation is not supported in this runtime.");
      }
      const created = await runtime.createDir(fullPath);
      await expandAndRefreshParentChain(created.path);
      showToast(`Created folder ${created.path}.`);
    },
    [runtime, expandAndRefreshParentChain, showToast],
  );

  const handleRenameEntry = useCallback(
    async (entry: FileEntry, targetPath: string) => {
      if (!runtime.renameFile) {
        throw new Error("Renaming is not supported in this runtime.");
      }

      // Flush pending auto-saves for any open tabs inside this file/folder before renaming on
      // disk so edits are never lost or written back to the old path.
      const affected = tabsRef.current.filter((tab) =>
        isTabUnderEntry(tab, entry),
      );
      for (const tab of affected) {
        const queue = saveQueues.get(tab.id);
        const state = queue?.getState();
        if (!queue || !state || !state.hasUnsavedChanges) {
          continue;
        }
        if (state.status === "conflict") {
          throw new Error(
            `Resolve the disk conflict in ${tab.title} before renaming.`,
          );
        }
        const flushResult = await queue.flush();
        if (!flushResult.ok) {
          throw new Error(
            `Could not save pending changes in ${tab.title} before renaming: ${flushResult.error.message}`,
          );
        }
      }

      const renamingIds = tabsRef.current
        .filter((tab) => isTabUnderEntry(tab, entry))
        .map((tab) => tab.id);
      for (const id of renamingIds) {
        renamingTabIdsRef.current.add(id);
      }

      let renamed: FileEntry;
      try {
        renamed = await runtime.renameFile(entry.path, targetPath);

        // If a file changed kind across `.dsnb` <-> `.ds`, cancel any in-flight runs for its open
        // tab before retargeting reloads the document under the new kind.
        if (entry.kind !== "directory" && renamed.kind !== entry.kind) {
          for (const id of renamingIds) {
            cancelTabRuns(id);
          }
        }

        // Move open notebook/script views cleanly to their new paths before clearing the in-flight
        // rename mark so rescan 404s settling afterward see `latestTab.path !== oldPath`.
        retargetTabsForRename(entry.path, renamed);
      } finally {
        for (const id of renamingIds) {
          renamingTabIdsRef.current.delete(id);
        }
      }

      if (entry.kind === "directory") {
        await handleFolderRenamed(entry.path, renamed.path);
      } else {
        const oldParent = dirnamePosix(entry.path);
        const newParent = dirnamePosix(renamed.path);
        await expandAndRefreshParentChain(renamed.path);
        if (oldParent !== newParent) {
          await loadDirectory(oldParent);
        }
      }

      showToast(`Renamed to ${renamed.path}.`);
      return renamed;
    },
    [
      runtime,
      tabsRef,
      saveQueues,
      retargetTabsForRename,
      cancelTabRuns,
      handleFolderRenamed,
      expandAndRefreshParentChain,
      loadDirectory,
      showToast,
    ],
  );

  const handleDeleteEntry = useCallback(
    async (entry: FileEntry) => {
      if (!runtime.deleteFile) {
        throw new Error("Deleting is not supported in this runtime.");
      }

      try {
        await runtime.deleteFile(entry.path);
      } catch (err: unknown) {
        // On a partial folder delete (409 with `partial: true`), close any open tabs whose
        // files were already unlinked and refresh the tree so the UI reflects disk accurately.
        if (isRuntimeError(err) && err.partialDelete) {
          const deletedSet = new Set(err.partialDelete.deleted);
          const toClose = tabsRef.current.filter(
            (tab) => tab.path !== null && deletedSet.has(tab.path),
          );
          for (const tab of toClose) {
            cancelTabRuns(tab.id);
            closeTabImmediately(tab.id);
          }
          const extraRefreshDirs = [
            ...new Set([
              dirnamePosix(entry.path),
              entry.path,
              ...err.partialDelete.remaining.map((p) => dirnamePosix(p)),
            ]),
          ];
          await handlePathsDeleted(
            err.partialDelete.deleted,
            extraRefreshDirs,
          );
        }
        throw err;
      }

      const affected = tabsRef.current.filter((tab) =>
        isTabUnderEntry(tab, entry),
      );
      for (const tab of affected) {
        cancelTabRuns(tab.id);
        closeTabImmediately(tab.id);
      }

      await handlePathsDeleted([entry.path]);
      showToast(
        entry.kind === "directory"
          ? `Deleted folder ${entry.path}.`
          : `Deleted ${entry.path}.`,
      );
    },
    [
      runtime,
      tabsRef,
      cancelTabRuns,
      closeTabImmediately,
      handlePathsDeleted,
      showToast,
    ],
  );

  return {
    canManageFiles,
    renamingTabIdsRef,
    handleCreateFolder,
    handleRenameEntry,
    handleDeleteEntry,
    getAffectedOpenTabs,
  };
}
