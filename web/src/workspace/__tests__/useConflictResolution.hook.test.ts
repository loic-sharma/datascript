// @vitest-environment jsdom
import type { EditorState } from "@codemirror/state";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RuntimeError,
  type FileDocument,
  type FileEntry,
  type WriteResult,
} from "../../runtime/index.ts";
import type { ShowToast } from "../tabHelpers.ts";
import { useConflictResolution } from "../useConflictResolution.ts";
import { useOpenTabs } from "../useOpenTabs.ts";
import {
  createMockRuntime,
  makeDeferred,
} from "./hookTestUtils.ts";

function notebookEntry(path: string): FileEntry {
  const name = path.split("/").pop() ?? path;
  return { name, path, kind: "notebook", isHidden: false };
}

function useTabsWithConflicts(
  runtime: ReturnType<typeof createMockRuntime>,
  showToast: ShowToast,
) {
  const tabsState = useOpenTabs({ runtime, showToast });
  const conflict = useConflictResolution({
    runtime,
    tabsRef: tabsState.tabsRef,
    updateTabs: tabsState.updateTabs,
    saveQueues: tabsState.saveQueues,
    editorStateCacheRef: tabsState.editorStateCacheRef,
    editorDiagnosticsCacheRef: tabsState.editorDiagnosticsCacheRef,
    showToast,
  });
  return { tabsState, conflict };
}

describe("useConflictResolution paired with useOpenTabs (renderHook)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("reloads a conflicted tab from disk, updates React state, clears editor caches, and resets its FileSaveQueue", async () => {
    let readCount = 0;
    const readFile = vi.fn(async (path: string): Promise<FileDocument> => {
      readCount += 1;
      if (readCount === 1) {
        return {
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'initial.csv'" }],
        };
      }
      return {
        kind: "notebook",
        path,
        version: "v2",
        cells: [
          { kind: "markdown", text: "# Updated on disk" },
          { kind: "datascript", text: "from 'disk.csv' | take 10" },
        ],
      };
    });

    let failFirstWrite = true;
    const writeFile = vi.fn(async (): Promise<WriteResult> => {
      if (failFirstWrite) {
        failFirstWrite = false;
        throw new RuntimeError("conflict", "409 changed on disk");
      }
      return { version: "v3" };
    });

    const runtime = createMockRuntime({ readFile, writeFile });
    const showToast = vi.fn<ShowToast>();

    const { result } = renderHook(
      () => useTabsWithConflicts(runtime, showToast),
      { reactStrictMode: true },
    );

    // Open notebook and wait for load.
    await act(async () => {
      result.current.tabsState.handleOpenFile(
        notebookEntry("notebooks/sales.dsnb"),
      );
      await Promise.resolve();
    });

    const tabId = result.current.tabsState.activeTab.id;
    const oldCellId = result.current.tabsState.activeTab.cells[0]!.id;
    const oldScriptEditorId = result.current.tabsState.activeTab.scriptEditorId;

    // Seed caches so we can verify reload clears them.
    result.current.tabsState.editorStateCacheRef.current.set(
      oldCellId,
      {} as EditorState,
    );
    result.current.tabsState.editorDiagnosticsCacheRef.current.set(
      oldCellId,
      [],
    );
    result.current.tabsState.editorStateCacheRef.current.set(
      oldScriptEditorId,
      {} as EditorState,
    );

    // Edit and flush to trigger a 409 conflict.
    act(() => {
      result.current.tabsState.handleCellChange(
        tabId,
        oldCellId,
        "from 'local.csv'",
      );
    });
    await act(async () => {
      await result.current.tabsState.saveQueues.get(tabId)!.flush();
    });

    expect(result.current.tabsState.activeTab.saveState).toMatchObject({
      status: "conflict",
      version: "v1",
      hasUnsavedChanges: true,
    });

    // Reload from disk.
    await act(async () => {
      await result.current.conflict.handleReloadFromDisk(tabId);
    });

    expect(result.current.conflict.resolvingConflictByTab).toEqual({});
    expect(result.current.tabsState.editorStateCacheRef.current.size).toBe(0);
    expect(
      result.current.tabsState.editorDiagnosticsCacheRef.current.size,
    ).toBe(0);

    const reloadedTab = result.current.tabsState.activeTab;
    expect(reloadedTab.cells).toHaveLength(2);
    expect(reloadedTab.cells[0]!.kind).toBe("markdown");
    expect(reloadedTab.cells[0]!.text).toBe("# Updated on disk");
    expect(reloadedTab.cells[0]!.id).not.toBe(oldCellId);
    expect(reloadedTab.cells[1]!.text).toBe("from 'disk.csv' | take 10");
    expect(reloadedTab.activeCellId).toBe(reloadedTab.cells[0]!.id);
    expect(reloadedTab.saveState).toMatchObject({
      status: "idle",
      version: "v2",
      hasUnsavedChanges: false,
    });
    expect(showToast).toHaveBeenCalledWith("Reloaded sales.dsnb from disk.");

    // Subsequent edits save against the reset v2 version cleanly.
    act(() => {
      result.current.tabsState.handleCellChange(
        tabId,
        reloadedTab.cells[1]!.id,
        "from 'disk.csv' | take 20",
      );
    });
    await act(async () => {
      await result.current.tabsState.saveQueues.get(tabId)!.flush();
    });

    expect(writeFile).toHaveBeenLastCalledWith(
      "notebooks/sales.dsnb",
      {
        cells: [
          { kind: "markdown", text: "# Updated on disk" },
          { kind: "datascript", text: "from 'disk.csv' | take 20" },
        ],
      },
      "v2",
    );
    expect(result.current.tabsState.activeTab.saveState).toMatchObject({
      status: "idle",
      version: "v3",
      hasUnsavedChanges: false,
    });
  });

  it("clears busy state cleanly in finally even when the tab closes mid-reload (resolve and reject)", async () => {
    const initialRead = makeDeferred<FileDocument>();
    const reloadRead = makeDeferred<FileDocument>();
    const readFile = vi
      .fn<() => Promise<FileDocument>>()
      .mockImplementationOnce(() => initialRead.promise)
      .mockImplementationOnce(() => reloadRead.promise);

    const writeFile = vi.fn(async (): Promise<WriteResult> => {
      throw new RuntimeError("conflict", "409 changed on disk");
    });

    const runtime = createMockRuntime({ readFile, writeFile });
    const showToast = vi.fn<ShowToast>();

    const { result } = renderHook(
      () => useTabsWithConflicts(runtime, showToast),
      { reactStrictMode: true },
    );

    // Open tab and finish initial load.
    await act(async () => {
      result.current.tabsState.handleOpenFile(notebookEntry("sales.dsnb"));
      initialRead.resolve({
        kind: "notebook",
        path: "sales.dsnb",
        version: "v1",
        cells: [{ kind: "datascript", text: "from 'a.csv'" }],
      });
      await Promise.resolve();
    });

    const tabId = result.current.tabsState.activeTab.id;
    const cellId = result.current.tabsState.activeTab.cells[0]!.id;

    // Drive tab into conflict.
    act(() => {
      result.current.tabsState.handleCellChange(tabId, cellId, "from 'b.csv'");
    });
    await act(async () => {
      await result.current.tabsState.saveQueues.get(tabId)!.flush();
    });

    // Start reload (in-flight).
    let reloadPromise!: Promise<boolean>;
    act(() => {
      reloadPromise = result.current.conflict.handleReloadFromDisk(tabId);
    });
    expect(result.current.conflict.resolvingConflictByTab[tabId]).toBe(
      "reload",
    );

    // Close the conflicted tab mid-reload via discard confirmation.
    await act(async () => {
      await result.current.tabsState.handleCloseTab(tabId);
    });
    expect(result.current.tabsState.pendingDiscardTab?.id).toBe(tabId);
    act(() => {
      result.current.tabsState.confirmDiscardTab();
    });
    expect(
      result.current.tabsState.tabs.some((t) => t.id === tabId),
    ).toBe(false);

    // Complete the in-flight readFile; finally must still clear resolvingConflictByTab[tabId].
    await act(async () => {
      reloadRead.resolve({
        kind: "notebook",
        path: "sales.dsnb",
        version: "v2",
        cells: [{ kind: "datascript", text: "from 'disk.csv'" }],
      });
      await reloadPromise;
    });

    expect(result.current.conflict.resolvingConflictByTab).toEqual({});
    expect(showToast).not.toHaveBeenCalled();

    // Repeat with a mid-reload rejection to ensure error path also clears busy state cleanly.
    const initialRead2 = makeDeferred<FileDocument>();
    const reloadReject = makeDeferred<FileDocument>();
    readFile
      .mockImplementationOnce(() => initialRead2.promise)
      .mockImplementationOnce(() => reloadReject.promise);

    await act(async () => {
      result.current.tabsState.handleOpenFile(notebookEntry("other.dsnb"));
      initialRead2.resolve({
        kind: "notebook",
        path: "other.dsnb",
        version: "v1",
        cells: [{ kind: "datascript", text: "from 'a.csv'" }],
      });
      await Promise.resolve();
    });

    const tabId2 = result.current.tabsState.activeTab.id;
    let reloadPromise2!: Promise<boolean>;
    act(() => {
      reloadPromise2 = result.current.conflict.handleReloadFromDisk(tabId2);
    });
    expect(result.current.conflict.resolvingConflictByTab[tabId2]).toBe(
      "reload",
    );

    // Close clean tab immediately mid-reload.
    await act(async () => {
      await result.current.tabsState.handleCloseTab(tabId2);
    });
    expect(
      result.current.tabsState.tabs.some((t) => t.id === tabId2),
    ).toBe(false);

    await act(async () => {
      reloadReject.reject(new RuntimeError("network", "server offline"));
      await reloadPromise2;
    });

    expect(result.current.conflict.resolvingConflictByTab).toEqual({});
    expect(showToast).not.toHaveBeenCalled();
  });

  it("overwrites a conflicted file on disk and updates React saveState to saved", async () => {
    let readCount = 0;
    const readFile = vi.fn(async (path: string): Promise<FileDocument> => {
      readCount += 1;
      return {
        kind: "notebook",
        path,
        version: readCount === 1 ? "v1" : "v2",
        cells: [{ kind: "datascript", text: "from 'disk.csv'" }],
      };
    });

    const overwriteWriteDeferred = makeDeferred<WriteResult>();
    let writeCount = 0;
    const writeFile = vi.fn(async (): Promise<WriteResult> => {
      writeCount += 1;
      if (writeCount === 1) {
        throw new RuntimeError("conflict", "409 changed on disk");
      }
      return overwriteWriteDeferred.promise;
    });

    const runtime = createMockRuntime({ readFile, writeFile });
    const showToast = vi.fn<ShowToast>();

    const { result } = renderHook(
      () => useTabsWithConflicts(runtime, showToast),
      { reactStrictMode: true },
    );

    await act(async () => {
      result.current.tabsState.handleOpenFile(notebookEntry("sales.dsnb"));
      await Promise.resolve();
    });

    const tabId = result.current.tabsState.activeTab.id;
    const cellId = result.current.tabsState.activeTab.cells[0]!.id;

    act(() => {
      result.current.tabsState.handleCellChange(
        tabId,
        cellId,
        "from 'my_local_edit.csv'",
      );
    });
    await act(async () => {
      await result.current.tabsState.saveQueues.get(tabId)!.flush();
    });
    expect(result.current.tabsState.activeTab.saveState?.status).toBe(
      "conflict",
    );

    let overwritePromise!: Promise<void>;
    await act(async () => {
      overwritePromise = result.current.conflict.handleOverwriteDisk(tabId);
      await Promise.resolve();
    });

    expect(result.current.conflict.resolvingConflictByTab[tabId]).toBe(
      "overwrite",
    );

    await act(async () => {
      overwriteWriteDeferred.resolve({ version: "v3" });
      await overwritePromise;
    });

    expect(result.current.conflict.resolvingConflictByTab).toEqual({});
    expect(writeFile).toHaveBeenLastCalledWith(
      "sales.dsnb",
      {
        cells: [{ kind: "datascript", text: "from 'my_local_edit.csv'" }],
      },
      "v2",
    );
    expect(result.current.tabsState.activeTab.cells[0]!.text).toBe(
      "from 'my_local_edit.csv'",
    );
    expect(result.current.tabsState.activeTab.saveState).toMatchObject({
      status: "idle",
      version: "v3",
      hasUnsavedChanges: false,
    });
    expect(showToast).toHaveBeenCalledWith("Overwrote sales.dsnb on disk.");
  });

  it("clears overwrite busy state cleanly in finally when the tab closes mid-overwrite", async () => {
    const overwriteRead = makeDeferred<FileDocument>();
    let readCount = 0;
    const readFile = vi.fn((path: string): Promise<FileDocument> => {
      readCount += 1;
      if (readCount === 1) {
        return Promise.resolve({
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'a.csv'" }],
        });
      }
      return overwriteRead.promise;
    });

    const writeFile = vi.fn(async (): Promise<WriteResult> => {
      throw new RuntimeError("conflict", "409 changed on disk");
    });

    const runtime = createMockRuntime({ readFile, writeFile });
    const showToast = vi.fn<ShowToast>();

    const { result } = renderHook(
      () => useTabsWithConflicts(runtime, showToast),
      { reactStrictMode: true },
    );

    await act(async () => {
      result.current.tabsState.handleOpenFile(notebookEntry("closing.dsnb"));
      await Promise.resolve();
    });

    const tabId = result.current.tabsState.activeTab.id;
    const cellId = result.current.tabsState.activeTab.cells[0]!.id;

    act(() => {
      result.current.tabsState.handleCellChange(tabId, cellId, "from 'b.csv'");
    });
    await act(async () => {
      await result.current.tabsState.saveQueues.get(tabId)!.flush();
    });

    let overwritePromise!: Promise<void>;
    act(() => {
      overwritePromise = result.current.conflict.handleOverwriteDisk(tabId);
    });
    expect(result.current.conflict.resolvingConflictByTab[tabId]).toBe(
      "overwrite",
    );

    await act(async () => {
      await result.current.tabsState.handleCloseTab(tabId);
    });
    act(() => {
      result.current.tabsState.confirmDiscardTab();
    });
    expect(
      result.current.tabsState.tabs.some((t) => t.id === tabId),
    ).toBe(false);

    await act(async () => {
      overwriteRead.resolve({
        kind: "notebook",
        path: "closing.dsnb",
        version: "v2",
        cells: [{ kind: "datascript", text: "from 'disk.csv'" }],
      });
      await overwritePromise;
    });

    expect(result.current.conflict.resolvingConflictByTab).toEqual({});
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(showToast).not.toHaveBeenCalled();
  });

  it("recovers from a failed save via handleRetrySave and updates React saveState", async () => {
    let failWrite = true;
    const writeFile = vi.fn(async (): Promise<WriteResult> => {
      if (failWrite) {
        failWrite = false;
        throw new RuntimeError("bad_request", "transient rejection");
      }
      return { version: "v2" };
    });
    const runtime = createMockRuntime({
      readFile: vi.fn(
        async (path: string): Promise<FileDocument> => ({
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'a.csv'" }],
        }),
      ),
      writeFile,
    });
    const showToast = vi.fn<ShowToast>();

    const { result } = renderHook(
      () => useTabsWithConflicts(runtime, showToast),
      { reactStrictMode: true },
    );

    await act(async () => {
      result.current.tabsState.handleOpenFile(notebookEntry("retry.dsnb"));
      await Promise.resolve();
    });

    const tabId = result.current.tabsState.activeTab.id;
    const cellId = result.current.tabsState.activeTab.cells[0]!.id;

    act(() => {
      result.current.tabsState.handleCellChange(tabId, cellId, "from 'b.csv'");
    });
    await act(async () => {
      await result.current.tabsState.saveQueues.get(tabId)!.flush();
    });
    expect(result.current.tabsState.activeTab.saveState?.status).toBe("error");

    await act(async () => {
      await result.current.conflict.handleRetrySave(tabId);
      await Promise.resolve();
    });

    expect(result.current.tabsState.activeTab.saveState).toMatchObject({
      status: "idle",
      version: "v2",
      hasUnsavedChanges: false,
    });
  });
});
