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
    act(() => {
      result.current.handleNewScratchpad();
      const scratchId = result.current.activeTabIdRef.current;
      expect(scratchId).not.toBe(tabA.id);
      expect(scratchId).not.toBe(tabB.id);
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
    const writeDeferred = makeDeferred<WriteResult>();
    const writeFile = vi.fn(() => writeDeferred.promise);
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

    let closePromise!: Promise<void>;
    act(() => {
      closePromise = result.current.handleCloseTab(tabId);
    });
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Re-selecting the tab while the flush is in flight cancels the pending close.
    act(() => {
      result.current.handleSelectTab(tabId);
    });

    await act(async () => {
      writeDeferred.resolve({ version: "v2" });
      await closePromise;
    });

    expect(result.current.tabs.some((t) => t.id === tabId)).toBe(true);
    expect(result.current.activeTab.saveState?.version).toBe("v2");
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

    // Enqueue a debounced edit without letting the 500ms timer fire.
    act(() => {
      result.current.handleCellChange(
        tabId,
        cellId,
        "from 'orders.csv' | take 5",
      );
    });
    expect(writeFile).not.toHaveBeenCalled();

    // Unmounting must flush the pending debounced edit instead of silently dropping it.
    unmount();

    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith(
      "sales.dsnb",
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv' | take 5" }],
      },
      "v1",
    );

    // Resolving the flush after unmount must dispose the queue cleanly without throwing.
    await act(async () => {
      writeDeferred.resolve({ version: "v2" });
      await Promise.resolve();
    });
    expect(result.current.saveQueues.has(tabId)).toBe(false);
  });

  it("does not re-flush a conflicted queue on unmount", async () => {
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
    act(() => {
      result.current.handleScriptChange(tabId, "from 'b.csv'");
    });
    await act(async () => {
      await result.current.saveQueues.get(tabId)!.flush();
    });

    expect(result.current.activeTab.saveState?.status).toBe("conflict");
    expect(writeFile).toHaveBeenCalledTimes(1);

    unmount();
    expect(writeFile).toHaveBeenCalledTimes(1);
  });

  it("wires beforeunload/pagehide unload protection with active-tab priority and cleans up listeners on unmount", async () => {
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

    // After unmount, beforeunload listener is removed so it no longer prevents default.
    unmount();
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
});
