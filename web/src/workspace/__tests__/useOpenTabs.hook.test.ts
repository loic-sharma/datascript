// @vitest-environment jsdom
import type { EditorState } from "@codemirror/state";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RuntimeError,
  type FileDocument,
  type FileDocumentInput,
  type FileEntry,
  type WriteFileOptions,
  type WriteResult,
} from "../../runtime/index.ts";
import type { ShowToast } from "../tabHelpers.ts";
import type { OpenTab } from "../types.ts";
import { useOpenTabs } from "../useOpenTabs.ts";
import { useSnippetInsertion } from "../useSnippetInsertion.ts";
import {
  createMockEditorHandle,
  createMockRuntime,
  makeDeferred,
} from "./hookTestUtils.ts";

function notebookEntry(path: string): FileEntry {
  const name = path.split("/").pop() ?? path;
  return { name, path, kind: "notebook", isHidden: false };
}

function scriptEntry(path: string): FileEntry {
  const name = path.split("/").pop() ?? path;
  return { name, path, kind: "script", isHidden: false };
}

function dataEntry(path: string): FileEntry {
  const name = path.split("/").pop() ?? path;
  return { name, path, kind: "data", isHidden: false };
}

function useTabsWithSnippets(
  runtime: ReturnType<typeof createMockRuntime>,
  showToast: ShowToast = vi.fn<ShowToast>(),
) {
  const tabsState = useOpenTabs({ runtime, showToast });
  const snippets = useSnippetInsertion({
    tabsRef: tabsState.tabsRef,
    activeTabIdRef: tabsState.activeTabIdRef,
    editorHandlesRef: tabsState.editorHandlesRef,
    updateTabs: tabsState.updateTabs,
    saveQueues: tabsState.saveQueues,
    requestEditorFocus: tabsState.requestEditorFocus,
    handleCellChange: tabsState.handleCellChange,
    handleScriptChange: tabsState.handleScriptChange,
  });
  return { ...tabsState, ...snippets };
}

describe("useOpenTabs + useSaveQueues + useSnippetInsertion (renderHook)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("synchronously updates activeTabIdRef so handleOpenFile followed immediately by handleInsertDataFile targets the newly activated tab", async () => {
    const readFile = vi.fn(
      async (path: string): Promise<FileDocument> => ({
        kind: "notebook",
        path,
        version: "v1",
        cells: [{ kind: "datascript", text: "" }],
      }),
    );
    const runtime = createMockRuntime({ readFile });

    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    const entryA = notebookEntry("notebooks/a.dsnb");
    const entryB = notebookEntry("reports/b.dsnb");
    const ordersCsv = dataEntry("data/orders.csv");

    // Open and load both notebooks.
    await act(async () => {
      result.current.handleOpenFile(entryA);
      await Promise.resolve();
    });
    await act(async () => {
      result.current.handleOpenFile(entryB);
      await Promise.resolve();
    });

    const tabA = result.current.tabs.find((t) => t.path === entryA.path)!;
    const tabB = result.current.tabs.find((t) => t.path === entryB.path)!;
    expect(result.current.activeTabId).toBe(tabB.id);

    const handleA = createMockEditorHandle("");
    const handleB = createMockEditorHandle("");
    act(() => {
      result.current.handleRegisterEditorHandle(tabA.cells[0]!.id, handleA);
      result.current.handleRegisterEditorHandle(tabB.cells[0]!.id, handleB);
    });

    // Switch back to tab A via handleOpenFile and immediately insert a data file
    // in the same synchronous turn (before React re-renders).
    act(() => {
      result.current.handleOpenFile(entryA);
      expect(result.current.activeTabIdRef.current).toBe(tabA.id);
      result.current.handleInsertDataFile(ordersCsv);
    });

    expect(handleA.insertSnippetMock).toHaveBeenCalledTimes(1);
    expect(handleA.insertedSnippets).toEqual(["from '../data/orders.csv'"]);
    expect(handleB.insertSnippetMock).not.toHaveBeenCalled();

    // Opening a brand-new (still loading) file updates activeTabIdRef immediately so an
    // immediate handleInsertDataFile does NOT leak into the previously active tab A.
    const pendingRead = makeDeferred<FileDocument>();
    readFile.mockImplementationOnce(() => pendingRead.promise);
    const entryC = notebookEntry("deep/sub/c.dsnb");

    act(() => {
      result.current.handleOpenFile(entryC);
      const tabC = result.current.tabsRef.current.find(
        (t) => t.path === entryC.path,
      )!;
      expect(result.current.activeTabIdRef.current).toBe(tabC.id);
      result.current.handleInsertDataFile(ordersCsv);
    });

    expect(handleA.insertSnippetMock).toHaveBeenCalledTimes(1);
    expect(handleB.insertSnippetMock).not.toHaveBeenCalled();

    // Finish loading tab C cleanly.
    await act(async () => {
      pendingRead.resolve({
        kind: "notebook",
        path: entryC.path,
        version: "v1",
        cells: [{ kind: "datascript", text: "" }],
      });
      await Promise.resolve();
    });

    // Creating a new Scratchpad synchronously updates tabsRef and activeTabIdRef so an
    // immediate handleInsertDataFile targets the newly created Scratchpad (appending a cell
    // since no editor handle is mounted yet) with a workspace-root-relative path.
    const tabC = result.current.tabs.find((t) => t.path === entryC.path)!;
    expect(result.current.activeTabId).toBe(tabC.id);
    act(() => {
      result.current.handleNewScratchpad();
      const scratchId = result.current.activeTabIdRef.current;
      expect(scratchId).not.toBe(tabA.id);
      expect(scratchId).not.toBe(tabB.id);
      expect(scratchId).not.toBe(tabC.id);
      result.current.handleInsertDataFile(ordersCsv);
    });

    const scratchTab = result.current.activeTab;
    expect(scratchTab.kind).toBe("scratchpad");
    expect(
      scratchTab.cells.some((c) => c.text === "from 'data/orders.csv'"),
    ).toBe(true);
  });

  it("synchronously updates pendingDiscardTabRef across cancelDiscardTab and confirmDiscardTab", async () => {
    const runtime = createMockRuntime();
    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    const scratchId = result.current.activeTab.id;
    const cellId = result.current.activeTab.cells[0]!.id;

    // Dirty the Scratchpad so closing it triggers the discard confirmation dialog.
    act(() => {
      result.current.handleCellChange(scratchId, cellId, "from 'orders.csv'");
    });
    await act(async () => {
      await result.current.handleCloseTab(scratchId);
    });

    expect(result.current.pendingDiscardTab).toEqual({
      id: scratchId,
      title: "Scratchpad",
      reason: "unsaved",
    });

    // Calling cancelDiscardTab() followed immediately by confirmDiscardTab() in the same
    // synchronous turn must NOT close the dirty Scratchpad because pendingDiscardTabRef
    // clears synchronously.
    act(() => {
      result.current.cancelDiscardTab();
      result.current.confirmDiscardTab();
    });

    expect(result.current.pendingDiscardTab).toBeNull();
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.tabs[0]!.id).toBe(scratchId);
    expect(result.current.tabs[0]!.cells[0]!.text).toBe("from 'orders.csv'");

    // Re-open the discard dialog, then invoke confirmDiscardTab() twice synchronously.
    // The first closes the dirty Scratchpad (spawning a fresh pristine Scratchpad); the second
    // is a no-op and does not recreate another tab.
    await act(async () => {
      await result.current.handleCloseTab(scratchId);
    });
    expect(result.current.pendingDiscardTab?.id).toBe(scratchId);

    let afterFirstConfirmId = "";
    act(() => {
      result.current.confirmDiscardTab();
      afterFirstConfirmId = result.current.activeTabIdRef.current;
      result.current.confirmDiscardTab();
    });

    expect(result.current.pendingDiscardTab).toBeNull();
    expect(afterFirstConfirmId).not.toBe(scratchId);
    expect(result.current.activeTabId).toBe(afterFirstConfirmId);
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.tabs[0]!.cells[0]!.text).toBe("");
  });

  it("cancels an in-flight close flush when handleSelectTab or handleOpenFile reactivates the tab", async () => {
    const firstWriteDeferred = makeDeferred<WriteResult>();
    const secondWriteDeferred = makeDeferred<WriteResult>();
    const writeFile = vi
      .fn<() => Promise<WriteResult>>()
      .mockImplementationOnce(() => firstWriteDeferred.promise)
      .mockImplementationOnce(() => secondWriteDeferred.promise);
    const runtime = createMockRuntime({
      readFile: vi.fn(
        async (path: string): Promise<FileDocument> => ({
          kind: "script",
          path,
          version: "v1",
          text: "from 'a.csv'",
        }),
      ),
      writeFile,
    });

    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    const entry = scriptEntry("query.ds");
    await act(async () => {
      result.current.handleOpenFile(entry);
      await Promise.resolve();
    });

    const tabId = result.current.activeTab.id;
    act(() => {
      result.current.handleScriptChange(tabId, "from 'b.csv'");
    });

    let closePromise1!: Promise<void>;
    act(() => {
      closePromise1 = result.current.handleCloseTab(tabId);
    });
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Re-selecting the tab via handleSelectTab while the flush is in flight cancels the close.
    act(() => {
      result.current.handleSelectTab(tabId);
    });

    await act(async () => {
      firstWriteDeferred.resolve({ version: "v2" });
      await closePromise1;
    });

    expect(result.current.tabs.some((t) => t.id === tabId)).toBe(true);
    expect(result.current.activeTab.saveState?.version).toBe("v2");

    // Edit again and trigger a second close flush; reopening via handleOpenFile also cancels it.
    act(() => {
      result.current.handleScriptChange(tabId, "from 'c.csv'");
    });

    let closePromise2!: Promise<void>;
    act(() => {
      closePromise2 = result.current.handleCloseTab(tabId);
    });
    expect(writeFile).toHaveBeenCalledTimes(2);

    act(() => {
      result.current.handleOpenFile(entry);
    });

    await act(async () => {
      secondWriteDeferred.resolve({ version: "v3" });
      await closePromise2;
    });

    expect(result.current.tabs.some((t) => t.id === tabId)).toBe(true);
    expect(result.current.activeTab.saveState?.version).toBe("v3");
  });

  it("flushes pending debounced edits and disposes save queues on unmount via useSaveQueues", async () => {
    const writeDeferred = makeDeferred<WriteResult>();
    const writeFile = vi.fn(
      (
        _path: string,
        _doc: FileDocumentInput,
        _expectedVersion: string,
        _options?: WriteFileOptions,
      ) => writeDeferred.promise,
    );
    const runtime = createMockRuntime({
      readFile: vi.fn(
        async (path: string): Promise<FileDocument> => ({
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        }),
      ),
      writeFile,
    });

    const { result, unmount } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    await act(async () => {
      result.current.handleOpenFile(notebookEntry("sales.dsnb"));
      await Promise.resolve();
    });

    const tabId = result.current.activeTab.id;
    const cellId = result.current.activeTab.cells[0]!.id;
    const queue = result.current.saveQueues.get(tabId)!;
    expect(queue).toBeDefined();
    const disposeSpy = vi.spyOn(queue, "dispose");

    // Enqueue a debounced edit without letting the 500ms timer fire.
    act(() => {
      result.current.handleCellChange(
        tabId,
        cellId,
        "from 'orders.csv' | take 5",
      );
    });
    expect(writeFile).not.toHaveBeenCalled();

    // Unmounting removes the queue from the registry and flushes the pending edit before
    // disposing the queue in `.finally(...)`.
    unmount();

    expect(result.current.saveQueues.has(tabId)).toBe(false);
    expect(disposeSpy).not.toHaveBeenCalled();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith(
      "sales.dsnb",
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv' | take 5" }],
      },
      "v1",
    );

    // Resolving the flush after unmount disposes the queue cleanly without invoking the
    // unsubscribed React state listener.
    await act(async () => {
      writeDeferred.resolve({ version: "v2" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(
      result.current.tabsRef.current.find((t) => t.id === tabId)?.saveState
        ?.version,
    ).toBe("v1");
  });

  it("does not re-flush a conflicted queue on unmount and still disposes it", async () => {
    const writeFile = vi.fn(async (): Promise<WriteResult> => {
      throw new RuntimeError("conflict", "409 changed on disk");
    });
    const runtime = createMockRuntime({
      readFile: vi.fn(
        async (path: string): Promise<FileDocument> => ({
          kind: "script",
          path,
          version: "v1",
          text: "from 'a.csv'",
        }),
      ),
      writeFile,
    });

    const { result, unmount } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    await act(async () => {
      result.current.handleOpenFile(scriptEntry("conflict.ds"));
      await Promise.resolve();
    });

    const tabId = result.current.activeTab.id;
    const queue = result.current.saveQueues.get(tabId)!;
    const disposeSpy = vi.spyOn(queue, "dispose");

    act(() => {
      result.current.handleScriptChange(tabId, "from 'b.csv'");
    });
    await act(async () => {
      await queue.flush();
    });

    expect(result.current.activeTab.saveState?.status).toBe("conflict");
    expect(writeFile).toHaveBeenCalledTimes(1);

    unmount();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(result.current.saveQueues.has(tabId)).toBe(false);
  });

  it("wires beforeunload/pagehide unload protection with active-tab priority and cleans up listeners on unmount", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const writeOrder: string[] = [];
    const writeFile = vi.fn(
      async (
        path: string,
        _doc: FileDocumentInput,
        _expectedVersion: string,
        _options?: WriteFileOptions,
      ): Promise<WriteResult> => {
        writeOrder.push(path);
        return { version: "v2" };
      },
    );
    const runtime = createMockRuntime({
      readFile: vi.fn(
        async (path: string): Promise<FileDocument> => ({
          kind: "script",
          path,
          version: "v1",
          text: "",
        }),
      ),
      writeFile,
    });

    const { result, unmount } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    // Clean pristine Scratchpad: beforeunload must NOT call preventDefault.
    const cleanEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanEvent);
    expect(cleanEvent.defaultPrevented).toBe(false);

    // Dirty Scratchpad (no save queue): hasOtherUnsavedTabs triggers preventDefault.
    act(() => {
      result.current.handleCellChange(
        result.current.activeTab.id,
        result.current.activeTab.cells[0]!.id,
        "from 'orders.csv'",
      );
    });
    const dirtyScratchEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyScratchEvent);
    expect(dirtyScratchEvent.defaultPrevented).toBe(true);

    // Open two disk-backed scripts and dirty both; keep the second tab active.
    await act(async () => {
      result.current.handleOpenFile(scriptEntry("first.ds"));
      await Promise.resolve();
    });
    await act(async () => {
      result.current.handleOpenFile(scriptEntry("second.ds"));
      await Promise.resolve();
    });

    const firstTab = result.current.tabs.find((t) => t.path === "first.ds")!;
    const secondTab = result.current.tabs.find((t) => t.path === "second.ds")!;
    expect(result.current.activeTabId).toBe(secondTab.id);

    act(() => {
      result.current.handleScriptChange(firstTab.id, "from 'first.csv'");
      result.current.handleScriptChange(secondTab.id, "from 'second.csv'");
    });

    // pagehide flushes pending saves with keepalive: true, active tab first.
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      await Promise.resolve();
    });

    expect(writeOrder).toEqual(["second.ds", "first.ds"]);
    expect(writeFile).toHaveBeenNthCalledWith(
      1,
      "second.ds",
      { text: "from 'second.csv'" },
      "v1",
      { keepalive: true },
    );
    expect(writeFile).toHaveBeenNthCalledWith(
      2,
      "first.ds",
      { text: "from 'first.csv'" },
      "v1",
      { keepalive: true },
    );

    // After unmount, both beforeunload and pagehide listeners are removed cleanly.
    unmount();

    for (const eventType of ["beforeunload", "pagehide"] as const) {
      const added = addSpy.mock.calls.filter(([type]) => type === eventType);
      const removed = removeSpy.mock.calls.filter(
        ([type]) => type === eventType,
      );
      expect(added.length).toBeGreaterThanOrEqual(1);
      expect(removed).toHaveLength(added.length);
      expect(removed[removed.length - 1]![1]).toBe(
        added[added.length - 1]![1],
      );
    }

    const afterUnmountEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(afterUnmountEvent);
    expect(afterUnmountEvent.defaultPrevented).toBe(false);
  });

  it("focuses newly added cells once their editor handle registers and clears caches on cell deletion", () => {
    const runtime = createMockRuntime();
    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    const tabId = result.current.activeTab.id;
    act(() => {
      result.current.handleAddCell(tabId, "datascript", 0);
    });

    const addedCellId = result.current.activeTab.cells[1]!.id;
    const mockHandle = createMockEditorHandle("");

    act(() => {
      result.current.handleRegisterEditorHandle(addedCellId, mockHandle);
    });
    expect(mockHandle.focusMock).toHaveBeenCalledTimes(1);

    // Populate caches and verify handleDeleteCell cleans them up.
    result.current.editorStateCacheRef.current.set(
      addedCellId,
      {} as EditorState,
    );
    result.current.editorDiagnosticsCacheRef.current.set(addedCellId, []);

    act(() => {
      result.current.handleDeleteCell(tabId, addedCellId);
    });

    expect(result.current.editorStateCacheRef.current.has(addedCellId)).toBe(
      false,
    );
    expect(
      result.current.editorDiagnosticsCacheRef.current.has(addedCellId),
    ).toBe(false);
  });

  it("pins tabs to the left, protects a pinned Scratchpad on file open, and keeps pinned tabs alive across batch close", async () => {
    const runtime = createMockRuntime({
      readFile: vi.fn(
        async (path: string): Promise<FileDocument> => ({
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        }),
      ),
    });

    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    // Pin the initial pristine Scratchpad; opening a file must NOT replace it.
    const scratchId = result.current.activeTab.id;
    act(() => {
      result.current.handleTogglePinTab(scratchId);
    });
    expect(result.current.tabs[0]?.pinned).toBe(true);

    await act(async () => {
      result.current.handleOpenFile(notebookEntry("a.dsnb"));
      result.current.handleOpenFile(notebookEntry("b.dsnb"));
      result.current.handleOpenFile(notebookEntry("c.dsnb"));
      await Promise.resolve();
    });

    expect(result.current.tabs.map((t) => t.title)).toEqual([
      "Scratchpad",
      "a.dsnb",
      "b.dsnb",
      "c.dsnb",
    ]);

    // Pin c.dsnb -> moves immediately after Scratchpad (end of pinned group).
    const cTab = result.current.tabs.find((t) => t.path === "c.dsnb")!;
    const aTab = result.current.tabs.find((t) => t.path === "a.dsnb")!;
    act(() => {
      result.current.handleTogglePinTab(cTab.id);
    });
    expect(result.current.tabs.map((t) => [t.title, Boolean(t.pinned)])).toEqual(
      [
        ["Scratchpad", true],
        ["c.dsnb", true],
        ["a.dsnb", false],
        ["b.dsnb", false],
      ],
    );

    // Close other tabs keeping a.dsnb -> b.dsnb closes, both pinned tabs survive.
    await act(async () => {
      await result.current.handleCloseOtherTabs(aTab.id);
    });
    expect(result.current.tabs.map((t) => t.title)).toEqual([
      "Scratchpad",
      "c.dsnb",
      "a.dsnb",
    ]);

    // Close unpinned tabs -> a.dsnb closes, both pinned tabs survive.
    await act(async () => {
      await result.current.handleCloseUnpinnedTabs();
    });
    expect(result.current.tabs.map((t) => t.title)).toEqual([
      "Scratchpad",
      "c.dsnb",
    ]);
  });

  it("retries loading the new path if a tab is renamed while its initial readFile is in flight, and disposes caches on kind change", async () => {
    const oldRead = makeDeferred<FileDocument>();
    const newRead = makeDeferred<FileDocument>();
    const readFile = vi.fn((path: string): Promise<FileDocument> => {
      if (path === "old.dsnb") return oldRead.promise;
      if (path === "new.dsnb") return newRead.promise;
      if (path === "converted.ds") {
        return Promise.resolve({
          kind: "script",
          path: "converted.ds",
          version: "v3",
          text: "from 'orders.csv'",
        });
      }
      throw new Error(`unexpected path: ${path}`);
    });
    const runtime = createMockRuntime({ readFile });

    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    act(() => {
      result.current.handleOpenFile(notebookEntry("old.dsnb"));
    });
    const tabId = result.current.activeTab.id;

    // Rename the tab while `readFile("old.dsnb")` is still pending.
    act(() => {
      result.current.retargetTabsForRename("old.dsnb", {
        name: "new.dsnb",
        path: "new.dsnb",
        kind: "notebook",
        isHidden: false,
        version: "v1",
      });
    });

    // Stale read rejects (file moved): must retry reading `new.dsnb` instead of recording a loadError.
    await act(async () => {
      oldRead.reject(new RuntimeError("not_found", "old.dsnb not found"));
      await Promise.resolve();
    });
    expect(result.current.activeTab.loadError).toBeNull();
    expect(readFile).toHaveBeenCalledWith("new.dsnb");

    await act(async () => {
      newRead.resolve({
        kind: "notebook",
        path: "new.dsnb",
        version: "v2",
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
      });
      await Promise.resolve();
    });

    expect(result.current.activeTab.path).toBe("new.dsnb");
    expect(result.current.saveQueues.get(tabId)?.getState().path).toBe(
      "new.dsnb",
    );

    // Populate editor caches, then rename across `.dsnb` -> `.ds`: old save queue and caches
    // must be disposed before reloading as a script.
    const oldCellId = result.current.activeTab.cells[0]!.id;
    result.current.editorStateCacheRef.current.set(
      oldCellId,
      {} as EditorState,
    );
    const oldQueue = result.current.saveQueues.get(tabId)!;
    const disposeSpy = vi.spyOn(oldQueue, "dispose");

    await act(async () => {
      result.current.retargetTabsForRename("new.dsnb", {
        name: "converted.ds",
        path: "converted.ds",
        kind: "script",
        isHidden: false,
        version: "v3",
      });
      await Promise.resolve();
    });

    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(result.current.editorStateCacheRef.current.has(oldCellId)).toBe(
      false,
    );
    expect(result.current.activeTab.kind).toBe("script");
    expect(result.current.activeTab.path).toBe("converted.ds");
    expect(result.current.saveQueues.get(tabId)?.getState().path).toBe(
      "converted.ds",
    );
  });

  it("updates tab.saveState path synchronously while preserving base version on file and folder renames, and avoids duplicate readFile on kind-change while loading", async () => {
    const slowRead = makeDeferred<FileDocument>();
    const readFile = vi.fn((path: string): Promise<FileDocument> => {
      if (path === "work/sales.dsnb") {
        return Promise.resolve({
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        });
      }
      if (path === "slow.dsnb") {
        return slowRead.promise;
      }
      if (path === "slow.ds") {
        return Promise.resolve({
          kind: "script",
          path,
          version: "v2",
          text: "from 'orders.csv'",
        });
      }
      throw new Error(`unexpected path: ${path}`);
    });
    const runtime = createMockRuntime({ readFile });

    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    await act(async () => {
      result.current.handleOpenFile(notebookEntry("work/sales.dsnb"));
      await Promise.resolve();
    });

    // File rename with unchanged disk version (`v1`) keeps `v1`, updates path, and stays clean.
    act(() => {
      result.current.retargetTabsForRename("work/sales.dsnb", {
        name: "revenue.dsnb",
        path: "work/revenue.dsnb",
        kind: "notebook",
        isHidden: false,
        version: "v1",
      });
    });
    expect(result.current.activeTab.path).toBe("work/revenue.dsnb");
    expect(result.current.activeTab.saveState?.path).toBe("work/revenue.dsnb");
    expect(result.current.activeTab.saveState?.version).toBe("v1");
    expect(result.current.activeTab.saveState?.status).toBe("idle");

    // Folder rename must also update `tab.saveState.path` without clobbering.
    act(() => {
      result.current.retargetTabsForRename("work", {
        name: "analyses",
        path: "analyses",
        kind: "directory",
        isHidden: false,
      });
    });
    expect(result.current.activeTab.path).toBe("analyses/revenue.dsnb");
    expect(result.current.activeTab.saveState?.path).toBe(
      "analyses/revenue.dsnb",
    );
    expect(result.current.activeTab.saveState?.version).toBe("v1");

    // Renaming a still-loading tab across `.dsnb` -> `.ds` must only read `slow.ds` once even
    // after the superseded `slow.dsnb` read settles.
    act(() => {
      result.current.handleOpenFile(notebookEntry("slow.dsnb"));
    });
    await act(async () => {
      result.current.retargetTabsForRename("slow.dsnb", {
        name: "slow.ds",
        path: "slow.ds",
        kind: "script",
        isHidden: false,
        version: "v2",
      });
      await Promise.resolve();
    });
    await act(async () => {
      slowRead.reject(new RuntimeError("not_found", "slow.dsnb moved"));
      await Promise.resolve();
    });
    expect(
      readFile.mock.calls.filter(([p]) => p === "slow.ds"),
    ).toHaveLength(1);
    expect(result.current.activeTab.kind).toBe("script");
    expect(result.current.activeTab.path).toBe("slow.ds");
    expect(result.current.activeTab.saveState?.path).toBe("slow.ds");
  });

  it("enters external conflict instead of adopting a diverged disk version when renaming an externally edited file", async () => {
    const writeFile = vi.fn(async (): Promise<WriteResult> => ({
      version: "v3",
    }));
    const readFile = vi.fn(
      async (path: string): Promise<FileDocument> => ({
        kind: "notebook",
        path,
        version: "v1",
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
      }),
    );
    const runtime = createMockRuntime({ readFile, writeFile });

    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    await act(async () => {
      result.current.handleOpenFile(notebookEntry("sales.dsnb"));
      await Promise.resolve();
    });

    const tabId = result.current.activeTab.id;
    const cellId = result.current.activeTab.cells[0]!.id;

    // File changed on disk to v2 externally right before rename; retargeting must NOT adopt v2.
    act(() => {
      result.current.retargetTabsForRename("sales.dsnb", {
        name: "revenue.dsnb",
        path: "revenue.dsnb",
        kind: "notebook",
        isHidden: false,
        version: "v2",
      });
    });

    expect(result.current.activeTab.path).toBe("revenue.dsnb");
    expect(result.current.activeTab.saveState?.path).toBe("revenue.dsnb");
    expect(result.current.activeTab.saveState?.status).toBe("conflict");
    expect(result.current.activeTab.saveState?.version).toBe("v1");

    // Subsequent edits must NOT write using `v2` as expectedVersion.
    act(() => {
      result.current.handleCellChange(
        tabId,
        cellId,
        "from 'orders.csv' | take 10",
      );
    });
    await act(async () => {
      await result.current.saveQueues.get(tabId)?.flush();
    });
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("keeps the existing version with no conflict on rename when disk version is unchanged, and saves to the new path with v1", async () => {
    const writeFile = vi.fn(async (): Promise<WriteResult> => ({
      version: "v2",
    }));
    const readFile = vi.fn(
      async (path: string): Promise<FileDocument> => ({
        kind: "notebook",
        path,
        version: "v1",
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
      }),
    );
    const runtime = createMockRuntime({ readFile, writeFile });

    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    await act(async () => {
      result.current.handleOpenFile(notebookEntry("sales.dsnb"));
      await Promise.resolve();
    });

    const tabId = result.current.activeTab.id;
    const cellId = result.current.activeTab.cells[0]!.id;

    act(() => {
      result.current.retargetTabsForRename("sales.dsnb", {
        name: "revenue.dsnb",
        path: "revenue.dsnb",
        kind: "notebook",
        isHidden: false,
        version: "v1",
      });
    });

    expect(result.current.activeTab.saveState?.status).toBe("idle");
    expect(result.current.activeTab.saveState?.version).toBe("v1");

    act(() => {
      result.current.handleCellChange(
        tabId,
        cellId,
        "from 'orders.csv' | take 5",
      );
    });
    await act(async () => {
      await result.current.saveQueues.get(tabId)?.flush();
    });

    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith(
      "revenue.dsnb",
      { cells: [{ kind: "datascript", text: "from 'orders.csv' | take 5" }] },
      "v1",
    );
  });

  it("opens plain text files, auto-saves edits, focuses already-open tabs, and ignores snippet insertion", async () => {
    const writeFile = vi.fn(
      async (
        _path: string,
        _doc: FileDocumentInput,
        _expectedVersion: string,
      ): Promise<WriteResult> => ({ version: "v2" }),
    );
    const readFile = vi.fn(
      async (path: string): Promise<FileDocument> => ({
        kind: "text",
        path,
        version: "v1",
        text: "hello: world\n",
      }),
    );
    const runtime = createMockRuntime({ readFile, writeFile });
    const showToast = vi.fn<ShowToast>();

    const { result } = renderHook(() => useTabsWithSnippets(runtime, showToast), {
      reactStrictMode: true,
    });

    const yamlEntry: FileEntry = {
      name: "config.yaml",
      path: "config.yaml",
      kind: "text",
      isHidden: false,
    };

    await act(async () => {
      result.current.handleOpenFile(yamlEntry);
      await Promise.resolve();
    });

    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTab.kind).toBe("text");
    expect(result.current.activeTab.path).toBe("config.yaml");
    expect(result.current.activeTab.scriptText).toBe("hello: world\n");
    expect(result.current.activeTab.readOnly).toBe(false);
    expect(result.current.activeTab.saveState?.status).toBe("idle");

    const textTabId = result.current.activeTab.id;

    // Opening a second tab then clicking config.yaml again focuses the existing tab.
    act(() => {
      result.current.handleNewScratchpad();
    });
    expect(result.current.tabs).toHaveLength(2);
    expect(result.current.activeTabId).not.toBe(textTabId);

    act(() => {
      result.current.handleOpenFile(yamlEntry);
    });
    expect(result.current.tabs).toHaveLength(2);
    expect(result.current.activeTabId).toBe(textTabId);
    expect(readFile).toHaveBeenCalledTimes(1);

    // Snippet insertion does not mutate a plain text tab.
    act(() => {
      result.current.handleInsertDataFile(dataEntry("data/orders.csv"));
    });
    expect(result.current.activeTab.scriptText).toBe("hello: world\n");

    // Editing queues a debounced save, and closing before the debounce fires flushes it.
    act(() => {
      result.current.handleScriptChange(textTabId, "hello: updated\n");
    });
    expect(writeFile).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.handleCloseTab(textTabId);
    });

    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith(
      "config.yaml",
      { text: "hello: updated\n" },
      "v1",
    );
    expect(result.current.tabs.some((t) => t.id === textTabId)).toBe(false);
  });

  it("opens read-only hidden text files without attaching a save queue and ignores edits", async () => {
    const writeFile = vi.fn();
    const readFile = vi.fn(
      async (path: string): Promise<FileDocument> => ({
        kind: "text",
        path,
        version: "v1",
        text: "SECRET=1\n",
        readOnly: true,
      }),
    );
    const runtime = createMockRuntime({ readFile, writeFile });

    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    const envEntry: FileEntry = {
      name: ".env",
      path: ".env",
      kind: "text",
      isHidden: true,
    };

    await act(async () => {
      result.current.handleOpenFile(envEntry);
      await Promise.resolve();
    });

    expect(result.current.activeTab.kind).toBe("text");
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.saveState).toBeNull();
    expect(result.current.saveQueues.has(result.current.activeTab.id)).toBe(
      false,
    );

    act(() => {
      result.current.handleScriptChange(
        result.current.activeTab.id,
        "SECRET=2\n",
      );
      result.current.handleSaveActiveTab({
        canSaveScratchpad: true,
        onOpenSaveScratchpad: vi.fn(),
      });
      vi.advanceTimersByTime(1000);
    });

    expect(result.current.activeTab.scriptText).toBe("SECRET=1\n");
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("shows toast and does not open an editor when GET /api/file returns 422, and supports unprobed other entries", async () => {
    const readFile = vi.fn(async (path: string): Promise<FileDocument> => {
      if (path === "late-nul.txt" || path === "evicted.bin") {
        throw new RuntimeError(
          "bad_request",
          `file \`${path}\` contains NUL bytes and cannot be opened as text`,
          { status: 422 },
        );
      }
      return {
        kind: "text",
        path,
        version: "v1",
        text: "downloaded on demand\n",
      };
    });
    const runtime = createMockRuntime({ readFile });
    const showToast = vi.fn<ShowToast>();

    const { result } = renderHook(
      () => useTabsWithSnippets(runtime, showToast),
      { reactStrictMode: true },
    );

    // 1. Probed binary `other` entry does nothing (no readFile call).
    act(() => {
      result.current.handleOpenFile({
        name: "binary.dat",
        path: "binary.dat",
        kind: "other",
        isHidden: false,
      });
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTab.kind).toBe("scratchpad");

    // 2. Text file that turns out to be binary (422) shows toast and keeps Scratchpad untouched.
    await act(async () => {
      result.current.handleOpenFile({
        name: "late-nul.txt",
        path: "late-nul.txt",
        kind: "text",
        isHidden: false,
      });
      await Promise.resolve();
    });
    expect(showToast).toHaveBeenCalledWith(
      "file `late-nul.txt` contains NUL bytes and cannot be opened as text",
      "error",
    );
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTab.kind).toBe("scratchpad");

    // 3. Unprobed `other` (`probed: false`) that is binary (422) shows toast without opening a tab.
    await act(async () => {
      result.current.handleOpenFile({
        name: "evicted.bin",
        path: "evicted.bin",
        kind: "other",
        probed: false,
        isHidden: false,
      });
      await Promise.resolve();
    });
    expect(showToast).toHaveBeenCalledWith(
      "file `evicted.bin` contains NUL bytes and cannot be opened as text",
      "error",
    );
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTab.kind).toBe("scratchpad");

    // 4. Unprobed `other` (`probed: false`) that is valid text opens in a text tab.
    await act(async () => {
      result.current.handleOpenFile({
        name: "evicted.txt",
        path: "evicted.txt",
        kind: "other",
        probed: false,
        isHidden: false,
      });
      await Promise.resolve();
    });
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTab.kind).toBe("text");
    expect(result.current.activeTab.path).toBe("evicted.txt");
    expect(result.current.activeTab.scriptText).toBe("downloaded on demand\n");
  });

  it("deduplicates concurrent clicks on the same text file while GET /api/file is in flight", async () => {
    let resolveRead!: (doc: FileDocument) => void;
    const readFile = vi.fn(
      () =>
        new Promise<FileDocument>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const runtime = createMockRuntime({ readFile });
    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });

    const entry: FileEntry = {
      name: "slow.txt",
      path: "slow.txt",
      kind: "text",
      isHidden: false,
    };

    act(() => {
      result.current.handleOpenFile(entry);
      result.current.handleOpenFile(entry);
    });
    expect(readFile).toHaveBeenCalledTimes(1);
    // Loading tab appears immediately so slow downloads give instant feedback.
    expect(result.current.activeTab.path).toBe("slow.txt");
    expect(result.current.activeTab.loading).toBe(true);

    await act(async () => {
      resolveRead({
        kind: "text",
        path: "slow.txt",
        version: "v1",
        text: "loaded once\n",
      });
      await Promise.resolve();
    });

    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTab.kind).toBe("text");
    expect(result.current.activeTab.path).toBe("slow.txt");
    expect(result.current.activeTab.loading).toBe(false);
    expect(result.current.activeTab.scriptText).toBe("loaded once\n");
  });

  it("keeps focus on a switched-to tab when a slow text file finishes loading, and removes failed loading tabs without stealing focus", async () => {
    let resolveSlow!: (doc: FileDocument) => void;
    let rejectBinary!: (err: unknown) => void;
    const readFile = vi.fn((path: string) => {
      if (path === "cloud.txt") {
        return new Promise<FileDocument>((resolve) => {
          resolveSlow = resolve;
        });
      }
      if (path === "cloud.bin") {
        return new Promise<FileDocument>((_resolve, reject) => {
          rejectBinary = reject;
        });
      }
      return Promise.resolve<FileDocument>({
        kind: "text",
        path,
        version: "v1",
        text: "fast\n",
      });
    });
    const showToast = vi.fn();
    const runtime = createMockRuntime({ readFile });
    const { result } = renderHook(() => useTabsWithSnippets(runtime, showToast), {
      reactStrictMode: true,
    });

    const scratchpadId = result.current.activeTabId;

    // 1. Open slow `cloud.txt` -> loading tab appears immediately, then user switches back to Scratchpad.
    act(() => {
      result.current.handleOpenFile({
        name: "cloud.txt",
        path: "cloud.txt",
        kind: "other",
        probed: false,
        isHidden: false,
      });
    });
    const cloudTabId = result.current.activeTabId;
    expect(result.current.activeTab.loading).toBe(true);
    expect(result.current.tabs).toHaveLength(2);

    act(() => {
      result.current.handleSelectTab(scratchpadId);
    });
    expect(result.current.activeTabId).toBe(scratchpadId);

    await act(async () => {
      resolveSlow({
        kind: "text",
        path: "cloud.txt",
        version: "v1",
        text: "downloaded\n",
      });
      await Promise.resolve();
    });

    // Focus stays on Scratchpad (not stolen), Scratchpad wasn't replaced, and `cloud.txt` is ready.
    expect(result.current.activeTabId).toBe(scratchpadId);
    const cloudTab = result.current.tabs.find((t) => t.id === cloudTabId);
    expect(cloudTab?.loading).toBe(false);
    expect(cloudTab?.scriptText).toBe("downloaded\n");

    // 2. Open slow `cloud.bin`, switch back to Scratchpad, and reject with 422 -> loading tab is removed without stealing focus.
    act(() => {
      result.current.handleOpenFile({
        name: "cloud.bin",
        path: "cloud.bin",
        kind: "other",
        probed: false,
        isHidden: false,
      });
    });
    expect(result.current.tabs).toHaveLength(3);
    act(() => {
      result.current.handleSelectTab(scratchpadId);
    });

    await act(async () => {
      rejectBinary(
        new RuntimeError("bad_request", "file `cloud.bin` contains NUL bytes"),
      );
      await Promise.resolve();
    });

    expect(result.current.tabs).toHaveLength(2);
    expect(result.current.activeTabId).toBe(scratchpadId);
    expect(showToast).toHaveBeenCalledWith(
      "file `cloud.bin` contains NUL bytes",
      "error",
    );
  });

  it("quietly refreshes read-only text tabs on disk modification, attaches a save queue if writable, and sets loadError on removal", async () => {
    let call = 0;
    const readFile = vi.fn(async (path: string): Promise<FileDocument> => {
      call += 1;
      if (call === 1) {
        return {
          kind: "text",
          path,
          version: "v1",
          text: "FOO=1\n",
          readOnly: true,
          readOnlyReason: "hiddenPath",
        };
      }
      if (call === 2) {
        return {
          kind: "text",
          path,
          version: "v2",
          text: "FOO=2\n",
          readOnly: true,
          readOnlyReason: "hiddenPath",
        };
      }
      return {
        kind: "text",
        path,
        version: "v3",
        text: "FOO=3\n",
        readOnly: false,
      };
    });
    const showToast = vi.fn();
    const runtime = createMockRuntime({ readFile });
    const { result } = renderHook(() => useTabsWithSnippets(runtime, showToast), {
      reactStrictMode: true,
    });

    await act(async () => {
      result.current.handleOpenFile({
        name: ".env",
        path: ".env",
        kind: "text",
        isHidden: true,
      });
      await Promise.resolve();
    });

    const tabId = result.current.activeTab.id;
    const initialEditorId = result.current.activeTab.scriptEditorId;
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("hiddenPath");

    // 1. Quiet refresh on disk modification updates text & rotates editor key without a toast.
    await act(async () => {
      await result.current.syncReadOnlyTabFromDisk(tabId, ".env");
    });
    expect(result.current.activeTab.scriptText).toBe("FOO=2\n");
    expect(result.current.activeTab.scriptEditorId).not.toBe(initialEditorId);
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(showToast).not.toHaveBeenCalled();

    // 2. Removal on disk sets loadError on the read-only tab.
    act(() => {
      result.current.markReadOnlyTabRemoved(tabId, ".env");
    });
    expect(result.current.activeTab.loadError).toBe(
      "This file was removed from disk.",
    );

    // 3. Subsequent refresh when file is recreated and writable clears loadError and attaches a save queue.
    await act(async () => {
      await result.current.syncReadOnlyTabFromDisk(tabId, ".env");
    });
    expect(result.current.activeTab.loadError).toBeNull();
    expect(result.current.activeTab.readOnly).toBe(false);
    expect(result.current.activeTab.readOnlyReason).toBeUndefined();
    expect(result.current.activeTab.scriptText).toBe("FOO=3\n");
    expect(result.current.saveQueues.has(tabId)).toBe(true);
  });

  it("preserves local edits typed while a folder-rename text refresh is in flight (writable and read-only)", async () => {
    let resolveRenameRefresh!: (doc: FileDocument) => void;
    let readCall = 0;
    const writeFile = vi.fn(async () => ({ version: "v2" }));
    const readFile = vi.fn((path: string) => {
      readCall += 1;
      if (readCall === 1) {
        return Promise.resolve<FileDocument>({
          kind: "text",
          path,
          version: "v1",
          text: "initial\n",
          readOnly: false,
        });
      }
      return new Promise<FileDocument>((resolve) => {
        resolveRenameRefresh = resolve;
      });
    });

    const showToast = vi.fn();
    const runtime = createMockRuntime({ readFile, writeFile });
    const { result } = renderHook(() => useTabsWithSnippets(runtime, showToast), {
      reactStrictMode: true,
    });

    // 1. Open writable `docs/notes.txt`.
    await act(async () => {
      result.current.handleOpenFile({
        name: "notes.txt",
        path: "docs/notes.txt",
        kind: "text",
        isHidden: false,
      });
      await Promise.resolve();
    });
    const tabId = result.current.activeTab.id;
    const editorIdBeforeRename = result.current.activeTab.scriptEditorId;

    // 2. Rename `docs` -> `notes-dir` (triggers async refresh), then type before refresh resolves.
    act(() => {
      result.current.retargetTabsForRename("docs", {
        name: "notes-dir",
        path: "notes-dir",
        kind: "directory",
        isHidden: false,
      });
    });
    expect(result.current.activeTab.path).toBe("notes-dir/notes.txt");

    act(() => {
      result.current.handleScriptChange(tabId, "typed during rename\n");
    });

    // 3. Refresh resolves with different disk text while still writable: must NOT clobber typed text or editorId.
    await act(async () => {
      resolveRenameRefresh({
        kind: "text",
        path: "notes-dir/notes.txt",
        version: "v1",
        text: "stale disk text\n",
        readOnly: false,
      });
      await Promise.resolve();
    });
    expect(result.current.activeTab.scriptText).toBe("typed during rename\n");
    expect(result.current.activeTab.scriptEditorId).toBe(editorIdBeforeRename);
    expect(result.current.activeTab.readOnly).toBe(false);
    expect(
      result.current.saveQueues.get(tabId)?.getState().hasUnsavedChanges,
    ).toBe(true);

    // Flush the pending save so the tab is clean before testing the `docs` -> `.docs` read-only flip.
    await act(async () => {
      await result.current.saveQueues.get(tabId)?.flush();
    });
    expect(writeFile).toHaveBeenCalledWith(
      "notes-dir/notes.txt",
      { text: "typed during rename\n" },
      "v1",
    );

    // 4. Rename `notes-dir` -> `.docs` (triggers refresh), then type before refresh resolves with `readOnly: true`.
    act(() => {
      result.current.retargetTabsForRename("notes-dir", {
        name: ".docs",
        path: ".docs",
        kind: "directory",
        isHidden: true,
      });
    });
    act(() => {
      result.current.handleScriptChange(tabId, "unsaved before hidden flip\n");
    });

    await act(async () => {
      resolveRenameRefresh({
        kind: "text",
        path: ".docs/notes.txt",
        version: "v2",
        text: "disk text before flip\n",
        readOnly: true,
        readOnlyReason: "hiddenPath",
      });
      await Promise.resolve();
    });

    // Tab flips to read-only and disposes the queue, while preserving the user's text and warning them.
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("hiddenPath");
    expect(result.current.activeTab.saveState).toBeNull();
    expect(result.current.saveQueues.has(tabId)).toBe(false);
    expect(result.current.activeTab.scriptText).toBe(
      "unsaved before hidden flip\n",
    );
    expect(result.current.activeTab.scriptEditorId).toBe(editorIdBeforeRename);
    expect(showToast).toHaveBeenCalledWith(
      "notes.txt is now read-only on disk; your unsaved edits could not be saved. Copy them before closing.",
      "error",
    );
  });

  it("resets existing queue version on clean writable sync and flips to read-only with toast when PUT returns 403", async () => {
    let readCall = 0;
    const writeFile = vi.fn(async () => {
      throw new RuntimeError("forbidden", "executable file cannot be saved");
    });
    const readFile = vi.fn(async (path: string): Promise<FileDocument> => {
      readCall += 1;
      if (readCall === 1) {
        return {
          kind: "text",
          path,
          version: "v1",
          text: "echo v1\n",
          readOnly: false,
        };
      }
      if (readCall === 2) {
        return {
          kind: "text",
          path,
          version: "v2",
          text: "echo v2\n",
          readOnly: false,
        };
      }
      return {
        kind: "text",
        path,
        version: "v2",
        text: "echo v2\n",
        readOnly: true,
        readOnlyReason: "executable",
      };
    });
    const showToast = vi.fn();
    const runtime = createMockRuntime({ readFile, writeFile });
    const { result } = renderHook(() => useTabsWithSnippets(runtime, showToast), {
      reactStrictMode: true,
    });

    await act(async () => {
      result.current.handleOpenFile({
        name: "run.sh",
        path: "scripts/run.sh",
        kind: "text",
        isHidden: false,
      });
      await Promise.resolve();
    });
    const tabId = result.current.activeTab.id;
    expect(result.current.saveQueues.get(tabId)?.getState().version).toBe("v1");

    // 1. Clean writable sync updates text AND resets the existing queue's version to v2.
    await act(async () => {
      await result.current.syncReadOnlyTabFromDisk(tabId, "scripts/run.sh", {
        ignoreTransientErrors: true,
        allowWritable: true,
      });
    });
    expect(result.current.activeTab.scriptText).toBe("echo v2\n");
    expect(result.current.saveQueues.get(tabId)?.getState().version).toBe("v2");

    // 2. User edits after `chmod +x`; PUT fails with 403 -> tab flips to read-only, keeps typed text, and toasts.
    act(() => {
      result.current.handleScriptChange(tabId, "echo edited\n");
    });
    await act(async () => {
      await result.current.saveQueues.get(tabId)?.flush();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeFile).toHaveBeenCalledWith(
      "scripts/run.sh",
      { text: "echo edited\n" },
      "v2",
    );
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("executable");
    expect(result.current.activeTab.unsavedReadOnlyEdits).toBe(true);
    expect(result.current.activeTab.saveState).toBeNull();
    expect(result.current.saveQueues.has(tabId)).toBe(false);
    expect(result.current.activeTab.scriptText).toBe("echo edited\n");
    expect(showToast).toHaveBeenCalledWith(
      "run.sh is now read-only on disk; your unsaved edits could not be saved. Copy them before closing.",
      "error",
    );

    // 3. Closing the tab after flipping to read-only with unsaved edits prompts before discarding,
    //    and batch-closing other/unpinned tabs keeps it open instead of silently dropping edits.
    await act(async () => {
      await result.current.handleCloseTab(tabId);
    });
    expect(result.current.pendingDiscardTab).toEqual({
      id: tabId,
      title: "run.sh",
      reason: "error",
    });
    expect(result.current.tabs.some((t) => t.id === tabId)).toBe(true);

    act(() => {
      result.current.cancelDiscardTab();
    });
    await act(async () => {
      await result.current.handleCloseUnpinnedTabs();
    });
    expect(result.current.tabs.some((t) => t.id === tabId)).toBe(true);

    // Confirming discard closes the tab cleanly.
    await act(async () => {
      await result.current.handleCloseTab(tabId);
    });
    act(() => {
      result.current.confirmDiscardTab();
    });
    expect(result.current.tabs.some((t) => t.id === tabId)).toBe(false);
  });

  it("skips still-loading text tabs during directory rename so initial open does not get stuck loading", async () => {
    let resolveOpen!: (doc: FileDocument) => void;
    const readFile = vi.fn(
      () =>
        new Promise<FileDocument>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const onFileOpened = vi.fn();
    const runtime = createMockRuntime({ readFile });
    const { result } = renderHook(
      () =>
        useOpenTabs({
          runtime,
          showToast: vi.fn(),
          onFileOpened,
        }),
      { reactStrictMode: true },
    );

    // 1. Start opening `docs/notes.txt` (still `loading: true`).
    act(() => {
      result.current.handleOpenFile({
        name: "notes.txt",
        path: "docs/notes.txt",
        kind: "text",
        isHidden: false,
      });
    });
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(result.current.activeTab.loading).toBe(true);

    // 2. Directory rename while still loading must NOT trigger `syncReadOnlyTabFromDisk`
    //    (which would bump `loadGenByTabRef` and leave the tab stuck `loading: true`).
    act(() => {
      result.current.retargetTabsForRename("docs", {
        name: "notes-dir",
        path: "notes-dir",
        kind: "directory",
        isHidden: false,
      });
    });
    expect(readFile).toHaveBeenCalledTimes(1);

    // 3. Initial open resolves cleanly, clears `loading`, replaces pristine Scratchpad, and notifies `onFileOpened`.
    await act(async () => {
      resolveOpen({
        kind: "text",
        path: "notes-dir/notes.txt",
        version: "v1",
        text: "hello\n",
      });
      await Promise.resolve();
    });
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTab.loading).toBe(false);
    expect(result.current.activeTab.scriptText).toBe("hello\n");
    expect(onFileOpened).toHaveBeenCalledWith("notes-dir/notes.txt");
  });

  it("opens data files as temporary tabs, fires onDataTabOpened once, deduplicates preserving edits, toasts on Cmd+S, and closes without prompting (M4-28)", async () => {
    const readFile = vi.fn(
      async (path: string): Promise<FileDocument> => ({
        kind: "notebook",
        path,
        version: "v1",
        cells: [{ kind: "datascript", text: "from 'other.csv'" }],
      }),
    );
    const writeFile = vi.fn(async (): Promise<WriteResult> => ({
      version: "v2",
    }));
    const createFile = vi.fn();
    const showToast = vi.fn<ShowToast>();
    const onFileOpened = vi.fn();
    const onDataTabOpened = vi.fn();
    const runtime = createMockRuntime({ readFile, writeFile, createFile });

    const { result } = renderHook(
      () =>
        useOpenTabs({
          runtime,
          showToast,
          onFileOpened,
          onDataTabOpened,
        }),
      { reactStrictMode: true },
    );

    // Open a real notebook first so opening a data file creates a new tab without altering the notebook.
    await act(async () => {
      result.current.handleOpenFile(notebookEntry("notebooks/sales.dsnb"));
      await Promise.resolve();
    });
    const notebookTabId = result.current.activeTabId;
    expect(result.current.tabs).toHaveLength(1);
    expect(readFile).toHaveBeenCalledTimes(1);

    // Single-click a data file -> opens a temporary tab, never calls readFile, fires onDataTabOpened once.
    const orders = dataEntry("data/orders.csv");
    act(() => {
      result.current.handleOpenFile(orders);
    });
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(result.current.tabs).toHaveLength(2);
    expect(result.current.activeTab.kind).toBe("data");
    expect(result.current.activeTab.path).toBeNull();
    expect(result.current.activeTab.sourceEntry?.path).toBe("data/orders.csv");
    expect(result.current.activeTab.scriptText).toBe("from 'data/orders.csv'");
    expect(onDataTabOpened).toHaveBeenCalledTimes(1);
    expect(onFileOpened).toHaveBeenCalledWith("data/orders.csv");

    // Notebook tab is completely untouched.
    const notebookTab = result.current.tabs.find((t) => t.id === notebookTabId)!;
    expect(notebookTab.cells).toHaveLength(1);
    expect(notebookTab.cells[0]!.text).toBe("from 'other.csv'");

    // Edit the data tab query -> never queues saves or writes to disk.
    const dataTabId = result.current.activeTabId;
    act(() => {
      result.current.handleScriptChange(
        dataTabId,
        "from 'data/orders.csv' | where amount > 10",
      );
    });
    vi.advanceTimersByTime(1_000);
    expect(writeFile).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();

    // Switch back to notebook, then open the same data file again -> focuses existing tab keeping edits, does NOT fire onDataTabOpened again.
    act(() => {
      result.current.handleSelectTab(notebookTabId);
    });
    expect(result.current.activeTabId).toBe(notebookTabId);
    act(() => {
      result.current.handleOpenFile(orders);
    });
    expect(result.current.tabs).toHaveLength(2);
    expect(result.current.activeTabId).toBe(dataTabId);
    expect(result.current.activeTab.scriptText).toBe(
      "from 'data/orders.csv' | where amount > 10",
    );
    expect(onDataTabOpened).toHaveBeenCalledTimes(1);

    // Cmd/Ctrl+S in a data file tab shows info toast and never calls Save Scratchpad or creates a file.
    const onOpenSaveScratchpad = vi.fn();
    act(() => {
      result.current.handleSaveActiveTab({
        canSaveScratchpad: true,
        onOpenSaveScratchpad,
      });
    });
    expect(showToast).toHaveBeenCalledWith("Data views aren't saved.", "info");
    expect(onOpenSaveScratchpad).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();

    // Closing the edited data file tab closes immediately without opening the discard prompt.
    await act(async () => {
      await result.current.handleCloseTab(dataTabId);
    });
    expect(result.current.pendingDiscardTab).toBeNull();
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTabId).toBe(notebookTabId);
    expect(writeFile).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();

    // Batch close (`Close other tabs`) also closes edited data tabs without keeping them as unsaved.
    act(() => {
      result.current.handleOpenFile(orders);
      result.current.handleScriptChange(
        result.current.activeTabId,
        "from 'data/orders.csv' | take 1",
      );
      result.current.handleSelectTab(notebookTabId);
    });
    expect(result.current.tabs).toHaveLength(2);
    await act(async () => {
      await result.current.handleCloseOtherTabs(notebookTabId);
    });
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTabId).toBe(notebookTabId);
  });

  it("opens Markdown files rendered by default, toggles edit mode, auto-saves and close-flushes, handles read-only and unprobed .md files (M4-27)", async () => {
    const readFile = vi.fn(async (filePath: string): Promise<FileDocument> => {
      if (filePath === ".github/README.md") {
        return {
          kind: "markdown",
          path: filePath,
          version: "v-ro",
          text: "# Hidden doc\n",
          readOnly: true,
          readOnlyReason: "hiddenPath",
        };
      }
      if (filePath === "evicted-binary.md") {
        throw new RuntimeError(
          "bad_request",
          "file `evicted-binary.md` contains NUL bytes and cannot be opened as text",
          { status: 422 },
        );
      }
      return {
        kind: "markdown",
        path: filePath,
        version: "v1",
        text: "# Welcome\n\nInitial notes.\n",
      };
    });
    const writeFile = vi.fn(async () => ({ version: "v2" }));
    const runtime = createMockRuntime({ readFile, writeFile });
    const showToast = vi.fn<ShowToast>();

    const { result } = renderHook(
      () => useTabsWithSnippets(runtime, showToast),
      { reactStrictMode: true },
    );

    // 1. Opening a `.md` file replaces the pristine Scratchpad and opens rendered by default.
    const readme: FileEntry = {
      name: "README.md",
      path: "README.md",
      kind: "markdown",
      isHidden: false,
    };
    await act(async () => {
      result.current.handleOpenFile(readme);
      await Promise.resolve();
    });
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTab.kind).toBe("markdown");
    expect(result.current.activeTab.path).toBe("README.md");
    expect(result.current.activeTab.markdownEditing).toBe(false);
    expect(result.current.activeTab.readOnly).toBe(false);

    // 2. Toggle edit mode on, edit, toggle back off — editing still auto-saves on close flush.
    const mdTabId = result.current.activeTab.id;
    act(() => {
      result.current.handleSetMarkdownEditing(mdTabId, true);
    });
    expect(result.current.activeTab.markdownEditing).toBe(true);

    act(() => {
      result.current.handleScriptChange(mdTabId, "# Welcome\n\nUpdated.\n");
      result.current.handleSetMarkdownEditing(mdTabId, false);
    });
    expect(result.current.activeTab.markdownEditing).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();

    // Closing before debounce flushes the pending save immediately.
    await act(async () => {
      await result.current.handleCloseTab(mdTabId);
    });
    expect(writeFile).toHaveBeenCalledWith(
      "README.md",
      { text: "# Welcome\n\nUpdated.\n" },
      "v1",
    );

    // 3. Read-only hidden `.md` opens read-only, refuses entering edit mode, and never saves.
    await act(async () => {
      result.current.handleOpenFile({
        name: "README.md",
        path: ".github/README.md",
        kind: "markdown",
        isHidden: true,
      });
      await Promise.resolve();
    });
    const roTabId = result.current.activeTab.id;
    expect(result.current.activeTab.kind).toBe("markdown");
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("hiddenPath");
    expect(result.current.saveQueues.has(roTabId)).toBe(false);

    act(() => {
      result.current.handleSetMarkdownEditing(roTabId, true);
      result.current.handleScriptChange(roTabId, "tampered");
    });
    expect(result.current.activeTab.markdownEditing).toBe(false);
    expect(result.current.activeTab.scriptText).toBe("# Hidden doc\n");

    // 4. Unprobed `.md` (`kind: "other", probed: false`) opens in a Markdown tab when valid,
    // and surfaces 422 toast without opening a tab when binary (M4-31 carry-over).
    await act(async () => {
      result.current.handleOpenFile({
        name: "evicted-binary.md",
        path: "evicted-binary.md",
        kind: "other",
        probed: false,
        isHidden: false,
      });
      await Promise.resolve();
    });
    expect(showToast).toHaveBeenCalledWith(
      "file `evicted-binary.md` contains NUL bytes and cannot be opened as text",
      "error",
    );
    expect(result.current.tabs).toHaveLength(1);

    await act(async () => {
      result.current.handleOpenFile({
        name: "cloud.md",
        path: "cloud.md",
        kind: "other",
        probed: false,
        isHidden: false,
      });
      await Promise.resolve();
    });
    expect(result.current.tabs).toHaveLength(2);
    expect(result.current.activeTab.kind).toBe("markdown");
    expect(result.current.activeTab.path).toBe("cloud.md");
    expect(result.current.activeTab.markdownEditing).toBe(false);
  });

  it("focuses opened tabs immediately or after load, and skips focus if user moved focus or load failed (M4-36)", async () => {
    const firstRead = makeDeferred<FileDocument>();
    const secondRead = makeDeferred<FileDocument>();
    const failRead = makeDeferred<FileDocument>();
    const readFile = vi.fn((path: string) => {
      if (path === "sales.dsnb") return firstRead.promise;
      if (path === "moved.dsnb") return secondRead.promise;
      if (path === "broken.dsnb") return failRead.promise;
      throw new Error(`unexpected path: ${path}`);
    });
    const runtime = createMockRuntime({ readFile });
    const showToast = vi.fn();
    const onFocusTabDocument = vi.fn();

    const { result } = renderHook(
      () => useOpenTabs({ runtime, showToast, onFocusTabDocument }),
      { reactStrictMode: true },
    );

    // 1. Open new `.dsnb` with focusDocument=true: does NOT focus until readFile resolves.
    const rowButton = document.createElement("button");
    const otherButton = document.createElement("button");
    document.body.append(rowButton, otherButton);
    try {
      rowButton.focus();
      act(() => {
        result.current.handleOpenFile(notebookEntry("sales.dsnb"), {
          focusDocument: true,
        });
      });
      expect(onFocusTabDocument).not.toHaveBeenCalled();

      await act(async () => {
        firstRead.resolve({
          kind: "notebook",
          path: "sales.dsnb",
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        });
        await Promise.resolve();
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(1);
      expect(onFocusTabDocument.mock.calls[0]![0].path).toBe("sales.dsnb");
      expect(onFocusTabDocument.mock.calls[0]![0].loading).toBe(false);

      // 2. Re-opening an already open tab with focusDocument=true focuses immediately.
      act(() => {
        result.current.handleOpenFile(notebookEntry("sales.dsnb"), {
          focusDocument: true,
        });
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(2);

      // 3. Opening with focusDocument=false does NOT focus.
      act(() => {
        result.current.handleOpenFile(notebookEntry("sales.dsnb"), {
          focusDocument: false,
        });
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(2);

      // 4. Moving focus elsewhere while readFile is in flight cancels focus-on-open.
      rowButton.focus();
      act(() => {
        result.current.handleOpenFile(notebookEntry("moved.dsnb"), {
          focusDocument: true,
        });
      });
      otherButton.focus();
      await act(async () => {
        secondRead.resolve({
          kind: "notebook",
          path: "moved.dsnb",
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        });
        await Promise.resolve();
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(2);

      // 5. Failed load never calls onFocusTabDocument.
      rowButton.focus();
      act(() => {
        result.current.handleOpenFile(notebookEntry("broken.dsnb"), {
          focusDocument: true,
        });
      });
      await act(async () => {
        failRead.reject(new RuntimeError("not_found", "missing"));
        await Promise.resolve();
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(2);
    } finally {
      rowButton.remove();
      otherButton.remove();
    }
  });

  it("transfers focus to loaded document when Enter is pressed on an already-open loading tab, and cancels if focus leaves (M4-36)", async () => {
    const slowNotebookRead = makeDeferred<FileDocument>();
    const slowTextRead = makeDeferred<FileDocument>();
    const cancelledRead = makeDeferred<FileDocument>();
    const failedWhileFocusedRead = makeDeferred<FileDocument>();
    const readFile = vi.fn((path: string) => {
      if (path === "slow.dsnb") return slowNotebookRead.promise;
      if (path === "slow.txt") return slowTextRead.promise;
      if (path === "cancelled.dsnb") return cancelledRead.promise;
      if (path === "fail_focused.dsnb") return failedWhileFocusedRead.promise;
      throw new Error(`unexpected path: ${path}`);
    });
    const runtime = createMockRuntime({ readFile });
    const showToast = vi.fn();

    const rowButton = document.createElement("button");
    const otherButton = document.createElement("button");
    const loadingEl = document.createElement("div");
    loadingEl.dataset.testid = "document-loading";
    loadingEl.tabIndex = -1;
    document.body.append(rowButton, otherButton, loadingEl);

    const onFocusTabDocument = vi.fn((tab: OpenTab) => {
      if (tab.loading) {
        loadingEl.focus();
      }
    });

    const { result } = renderHook(
      () => useOpenTabs({ runtime, showToast, onFocusTabDocument }),
      { reactStrictMode: true },
    );

    try {
      // 1. Space (focusDocument=false) opens `slow.dsnb` in loading state; pressing Enter
      // while readFile is still in flight focuses `document-loading` and arms post-load focus.
      rowButton.focus();
      act(() => {
        result.current.handleOpenFile(notebookEntry("slow.dsnb"), {
          focusDocument: false,
        });
      });
      expect(onFocusTabDocument).not.toHaveBeenCalled();

      act(() => {
        result.current.handleOpenFile(notebookEntry("slow.dsnb"), {
          focusDocument: true,
        });
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(1);
      expect(onFocusTabDocument.mock.calls[0]![0].loading).toBe(true);
      expect(document.activeElement).toBe(loadingEl);

      await act(async () => {
        slowNotebookRead.resolve({
          kind: "notebook",
          path: "slow.dsnb",
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        });
        await Promise.resolve();
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(2);
      expect(onFocusTabDocument.mock.calls[1]![0].path).toBe("slow.dsnb");
      expect(onFocusTabDocument.mock.calls[1]![0].loading).toBe(false);

      // 2. Same flow for a slow text file (`readFile` branch in handleOpenFile).
      rowButton.focus();
      const textEntry: FileEntry = {
        name: "slow.txt",
        path: "slow.txt",
        kind: "text",
        isHidden: false,
      };
      act(() => {
        result.current.handleOpenFile(textEntry, { focusDocument: false });
      });
      act(() => {
        result.current.handleOpenFile(textEntry, { focusDocument: true });
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(3);
      expect(onFocusTabDocument.mock.calls[2]![0].loading).toBe(true);
      expect(document.activeElement).toBe(loadingEl);

      await act(async () => {
        slowTextRead.resolve({
          kind: "text",
          path: "slow.txt",
          version: "v1",
          text: "hello world\n",
        });
        await Promise.resolve();
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(4);
      expect(onFocusTabDocument.mock.calls[3]![0].path).toBe("slow.txt");
      expect(onFocusTabDocument.mock.calls[3]![0].loading).toBe(false);

      // 3. Moving focus away from `document-loading` (including back to the tree row) before
      // readFile resolves cancels the post-load focus transfer.
      rowButton.focus();
      act(() => {
        result.current.handleOpenFile(notebookEntry("cancelled.dsnb"), {
          focusDocument: false,
        });
      });
      act(() => {
        result.current.handleOpenFile(notebookEntry("cancelled.dsnb"), {
          focusDocument: true,
        });
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(5);
      expect(document.activeElement).toBe(loadingEl);

      // User presses Cmd+Shift+E back to the tree row before load finishes.
      rowButton.focus();
      await act(async () => {
        cancelledRead.resolve({
          kind: "notebook",
          path: "cancelled.dsnb",
          version: "v1",
          cells: [{ kind: "datascript", text: "" }],
        });
        await Promise.resolve();
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(5);

      // 4. If load fails while focus is actively on `document-loading`, focus moves to the
      // failed tab's load-error container instead of dropping to `document.body`.
      rowButton.focus();
      act(() => {
        result.current.handleOpenFile(notebookEntry("fail_focused.dsnb"), {
          focusDocument: false,
        });
      });
      act(() => {
        result.current.handleOpenFile(notebookEntry("fail_focused.dsnb"), {
          focusDocument: true,
        });
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(6);
      expect(document.activeElement).toBe(loadingEl);

      await act(async () => {
        failedWhileFocusedRead.reject(new RuntimeError("not_found", "gone"));
        await Promise.resolve();
      });
      expect(onFocusTabDocument).toHaveBeenCalledTimes(7);
      expect(onFocusTabDocument.mock.calls[6]![0].loading).toBe(false);
      expect(onFocusTabDocument.mock.calls[6]![0].loadError).toBe("gone");
    } finally {
      rowButton.remove();
      otherButton.remove();
      loadingEl.remove();
    }
  });

  it("clears stale pendingFocusEditorIdRef on tab select or non-focusing file open", async () => {
    const readFile = vi.fn(
      async (path: string): Promise<FileDocument> => ({
        kind: "script",
        path,
        version: "v1",
        text: "from 'orders.csv'\n",
      }),
    );
    const runtime = createMockRuntime({ readFile });
    const { result } = renderHook(() => useTabsWithSnippets(runtime), {
      reactStrictMode: true,
    });
    const scratchpadId = result.current.activeTab.id;
    const scriptEntry: FileEntry = {
      name: "adhoc.ds",
      path: "adhoc.ds",
      kind: "script",
      isHidden: false,
      version: "v1",
    };

    await act(async () => {
      result.current.handleOpenFile(scriptEntry, { focusDocument: false });
      await Promise.resolve();
    });
    const scriptEditorId = result.current.activeTab.scriptEditorId;

    // Request focus on the not-yet-mounted script editor, then switch back to Scratchpad.
    act(() => {
      result.current.requestEditorFocus(scriptEditorId);
      result.current.handleSelectTab(scratchpadId);
    });

    // Later opening the script without focusDocument (Space / click) must NOT focus on mount.
    act(() => {
      result.current.handleOpenFile(scriptEntry, { focusDocument: false });
    });
    const mockHandle = createMockEditorHandle("from 'orders.csv'\n");
    act(() => {
      result.current.handleRegisterEditorHandle(scriptEditorId, mockHandle);
    });
    expect(mockHandle.focusMock).not.toHaveBeenCalled();

    // Unregister, arm pendingFocusEditorIdRef again, then cancel via handleOpenFile without focusDocument.
    act(() => {
      result.current.handleRegisterEditorHandle(scriptEditorId, null);
      result.current.requestEditorFocus(scriptEditorId);
      result.current.handleOpenFile(scriptEntry, { focusDocument: false });
      result.current.handleRegisterEditorHandle(scriptEditorId, mockHandle);
    });
    expect(mockHandle.focusMock).not.toHaveBeenCalled();
  });

  it("guards large text (>2 MiB), Markdown (>256 KiB), >16 MiB / 413, and large data (>50 MiB) files before fetching or auto-running (M4-29)", async () => {
    const readFile = vi.fn(async (filePath: string): Promise<FileDocument> => {
      if (filePath === "grew-past-cap.txt") {
        throw new RuntimeError(
          "payload_too_large",
          "file `grew-past-cap.txt` exceeds the 16 MiB editable file size limit",
          { status: 413 },
        );
      }
      if (filePath === "big.log") {
        return {
          path: "big.log",
          kind: "text",
          version: "v-log",
          text: "log line 1\n",
        };
      }
      if (filePath === "large.md") {
        return {
          path: "large.md",
          kind: "markdown",
          version: "v-md",
          text: "# Big doc\n",
        };
      }
      throw new Error(`Unexpected readFile(${filePath})`);
    });
    const runtime = createMockRuntime({ readFile });
    const showToast = vi.fn();
    const onDataTabOpened = vi.fn();

    const { result } = renderHook(
      () => useOpenTabs({ runtime, showToast, onDataTabOpened }),
      { reactStrictMode: true },
    );

    // 1. Text file > 2 MiB warns before calling `readFile`, then opens read-only when confirmed.
    act(() => {
      result.current.handleOpenFile({
        name: "big.log",
        path: "big.log",
        kind: "text",
        sizeBytes: 3 * 1024 * 1024,
        isHidden: false,
      });
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(result.current.activeTab.largeFileGate).toEqual({
      kind: "confirm_open",
      fileKind: "text",
      sizeBytes: 3 * 1024 * 1024,
      thresholdBytes: 2 * 1024 * 1024,
    });

    const logTabId = result.current.activeTab.id;
    await act(async () => {
      result.current.handleConfirmOpenLargeFile(logTabId, { readOnly: true });
      await Promise.resolve();
    });
    expect(readFile).toHaveBeenCalledWith("big.log");
    expect(result.current.activeTab.largeFileGate).toBeNull();
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("largeFile");
    expect(result.current.saveQueues.has(logTabId)).toBe(false);

    // 2. Markdown file > 256 KiB warns before calling `readFile`, and "Open as plain text" opens read-only text.
    act(() => {
      result.current.handleOpenFile({
        name: "large.md",
        path: "large.md",
        kind: "markdown",
        sizeBytes: 400 * 1024,
        isHidden: false,
      });
    });
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(result.current.activeTab.largeFileGate).toEqual({
      kind: "confirm_open",
      fileKind: "markdown",
      sizeBytes: 400 * 1024,
      thresholdBytes: 256 * 1024,
    });

    const mdTabId = result.current.activeTab.id;
    await act(async () => {
      result.current.handleConfirmOpenLargeFile(mdTabId, {
        asPlainText: true,
        readOnly: true,
      });
      await Promise.resolve();
    });
    expect(readFile).toHaveBeenCalledWith("large.md");
    expect(result.current.activeTab.kind).toBe("text");
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("largeMarkdown");

    // 3. File > 16 MiB shows `too_large` pre-fetch without calling `readFile` and closes without prompting.
    act(() => {
      result.current.handleOpenFile({
        name: "giant.txt",
        path: "giant.txt",
        kind: "text",
        sizeBytes: 17 * 1024 * 1024,
        isHidden: false,
      });
    });
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(result.current.activeTab.largeFileGate).toEqual({
      kind: "too_large",
      sizeBytes: 17 * 1024 * 1024,
      maxBytes: 16 * 1024 * 1024,
    });
    const giantTabId = result.current.activeTab.id;
    await act(async () => {
      await result.current.handleCloseTab(giantTabId);
    });
    expect(result.current.pendingDiscardTab).toBeNull();
    expect(result.current.tabs.some((t) => t.id === giantTabId)).toBe(false);

    // 4. Stale listing (`sizeBytes: 100`) that returns HTTP 413 transitions cleanly into `too_large`
    // without carrying over the stale `sizeBytes: 100` or showing a generic toast.
    await act(async () => {
      result.current.handleOpenFile({
        name: "grew-past-cap.txt",
        path: "grew-past-cap.txt",
        kind: "text",
        sizeBytes: 100,
        isHidden: false,
      });
      await Promise.resolve();
    });
    expect(result.current.activeTab.path).toBe("grew-past-cap.txt");
    expect(result.current.activeTab.largeFileGate).toEqual({
      kind: "too_large",
      maxBytes: 16 * 1024 * 1024,
      serverMessage:
        "file `grew-past-cap.txt` exceeds the 16 MiB editable file size limit",
    });
    expect(showToast).not.toHaveBeenCalled();

    // 5. Data file > 50 MiB opens temporary tab with `largeDataWarningBytes` and skips auto-run.
    act(() => {
      result.current.handleOpenFile({
        name: "huge.csv",
        path: "huge.csv",
        kind: "data",
        sizeBytes: 60 * 1024 * 1024,
        isHidden: false,
      });
    });
    expect(onDataTabOpened).not.toHaveBeenCalled();
    expect(result.current.activeTab.kind).toBe("data");
    expect(result.current.activeTab.largeDataWarningBytes).toBe(
      60 * 1024 * 1024,
    );

    const dataTabId = result.current.activeTab.id;
    act(() => {
      result.current.handleDismissLargeDataWarning(dataTabId);
    });
    expect(result.current.activeTab.largeDataWarningBytes).toBeUndefined();
  });

  it("guards syncReadOnlyTabFromDisk, renames, cell mutations, and snippet insertion on gated and large read-only tabs (M4-29)", async () => {
    const readFile = vi.fn(async (filePath: string): Promise<FileDocument> => {
      if (filePath === "docs/large.md") {
        return {
          path: "docs/large.md",
          kind: "markdown",
          version: "v-md",
          text: "# Large markdown\n",
          readOnly: false,
        };
      }
      return {
        path: filePath,
        kind: "text",
        version: "v-txt",
        text: "text\n",
        readOnly: false,
      };
    });
    const runtime = createMockRuntime({ readFile });
    const showToast = vi.fn();

    const { result } = renderHook(
      () => useTabsWithSnippets(runtime, showToast),
      { reactStrictMode: true },
    );

    // Populate the cell clipboard from the initial scratchpad so paste can be tested on a gated notebook.
    const scratchpadId = result.current.activeTab.id;
    const scratchCellId = result.current.activeTab.cells[0]!.id;
    act(() => {
      result.current.handleCellChange(scratchpadId, scratchCellId, "1 + 1");
      result.current.handleCopyCell(scratchpadId, scratchCellId);
    });

    // 1. Gated `.dsnb` tab (`confirm_open`): cell edits, add/paste cell, and snippet insertion are no-ops.
    act(() => {
      result.current.handleOpenFile({
        name: "big.dsnb",
        path: "big.dsnb",
        kind: "notebook",
        sizeBytes: 3 * 1024 * 1024,
        isHidden: false,
      });
    });
    const gatedNbId = result.current.activeTab.id;
    expect(result.current.activeTab.largeFileGate?.kind).toBe("confirm_open");

    act(() => {
      expect(result.current.handleAddCell(gatedNbId, "datascript")).toBeNull();
      expect(result.current.handlePasteCell(gatedNbId)).toBeNull();
      result.current.handleInsertHostTable("orders");
      result.current.handlePreviewSelectedSource({
        kind: "table",
        name: "orders",
      });
    });
    const gatedNb = result.current.tabs.find((t) => t.id === gatedNbId)!;
    expect(gatedNb.cells).toEqual([]);
    expect(gatedNb.largeFileGate?.kind).toBe("confirm_open");
    expect(readFile).not.toHaveBeenCalled();

    // 2. Gated `.ds` tab (`confirm_open`): snippet insertion / runSourceQuery do not mutate `scriptText`,
    // and kind-changing rename (`big.ds` -> `big.dsnb`) updates kind + gate in place without fetching.
    act(() => {
      result.current.handleOpenFile({
        name: "big.ds",
        path: "big.ds",
        kind: "script",
        sizeBytes: 3 * 1024 * 1024,
        isHidden: false,
      });
    });
    const gatedScriptId = result.current.activeTab.id;
    act(() => {
      result.current.handleInsertHostTable("orders");
      result.current.handlePreviewSelectedSource({
        kind: "table",
        name: "orders",
      });
    });
    expect(
      result.current.tabs.find((t) => t.id === gatedScriptId)!.scriptText,
    ).toBe("");

    act(() => {
      result.current.retargetTabsForRename("big.ds", {
        name: "big-renamed.dsnb",
        path: "big-renamed.dsnb",
        kind: "notebook",
        isHidden: false,
      });
    });
    const renamedScript = result.current.tabs.find(
      (t) => t.id === gatedScriptId,
    )!;
    expect(renamedScript.kind).toBe("notebook");
    expect(renamedScript.path).toBe("big-renamed.dsnb");
    expect(renamedScript.title).toBe("big-renamed.dsnb");
    expect(renamedScript.largeFileGate).toEqual({
      kind: "confirm_open",
      fileKind: "notebook",
      sizeBytes: 3 * 1024 * 1024,
      thresholdBytes: 2 * 1024 * 1024,
    });
    expect(readFile).not.toHaveBeenCalled();

    // 3. `too_large` `.ds` -> `.dsnb` rename preserves `too_large` gate and `sizeBytes` without fetching.
    act(() => {
      result.current.handleOpenFile({
        name: "huge.ds",
        path: "huge.ds",
        kind: "script",
        sizeBytes: 18 * 1024 * 1024,
        isHidden: false,
      });
    });
    const tooLargeId = result.current.activeTab.id;
    act(() => {
      result.current.retargetTabsForRename("huge.ds", {
        name: "huge.dsnb",
        path: "huge.dsnb",
        kind: "notebook",
        isHidden: false,
      });
    });
    const renamedTooLarge = result.current.tabs.find(
      (t) => t.id === tooLargeId,
    )!;
    expect(renamedTooLarge.kind).toBe("notebook");
    expect(renamedTooLarge.path).toBe("huge.dsnb");
    expect(renamedTooLarge.largeFileGate).toEqual({
      kind: "too_large",
      sizeBytes: 18 * 1024 * 1024,
      maxBytes: 16 * 1024 * 1024,
    });
    expect(readFile).not.toHaveBeenCalled();

    // 4. Direct `syncReadOnlyTabFromDisk` call on gated or large plain-text Markdown tabs early-returns
    // without calling `readFile`, and single-file rename of `docs/large.md` -> `docs/large2.md`
    // keeps plain-text read-only mode instead of switching back to rendered Markdown.
    act(() => {
      result.current.handleOpenFile({
        name: "large.md",
        path: "docs/large.md",
        kind: "markdown",
        sizeBytes: 400 * 1024,
        isHidden: false,
      });
    });
    const largeMdId = result.current.activeTab.id;
    await act(async () => {
      await result.current.syncReadOnlyTabFromDisk(largeMdId, "docs/large.md", {
        allowWritable: true,
      });
    });
    expect(readFile).not.toHaveBeenCalled();

    await act(async () => {
      result.current.handleConfirmOpenLargeFile(largeMdId, {
        asPlainText: true,
        readOnly: true,
      });
      await Promise.resolve();
    });
    expect(readFile).toHaveBeenCalledTimes(1);
    readFile.mockClear();

    await act(async () => {
      await result.current.syncReadOnlyTabFromDisk(largeMdId, "docs/large.md", {
        allowWritable: true,
      });
    });
    expect(readFile).not.toHaveBeenCalled();

    act(() => {
      result.current.retargetTabsForRename("docs/large.md", {
        name: "large2.md",
        path: "docs/large2.md",
        kind: "markdown",
        isHidden: false,
      });
    });
    expect(readFile).not.toHaveBeenCalled();
    const renamedMd = result.current.tabs.find((t) => t.id === largeMdId)!;
    expect(renamedMd.path).toBe("docs/large2.md");
    expect(renamedMd.title).toBe("large2.md");
    expect(renamedMd.kind).toBe("text");
    expect(renamedMd.readOnly).toBe(true);
    expect(renamedMd.readOnlyReason).toBe("largeMarkdown");
    expect(result.current.saveQueues.has(largeMdId)).toBe(false);
  });

  it("re-evaluates responsiveness thresholds on Check again for too_large files before fetching (M4-29)", async () => {
    const entriesByDir = new Map<string, FileEntry[]>([
      [
        "docs",
        [
          {
            name: "handbook.md",
            path: "docs/handbook.md",
            kind: "markdown",
            sizeBytes: 18 * 1024 * 1024,
            isHidden: false,
          },
        ],
      ],
      [
        "",
        [
          {
            name: "server.log",
            path: "server.log",
            kind: "text",
            sizeBytes: 10 * 1024 * 1024,
            isHidden: false,
          },
        ],
      ],
    ]);
    const listFiles = vi.fn(
      async (dir = ""): Promise<FileEntry[]> => entriesByDir.get(dir) ?? [],
    );
    const readFile = vi.fn(async (filePath: string): Promise<FileDocument> => {
      if (filePath === "fallback.md") {
        return {
          path: "fallback.md",
          kind: "markdown",
          version: "v-fallback",
          text: "# Heading\n" + "a".repeat(300 * 1024),
        };
      }
      return {
        path: filePath,
        kind: "text",
        version: "v-small",
        text: "trimmed\n",
      };
    });
    const runtime = createMockRuntime({ listFiles, readFile });
    const showToast = vi.fn<ShowToast>();
    const onFileOpened = vi.fn();

    const { result } = renderHook(
      () => useOpenTabs({ runtime, showToast, onFileOpened }),
      { reactStrictMode: true },
    );

    // 1. Open >16 MiB Markdown file (`docs/handbook.md`), still >16 MiB on first Check again (25 MiB -> 18 MiB).
    act(() => {
      result.current.handleOpenFile({
        name: "handbook.md",
        path: "docs/handbook.md",
        kind: "markdown",
        sizeBytes: 25 * 1024 * 1024,
        isHidden: false,
      });
    });
    const mdTabId = result.current.activeTab.id;
    expect(result.current.activeTab.largeFileGate).toEqual({
      kind: "too_large",
      sizeBytes: 25 * 1024 * 1024,
      maxBytes: 16 * 1024 * 1024,
    });

    await act(async () => {
      result.current.handleRecheckTooLargeFile(mdTabId);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listFiles).toHaveBeenCalledWith("docs", { includeHidden: true });
    expect(readFile).not.toHaveBeenCalled();
    expect(result.current.activeTab.largeFileGate).toEqual({
      kind: "too_large",
      sizeBytes: 18 * 1024 * 1024,
      maxBytes: 16 * 1024 * 1024,
    });

    // 2. Trim `docs/handbook.md` to 4 MiB (> 256 KiB Markdown warning, < 16 MiB cap) and click Check again:
    // transitions to `confirm_open` WITHOUT calling `readFile` or rendering Markdown.
    entriesByDir.set("docs", [
      {
        name: "handbook.md",
        path: "docs/handbook.md",
        kind: "markdown",
        sizeBytes: 4 * 1024 * 1024,
        isHidden: false,
      },
    ]);
    await act(async () => {
      result.current.handleRecheckTooLargeFile(mdTabId);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(result.current.activeTab.loading).toBe(false);
    expect(result.current.activeTab.largeFileGate).toEqual({
      kind: "confirm_open",
      fileKind: "markdown",
      sizeBytes: 4 * 1024 * 1024,
      thresholdBytes: 256 * 1024,
    });

    // 3. Trim a >16 MiB `.log` file to 10 MiB (> 2 MiB text warning, < 16 MiB cap) and click Check again:
    // transitions to `confirm_open` WITHOUT calling `readFile` or mounting a writable editor.
    act(() => {
      result.current.handleOpenFile({
        name: "server.log",
        path: "server.log",
        kind: "text",
        sizeBytes: 20 * 1024 * 1024,
        isHidden: false,
      });
    });
    const logTabId = result.current.activeTab.id;
    await act(async () => {
      result.current.handleRecheckTooLargeFile(logTabId);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listFiles).toHaveBeenCalledWith("", { includeHidden: true });
    expect(readFile).not.toHaveBeenCalled();
    expect(result.current.activeTab.largeFileGate).toEqual({
      kind: "confirm_open",
      fileKind: "text",
      sizeBytes: 10 * 1024 * 1024,
      thresholdBytes: 2 * 1024 * 1024,
    });
    expect(result.current.saveQueues.has(logTabId)).toBe(false);

    // 4. Fallback when `listFiles` doesn't return the entry: `readFile` payload size is still guarded
    // so a >256 KiB `.md` doc transitions to `confirm_open` instead of rendering immediately.
    act(() => {
      result.current.handleOpenFile({
        name: "fallback.md",
        path: "fallback.md",
        kind: "markdown",
        sizeBytes: 19 * 1024 * 1024,
        isHidden: false,
      });
    });
    const fallbackTabId = result.current.activeTab.id;
    await act(async () => {
      result.current.handleRecheckTooLargeFile(fallbackTabId);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFile).toHaveBeenCalledWith("fallback.md");
    expect(result.current.activeTab.largeFileGate).toEqual({
      kind: "confirm_open",
      fileKind: "markdown",
      sizeBytes: 10 + 300 * 1024,
      thresholdBytes: 256 * 1024,
    });
    expect(result.current.activeTab.scriptText).toBe("");
    expect(result.current.saveQueues.has(fallbackTabId)).toBe(false);

    // 5. Trimming below warning threshold opens cleanly via `readFile` and notifies `onFileOpened`.
    entriesByDir.set("", [
      {
        name: "small-now.txt",
        path: "small-now.txt",
        kind: "text",
        sizeBytes: 8,
        isHidden: false,
      },
    ]);
    act(() => {
      result.current.handleOpenFile({
        name: "small-now.txt",
        path: "small-now.txt",
        kind: "text",
        sizeBytes: 17 * 1024 * 1024,
        isHidden: false,
      });
    });
    const smallTabId = result.current.activeTab.id;
    await act(async () => {
      result.current.handleRecheckTooLargeFile(smallTabId);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFile).toHaveBeenCalledWith("small-now.txt");
    expect(result.current.activeTab.largeFileGate).toBeNull();
    expect(result.current.activeTab.scriptText).toBe("trimmed\n");
    expect(onFileOpened).toHaveBeenCalledWith("small-now.txt");
  });

  it("retries confirmed large text/Markdown fetches on concurrent ancestor-folder rename (resolution and 404 rejection) (M4-29)", async () => {
    let resolveStaleLog!: (doc: FileDocument) => void;
    let rejectStaleMd!: (err: unknown) => void;
    const readFile = vi.fn((filePath: string): Promise<FileDocument> => {
      if (filePath === "docs/big.log") {
        return new Promise<FileDocument>((resolve) => {
          resolveStaleLog = resolve;
        });
      }
      if (filePath === "archive/big.log") {
        return Promise.resolve<FileDocument>({
          kind: "text",
          path: "archive/big.log",
          version: "v-archive-log",
          text: "fresh archive log\n",
        });
      }
      if (filePath === "notes/handbook.md") {
        return new Promise<FileDocument>((_resolve, reject) => {
          rejectStaleMd = reject;
        });
      }
      if (filePath === "renamed-notes/handbook.md") {
        return Promise.resolve<FileDocument>({
          kind: "markdown",
          path: "renamed-notes/handbook.md",
          version: "v-renamed-md",
          text: "# Renamed handbook\n",
        });
      }
      throw new Error(`Unexpected readFile(${filePath})`);
    });
    const writeFile = vi.fn(async () => ({ version: "v2" }));
    const onFileOpened = vi.fn();
    const runtime = createMockRuntime({ readFile, writeFile });

    const { result } = renderHook(
      () =>
        useOpenTabs({
          runtime,
          showToast: vi.fn(),
          onFileOpened,
        }),
      { reactStrictMode: true },
    );

    // 1. Confirmed large text fetch resolves AFTER ancestor folder `docs` -> `archive` rename:
    // must retry `archive/big.log`, preserve `tab.path`, and attach `FileSaveQueue` to `archive/big.log`.
    act(() => {
      result.current.handleOpenFile({
        name: "big.log",
        path: "docs/big.log",
        kind: "text",
        sizeBytes: 3 * 1024 * 1024,
        isHidden: false,
      });
    });
    const logTabId = result.current.activeTab.id;
    act(() => {
      result.current.handleConfirmOpenLargeFile(logTabId);
    });
    expect(readFile).toHaveBeenCalledWith("docs/big.log");

    act(() => {
      result.current.retargetTabsForRename("docs", {
        name: "archive",
        path: "archive",
        kind: "directory",
        isHidden: false,
      });
    });
    expect(result.current.activeTab.path).toBe("archive/big.log");

    await act(async () => {
      resolveStaleLog({
        kind: "text",
        path: "docs/big.log",
        version: "v-stale",
        text: "stale pre-rename\n",
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFile).toHaveBeenCalledWith("archive/big.log");
    expect(result.current.activeTab.path).toBe("archive/big.log");
    expect(result.current.activeTab.scriptText).toBe("fresh archive log\n");
    expect(onFileOpened).toHaveBeenCalledWith("archive/big.log");

    act(() => {
      result.current.handleScriptChange(logTabId, "edited in archive\n");
    });
    await act(async () => {
      await result.current.saveQueues.get(logTabId)?.flush();
    });
    expect(writeFile).toHaveBeenCalledWith(
      "archive/big.log",
      { text: "edited in archive\n" },
      "v-archive-log",
    );

    // 2. Confirmed large Markdown ("Open as plain text") rejects with 404 AFTER ancestor folder
    // `notes` -> `renamed-notes` rename: must retry `renamed-notes/handbook.md` preserving options.
    act(() => {
      result.current.handleOpenFile({
        name: "handbook.md",
        path: "notes/handbook.md",
        kind: "markdown",
        sizeBytes: 400 * 1024,
        isHidden: false,
      });
    });
    const mdTabId = result.current.activeTab.id;
    act(() => {
      result.current.handleConfirmOpenLargeFile(mdTabId, {
        asPlainText: true,
        readOnly: true,
      });
    });
    expect(readFile).toHaveBeenCalledWith("notes/handbook.md");

    act(() => {
      result.current.retargetTabsForRename("notes", {
        name: "renamed-notes",
        path: "renamed-notes",
        kind: "directory",
        isHidden: false,
      });
    });
    expect(result.current.activeTab.path).toBe("renamed-notes/handbook.md");

    await act(async () => {
      rejectStaleMd(
        new RuntimeError("not_found", "file `notes/handbook.md` not found", {
          status: 404,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFile).toHaveBeenCalledWith("renamed-notes/handbook.md");
    expect(result.current.activeTab.loadError).toBeNull();
    expect(result.current.activeTab.path).toBe("renamed-notes/handbook.md");
    expect(result.current.activeTab.kind).toBe("text");
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("largeMarkdown");
    expect(result.current.activeTab.scriptText).toBe("# Renamed handbook\n");
    expect(onFileOpened).toHaveBeenCalledWith("renamed-notes/handbook.md");
  });

  it("preserves large-file confirmation options and size guards across handleRetryLoad and gives unprobed huge .md files a markdown icon", async () => {
    let mdAttempts = 0;
    let logAttempts = 0;
    let hugeAttempts = 0;
    const readFile = vi.fn(async (filePath: string): Promise<FileDocument> => {
      if (filePath === "big.md") {
        mdAttempts += 1;
        if (mdAttempts === 1) {
          throw new RuntimeError("network", "transient timeout");
        }
        return {
          kind: "markdown",
          path: "big.md",
          version: `v-${mdAttempts}`,
          text: "# Big doc\n",
        };
      }
      if (filePath === "big.log") {
        logAttempts += 1;
        return {
          kind: "text",
          path: "big.log",
          version: `v-${logAttempts}`,
          text: `log-${logAttempts}\n`,
        };
      }
      if (filePath === "huge.md") {
        hugeAttempts += 1;
        if (hugeAttempts === 1) {
          throw new RuntimeError("not_found", "file `huge.md` not found", {
            status: 404,
          });
        }
        return {
          kind: "markdown",
          path: "huge.md",
          version: "v-shrunk",
          text: "# ".repeat(160 * 1024), // ~320 KiB -> above 256 KiB Markdown warning
        };
      }
      throw new Error(`Unexpected readFile(${filePath})`);
    });
    const listFiles = vi.fn(async () => []);
    const runtime = createMockRuntime({ readFile, listFiles });
    const { result } = renderHook(
      () =>
        useOpenTabs({
          runtime,
          showToast: vi.fn(),
        }),
      { reactStrictMode: true },
    );

    // 1. Confirmed "Open as plain text" hits transient failure -> Retry preserves plain-text read-only mode.
    act(() => {
      result.current.handleOpenFile({
        name: "big.md",
        path: "big.md",
        kind: "markdown",
        sizeBytes: 400 * 1024,
        isHidden: false,
      });
    });
    const mdTabId = result.current.activeTab.id;
    await act(async () => {
      result.current.handleConfirmOpenLargeFile(mdTabId, {
        asPlainText: true,
        readOnly: true,
      });
      await Promise.resolve();
    });
    expect(result.current.activeTab.loadError).toContain("transient timeout");

    await act(async () => {
      result.current.handleRetryLoad(mdTabId);
      await Promise.resolve();
    });
    expect(result.current.activeTab.loadError).toBeNull();
    expect(result.current.activeTab.kind).toBe("text");
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("largeMarkdown");
    expect(result.current.saveQueues.get(mdTabId)).toBeUndefined();

    // After external removal of that plain-text Markdown tab, Retry still keeps plain-text read-only mode.
    act(() => {
      result.current.markReadOnlyTabRemoved(mdTabId, "big.md");
    });
    expect(result.current.activeTab.loadError).toContain("removed from disk");
    await act(async () => {
      result.current.handleRetryLoad(mdTabId);
      await Promise.resolve();
    });
    expect(result.current.activeTab.loadError).toBeNull();
    expect(result.current.activeTab.kind).toBe("text");
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("largeMarkdown");
    expect(result.current.saveQueues.get(mdTabId)).toBeUndefined();

    // 2. Large text opened read-only -> externally removed -> Retry stays read-only with no save queue.
    act(() => {
      result.current.handleOpenFile({
        name: "big.log",
        path: "big.log",
        kind: "text",
        sizeBytes: 3 * 1024 * 1024,
        isHidden: false,
      });
    });
    const logTabId = result.current.activeTab.id;
    await act(async () => {
      result.current.handleConfirmOpenLargeFile(logTabId, { readOnly: true });
      await Promise.resolve();
    });
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("largeFile");

    act(() => {
      result.current.markReadOnlyTabRemoved(logTabId, "big.log");
    });
    await act(async () => {
      result.current.handleRetryLoad(logTabId);
      await Promise.resolve();
    });
    expect(result.current.activeTab.loadError).toBeNull();
    expect(result.current.activeTab.readOnly).toBe(true);
    expect(result.current.activeTab.readOnlyReason).toBe("largeFile");
    expect(result.current.activeTab.scriptText).toBe("log-2\n");
    expect(result.current.saveQueues.get(logTabId)).toBeUndefined();

    // 3. Unprobed huge `.md` (> 16 MiB) uses `markdown` tab kind; Check again -> 404 -> file returns
    // in warning band -> Retry enforces `guardLoadedSize` and shows the warning card instead of rendering.
    act(() => {
      result.current.handleOpenFile({
        name: "huge.md",
        path: "huge.md",
        kind: "other",
        probed: false,
        sizeBytes: 18 * 1024 * 1024,
        isHidden: false,
      });
    });
    const hugeTabId = result.current.activeTab.id;
    expect(result.current.activeTab.kind).toBe("markdown");
    expect(result.current.activeTab.largeFileGate?.kind).toBe("too_large");

    await act(async () => {
      result.current.handleRecheckTooLargeFile(hugeTabId);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.activeTab.loadError).toContain("not found");

    await act(async () => {
      result.current.handleRetryLoad(hugeTabId);
      await Promise.resolve();
    });
    expect(result.current.activeTab.loadError).toBeNull();
    expect(result.current.activeTab.largeFileGate).toMatchObject({
      kind: "confirm_open",
      fileKind: "markdown",
    });
  });
});
