import { useCallback, useMemo, useRef, useState } from "react";
import type {
  FileEntry,
  Runtime,
  WorkspaceFileChange,
} from "../runtime/index.ts";
import { dirnamePosix } from "./paths.ts";
import type { ShowToast } from "./tabHelpers.ts";

export const MAX_SCAN_DIRS = 40;
export const MAX_SCAN_DEPTH = 4;
export const MAX_PICKER_SCAN_DIRS = 120;
export const MAX_PICKER_SCAN_DEPTH = 8;
export const MAX_PREVIEW_DATA_FILES = 20;
/** Default concurrency cap for parallel directory tree scans (M4-02 carry-over). */
export const DEFAULT_SCAN_CONCURRENCY = 6;

export type ListFilesFn = (
  dir: string,
  options?: { includeHidden?: boolean },
) => Promise<FileEntry[]>;

async function runBoundedWorkers(
  concurrency: number,
  worker: () => Promise<void>,
): Promise<void> {
  const count = Math.max(1, Math.floor(concurrency));
  await Promise.all(Array.from({ length: count }, () => worker()));
}

export interface WorkspaceTreeSummary {
  readonly workspaceFolders: readonly string[];
  readonly workspaceDataFiles: readonly FileEntry[];
  readonly treeScanTruncated: boolean;
}

/**
 * Derives flat lists of discovered workspace folders and previewable data files from the
 * currently loaded directory map, plus whether any discovered directory has not been listed yet.
 */
export function deriveWorkspaceTreeSummary(
  entriesByDir: Readonly<Record<string, readonly FileEntry[]>>,
  maxPreviewDataFiles: number = MAX_PREVIEW_DATA_FILES,
): WorkspaceTreeSummary {
  const folders: string[] = [];
  const dataFiles: FileEntry[] = [];
  let hasUnloadedDirs = false;

  const visit = (dir: string) => {
    const entries = entriesByDir[dir];
    if (!entries) return;
    for (const entry of entries) {
      if (entry.kind === "directory") {
        folders.push(entry.path);
        if (entriesByDir[entry.path] === undefined) {
          hasUnloadedDirs = true;
        } else {
          visit(entry.path);
        }
      } else if (entry.kind === "data") {
        dataFiles.push(entry);
      }
    }
  };
  visit("");

  return {
    workspaceFolders: folders,
    workspaceDataFiles: dataFiles.slice(0, maxPreviewDataFiles),
    treeScanTruncated: hasUnloadedDirs,
  };
}

/**
 * Returns every ancestor directory prefix of a POSIX file path, from shallowest to deepest
 * (e.g. `"a/b/c.dsnb"` → `["a", "a/b"]`; `"c.dsnb"` → `[]`).
 */
export function getAncestorDirs(filePath: string): string[] {
  const parent = dirnamePosix(filePath);
  if (!parent) {
    return [];
  }
  const ancestors: string[] = [];
  let acc = "";
  for (const part of parent.split("/")) {
    acc = acc ? `${acc}/${part}` : part;
    ancestors.push(acc);
  }
  return ancestors;
}

export interface RunWorkspaceTreeScanOptions {
  readonly listFiles: ListFilesFn;
  readonly includeHidden: boolean;
  readonly isStale: () => boolean;
  readonly getExpandedDirs: () => Iterable<string>;
  readonly onRootLoaded?: (rootEntries: FileEntry[]) => void;
  readonly maxScanDirs?: number;
  readonly maxScanDepth?: number;
  readonly concurrency?: number;
}

/**
 * Performs a bounded parallel breadth-first scan of the workspace starting at `""` (capped at
 * `concurrency` concurrent `listFiles` calls, defaulting to 6), then reloads any currently
 * expanded directories that fell outside the BFS budget. Returns `null` if superseded
 * (`isStale()` became true).
 */
export async function runWorkspaceTreeScan(
  options: RunWorkspaceTreeScanOptions,
): Promise<Record<string, readonly FileEntry[]> | null> {
  const {
    listFiles,
    includeHidden,
    isStale,
    getExpandedDirs,
    onRootLoaded,
    maxScanDirs = MAX_SCAN_DIRS,
    maxScanDepth = MAX_SCAN_DEPTH,
    concurrency = DEFAULT_SCAN_CONCURRENCY,
  } = options;

  const rootEntries = await listFiles("", { includeHidden });
  if (isStale()) {
    return null;
  }
  const scannedMap: Record<string, readonly FileEntry[]> = {
    "": rootEntries,
  };
  onRootLoaded?.(rootEntries);

  // Background breadth-first scan (bounded & parallelized) so Scratchpad quick-preview, folder
  // dropdowns, and live filename filter see nested workspace entries immediately.
  const queue: Array<{ dir: string; depth: number }> = [];
  const seen = new Set<string>([""]);
  for (const entry of rootEntries) {
    if (entry.kind === "directory" && 1 <= maxScanDepth && !seen.has(entry.path)) {
      seen.add(entry.path);
      queue.push({ dir: entry.path, depth: 1 });
    }
  }

  let scanned = 1;
  let inFlight = 0;
  const waiters: Array<() => void> = [];
  const wakeAll = () => {
    while (waiters.length > 0) {
      waiters.pop()!();
    }
  };

  const workerCount = Math.min(
    Math.max(1, Math.floor(concurrency)),
    Math.max(1, maxScanDirs - 1),
  );

  if (queue.length > 0 && scanned < maxScanDirs) {
    await runBoundedWorkers(workerCount, async () => {
      while (true) {
        if (isStale()) {
          wakeAll();
          return;
        }
        const next = queue.shift();
        if (!next) {
          if (inFlight === 0 || scanned >= maxScanDirs) {
            wakeAll();
            return;
          }
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
          });
          continue;
        }
        if (next.depth > maxScanDepth || scanned >= maxScanDirs) {
          if (scanned >= maxScanDirs) {
            queue.length = 0;
            wakeAll();
            return;
          }
          continue;
        }
        scanned += 1;
        inFlight += 1;
        try {
          const children = await listFiles(next.dir, { includeHidden });
          if (isStale()) {
            return;
          }
          scannedMap[next.dir] = children;
          if (next.depth < maxScanDepth && scanned < maxScanDirs) {
            for (const child of children) {
              if (child.kind === "directory" && !seen.has(child.path)) {
                seen.add(child.path);
                queue.push({ dir: child.path, depth: next.depth + 1 });
              }
            }
          }
        } catch {
          // Skip unreadable subdirectories during background scan.
        } finally {
          inFlight -= 1;
          wakeAll();
        }
      }
    });
  }

  if (isStale()) {
    return null;
  }

  // Reload any deep expanded folders that fell outside the bounded BFS scan so toggling
  // hidden files never leaves expanded directories visually empty.
  const missingExpanded = [...getExpandedDirs()]
    .filter((dir) => !(dir in scannedMap))
    .sort((a, b) => a.split("/").length - b.split("/").length);

  if (missingExpanded.length > 0) {
    let nextIdx = 0;
    await runBoundedWorkers(
      Math.min(concurrency, missingExpanded.length),
      async () => {
        while (!isStale()) {
          const idx = nextIdx;
          if (idx >= missingExpanded.length) {
            return;
          }
          nextIdx += 1;
          const dir = missingExpanded[idx]!;
          try {
            const children = await listFiles(dir, { includeHidden });
            if (isStale()) {
              return;
            }
            scannedMap[dir] = children;
          } catch {
            // Directory may have been removed or hidden when hidden files were toggled off.
          }
        }
      },
    );
  }

  if (isStale()) {
    return null;
  }

  return scannedMap;
}

export interface RunPickerFolderScanOptions {
  readonly listFiles: ListFilesFn;
  readonly includeHidden: boolean;
  readonly knownEntriesByDir: Readonly<Record<string, readonly FileEntry[]>>;
  readonly isStale: () => boolean;
  readonly maxPickerDirs?: number;
  readonly maxPickerDepth?: number;
  readonly concurrency?: number;
}

/**
 * Continues scanning unloaded directories beyond the initial tree scan budget in parallel (capped
 * at `concurrency`, defaulting to 6) so folder pickers can list deeper folders on demand.
 */
export async function runPickerFolderScan(
  options: RunPickerFolderScanOptions,
): Promise<Record<string, readonly FileEntry[]> | null> {
  const {
    listFiles,
    includeHidden,
    knownEntriesByDir,
    isStale,
    maxPickerDirs = MAX_PICKER_SCAN_DIRS,
    maxPickerDepth = MAX_PICKER_SCAN_DEPTH,
    concurrency = DEFAULT_SCAN_CONCURRENCY,
  } = options;

  const queue: Array<{ dir: string; depth: number }> = [];
  const seen = new Set<string>(Object.keys(knownEntriesByDir));

  for (const entries of Object.values(knownEntriesByDir)) {
    for (const entry of entries) {
      if (entry.kind === "directory" && !seen.has(entry.path)) {
        const depth = entry.path.split("/").length;
        if (depth <= maxPickerDepth) {
          seen.add(entry.path);
          queue.push({ dir: entry.path, depth });
        }
      }
    }
  }

  if (queue.length === 0) {
    return {};
  }

  const discovered: Record<string, readonly FileEntry[]> = {};
  let visited = 0;
  let inFlight = 0;
  const waiters: Array<() => void> = [];
  const wakeAll = () => {
    while (waiters.length > 0) {
      waiters.pop()!();
    }
  };

  const workerCount = Math.min(
    Math.max(1, Math.floor(concurrency)),
    Math.max(1, maxPickerDirs),
  );

  await runBoundedWorkers(workerCount, async () => {
    while (true) {
      if (isStale()) {
        wakeAll();
        return;
      }
      const next = queue.shift();
      if (!next) {
        if (inFlight === 0 || visited >= maxPickerDirs) {
          wakeAll();
          return;
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
        continue;
      }
      if (visited >= maxPickerDirs) {
        queue.length = 0;
        wakeAll();
        return;
      }
      visited += 1;
      inFlight += 1;
      try {
        const children = await listFiles(next.dir, { includeHidden });
        if (isStale()) {
          return;
        }
        discovered[next.dir] = children;
        if (next.depth < maxPickerDepth && visited < maxPickerDirs) {
          for (const child of children) {
            if (child.kind === "directory" && !seen.has(child.path)) {
              seen.add(child.path);
              queue.push({ dir: child.path, depth: next.depth + 1 });
            }
          }
        }
      } catch {
        // Ignore unreadable directories.
      } finally {
        inFlight -= 1;
        wakeAll();
      }
    }
  });

  if (isStale()) {
    return null;
  }

  return discovered;
}

export interface UseWorkspaceTreeOptions {
  readonly runtime: Runtime;
  readonly showToast: ShowToast;
}

export interface WorkspaceTreeState {
  readonly showHidden: boolean;
  readonly entriesByDir: Readonly<Record<string, readonly FileEntry[]>>;
  readonly loadingDirs: ReadonlySet<string>;
  readonly expandedDirs: ReadonlySet<string>;
  readonly treeError: string | null;
  readonly workspaceFolders: readonly string[];
  readonly workspaceDataFiles: readonly FileEntry[];
  readonly treeScanTruncated: boolean;
  readonly scanWorkspaceTree: (includeHidden?: boolean) => Promise<void>;
  readonly loadDirectory: (
    dirPath: string,
    includeHidden?: boolean,
  ) => Promise<void>;
  readonly scanFoldersForPicker: () => Promise<void>;
  readonly handleToggleHidden: () => void;
  readonly handleToggleDir: (dirPath: string) => void;
  readonly handleCollapseAll: () => void;
  readonly expandAndRefreshParentChain: (filePath: string) => Promise<void>;
  readonly refreshDirsForChanges: (
    changes: readonly WorkspaceFileChange[],
  ) => Promise<void>;
  /** Returns `true` once the initial workspace tree scan has finished (M4-09 cold-start sync). */
  readonly hasInitialScanCompleted: () => boolean;
  /** Remaps expanded directories and refreshes affected folders after a folder rename (M4-16). */
  readonly handleFolderRenamed: (
    oldPath: string,
    newPath: string,
  ) => Promise<void>;
  /** Drops deleted folder cache/expansion state and refreshes parent dirs after a delete (M4-16). */
  readonly handlePathsDeleted: (
    deletedPaths: readonly string[],
    refreshDirs?: readonly string[],
  ) => Promise<void>;
}

/**
 * Manages workspace directory listings, bounded background scanning, on-demand folder-picker
 * discovery, hidden-files toggling, folder expansion state, and per-directory loading spinners.
 */
export function useWorkspaceTree({
  runtime,
  showToast,
}: UseWorkspaceTreeOptions): WorkspaceTreeState {
  const [showHidden, setShowHidden] = useState(false);
  const showHiddenRef = useRef(showHidden);
  showHiddenRef.current = showHidden;

  const [entriesByDir, setEntriesByDir] = useState<
    Record<string, readonly FileEntry[]>
  >({});
  const entriesByDirRef = useRef(entriesByDir);
  entriesByDirRef.current = entriesByDir;

  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(
    () => new Set(),
  );
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;

  const treeScanGenRef = useRef(0);
  const initialScanCompletedRef = useRef(false);
  // Track directories loaded by `loadDirectory` / `scanFoldersForPicker` during the current
  // `treeScanGenRef` so an atomic `scanWorkspaceTree` commit never clobbers a folder expanded mid-scan.
  const scanGenExtraDirsRef = useRef<{
    gen: number;
    entries: Record<string, readonly FileEntry[]>;
  }>({ gen: 0, entries: {} });

  const [treeError, setTreeError] = useState<string | null>(null);

  const hasInitialScanCompleted = useCallback(
    () => initialScanCompletedRef.current,
    [],
  );

  const scanWorkspaceTree = useCallback(
    async (includeHidden?: boolean) => {
      const resolvedHidden = includeHidden ?? showHiddenRef.current;
      const scanGen = ++treeScanGenRef.current;
      scanGenExtraDirsRef.current = { gen: scanGen, entries: {} };
      const isInitialLoad = entriesByDirRef.current[""] === undefined;
      const markedLoading = ["", ...expandedDirsRef.current];

      setTreeError(null);
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        for (const dir of markedLoading) {
          next.add(dir);
        }
        return next;
      });

      try {
        const scannedMap = await runWorkspaceTreeScan({
          listFiles: (dir, opts) => runtime.listFiles(dir, opts),
          includeHidden: resolvedHidden,
          isStale: () => scanGen !== treeScanGenRef.current,
          getExpandedDirs: () => expandedDirsRef.current,
          // On first load, paint the root immediately; on refreshes (e.g. toggling hidden files),
          // keep existing expanded folders visible (with loading spinners) until the scan finishes.
          onRootLoaded: isInitialLoad
            ? (rootEntries) => setEntriesByDir({ "": rootEntries })
            : undefined,
        });

        if (!scannedMap) {
          return;
        }

        // Atomically replace stale pre-toggle entries while preserving any directory explicitly
        // loaded during this scan generation.
        const extra =
          scanGenExtraDirsRef.current.gen === scanGen
            ? scanGenExtraDirsRef.current.entries
            : {};
        setEntriesByDir({ ...scannedMap, ...extra });
        initialScanCompletedRef.current = true;
      } catch (err: unknown) {
        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        setTreeError(err instanceof Error ? err.message : String(err));
      } finally {
        if (scanGen === treeScanGenRef.current) {
          setLoadingDirs((prev) => {
            const next = new Set(prev);
            for (const dir of markedLoading) {
              next.delete(dir);
            }
            return next;
          });
        }
      }
    },
    [runtime],
  );

  const loadDirectory = useCallback(
    async (dirPath: string, includeHidden?: boolean) => {
      const resolvedHidden = includeHidden ?? showHiddenRef.current;
      const scanGen = treeScanGenRef.current;
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
      try {
        const entries = await runtime.listFiles(dirPath, {
          includeHidden: resolvedHidden,
        });
        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        if (scanGenExtraDirsRef.current.gen === scanGen) {
          scanGenExtraDirsRef.current.entries[dirPath] = entries;
        }
        setEntriesByDir((prev) => ({ ...prev, [dirPath]: entries }));
      } catch (err: unknown) {
        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        showToast(
          `Could not list ${dirPath || "workspace"}: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      } finally {
        if (scanGen === treeScanGenRef.current) {
          setLoadingDirs((prev) => {
            const next = new Set(prev);
            next.delete(dirPath);
            return next;
          });
        }
      }
    },
    [runtime, showToast],
  );

  const scanFoldersForPicker = useCallback(async () => {
    const scanGen = treeScanGenRef.current;
    const discovered = await runPickerFolderScan({
      listFiles: (dir, opts) => runtime.listFiles(dir, opts),
      includeHidden: showHiddenRef.current,
      knownEntriesByDir: entriesByDirRef.current,
      isStale: () => scanGen !== treeScanGenRef.current,
    });
    if (!discovered || Object.keys(discovered).length === 0) {
      return;
    }
    if (scanGenExtraDirsRef.current.gen === scanGen) {
      Object.assign(scanGenExtraDirsRef.current.entries, discovered);
    }
    setEntriesByDir((prev) => ({ ...prev, ...discovered }));
  }, [runtime]);

  const handleToggleHidden = useCallback(() => {
    const next = !showHiddenRef.current;
    showHiddenRef.current = next;
    setShowHidden(next);
    void scanWorkspaceTree(next);
  }, [scanWorkspaceTree]);

  const handleToggleDir = useCallback(
    (dirPath: string) => {
      const next = new Set(expandedDirsRef.current);
      let shouldLoad = false;
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        shouldLoad = entriesByDirRef.current[dirPath] === undefined;
      }
      expandedDirsRef.current = next;
      setExpandedDirs(next);
      if (shouldLoad) {
        void loadDirectory(dirPath, showHiddenRef.current);
      }
    },
    [loadDirectory],
  );

  const handleCollapseAll = useCallback(() => {
    const empty = new Set<string>();
    expandedDirsRef.current = empty;
    setExpandedDirs(empty);
  }, []);

  const expandAndRefreshParentChain = useCallback(
    async (filePath: string) => {
      const parent = dirnamePosix(filePath);
      const ancestors = getAncestorDirs(filePath);
      if (ancestors.length > 0) {
        const next = new Set(expandedDirsRef.current);
        for (const ancestor of ancestors) {
          next.add(ancestor);
        }
        expandedDirsRef.current = next;
        setExpandedDirs(next);
      }

      // Ensure every intermediate ancestor folder is loaded, and always refresh the direct parent.
      const dirsToLoad = new Set<string>([parent]);
      for (const dir of ["", ...ancestors]) {
        if (entriesByDirRef.current[dir] === undefined) {
          dirsToLoad.add(dir);
        }
      }
      await Promise.all(
        [...dirsToLoad].map((dir) => loadDirectory(dir, showHiddenRef.current)),
      );
    },
    [loadDirectory],
  );

  const refreshDirsForChanges = useCallback(
    async (changes: readonly WorkspaceFileChange[]) => {
      const dirsToRefresh = new Set<string>();
      const removedPrefixes: string[] = [];
      const loaded = entriesByDirRef.current;

      for (const change of changes) {
        const parent = dirnamePosix(change.path);
        if (parent === "" || parent in loaded) {
          dirsToRefresh.add(parent);
        } else {
          // Find the deepest loaded ancestor directory so nested creations/removals still refresh.
          const ancestors = getAncestorDirs(change.path);
          let matched = false;
          for (let i = ancestors.length - 1; i >= 0; i -= 1) {
            if (ancestors[i]! in loaded) {
              dirsToRefresh.add(ancestors[i]!);
              matched = true;
              break;
            }
          }
          if (!matched) {
            dirsToRefresh.add("");
          }
        }
        if (change.kind === "removed") {
          removedPrefixes.push(change.path);
        }
      }

      // Drop cached entries for any removed directories (or subdirs under them).
      if (removedPrefixes.length > 0) {
        for (const dir of Object.keys(scanGenExtraDirsRef.current.entries)) {
          if (
            removedPrefixes.some(
              (prefix) => dir === prefix || dir.startsWith(`${prefix}/`),
            )
          ) {
            delete scanGenExtraDirsRef.current.entries[dir];
          }
        }
        setEntriesByDir((prev) => {
          let changed = false;
          const next: Record<string, readonly FileEntry[]> = {};
          for (const [dir, list] of Object.entries(prev)) {
            const isRemoved = removedPrefixes.some(
              (prefix) => dir === prefix || dir.startsWith(`${prefix}/`),
            );
            if (isRemoved) {
              changed = true;
            } else {
              next[dir] = list;
            }
          }
          return changed ? next : prev;
        });
      }

      const resolvedHidden = showHiddenRef.current;
      const scanGen = treeScanGenRef.current;
      await Promise.all(
        [...dirsToRefresh].map(async (dir) => {
          try {
            const entries = await runtime.listFiles(dir, {
              includeHidden: resolvedHidden,
            });
            if (scanGen !== treeScanGenRef.current) {
              return;
            }
            if (scanGenExtraDirsRef.current.gen === scanGen) {
              scanGenExtraDirsRef.current.entries[dir] = entries;
            }
            setEntriesByDir((prev) => ({ ...prev, [dir]: entries }));
          } catch {
            // Directory may itself have been removed concurrently; remove stale cache entry.
            if (dir !== "" && scanGen === treeScanGenRef.current) {
              delete scanGenExtraDirsRef.current.entries[dir];
              setEntriesByDir((prev) => {
                if (!(dir in prev)) {
                  return prev;
                }
                const next = { ...prev };
                delete next[dir];
                return next;
              });
            }
          }
        }),
      );
    },
    [runtime],
  );

  const handleFolderRenamed = useCallback(
    async (oldPath: string, newPath: string) => {
      const remappedExpanded = new Set<string>();
      const dirsToReload = new Set<string>([
        dirnamePosix(oldPath),
        dirnamePosix(newPath),
      ]);
      for (const ancestor of getAncestorDirs(newPath)) {
        remappedExpanded.add(ancestor);
        if (entriesByDirRef.current[ancestor] === undefined) {
          dirsToReload.add(ancestor);
        }
      }
      for (const dir of expandedDirsRef.current) {
        if (dir === oldPath) {
          remappedExpanded.add(newPath);
          dirsToReload.add(newPath);
        } else if (dir.startsWith(`${oldPath}/`)) {
          const mapped = `${newPath}${dir.slice(oldPath.length)}`;
          remappedExpanded.add(mapped);
          dirsToReload.add(mapped);
        } else {
          remappedExpanded.add(dir);
        }
      }
      expandedDirsRef.current = remappedExpanded;
      setExpandedDirs(remappedExpanded);

      // Remap and reload every cached directory under `oldPath` (including collapsed cached
      // subfolders so folder pickers and `treeScanTruncated` stay accurate), and prune stale
      // old-prefix keys from both state and `scanGenExtraDirsRef`.
      for (const dir of Object.keys(entriesByDirRef.current)) {
        if (dir === oldPath) {
          dirsToReload.add(newPath);
        } else if (dir.startsWith(`${oldPath}/`)) {
          dirsToReload.add(`${newPath}${dir.slice(oldPath.length)}`);
        }
      }
      for (const dir of Object.keys(scanGenExtraDirsRef.current.entries)) {
        if (dir === oldPath || dir.startsWith(`${oldPath}/`)) {
          delete scanGenExtraDirsRef.current.entries[dir];
        }
      }

      setEntriesByDir((prev) => {
        const next: Record<string, readonly FileEntry[]> = {};
        for (const [dir, list] of Object.entries(prev)) {
          if (dir === oldPath || dir.startsWith(`${oldPath}/`)) {
            continue;
          }
          next[dir] = list;
        }
        return next;
      });

      await Promise.all(
        [...dirsToReload].map((dir) => loadDirectory(dir, showHiddenRef.current)),
      );
    },
    [loadDirectory],
  );

  const handlePathsDeleted = useCallback(
    async (
      deletedPaths: readonly string[],
      extraRefreshDirs: readonly string[] = [],
    ) => {
      const deletedSet = new Set(deletedPaths);
      const isDeletedPrefix = (dir: string) =>
        deletedPaths.some((p) => dir === p || dir.startsWith(`${p}/`));

      const nextExpanded = new Set<string>();
      let expandedChanged = false;
      for (const dir of expandedDirsRef.current) {
        if (isDeletedPrefix(dir)) {
          expandedChanged = true;
        } else {
          nextExpanded.add(dir);
        }
      }
      if (expandedChanged) {
        expandedDirsRef.current = nextExpanded;
        setExpandedDirs(nextExpanded);
      }

      for (const dir of Object.keys(scanGenExtraDirsRef.current.entries)) {
        if (isDeletedPrefix(dir)) {
          delete scanGenExtraDirsRef.current.entries[dir];
        }
      }

      setEntriesByDir((prev) => {
        let changed = false;
        const next: Record<string, readonly FileEntry[]> = {};
        for (const [dir, list] of Object.entries(prev)) {
          if (isDeletedPrefix(dir)) {
            changed = true;
          } else {
            next[dir] = list;
          }
        }
        return changed ? next : prev;
      });

      const dirsToRefresh = new Set<string>(extraRefreshDirs);
      for (const p of deletedPaths) {
        const parent = dirnamePosix(p);
        if (!deletedSet.has(parent) && !isDeletedPrefix(parent)) {
          dirsToRefresh.add(parent);
        }
      }
      await Promise.all(
        [...dirsToRefresh].map((dir) =>
          loadDirectory(dir, showHiddenRef.current),
        ),
      );
    },
    [loadDirectory],
  );

  const { workspaceFolders, workspaceDataFiles, treeScanTruncated } = useMemo(
    () => deriveWorkspaceTreeSummary(entriesByDir),
    [entriesByDir],
  );

  return {
    showHidden,
    entriesByDir,
    loadingDirs,
    expandedDirs,
    treeError,
    workspaceFolders,
    workspaceDataFiles,
    treeScanTruncated,
    scanWorkspaceTree,
    loadDirectory,
    scanFoldersForPicker,
    handleToggleHidden,
    handleToggleDir,
    handleCollapseAll,
    expandAndRefreshParentChain,
    refreshDirsForChanges,
    hasInitialScanCompleted,
    handleFolderRenamed,
    handlePathsDeleted,
  };
}
