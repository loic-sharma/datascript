// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RuntimeError,
  type FileEntry,
  type ListFilesOptions,
} from "../../runtime/index.ts";
import { useWorkspaceTree } from "../useWorkspaceTree.ts";
import {
  createMockRuntime,
  makeDeferred,
} from "./hookTestUtils.ts";

function dirEntry(path: string): FileEntry {
  const name = path.split("/").pop() ?? path;
  return { name, path, kind: "directory", isHidden: name.startsWith(".") };
}

function dataEntry(path: string): FileEntry {
  const name = path.split("/").pop() ?? path;
  return { name, path, kind: "data", isHidden: name.startsWith(".") };
}

describe("useWorkspaceTree (renderHook)", () => {
  afterEach(() => {
    cleanup();
  });

  it("supersedes an in-flight scanWorkspaceTree when handleToggleHidden flips showHidden", async () => {
    const firstRoot = makeDeferred<FileEntry[]>();
    const secondRoot = makeDeferred<FileEntry[]>();
    const listFiles = vi
      .fn<(dir?: string, options?: ListFilesOptions) => Promise<FileEntry[]>>()
      .mockImplementationOnce(() => firstRoot.promise)
      .mockImplementationOnce(() => secondRoot.promise);

    const runtime = createMockRuntime({ listFiles });
    const showToast = vi.fn();

    const { result } = renderHook(
      () => useWorkspaceTree({ runtime, showToast }),
      { reactStrictMode: true },
    );

    let firstScan!: Promise<void>;
    act(() => {
      firstScan = result.current.scanWorkspaceTree();
    });
    expect(result.current.loadingDirs.has("")).toBe(true);

    // Toggling hidden files starts a new scan generation that supersedes the first.
    act(() => {
      result.current.handleToggleHidden();
    });
    expect(result.current.showHidden).toBe(true);
    expect(listFiles).toHaveBeenNthCalledWith(1, "", { includeHidden: false });
    expect(listFiles).toHaveBeenNthCalledWith(2, "", { includeHidden: true });

    // Resolving the stale first scan must NOT overwrite state or clear loadingDirs.
    await act(async () => {
      firstRoot.resolve([dataEntry("stale.csv")]);
      await firstScan;
    });
    expect(result.current.entriesByDir[""]).toBeUndefined();
    expect(result.current.loadingDirs.has("")).toBe(true);

    // Resolving the active second scan commits entries and clears loadingDirs.
    await act(async () => {
      secondRoot.resolve([dataEntry(".secret.csv"), dataEntry("orders.csv")]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      result.current.entriesByDir[""]?.map((entry) => entry.path),
    ).toEqual([".secret.csv", "orders.csv"]);
    expect(result.current.loadingDirs.size).toBe(0);
  });

  it("preserves a mid-scan loadDirectory result when scanWorkspaceTree commits atomically", async () => {
    const subScan = makeDeferred<FileEntry[]>();
    let extraReads = 0;
    const listFiles = vi.fn(
      async (dir = ""): Promise<FileEntry[]> => {
        if (dir === "") {
          // Put "extra" before "a" so the background BFS scans "extra" first (getting
          // extra/before.csv) and then pauses while awaiting "a".
          return [dirEntry("extra"), dirEntry("a")];
        }
        if (dir === "extra") {
          extraReads += 1;
          return [
            dataEntry(
              extraReads === 1 ? "extra/before.csv" : "extra/mid_scan.csv",
            ),
          ];
        }
        if (dir === "a") {
          return subScan.promise;
        }
        return [];
      },
    );

    const runtime = createMockRuntime({ listFiles });
    const { result } = renderHook(
      () => useWorkspaceTree({ runtime, showToast: vi.fn() }),
      { reactStrictMode: true },
    );

    // Start background scan: scans "" and "extra" (seeing before.csv), then pauses on "a".
    let scanPromise!: Promise<void>;
    await act(async () => {
      scanPromise = result.current.scanWorkspaceTree();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(extraReads).toBe(1);

    // While scan is paused on "a", an explicit loadDirectory("extra") fetches newer contents
    // (mid_scan.csv) within the same scan generation.
    await act(async () => {
      await result.current.loadDirectory("extra");
    });
    expect(extraReads).toBe(2);
    expect(
      result.current.entriesByDir["extra"]?.map((e) => e.path),
    ).toEqual(["extra/mid_scan.csv"]);

    // Finish the background scan; atomic commit must preserve the mid-scan extra/mid_scan.csv
    // entry via scanGenExtraDirsRef rather than clobbering it back to extra/before.csv.
    await act(async () => {
      subScan.resolve([dataEntry("a/orders.csv")]);
      await scanPromise;
    });
    expect(result.current.entriesByDir["a"]?.map((e) => e.path)).toEqual([
      "a/orders.csv",
    ]);
    expect(
      result.current.entriesByDir["extra"]?.map((e) => e.path),
    ).toEqual(["extra/mid_scan.csv"]);
    expect(
      result.current.workspaceDataFiles.map((e) => e.path),
    ).toEqual(["extra/mid_scan.csv", "a/orders.csv"]);
  });

  it("expands and loads every ancestor directory via expandAndRefreshParentChain and collapses via handleCollapseAll", async () => {
    const listFiles = vi.fn(async (dir = ""): Promise<FileEntry[]> => {
      if (dir === "") return [dirEntry("notebooks")];
      if (dir === "notebooks") return [dirEntry("notebooks/2026")];
      if (dir === "notebooks/2026") return [dataEntry("notebooks/2026/q3.csv")];
      return [];
    });

    const runtime = createMockRuntime({ listFiles });
    const { result } = renderHook(
      () => useWorkspaceTree({ runtime, showToast: vi.fn() }),
      { reactStrictMode: true },
    );

    await act(async () => {
      await result.current.expandAndRefreshParentChain(
        "notebooks/2026/sales.dsnb",
      );
    });

    expect([...result.current.expandedDirs]).toEqual([
      "notebooks",
      "notebooks/2026",
    ]);
    expect(result.current.entriesByDir[""]?.map((e) => e.path)).toEqual([
      "notebooks",
    ]);
    expect(
      result.current.entriesByDir["notebooks"]?.map((e) => e.path),
    ).toEqual(["notebooks/2026"]);
    expect(
      result.current.entriesByDir["notebooks/2026"]?.map((e) => e.path),
    ).toEqual(["notebooks/2026/q3.csv"]);

    act(() => {
      result.current.handleCollapseAll();
    });
    expect(result.current.expandedDirs.size).toBe(0);
  });

  it("remaps and reloads collapsed cached subfolders on handleFolderRenamed without flipping treeScanTruncated", async () => {
    let renamed = false;
    const listFiles = vi.fn(async (dir = ""): Promise<FileEntry[]> => {
      if (!renamed) {
        if (dir === "") return [dirEntry("old")];
        if (dir === "old") return [dirEntry("old/sub")];
        if (dir === "old/sub") return [dataEntry("old/sub/a.csv")];
        return [];
      }
      if (dir === "") return [dirEntry("renamed")];
      if (dir === "renamed") return [dirEntry("renamed/sub")];
      if (dir === "renamed/sub") return [dataEntry("renamed/sub/a.csv")];
      return [];
    });

    const runtime = createMockRuntime({ listFiles });
    const { result } = renderHook(
      () => useWorkspaceTree({ runtime, showToast: vi.fn() }),
      { reactStrictMode: true },
    );

    await act(async () => {
      await result.current.scanWorkspaceTree();
    });
    expect(result.current.treeScanTruncated).toBe(false);
    expect(result.current.expandedDirs.size).toBe(0);
    expect(result.current.entriesByDir["old/sub"]?.map((e) => e.path)).toEqual([
      "old/sub/a.csv",
    ]);

    renamed = true;
    await act(async () => {
      await result.current.handleFolderRenamed("old", "renamed");
    });

    expect(result.current.treeScanTruncated).toBe(false);
    expect(result.current.entriesByDir["old"]).toBeUndefined();
    expect(result.current.entriesByDir["old/sub"]).toBeUndefined();
    expect(
      result.current.entriesByDir["renamed/sub"]?.map((e) => e.path),
    ).toEqual(["renamed/sub/a.csv"]);
  });

  it("does not request removed directories when refreshDirsForChanges receives folder and child removals (M4-35)", async () => {
    let deleted = false;
    const listFiles = vi.fn(async (dir = ""): Promise<FileEntry[]> => {
      if (!deleted) {
        if (dir === "") return [dirEntry("shared_dir")];
        if (dir === "shared_dir") return [dirEntry("shared_dir/sub")];
        if (dir === "shared_dir/sub") return [dataEntry("shared_dir/sub/a.csv")];
        return [];
      }
      if (dir === "") return [];
      throw new Error(`unexpected listFiles on removed dir: ${dir}`);
    });

    const runtime = createMockRuntime({ listFiles });
    const { result } = renderHook(
      () => useWorkspaceTree({ runtime, showToast: vi.fn() }),
      { reactStrictMode: true },
    );

    await act(async () => {
      await result.current.scanWorkspaceTree();
    });
    listFiles.mockClear();

    deleted = true;
    await act(async () => {
      await result.current.refreshDirsForChanges([
        { path: "shared_dir", kind: "removed" },
        { path: "shared_dir/sub", kind: "removed" },
        { path: "shared_dir/sub/a.csv", kind: "removed" },
      ]);
    });

    expect(listFiles).toHaveBeenCalledTimes(1);
    expect(listFiles).toHaveBeenCalledWith("", { includeHidden: false });
    expect(result.current.entriesByDir["shared_dir"]).toBeUndefined();
    expect(result.current.entriesByDir["shared_dir/sub"]).toBeUndefined();
  });

  it("evicts cached dirs in refreshDirs on not_found, forbidden, and bad_request errors while keeping them on transient errors", async () => {
    const dirModes: Record<string, "ok" | "timeout" | "server_error" | "not_found" | "forbidden" | "bad_request"> = {
      notebooks: "ok",
      symlinked: "ok",
      replaced_by_file: "ok",
    };
    const listFiles = vi.fn(async (dir = ""): Promise<FileEntry[]> => {
      if (dir === "") {
        return [
          dirEntry("notebooks"),
          dirEntry("symlinked"),
          dirEntry("replaced_by_file"),
        ];
      }
      if (dir === "symlinked/nested") {
        return [dataEntry("symlinked/nested/b.csv")];
      }
      const mode = dirModes[dir];
      if (mode === "timeout") {
        throw new RuntimeError("timeout", "Request timed out");
      }
      if (mode === "server_error") {
        throw new RuntimeError("server_error", "Internal server error", {
          status: 500,
        });
      }
      if (mode === "not_found") {
        throw new RuntimeError("not_found", `directory \`${dir}\` does not exist`, {
          status: 404,
        });
      }
      if (mode === "forbidden") {
        throw new RuntimeError("forbidden", `symlinks are not allowed: \`${dir}\``, {
          status: 403,
        });
      }
      if (mode === "bad_request") {
        throw new RuntimeError("bad_request", `path \`${dir}\` is not a directory`, {
          status: 400,
        });
      }
      if (dir === "notebooks") return [dataEntry("notebooks/a.csv")];
      if (dir === "symlinked") return [dirEntry("symlinked/nested")];
      if (dir === "replaced_by_file") return [dataEntry("replaced_by_file/c.csv")];
      return [];
    });

    const runtime = createMockRuntime({ listFiles });
    const { result } = renderHook(
      () => useWorkspaceTree({ runtime, showToast: vi.fn() }),
      { reactStrictMode: true },
    );

    await act(async () => {
      await result.current.scanWorkspaceTree();
    });
    expect(result.current.entriesByDir["notebooks"]?.map((e) => e.path)).toEqual([
      "notebooks/a.csv",
    ]);
    expect(result.current.entriesByDir["symlinked/nested"]?.map((e) => e.path)).toEqual([
      "symlinked/nested/b.csv",
    ]);
    expect(result.current.entriesByDir["replaced_by_file"]?.map((e) => e.path)).toEqual([
      "replaced_by_file/c.csv",
    ]);

    // Transient timeout and 5xx errors must keep the existing cached listing intact.
    dirModes.notebooks = "timeout";
    await act(async () => {
      await result.current.refreshDirs(["notebooks"]);
    });
    expect(result.current.entriesByDir["notebooks"]?.map((e) => e.path)).toEqual([
      "notebooks/a.csv",
    ]);

    dirModes.notebooks = "server_error";
    await act(async () => {
      await result.current.refreshDirs(["notebooks"]);
    });
    expect(result.current.entriesByDir["notebooks"]?.map((e) => e.path)).toEqual([
      "notebooks/a.csv",
    ]);

    // Genuine 404 not_found, 403 forbidden (e.g. symlink), and 400 bad_request (e.g. replaced
    // by a regular file) must evict the directory and any cached descendants.
    dirModes.notebooks = "not_found";
    dirModes.symlinked = "forbidden";
    dirModes.replaced_by_file = "bad_request";
    await act(async () => {
      await result.current.refreshDirs(["notebooks", "symlinked", "replaced_by_file"]);
    });
    expect(result.current.entriesByDir["notebooks"]).toBeUndefined();
    expect(result.current.entriesByDir["symlinked"]).toBeUndefined();
    expect(result.current.entriesByDir["symlinked/nested"]).toBeUndefined();
    expect(result.current.entriesByDir["replaced_by_file"]).toBeUndefined();
  });
});
