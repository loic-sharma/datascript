import { describe, expect, it, vi } from "vitest";
import type { FileEntry } from "../../runtime/index.ts";
import {
  deriveWorkspaceTreeSummary,
  getAncestorDirs,
  runPickerFolderScan,
  runWorkspaceTreeScan,
} from "../useWorkspaceTree.ts";

function dirEntry(path: string): FileEntry {
  const name = path.split("/").pop() ?? path;
  return { name, path, kind: "directory", isHidden: name.startsWith(".") };
}

function dataEntry(path: string, sizeBytes = 128): FileEntry {
  const name = path.split("/").pop() ?? path;
  return {
    name,
    path,
    kind: "data",
    sizeBytes,
    isHidden: name.startsWith("."),
  };
}

function notebookEntry(path: string, sizeBytes = 64): FileEntry {
  const name = path.split("/").pop() ?? path;
  return {
    name,
    path,
    kind: "notebook",
    sizeBytes,
    isHidden: name.startsWith("."),
  };
}

describe("getAncestorDirs", () => {
  it("returns an empty array for root-level files", () => {
    expect(getAncestorDirs("sales.dsnb")).toEqual([]);
  });

  it("returns every ancestor prefix from shallowest to deepest", () => {
    expect(getAncestorDirs("notebooks/2026/q3/sales.dsnb")).toEqual([
      "notebooks",
      "notebooks/2026",
      "notebooks/2026/q3",
    ]);
  });
});

describe("deriveWorkspaceTreeSummary", () => {
  it("walks loaded directories, caps preview data files, and detects unloaded dirs", () => {
    const entriesByDir: Record<string, readonly FileEntry[]> = {
      "": [dirEntry("data"), dirEntry("notebooks"), notebookEntry("root.dsnb")],
      data: [
        dataEntry("data/a.csv"),
        dataEntry("data/b.parquet"),
        dataEntry("data/c.ndjson"),
      ],
      // `notebooks` is intentionally missing to simulate truncation.
    };

    const summary = deriveWorkspaceTreeSummary(entriesByDir, 2);
    expect(summary.workspaceFolders).toEqual(["data", "notebooks"]);
    expect(summary.workspaceDataFiles.map((e) => e.path)).toEqual([
      "data/a.csv",
      "data/b.parquet",
    ]);
    expect(summary.treeScanTruncated).toBe(true);
  });

  it("reports treeScanTruncated=false once all discovered directories are loaded", () => {
    const entriesByDir: Record<string, readonly FileEntry[]> = {
      "": [dirEntry("data")],
      data: [dataEntry("data/orders.csv")],
    };

    const summary = deriveWorkspaceTreeSummary(entriesByDir);
    expect(summary.workspaceFolders).toEqual(["data"]);
    expect(summary.workspaceDataFiles.map((e) => e.path)).toEqual([
      "data/orders.csv",
    ]);
    expect(summary.treeScanTruncated).toBe(false);
  });
});

describe("runWorkspaceTreeScan", () => {
  it("scans breadth-first within bounds, skips unreadable subdirs, and reloads deep expanded folders", async () => {
    const fsMap: Record<string, FileEntry[]> = {
      "": [dirEntry("a"), dirEntry("unreadable")],
      a: [dirEntry("a/b"), dataEntry("a/1.csv")],
      "a/b": [dirEntry("a/b/c")],
      "a/b/c": [notebookEntry("a/b/c/deep.dsnb")],
    };

    const listFiles = vi.fn(async (dir: string) => {
      if (dir === "unreadable") {
        throw new Error("EACCES");
      }
      return fsMap[dir] ?? [];
    });
    const onRootLoaded = vi.fn();

    const result = await runWorkspaceTreeScan({
      listFiles,
      includeHidden: false,
      isStale: () => false,
      getExpandedDirs: () => new Set(["a/b/c"]),
      onRootLoaded,
      maxScanDirs: 4,
      maxScanDepth: 1,
    });

    expect(onRootLoaded).toHaveBeenCalledWith(fsMap[""]);
    // Depth 1 visits `a` and `unreadable`, does not descend into `a/b`, then explicitly reloads
    // expanded deep folder `a/b/c`.
    expect(result).toEqual({
      "": fsMap[""],
      a: fsMap["a"],
      "a/b/c": fsMap["a/b/c"],
    });
  });

  it("stops scanning once maxScanDirs is reached across sibling directories", async () => {
    const listFiles = vi.fn(async (dir: string) => {
      if (dir === "") {
        return [dirEntry("d1"), dirEntry("d2"), dirEntry("d3")];
      }
      return [];
    });

    const result = await runWorkspaceTreeScan({
      listFiles,
      includeHidden: false,
      isStale: () => false,
      getExpandedDirs: () => [],
      maxScanDirs: 2, // root + 1 sibling directory
      maxScanDepth: 4,
    });

    expect(result).toEqual({
      "": [dirEntry("d1"), dirEntry("d2"), dirEntry("d3")],
      d1: [],
    });
    expect(listFiles).toHaveBeenCalledTimes(2);
  });

  it("aborts and returns null when superseded mid-scan", async () => {
    let stale = false;
    const listFiles = vi.fn(async (dir: string) => {
      if (dir === "") {
        return [dirEntry("a")];
      }
      stale = true;
      return [notebookEntry("a/n.dsnb")];
    });

    const result = await runWorkspaceTreeScan({
      listFiles,
      includeHidden: true,
      isStale: () => stale,
      getExpandedDirs: () => [],
    });

    expect(result).toBeNull();
  });
});

describe("runPickerFolderScan", () => {
  it("discovers deeper unloaded directories up to picker depth/dir limits without re-listing known dirs", async () => {
    const fsMap: Record<string, FileEntry[]> = {
      "a/b": [dirEntry("a/b/c")],
      "a/b/c": [dirEntry("a/b/c/d")],
      "a/b/c/d": [],
    };
    const listFiles = vi.fn(async (dir: string) => fsMap[dir] ?? []);

    const discovered = await runPickerFolderScan({
      listFiles,
      includeHidden: false,
      knownEntriesByDir: {
        "": [dirEntry("a")],
        a: [dirEntry("a/b")],
      },
      isStale: () => false,
      maxPickerDirs: 10,
      maxPickerDepth: 3,
    });

    // `a/b` (depth 2) and `a/b/c` (depth 3) are discovered; `a/b/c/d` is depth 4 (> maxPickerDepth=3).
    expect(discovered).toEqual({
      "a/b": [dirEntry("a/b/c")],
      "a/b/c": [dirEntry("a/b/c/d")],
    });
    expect(listFiles).toHaveBeenCalledTimes(2);
    expect(listFiles).toHaveBeenNthCalledWith(1, "a/b", {
      includeHidden: false,
    });
    expect(listFiles).toHaveBeenNthCalledWith(2, "a/b/c", {
      includeHidden: false,
    });
  });

  it("returns empty object without calling listFiles when no unloaded dirs exist", async () => {
    const listFiles = vi.fn();

    const discovered = await runPickerFolderScan({
      listFiles,
      includeHidden: false,
      knownEntriesByDir: {
        "": [dirEntry("a")],
        a: [dataEntry("a/orders.csv")],
      },
      isStale: () => false,
    });

    expect(discovered).toEqual({});
    expect(listFiles).not.toHaveBeenCalled();
  });

  it("returns null if superseded during scan", async () => {
    let stale = false;
    const listFiles = vi.fn(async () => {
      stale = true;
      return [];
    });

    const discovered = await runPickerFolderScan({
      listFiles,
      includeHidden: false,
      knownEntriesByDir: {
        "": [dirEntry("unloaded")],
      },
      isStale: () => stale,
    });

    expect(discovered).toBeNull();
  });

  it("parallelizes runWorkspaceTreeScan and runPickerFolderScan up to the concurrency cap without overshooting budgets (M4-02 carry-over)", async () => {
    const topDirs = Array.from({ length: 10 }, (_, i) => `dir_${i}`);
    let active = 0;
    let maxActive = 0;
    const listed: string[] = [];

    // Deterministic barrier: hold the first `concurrency` subdir calls in flight until all 3 are
    // simultaneously active so concurrency is proven without wall-clock sleeps.
    let releaseTreeBatch!: () => void;
    const treeBatchGate = new Promise<void>((resolve) => {
      releaseTreeBatch = resolve;
    });
    let treeHoldCount = 0;

    const listFiles = vi.fn(async (dir: string): Promise<FileEntry[]> => {
      listed.push(dir);
      if (dir === "") {
        return topDirs.map((d) => dirEntry(d));
      }
      active += 1;
      maxActive = Math.max(maxActive, active);
      treeHoldCount += 1;
      if (treeHoldCount <= 3) {
        if (treeHoldCount === 3) {
          releaseTreeBatch();
        }
        await treeBatchGate;
      }
      active -= 1;
      return [dirEntry(`${dir}/child`)];
    });

    // 1. Workspace tree scan with concurrency = 3 and maxScanDirs = 7 (1 root + 6 subdirs).
    const scanned = await runWorkspaceTreeScan({
      listFiles,
      includeHidden: false,
      isStale: () => false,
      getExpandedDirs: () => [],
      maxScanDirs: 7,
      maxScanDepth: 2,
      concurrency: 3,
    });

    expect(scanned).not.toBeNull();
    expect(Object.keys(scanned!)).toHaveLength(7);
    expect(listed).toHaveLength(7);
    expect(maxActive).toBe(3);

    // 2. Picker folder scan picks up remaining unloaded directories concurrently with cap = 2.
    active = 0;
    maxActive = 0;
    const pickerListed: string[] = [];
    let releasePickerBatch!: () => void;
    const pickerBatchGate = new Promise<void>((resolve) => {
      releasePickerBatch = resolve;
    });
    let pickerHoldCount = 0;

    const pickerListFiles = vi.fn(async (dir: string): Promise<FileEntry[]> => {
      pickerListed.push(dir);
      active += 1;
      maxActive = Math.max(maxActive, active);
      pickerHoldCount += 1;
      if (pickerHoldCount <= 2) {
        if (pickerHoldCount === 2) {
          releasePickerBatch();
        }
        await pickerBatchGate;
      }
      active -= 1;
      return [];
    });

    const discovered = await runPickerFolderScan({
      listFiles: pickerListFiles,
      includeHidden: false,
      knownEntriesByDir: scanned!,
      isStale: () => false,
      maxPickerDirs: 5,
      maxPickerDepth: 4,
      concurrency: 2,
    });

    expect(discovered).not.toBeNull();
    expect(Object.keys(discovered!)).toHaveLength(5);
    expect(pickerListed).toHaveLength(5);
    expect(maxActive).toBe(2);
  });
});
