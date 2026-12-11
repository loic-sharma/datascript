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
});
