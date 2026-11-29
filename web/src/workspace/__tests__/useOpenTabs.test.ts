import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileSaveQueue,
  RuntimeError,
  type Cell,
  type FileDocument,
  type FileDocumentInput,
  type WriteResult,
} from "../../runtime/index.ts";
import {
  applyAddCell,
  applyCellChange,
  applyDeleteCell,
  cellsEqual,
  createScratchpadTab,
  findSnippetTargetCell,
  isPristineScratchpad,
  selectNextActiveTabOnClose,
  type PendingDiscardTab,
} from "../tabHelpers.ts";
import type { OpenTab } from "../types.ts";
import { convertScratchpadToFile, requestTabClose } from "../useOpenTabs.ts";

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeNotebookTab(overrides: Partial<OpenTab> = {}): OpenTab {
  return {
    id: "tab-1",
    kind: "notebook",
    path: "notebooks/sales.dsnb",
    title: "sales.dsnb",
    loading: false,
    loadError: null,
    cells: [{ id: "c1", kind: "datascript", text: "from 'orders.csv'" }],
    scriptText: "",
    scriptEditorId: "script-1",
    activeCellId: "c1",
    quickPreviewDismissed: true,
    saveState: null,
    ...overrides,
  };
}

describe("tabHelpers", () => {
  it("identifies pristine vs modified Scratchpads", () => {
    const scratch = createScratchpadTab();
    expect(isPristineScratchpad(scratch)).toBe(true);

    const withText: OpenTab = {
      ...scratch,
      cells: [{ ...scratch.cells[0]!, text: "from 'a.csv'" }],
    };
    expect(isPristineScratchpad(withText)).toBe(false);

    const saved = makeNotebookTab({
      cells: [{ id: "c1", kind: "datascript", text: "" }],
    });
    expect(isPristineScratchpad(saved)).toBe(false);
  });

  it("compares cell lists by kind and text", () => {
    const a: Cell[] = [
      { kind: "markdown", text: "# Hi" },
      { kind: "datascript", text: "from 'a.csv'" },
    ];
    expect(cellsEqual(a, [...a])).toBe(true);
    expect(
      cellsEqual(a, [
        { kind: "markdown", text: "# Hi" },
        { kind: "datascript", text: "from 'b.csv'" },
      ]),
    ).toBe(false);
    expect(cellsEqual(a, a.slice(0, 1))).toBe(false);
  });

  it("applies cell change, insertion, and deletion with active-cell fallback", () => {
    const initial = [
      { id: "c1", kind: "markdown" as const, text: "# Title" },
      { id: "c2", kind: "datascript" as const, text: "from 'a.csv'" },
    ];

    const changed = applyCellChange(initial, "c2", "from 'b.csv'");
    expect(changed[1]!.text).toBe("from 'b.csv'");

    const { nextCells: added, newCell } = applyAddCell(
      changed,
      "datascript",
      0,
    );
    expect(added.map((c) => c.id)).toEqual(["c1", newCell.id, "c2"]);

    const deleted = applyDeleteCell(added, newCell.id, newCell.id);
    expect(deleted?.nextCells.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(deleted?.nextActiveCellId).toBe("c2");

    // Deleting a non-active cell keeps the current active cell unchanged.
    const deletedInactive = applyDeleteCell(
      deleted!.nextCells,
      "c2",
      "c1",
    );
    expect(deletedInactive?.nextCells.map((c) => c.id)).toEqual(["c2"]);
    expect(deletedInactive?.nextActiveCellId).toBe("c2");

    // Deleting the last remaining cell clears activeCellId to null.
    const deletedLast = applyDeleteCell(
      deletedInactive!.nextCells,
      "c2",
      "c2",
    );
    expect(deletedLast?.nextCells).toEqual([]);
    expect(deletedLast?.nextActiveCellId).toBeNull();

    // Deleting a non-existent cell returns null.
    expect(applyDeleteCell(added, "c1", "missing")).toBeNull();
  });

  it("selects the next active tab on close", () => {
    const t1 = makeNotebookTab({ id: "t1" });
    const t2 = makeNotebookTab({ id: "t2" });
    const t3 = makeNotebookTab({ id: "t3" });

    // Closing inactive tab leaves active tab unchanged.
    expect(selectNextActiveTabOnClose([t1, t2, t3], 0, "t2")).toBe("t2");
    // Closing active middle tab activates the neighbor at the same index.
    expect(selectNextActiveTabOnClose([t1, t2, t3], 1, "t2")).toBe("t3");
    // Closing active last tab activates the new last tab.
    expect(selectNextActiveTabOnClose([t1, t2, t3], 2, "t3")).toBe("t2");
    // Closing the only tab returns null (caller creates a fresh Scratchpad).
    expect(selectNextActiveTabOnClose([t1], 0, "t1")).toBeNull();
  });

  it("chooses the active DataScript cell or falls back to the last DataScript cell", () => {
    const tab = makeNotebookTab({
      cells: [
        { id: "c1", kind: "datascript", text: "first" },
        { id: "c2", kind: "markdown", text: "prose" },
        { id: "c3", kind: "datascript", text: "last" },
      ],
      activeCellId: "c1",
    });
    expect(findSnippetTargetCell(tab)?.id).toBe("c1");

    // When active cell is markdown, fall back to the last DataScript cell.
    expect(
      findSnippetTargetCell({ ...tab, activeCellId: "c2" })?.id,
    ).toBe("c3");

    // When no DataScript cell exists, returns undefined.
    const mdOnly = makeNotebookTab({
      cells: [{ id: "m1", kind: "markdown", text: "only prose" }],
      activeCellId: "m1",
    });
    expect(findSnippetTargetCell(mdOnly)).toBeUndefined();
  });
});

describe("requestTabClose", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("prompts to discard a dirty Scratchpad or a tab with autoSaveInitError", async () => {
    const scratch = createScratchpadTab();
    const dirtyScratch: OpenTab = {
      ...scratch,
      cells: [{ ...scratch.cells[0]!, text: "from 'a.csv'" }],
    };
    const initErrTab = makeNotebookTab({
      id: "tab-err",
      autoSaveInitError: "read failed",
    });

    const pending: Array<PendingDiscardTab | null> = [];
    const closeTabImmediately = vi.fn();

    const baseDeps = {
      getTabs: () => [dirtyScratch, initErrTab],
      saveQueues: { get: () => undefined },
      closingTabIds: new Set<string>(),
      setPendingDiscardTab: (p: PendingDiscardTab | null) => pending.push(p),
      closeTabImmediately,
      activateTab: vi.fn(),
      scrollTabToTop: vi.fn(),
      showToast: vi.fn(),
    };

    await requestTabClose(dirtyScratch.id, baseDeps);
    await requestTabClose(initErrTab.id, baseDeps);

    expect(closeTabImmediately).not.toHaveBeenCalled();
    expect(pending).toEqual([
      { id: dirtyScratch.id, title: "Scratchpad", reason: "unsaved" },
      { id: "tab-err", title: "sales.dsnb", reason: "error" },
    ]);
  });

  it("closes a pristine Scratchpad or clean saved tab immediately without prompting", async () => {
    const scratch = createScratchpadTab();
    const cleanTab = makeNotebookTab({ id: "t-clean" });
    const queue = new FileSaveQueue({
      runtime: { writeFile: vi.fn(async () => ({ version: "v2" })) },
      path: cleanTab.path!,
      initialVersion: "v1",
      debounceMs: 500,
    });
    const setPendingDiscardTab = vi.fn();
    const closeTabImmediately = vi.fn();

    const deps = {
      getTabs: () => [scratch, cleanTab],
      saveQueues: { get: (id: string) => (id === "t-clean" ? queue : undefined) },
      closingTabIds: new Set<string>(),
      setPendingDiscardTab,
      closeTabImmediately,
      activateTab: vi.fn(),
      scrollTabToTop: vi.fn(),
      showToast: vi.fn(),
    };

    await requestTabClose(scratch.id, deps);
    await requestTabClose(cleanTab.id, deps);

    expect(setPendingDiscardTab).not.toHaveBeenCalled();
    expect(closeTabImmediately).toHaveBeenNthCalledWith(1, scratch.id);
    expect(closeTabImmediately).toHaveBeenNthCalledWith(2, cleanTab.id);
    queue.dispose();
  });

  it("prompts to discard a tab whose save queue is already in conflict or error state", async () => {
    const conflictTab = makeNotebookTab({ id: "t-conflict", title: "c.dsnb" });
    const errorTab = makeNotebookTab({ id: "t-error", title: "e.dsnb" });

    const conflictQueue = new FileSaveQueue({
      runtime: {
        writeFile: vi.fn(async () => {
          throw new RuntimeError("conflict", "409");
        }),
      },
      path: "c.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    conflictQueue.enqueue({ cells: [{ kind: "datascript", text: "edit" }] });
    await conflictQueue.flush();

    const errorQueue = new FileSaveQueue({
      runtime: {
        writeFile: vi.fn(async () => {
          throw new RuntimeError("bad_request", "invalid");
        }),
      },
      path: "e.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    errorQueue.enqueue({ cells: [{ kind: "datascript", text: "edit" }] });
    await errorQueue.flush();

    const pending: Array<PendingDiscardTab | null> = [];
    const closeTabImmediately = vi.fn();
    const deps = {
      getTabs: () => [conflictTab, errorTab],
      saveQueues: {
        get: (id: string) =>
          id === "t-conflict"
            ? conflictQueue
            : id === "t-error"
              ? errorQueue
              : undefined,
      },
      closingTabIds: new Set<string>(),
      setPendingDiscardTab: (p: PendingDiscardTab | null) => pending.push(p),
      closeTabImmediately,
      activateTab: vi.fn(),
      scrollTabToTop: vi.fn(),
      showToast: vi.fn(),
    };

    await requestTabClose("t-conflict", deps);
    await requestTabClose("t-error", deps);

    expect(closeTabImmediately).not.toHaveBeenCalled();
    expect(pending).toEqual([
      { id: "t-conflict", title: "c.dsnb", reason: "conflict" },
      { id: "t-error", title: "e.dsnb", reason: "error" },
    ]);
    conflictQueue.dispose();
    errorQueue.dispose();
  });

  it("flushes pending saves and closes the tab once the flush succeeds", async () => {
    const tab = makeNotebookTab({ id: "t1" });
    const writeFile = vi.fn(async () => ({ version: "v2" }));
    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: tab.path!,
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ cells: [{ kind: "datascript", text: "edited" }] });

    const closingTabIds = new Set<string>();
    const closeTabImmediately = vi.fn();

    await requestTabClose("t1", {
      getTabs: () => [tab],
      saveQueues: { get: () => queue },
      closingTabIds,
      setPendingDiscardTab: vi.fn(),
      closeTabImmediately,
      activateTab: vi.fn(),
      scrollTabToTop: vi.fn(),
      showToast: vi.fn(),
    });

    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(closeTabImmediately).toHaveBeenCalledWith("t1");
    expect(closingTabIds.has("t1")).toBe(false);
    queue.dispose();
  });

  it("flushes pending saves before closing, ignores duplicate clicks, and cancels close if tab is reselected mid-flush", async () => {
    const tab = makeNotebookTab({ id: "t1" });
    const deferred = makeDeferred<WriteResult>();
    const writeFile = vi.fn(() => deferred.promise);
    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: tab.path!,
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ cells: [{ kind: "datascript", text: "edited" }] });

    const closingTabIds = new Set<string>();
    const closeTabImmediately = vi.fn();
    const deps = {
      getTabs: () => [tab],
      saveQueues: { get: (id: string) => (id === "t1" ? queue : undefined) },
      closingTabIds,
      setPendingDiscardTab: vi.fn(),
      closeTabImmediately,
      activateTab: vi.fn(),
      scrollTabToTop: vi.fn(),
      showToast: vi.fn(),
    };

    const p1 = requestTabClose("t1", deps);
    // Duplicate close click while flush is in flight is ignored.
    const p2 = requestTabClose("t1", deps);
    expect(writeFile).toHaveBeenCalledTimes(1);

    // User selects/reopens the tab while flush is in flight -> cancels pending close.
    closingTabIds.delete("t1");
    deferred.resolve({ version: "v2" });
    await Promise.all([p1, p2]);

    expect(closeTabImmediately).not.toHaveBeenCalled();
    expect(closingTabIds.has("t1")).toBe(false);
    queue.dispose();
  });

  it("keeps the tab open, activates it, scrolls to top, and toasts when flush fails with 409", async () => {
    const tab = makeNotebookTab({ id: "t1" });
    const queue = new FileSaveQueue({
      runtime: {
        writeFile: vi.fn(async () => {
          throw new RuntimeError("conflict", "changed on disk");
        }),
      },
      path: tab.path!,
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ cells: [{ kind: "datascript", text: "edited" }] });

    const closeTabImmediately = vi.fn();
    const activateTab = vi.fn();
    const scrollTabToTop = vi.fn();
    const showToast = vi.fn();

    await requestTabClose("t1", {
      getTabs: () => [tab],
      saveQueues: { get: () => queue },
      closingTabIds: new Set(),
      setPendingDiscardTab: vi.fn(),
      closeTabImmediately,
      activateTab,
      scrollTabToTop,
      showToast,
    });

    expect(closeTabImmediately).not.toHaveBeenCalled();
    expect(activateTab).toHaveBeenCalledWith("t1");
    expect(scrollTabToTop).toHaveBeenCalledWith("t1");
    expect(showToast).toHaveBeenCalledWith(
      "Could not close sales.dsnb: file changed on disk.",
      "error",
    );
    queue.dispose();
  });

  it("surfaces a non-conflict flush error message when flush fails on close", async () => {
    const tab = makeNotebookTab({ id: "t1" });
    const queue = new FileSaveQueue({
      runtime: {
        writeFile: vi.fn(async () => {
          throw new RuntimeError("bad_request", "payload too large");
        }),
      },
      path: tab.path!,
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ cells: [{ kind: "datascript", text: "edited" }] });

    const closeTabImmediately = vi.fn();
    const showToast = vi.fn();

    await requestTabClose("t1", {
      getTabs: () => [tab],
      saveQueues: { get: () => queue },
      closingTabIds: new Set(),
      setPendingDiscardTab: vi.fn(),
      closeTabImmediately,
      activateTab: vi.fn(),
      scrollTabToTop: vi.fn(),
      showToast,
    });

    expect(closeTabImmediately).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      "Could not close sales.dsnb: payload too large",
      "error",
    );
    queue.dispose();
  });
});

describe("convertScratchpadToFile", () => {
  it("converts the Scratchpad in place and reconciles edits made while createFile was in flight", async () => {
    const scratch = createScratchpadTab();
    const initialTab: OpenTab = {
      ...scratch,
      cells: [{ id: "c1", kind: "datascript", text: "v1" }],
    };
    let tabs: OpenTab[] = [initialTab];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };

    const createDeferred = makeDeferred<{
      name: string;
      path: string;
      kind: "notebook";
      sizeBytes: number;
      isHidden: boolean;
      version: string;
    }>();

    const enqueued: FileDocumentInput[] = [];
    const fakeQueue = {
      enqueue: vi.fn((doc: FileDocumentInput) => enqueued.push(doc)),
    } as unknown as FileSaveQueue;

    const attachSaveQueue = vi.fn(() => fakeQueue);
    const expandAndRefreshParentChain = vi.fn(async () => {});
    const showToast = vi.fn();

    const promise = convertScratchpadToFile("notebooks/saved.dsnb", {
      runtime: {
        createFile: vi.fn(() => createDeferred.promise),
        readFile: vi.fn(),
      },
      getTabs: () => tabs,
      getActiveTabId: () => initialTab.id,
      updateTabs,
      expandAndRefreshParentChain,
      attachSaveQueue,
      showToast,
    });

    // User keeps typing while `createFile` is still in flight.
    tabs = [
      {
        ...tabs[0]!,
        cells: [{ id: "c1", kind: "datascript", text: "v2 edited in flight" }],
      },
    ];

    createDeferred.resolve({
      name: "saved.dsnb",
      path: "notebooks/saved.dsnb",
      kind: "notebook",
      sizeBytes: 10,
      isHidden: false,
      version: "ver-1",
    });

    await promise;

    expect(expandAndRefreshParentChain).toHaveBeenCalledWith(
      "notebooks/saved.dsnb",
    );
    expect(tabs[0]!.kind).toBe("notebook");
    expect(tabs[0]!.path).toBe("notebooks/saved.dsnb");
    expect(tabs[0]!.title).toBe("saved.dsnb");
    expect(attachSaveQueue).toHaveBeenCalledWith(
      initialTab.id,
      "notebooks/saved.dsnb",
      "ver-1",
    );
    expect(enqueued).toEqual([
      { cells: [{ kind: "datascript", text: "v2 edited in flight" }] },
    ]);
    expect(showToast).toHaveBeenCalledWith(
      "Saved to notebooks/saved.dsnb. Relative paths now resolve from notebooks/.",
    );
  });

  it("converts the tab and sets autoSaveInitError when fallback version read fails", async () => {
    const scratch = createScratchpadTab();
    let tabs: OpenTab[] = [scratch];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };

    const attachSaveQueue = vi.fn();
    const showToast = vi.fn();

    await convertScratchpadToFile("saved.dsnb", {
      runtime: {
        createFile: vi.fn(async () => ({
          name: "saved.dsnb",
          path: "saved.dsnb",
          kind: "notebook" as const,
          sizeBytes: 0,
          isHidden: false,
          // version omitted to trigger fallback readFile
        })),
        readFile: vi.fn(async (): Promise<FileDocument> => {
          throw new Error("disk unreadable");
        }),
      },
      getTabs: () => tabs,
      getActiveTabId: () => scratch.id,
      updateTabs,
      expandAndRefreshParentChain: vi.fn(async () => {}),
      attachSaveQueue,
      showToast,
    });

    expect(tabs[0]!.path).toBe("saved.dsnb");
    expect(tabs[0]!.autoSaveInitError).toBe("disk unreadable");
    expect(attachSaveQueue).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      "Created saved.dsnb, but could not initialize auto-save.",
      "error",
    );
  });

  it("uses root-level toast wording and aborts safely if the tab closes mid-createFile", async () => {
    const scratch = createScratchpadTab();
    let tabs: OpenTab[] = [scratch];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };
    const fakeQueue = { enqueue: vi.fn() } as unknown as FileSaveQueue;
    const showToast = vi.fn();

    // Root-level save wording (no relative-path suffix).
    await convertScratchpadToFile("root.dsnb", {
      runtime: {
        createFile: vi.fn(async () => ({
          name: "root.dsnb",
          path: "root.dsnb",
          kind: "notebook" as const,
          sizeBytes: 0,
          isHidden: false,
          version: "v1",
        })),
        readFile: vi.fn(),
      },
      getTabs: () => tabs,
      getActiveTabId: () => scratch.id,
      updateTabs,
      expandAndRefreshParentChain: vi.fn(async () => {}),
      attachSaveQueue: vi.fn(() => fakeQueue),
      showToast,
    });
    expect(showToast).toHaveBeenCalledWith("Saved to root.dsnb.");

    // Tab closes while createFile is in flight -> no updateTabs or attachSaveQueue calls.
    const scratch2 = createScratchpadTab();
    let openTabs: OpenTab[] = [scratch2];
    const attachAfterClose = vi.fn();
    const updateAfterClose = vi.fn();
    await convertScratchpadToFile("closed.dsnb", {
      runtime: {
        createFile: vi.fn(async () => {
          openTabs = [];
          return {
            name: "closed.dsnb",
            path: "closed.dsnb",
            kind: "notebook" as const,
            sizeBytes: 0,
            isHidden: false,
            version: "v1",
          };
        }),
        readFile: vi.fn(),
      },
      getTabs: () => openTabs,
      getActiveTabId: () => scratch2.id,
      updateTabs: updateAfterClose,
      expandAndRefreshParentChain: vi.fn(async () => {}),
      attachSaveQueue: attachAfterClose,
      showToast: vi.fn(),
    });
    expect(updateAfterClose).not.toHaveBeenCalled();
    expect(attachAfterClose).not.toHaveBeenCalled();
  });
});
