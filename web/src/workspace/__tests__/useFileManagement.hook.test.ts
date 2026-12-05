// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  FileSaveQueue,
  RuntimeError,
  type FileEntry,
} from "../../runtime/index.ts";
import type { OpenTab } from "../types.ts";
import { useFileManagement } from "../useFileManagement.ts";
import { makeDeferred } from "./hookTestUtils.ts";

function makeTab(id: string, path: string, title: string): OpenTab {
  return {
    id,
    kind: path.endsWith(".ds") ? "script" : "notebook",
    path,
    title,
    loading: false,
    loadError: null,
    cells: [{ id: `c-${id}`, kind: "datascript", text: "from 'a.csv'" }],
    scriptText: "",
    scriptEditorId: `s-${id}`,
    activeCellId: `c-${id}`,
    quickPreviewDismissed: true,
    pinned: false,
    saveState: null,
  };
}

describe("useFileManagement (M4-16)", () => {
  it("flushes pending auto-save before renaming an open notebook and retargets it without conflict", async () => {
    const writeFile = vi.fn(async () => ({ version: "v2" }));
    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "notebooks/sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({
      cells: [{ kind: "datascript", text: "from 'orders.csv' | take 5" }],
    });

    const renameFile = vi.fn(
      async (): Promise<FileEntry> => ({
        name: "revenue.dsnb",
        path: "notebooks/revenue.dsnb",
        kind: "notebook",
        sizeBytes: 32,
        isHidden: false,
        version: "v2",
      }),
    );

    const retargetTabsForRename = vi.fn();
    const expandAndRefreshParentChain = vi.fn(async () => {});
    const loadDirectory = vi.fn(async () => {});
    const showToast = vi.fn();

    const tabsRef = {
      current: [makeTab("t1", "notebooks/sales.dsnb", "sales.dsnb")],
    };

    const { result } = renderHook(() =>
      useFileManagement({
        runtime: {
          createDir: vi.fn(),
          renameFile,
          deleteFile: vi.fn(),
        },
        tabsRef,
        saveQueues: { get: (id) => (id === "t1" ? queue : undefined) },
        closeTabImmediately: vi.fn(),
        retargetTabsForRename,
        cancelTabRuns: vi.fn(),
        expandAndRefreshParentChain,
        loadDirectory,
        handleFolderRenamed: vi.fn(async () => {}),
        handlePathsDeleted: vi.fn(async () => {}),
        showToast,
      }),
    );

    await act(async () => {
      await result.current.handleRenameEntry(
        {
          name: "sales.dsnb",
          path: "notebooks/sales.dsnb",
          kind: "notebook",
          isHidden: false,
        },
        "notebooks/revenue.dsnb",
      );
    });

    // Flush happened BEFORE renameFile.
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(renameFile).toHaveBeenCalledWith(
      "notebooks/sales.dsnb",
      "notebooks/revenue.dsnb",
    );
    expect(retargetTabsForRename).toHaveBeenCalledWith(
      "notebooks/sales.dsnb",
      expect.objectContaining({ path: "notebooks/revenue.dsnb", version: "v2" }),
    );
    expect(expandAndRefreshParentChain).toHaveBeenCalledWith(
      "notebooks/revenue.dsnb",
    );
    expect(showToast).toHaveBeenCalledWith("Renamed to notebooks/revenue.dsnb.");
    queue.dispose();
  });

  it("closes only deleted tabs and refreshes tree when a folder delete returns a partial delete 409", async () => {
    const partialErr = new RuntimeError(
      "conflict",
      "folder `work` was only partially deleted",
      {
        status: 409,
        partialDelete: {
          partial: true,
          deleted: ["work/sub/a.dsnb"],
          remaining: ["work", "work/b.dsnb", "work/sub", "work/sub/new.csv"],
        },
      },
    );

    const deleteFile = vi.fn(async () => {
      throw partialErr;
    });
    const closeTabImmediately = vi.fn();
    const cancelTabRuns = vi.fn();
    const handlePathsDeleted = vi.fn(async () => {});

    const tabsRef = {
      current: [
        makeTab("t-deleted", "work/sub/a.dsnb", "a.dsnb"),
        makeTab("t-kept", "work/b.dsnb", "b.dsnb"),
      ],
    };

    const { result } = renderHook(() =>
      useFileManagement({
        runtime: {
          createDir: vi.fn(),
          renameFile: vi.fn(),
          deleteFile,
        },
        tabsRef,
        saveQueues: { get: () => undefined },
        closeTabImmediately,
        retargetTabsForRename: vi.fn(),
        cancelTabRuns,
        expandAndRefreshParentChain: vi.fn(async () => {}),
        loadDirectory: vi.fn(async () => {}),
        handleFolderRenamed: vi.fn(async () => {}),
        handlePathsDeleted,
        showToast: vi.fn(),
      }),
    );

    await expect(
      result.current.handleDeleteEntry({
        name: "work",
        path: "work",
        kind: "directory",
        isHidden: false,
      }),
    ).rejects.toBe(partialErr);

    expect(cancelTabRuns).toHaveBeenCalledWith("t-deleted");
    expect(closeTabImmediately).toHaveBeenCalledWith("t-deleted");
    expect(closeTabImmediately).not.toHaveBeenCalledWith("t-kept");
    expect(handlePathsDeleted).toHaveBeenCalledWith(
      ["work/sub/a.dsnb"],
      ["", "work", "work/sub"],
    );
  });

  it("cancels in-flight runs when a file is renamed across .dsnb and .ds kinds", async () => {
    const renameFile = vi.fn(
      async (): Promise<FileEntry> => ({
        name: "sales.ds",
        path: "notebooks/sales.ds",
        kind: "script",
        sizeBytes: 32,
        isHidden: false,
        version: "v2",
      }),
    );
    const cancelTabRuns = vi.fn();
    const retargetTabsForRename = vi.fn();
    const tabsRef = {
      current: [makeTab("t1", "notebooks/sales.dsnb", "sales.dsnb")],
    };

    const { result } = renderHook(() =>
      useFileManagement({
        runtime: {
          createDir: vi.fn(),
          renameFile,
          deleteFile: vi.fn(),
        },
        tabsRef,
        saveQueues: { get: () => undefined },
        closeTabImmediately: vi.fn(),
        retargetTabsForRename,
        cancelTabRuns,
        expandAndRefreshParentChain: vi.fn(async () => {}),
        loadDirectory: vi.fn(async () => {}),
        handleFolderRenamed: vi.fn(async () => {}),
        handlePathsDeleted: vi.fn(async () => {}),
        showToast: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleRenameEntry(
        {
          name: "sales.dsnb",
          path: "notebooks/sales.dsnb",
          kind: "notebook",
          isHidden: false,
        },
        "notebooks/sales.ds",
      );
    });

    expect(cancelTabRuns).toHaveBeenCalledWith("t1");
    expect(retargetTabsForRename).toHaveBeenCalledWith(
      "notebooks/sales.dsnb",
      expect.objectContaining({ path: "notebooks/sales.ds", kind: "script" }),
    );
  });

  it("tracks affected tabs in renamingTabIdsRef while renameFile is in flight and clears on success or error", async () => {
    const renameOk = makeDeferred<FileEntry>();
    const renameFail = makeDeferred<FileEntry>();
    const renameFile = vi
      .fn<() => Promise<FileEntry>>()
      .mockImplementationOnce(() => renameOk.promise)
      .mockImplementationOnce(() => renameFail.promise);

    const tabsRef = {
      current: [makeTab("t1", "notebooks/sales.dsnb", "sales.dsnb")],
    };

    const { result } = renderHook(() =>
      useFileManagement({
        runtime: {
          createDir: vi.fn(),
          renameFile,
          deleteFile: vi.fn(),
        },
        tabsRef,
        saveQueues: { get: () => undefined },
        closeTabImmediately: vi.fn(),
        retargetTabsForRename: vi.fn(),
        cancelTabRuns: vi.fn(),
        expandAndRefreshParentChain: vi.fn(async () => {}),
        loadDirectory: vi.fn(async () => {}),
        handleFolderRenamed: vi.fn(async () => {}),
        handlePathsDeleted: vi.fn(async () => {}),
        showToast: vi.fn(),
      }),
    );

    const entry: FileEntry = {
      name: "sales.dsnb",
      path: "notebooks/sales.dsnb",
      kind: "notebook",
      isHidden: false,
    };

    // 1. Success path: marked while rename is pending, cleared after completion.
    let pendingOk!: Promise<FileEntry>;
    act(() => {
      pendingOk = result.current.handleRenameEntry(
        entry,
        "notebooks/revenue.dsnb",
      );
    });
    expect(result.current.renamingTabIdsRef.current.has("t1")).toBe(true);

    await act(async () => {
      renameOk.resolve({
        name: "revenue.dsnb",
        path: "notebooks/revenue.dsnb",
        kind: "notebook",
        isHidden: false,
        version: "v1",
      });
      await pendingOk;
    });
    expect(result.current.renamingTabIdsRef.current.has("t1")).toBe(false);

    // 2. Failure path: marked while pending, cleared when rename rejects.
    let pendingFail!: Promise<FileEntry>;
    act(() => {
      pendingFail = result.current.handleRenameEntry(
        entry,
        "notebooks/existing.dsnb",
      );
    });
    expect(result.current.renamingTabIdsRef.current.has("t1")).toBe(true);

    renameFail.reject(new RuntimeError("conflict", "already exists"));
    await expect(pendingFail).rejects.toThrow("already exists");
    expect(result.current.renamingTabIdsRef.current.has("t1")).toBe(false);
  });
});
