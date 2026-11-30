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

export type ListFilesFn = (
  dir: string,
  options?: { includeHidden?: boolean },
) => Promise<FileEntry[]>;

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
}

/**
 * Performs a bounded breadth-first scan of the workspace starting at `""`, then reloads any
 * currently expanded directories that fell outside the BFS budget. Returns `null` if superseded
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
  } = options;

  const rootEntries = await listFiles("", { includeHidden });
  if (isStale()) {
    return null;
  }
  const scannedMap: Record<string, readonly FileEntry[]> = {
    "": rootEntries,
  };
  onRootLoaded?.(rootEntries);

  // Background breadth-first scan (bounded) so Scratchpad quick-preview, folder dropdowns,
  // and live filename filter see nested workspace entries immediately.
  const queue: Array<{ dir: string; depth: number }> = [];
  for (const entry of rootEntries) {
    if (entry.kind === "directory") {
      queue.push({ dir: entry.path, depth: 1 });
    }
  }

  let scanned = 1;
  while (queue.length > 0 && scanned < maxScanDirs) {
    if (isStale()) {
      return null;
    }
    const current = queue.shift()!;
    if (current.depth > maxScanDepth) {
      continue;
    }
    scanned += 1;
    try {
      const children = await listFiles(current.dir, { includeHidden });
      if (isStale()) {
        return null;
      }
      scannedMap[current.dir] = children;
      for (const child of children) {
        if (child.kind === "directory" && current.depth < maxScanDepth) {
          queue.push({ dir: child.path, depth: current.depth + 1 });
        }
      }
    } catch {
      // Skip unreadable subdirectories during background scan.
    }
  }

  if (isStale()) {
    return null;
  }

  // Reload any deep expanded folders that fell outside the bounded BFS scan so toggling
  // hidden files never leaves expanded directories visually empty.
  const missingExpanded = [...getExpandedDirs()]
    .filter((dir) => !(dir in scannedMap))
    .sort((a, b) => a.split("/").length - b.split("/").length);

  for (const dir of missingExpanded) {
    if (isStale()) {
      return null;
    }
    try {
      scannedMap[dir] = await listFiles(dir, { includeHidden });
    } catch {
      // Directory may have been removed or hidden when hidden files were toggled off.
    }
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
}

/**
 * Continues scanning unloaded directories beyond the initial tree scan budget so New Notebook
 * and Save Scratchpad folder pickers can list deeper folders on demand.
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
  while (queue.length > 0 && visited < maxPickerDirs) {
    if (isStale()) {
      return null;
    }
    const current = queue.shift()!;
    visited += 1;
    try {
      const children = await listFiles(current.dir, { includeHidden });
      if (isStale()) {
        return null;
      }
      discovered[current.dir] = children;
      for (const child of children) {
        if (
          child.kind === "directory" &&
          !seen.has(child.path) &&
          current.depth < maxPickerDepth
        ) {
          seen.add(child.path);
          queue.push({ dir: child.path, depth: current.depth + 1 });
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }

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
  // Track directories loaded by `loadDirectory` / `scanFoldersForPicker` during the current
  // `treeScanGenRef` so an atomic `scanWorkspaceTree` commit never clobbers a folder expanded mid-scan.
  const scanGenExtraDirsRef = useRef<{
    gen: number;
    entries: Record<string, readonly FileEntry[]>;
  }>({ gen: 0, entries: {} });

  const [treeError, setTreeError] = useState<string | null>(null);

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
  };
}
