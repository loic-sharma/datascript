// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileEntry, ListFilesOptions } from "../../runtime/index.ts";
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
      await Promise.resolve();
    });
    expect(
      result.current.entriesByDir[""]?.map((entry) => entry.path),
    ).toEqual([".secret.csv", "orders.csv"]);
    expect(result.current.loadingDirs.size).toBe(0);
  });

  it("preserves a mid-scan loadDirectory result when scanWorkspaceTree commits atomically", async () => {
    const subScan = makeDeferred<FileEntry[]>();
    const listFiles = vi.fn(
      async (dir = ""): Promise<FileEntry[]> => {
        if (dir === "") {
          return [dirEntry("a"), dirEntry("extra")];
        }
        if (dir === "a") {
          return subScan.promise;
        }
        if (dir === "extra") {
          return [dataEntry("extra/mid_scan.csv")];
        }
        return [];
      },
    );

    const runtime = createMockRuntime({ listFiles });
    const { result } = renderHook(
      () => useWorkspaceTree({ runtime, showToast: vi.fn() }),
      { reactStrictMode: true },
    );

    // Start background scan (pauses on "a").
    let scanPromise!: Promise<void>;
    await act(async () => {
      scanPromise = result.current.scanWorkspaceTree();
      await Promise.resolve();
    });

    // While scan is paused on "a", user explicitly expands "extra" which loads immediately.
    await act(async () => {
      result.current.handleToggleDir("extra");
      await Promise.resolve();
    });
    expect(result.current.expandedDirs.has("extra")).toBe(true);
    expect(
      result.current.entriesByDir["extra"]?.map((e) => e.path),
    ).toEqual(["extra/mid_scan.csv"]);

    // Finish the background scan; "extra" must remain populated.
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
    ).toEqual(["a/orders.csv", "extra/mid_scan.csv"]);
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
    expect(result.current.entriesByDir[""]).toBeDefined();
    expect(result.current.entriesByDir["notebooks"]).toBeDefined();
    expect(result.current.entriesByDir["notebooks/2026"]).toBeDefined();

    act(() => {
      result.current.handleCollapseAll();
    });
    expect(result.current.expandedDirs.size).toBe(0);
  });
});
