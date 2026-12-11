import { useCallback, useMemo, useRef, useState } from "react";
import {
  isRuntimeError,
  type FileEntry,
  type Runtime,
  type WorkspaceFileChange,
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
  /** Invoked right before a subdirectory `listFiles` call starts during the scan (M4-35). */
  readonly onDirStarted?: (dir: string) => void;
  /** Invoked as each directory finishes being listed during the scan (M4-35 cold-start sync). */
  readonly onDirListed?: (dir: string) => void;
  /** Invoked when a started subdirectory `listFiles` call settles (success, error, or stale). */
  readonly onDirSettled?: (dir: string) => void;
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
    onDirStarted,
    onDirListed,
    onDirSettled,
    maxScanDirs = MAX_SCAN_DIRS,
    maxScanDepth = MAX_SCAN_DEPTH,
    concurrency = DEFAULT_SCAN_CONCURRENCY,
  } = options;

  // Intentionally do not report `""` via `onDirStarted`: on normal cold startup, `listFiles("")`
  // and `WS /api/ws` open concurrently, so counting an in-flight root would double-fetch `""` on
  // most normal startups. Once `listFiles("")` resolves, `onDirListed("")` records it for catch-up.
  const rootEntries = await listFiles("", { includeHidden });
  if (isStale()) {
    return null;
  }
  const scannedMap: Record<string, readonly FileEntry[]> = {
    "": rootEntries,
  };
  onDirListed?.("");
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
        onDirStarted?.(next.dir);
        try {
          const children = await listFiles(next.dir, { includeHidden });
          if (isStale()) {
            return;
          }
          scannedMap[next.dir] = children;
          onDirListed?.(next.dir);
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
          onDirSettled?.(next.dir);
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
          onDirStarted?.(dir);
          try {
            const children = await listFiles(dir, { includeHidden });
            if (isStale()) {
              return;
            }
            scannedMap[dir] = children;
            onDirListed?.(dir);
          } catch {
            // Directory may have been removed or hidden when hidden files were toggled off.
          } finally {
            onDirSettled?.(dir);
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
  readonly refreshDirs: (dirs: readonly string[]) => Promise<void>;
  readonly refreshDirsForChanges: (
    changes: readonly WorkspaceFileChange[],
  ) => Promise<void>;
  /**
   * Synchronously remaps `expandedDirs` from any `renamedFrom` entries in `changes` (used before
   * `scanWorkspaceTree()` on `rescan: true` large folder renames so expanded folders stay open and
   * stale deleted paths are not re-queried; M4-37).
   */
  readonly remapExpandedDirsForChanges: (
    changes: readonly WorkspaceFileChange[],
  ) => void;
  /** Returns `true` once the initial workspace tree scan has finished (M4-09 cold-start sync). */
  readonly hasInitialScanCompleted: () => boolean;
  /**
   * Returns directories already listed by an in-flight initial scan (empty when the initial scan
   * has not listed any folder yet or has already finished; M4-35 mid-scan cold-start sync).
   */
  readonly getInitialScanListedDirs: () => readonly string[];
  /**
   * Registers a listener invoked when the current in-flight initial scan settles (`true` when it
   * committed normally, `false` when superseded or failed). Returns an unsubscribe function.
   */
  readonly onInitialScanFinish: (
    listener: (completed: boolean) => void,
  ) => () => void;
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
 * Extracts `{ from, to }` rename pairs from `workspaceChanged` entries carrying `renamedFrom`.
 */
function extractRenamePairs(
  changes: readonly WorkspaceFileChange[],
): Array<{ readonly from: string; readonly to: string }> {
  const pairs: Array<{ readonly from: string; readonly to: string }> = [];
  for (const change of changes) {
    if (
      change.kind === "created" &&
      typeof change.renamedFrom === "string" &&
      change.renamedFrom.length > 0 &&
      change.renamedFrom !== change.path
    ) {
      pairs.push({ from: change.renamedFrom, to: change.path });
    }
  }
  return pairs;
}

/**
 * Remaps `dir` through the longest matching rename pair (exact match or ancestor prefix),
 * returning `null` if `dir` is unaffected.
 */
function mapDirThroughRenames(
  dir: string,
  renamePairs: ReadonlyArray<{ readonly from: string; readonly to: string }>,
): string | null {
  let best: { readonly from: string; readonly to: string } | undefined;
  for (const pair of renamePairs) {
    if (dir === pair.from || dir.startsWith(`${pair.from}/`)) {
      if (!best || pair.from.length > best.from.length) {
        best = pair;
      }
    }
  }
  if (!best) {
    return null;
  }
  return dir === best.from
    ? best.to
    : `${best.to}${dir.slice(best.from.length)}`;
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
  const initialScanRef = useRef<{
    status: "idle" | "running" | "completed";
    gen: number;
    listedDirs: Set<string>;
    inFlightDirs: Set<string>;
    finishListeners: Set<(completed: boolean) => void>;
  }>({
    status: "idle",
    gen: 0,
    listedDirs: new Set(),
    inFlightDirs: new Set(),
    finishListeners: new Set(),
  });
  // Track directories loaded by `loadDirectory` / `scanFoldersForPicker` during the current
  // `treeScanGenRef` so an atomic `scanWorkspaceTree` commit never clobbers a folder expanded mid-scan.
  const scanGenExtraDirsRef = useRef<{
    gen: number;
    entries: Record<string, readonly FileEntry[]>;
  }>({ gen: 0, entries: {} });

  const [treeError, setTreeError] = useState<string | null>(null);

  const hasInitialScanCompleted = useCallback(
    () => initialScanRef.current.status === "completed",
    [],
  );

  const getInitialScanListedDirs = useCallback((): readonly string[] => {
    const state = initialScanRef.current;
    if (state.status !== "running" || state.listedDirs.size === 0) {
      return [];
    }
    if (state.inFlightDirs.size === 0) {
      return [...state.listedDirs];
    }
    return [...new Set([...state.listedDirs, ...state.inFlightDirs])];
  }, []);

  const onInitialScanFinish = useCallback(
    (listener: (completed: boolean) => void): (() => void) => {
      if (initialScanRef.current.status !== "running") {
        return () => {};
      }
      initialScanRef.current.finishListeners.add(listener);
      return () => {
        initialScanRef.current.finishListeners.delete(listener);
      };
    },
    [],
  );

  const scanWorkspaceTree = useCallback(
    async (includeHidden?: boolean) => {
      const resolvedHidden = includeHidden ?? showHiddenRef.current;
      const scanGen = ++treeScanGenRef.current;
      scanGenExtraDirsRef.current = { gen: scanGen, entries: {} };
      if (initialScanRef.current.status === "idle") {
        initialScanRef.current.status = "running";
        initialScanRef.current.gen = scanGen;
        initialScanRef.current.listedDirs.clear();
        initialScanRef.current.inFlightDirs.clear();
      } else if (initialScanRef.current.status === "running") {
        // Superseding an in-flight initial scan: notify any mid-scan listeners that the prior
        // scan did not complete (the new scan starts after WS open and supersedes it).
        initialScanRef.current.gen = scanGen;
        initialScanRef.current.listedDirs.clear();
        initialScanRef.current.inFlightDirs.clear();
        const listeners = [...initialScanRef.current.finishListeners];
        initialScanRef.current.finishListeners.clear();
        for (const listener of listeners) {
          listener(false);
        }
      }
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
          onDirStarted: (dir) => {
            if (
              initialScanRef.current.status === "running" &&
              initialScanRef.current.gen === scanGen
            ) {
              initialScanRef.current.inFlightDirs.add(dir);
            }
          },
          onDirListed: (dir) => {
            if (
              initialScanRef.current.status === "running" &&
              initialScanRef.current.gen === scanGen
            ) {
              initialScanRef.current.listedDirs.add(dir);
            }
          },
          onDirSettled: (dir) => {
            if (
              initialScanRef.current.status === "running" &&
              initialScanRef.current.gen === scanGen
            ) {
              initialScanRef.current.inFlightDirs.delete(dir);
            }
          },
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
        if (
          initialScanRef.current.status === "running" &&
          initialScanRef.current.gen === scanGen
        ) {
          initialScanRef.current.status = "completed";
          initialScanRef.current.listedDirs.clear();
          initialScanRef.current.inFlightDirs.clear();
          const listeners = [...initialScanRef.current.finishListeners];
          initialScanRef.current.finishListeners.clear();
          for (const listener of listeners) {
            listener(true);
          }
        }
      } catch (err: unknown) {
        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        if (
          initialScanRef.current.status === "running" &&
          initialScanRef.current.gen === scanGen
        ) {
          initialScanRef.current.status = "idle";
          initialScanRef.current.listedDirs.clear();
          initialScanRef.current.inFlightDirs.clear();
          const listeners = [...initialScanRef.current.finishListeners];
          initialScanRef.current.finishListeners.clear();
          for (const listener of listeners) {
            listener(false);
          }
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

  const refreshDirs = useCallback(
    async (dirs: readonly string[]) => {
      const uniqueDirs = [...new Set(dirs)];
      if (uniqueDirs.length === 0) {
        return;
      }
      const resolvedHidden = showHiddenRef.current;
      const scanGen = treeScanGenRef.current;
      let nextIdx = 0;
      await runBoundedWorkers(
        Math.min(DEFAULT_SCAN_CONCURRENCY, uniqueDirs.length),
        async () => {
          while (scanGen === treeScanGenRef.current) {
            const idx = nextIdx;
            if (idx >= uniqueDirs.length) {
              return;
            }
            nextIdx += 1;
            const dir = uniqueDirs[idx]!;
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
            } catch (err: unknown) {
              // Evict the cached directory (and its cached descendants) when the server reports
              // it no longer exists (404), is no longer accessible/allowed (403, e.g. replaced by
              // a symlink), or is no longer a directory (400, e.g. replaced by a regular file).
              // Preserve existing entries on transient network/timeout/abort/5xx errors.
              if (
                dir !== "" &&
                scanGen === treeScanGenRef.current &&
                isRuntimeError(err) &&
                (err.kind === "not_found" ||
                  err.kind === "forbidden" ||
                  err.kind === "bad_request")
              ) {
                const prefix = `${dir}/`;
                if (scanGenExtraDirsRef.current.gen === scanGen) {
                  for (const key of Object.keys(scanGenExtraDirsRef.current.entries)) {
                    if (key === dir || key.startsWith(prefix)) {
                      delete scanGenExtraDirsRef.current.entries[key];
                    }
                  }
                }
                setEntriesByDir((prev) => {
                  let changed = false;
                  const next = { ...prev };
                  for (const key of Object.keys(next)) {
                    if (key === dir || key.startsWith(prefix)) {
                      delete next[key];
                      changed = true;
                    }
                  }
                  return changed ? next : prev;
                });
              }
            }
          }
        },
      );
    },
    [runtime],
  );

  const remapExpandedDirsWithPairs = useCallback(
    (
      renamePairs: ReadonlyArray<{ readonly from: string; readonly to: string }>,
    ): string[] => {
      if (renamePairs.length === 0) {
        return [];
      }
      const remappedTargets: string[] = [];
      let expandedChanged = false;
      const nextExpanded = new Set<string>();
      for (const dir of expandedDirsRef.current) {
        const mapped = mapDirThroughRenames(dir, renamePairs);
        if (mapped !== null) {
          expandedChanged = true;
          nextExpanded.add(mapped);
          remappedTargets.push(mapped);
        } else {
          nextExpanded.add(dir);
        }
      }
      if (expandedChanged) {
        expandedDirsRef.current = nextExpanded;
        setExpandedDirs(nextExpanded);
      }
      return remappedTargets;
    },
    [],
  );

  const remapExpandedDirsForChanges = useCallback(
    (changes: readonly WorkspaceFileChange[]) => {
      const renamePairs = extractRenamePairs(changes);
      if (renamePairs.length === 0) {
        return;
      }
      remapExpandedDirsWithPairs(renamePairs);
    },
    [remapExpandedDirsWithPairs],
  );

  const refreshDirsForChanges = useCallback(
    async (changes: readonly WorkspaceFileChange[]) => {
      const dirsToRefresh = new Set<string>();
      const removedPrefixes: string[] = [];
      const renamePairs = extractRenamePairs(changes);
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

      // Remap expanded and cached directories when another window renames a folder so the File
      // Explorer stays open and populated at the new path (M4-37).
      if (renamePairs.length > 0) {
        for (const mapped of remapExpandedDirsWithPairs(renamePairs)) {
          dirsToRefresh.add(mapped);
        }
        for (const dir of Object.keys(loaded)) {
          const mapped = mapDirThroughRenames(dir, renamePairs);
          if (mapped !== null) {
            dirsToRefresh.add(mapped);
          }
        }
      }

      // Drop cached entries for any removed directories (or subdirs under them) and skip
      // refreshing removed directories themselves so multi-window folder deletes/renames never
      // fire guaranteed-404 `GET /api/files` calls.
      if (removedPrefixes.length > 0) {
        for (const dir of [...dirsToRefresh]) {
          if (
            removedPrefixes.some(
              (prefix) => dir === prefix || dir.startsWith(`${prefix}/`),
            )
          ) {
            dirsToRefresh.delete(dir);
          }
        }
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

      await refreshDirs([...dirsToRefresh]);
    },
    [refreshDirs, remapExpandedDirsWithPairs],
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
    refreshDirs,
    refreshDirsForChanges,
    remapExpandedDirsForChanges,
    hasInitialScanCompleted,
    getInitialScanListedDirs,
    onInitialScanFinish,
    handleFolderRenamed,
    handlePathsDeleted,
  };
}
