import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileSaveQueue,
  RuntimeError,
  type FileDocument,
  type FileDocumentInput,
  type WriteResult,
} from "../../runtime/index.ts";
import {
  createScratchpadTab,
  type PendingDiscardTab,
} from "../tabHelpers.ts";
import type { OpenTab } from "../types.ts";
import { convertScratchpadToFile } from "../useFileCreation.ts";
import { requestBatchCloseTabs, requestTabClose } from "../useOpenTabs.ts";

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

  it("ignores direct close requests on pinned tabs", async () => {
    const pinnedTab = makeNotebookTab({ id: "t-pinned", pinned: true });
    const closeTabImmediately = vi.fn();
    const setPendingDiscardTab = vi.fn();

    await requestTabClose(pinnedTab.id, {
      getTabs: () => [pinnedTab],
      saveQueues: { get: () => undefined },
      closingTabIds: new Set<string>(),
      setPendingDiscardTab,
      closeTabImmediately,
      activateTab: vi.fn(),
      scrollTabToTop: vi.fn(),
      showToast: vi.fn(),
    });

    expect(closeTabImmediately).not.toHaveBeenCalled();
    expect(setPendingDiscardTab).not.toHaveBeenCalled();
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

describe("requestBatchCloseTabs", () => {
  it("skips pinned tabs, keeps dirty/conflicted unpinned tabs with a warning toast, and closes clean unpinned tabs", async () => {
    const pinned = makeNotebookTab({ id: "t-pinned", pinned: true });
    const clean = makeNotebookTab({ id: "t-clean", pinned: false });
    const dirtyScratch = {
      ...createScratchpadTab(),
      id: "t-dirty-scratch",
      cells: [{ id: "c-s", kind: "datascript" as const, text: "from 'a.csv'" }],
    };
    const pendingTab = makeNotebookTab({ id: "t-pending", pinned: false });

    const pendingQueue = new FileSaveQueue({
      runtime: { writeFile: vi.fn(async () => ({ version: "v2" })) },
      path: pendingTab.path!,
      initialVersion: "v1",
      debounceMs: 500,
    });
    pendingQueue.enqueue({
      cells: [{ kind: "datascript", text: "from 'b.csv'" }],
    });

    const tabs = [pinned, clean, dirtyScratch, pendingTab];
    const closedIds: string[] = [];
    const showToast = vi.fn();

    await requestBatchCloseTabs(
      [pinned.id, clean.id, dirtyScratch.id, pendingTab.id],
      {
        getTabs: () => tabs,
        saveQueues: {
          get: (id) => (id === pendingTab.id ? pendingQueue : undefined),
        },
        closingTabIds: new Set<string>(),
        closeTabImmediately: (id) => closedIds.push(id),
        showToast,
      },
    );

    expect(closedIds).toEqual(["t-clean", "t-pending"]);
    expect(showToast).toHaveBeenCalledWith(
      "Kept 1 tab with unsaved changes open.",
      "warning",
    );
    pendingQueue.dispose();
  });

  it("aborts closing a tab if it gets pinned while its auto-save flush is in flight", async () => {
    const writeDeferred = makeDeferred<WriteResult>();
    const tab = makeNotebookTab({ id: "t-flush", pinned: false });
    const queue = new FileSaveQueue({
      runtime: { writeFile: vi.fn(() => writeDeferred.promise) },
      path: tab.path!,
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ cells: [{ kind: "datascript", text: "from 'b.csv'" }] });

    let currentTabs: OpenTab[] = [tab];
    const closeTabImmediately = vi.fn();
    const showToast = vi.fn();

    const batchPromise = requestBatchCloseTabs([tab.id], {
      getTabs: () => currentTabs,
      saveQueues: { get: () => queue },
      closingTabIds: new Set<string>(),
      closeTabImmediately,
      showToast,
    });

    // User pins the tab while flush is in flight.
    currentTabs = [{ ...tab, pinned: true }];
    writeDeferred.resolve({ version: "v2" });
    await batchPromise;

    expect(closeTabImmediately).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    queue.dispose();
  });
});
