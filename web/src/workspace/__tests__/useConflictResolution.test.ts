import type { EditorState } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileSaveQueue,
  RuntimeError,
  type FileDocument,
  type WriteResult,
} from "../../runtime/index.ts";
import type { OpenTab } from "../types.ts";
import {
  overwriteTabOnDisk,
  reloadTabFromDisk,
  retryTabSave,
  type ConflictResolutionAction,
} from "../useConflictResolution.ts";

function makeTab(overrides: Partial<OpenTab> = {}): OpenTab {
  return {
    id: "tab-1",
    kind: "notebook",
    path: "notebooks/sales.dsnb",
    title: "sales.dsnb",
    loading: false,
    loadError: null,
    cells: [{ id: "old-cell-1", kind: "datascript", text: "local edits" }],
    scriptText: "",
    scriptEditorId: "old-script-1",
    activeCellId: "old-cell-1",
    quickPreviewDismissed: true,
    saveState: null,
    ...overrides,
  };
}

describe("reloadTabFromDisk", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reloads notebook cells, clears cached EditorStates, resets the save queue, and clears busy state", async () => {
    let tabs: OpenTab[] = [makeTab({ loadSeq: 1 })];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };

    const queue = new FileSaveQueue({
      runtime: {
        writeFile: vi.fn(async () => {
          throw new RuntimeError("conflict", "409");
        }),
      },
      path: "notebooks/sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ cells: [{ kind: "datascript", text: "local edits" }] });
    await queue.flush();
    expect(queue.getState().status).toBe("conflict");

    const editorStateCache = new Map<string, EditorState>([
      ["old-cell-1", {} as EditorState],
      ["old-script-1", {} as EditorState],
    ]);
    const busyEvents: Array<ConflictResolutionAction | null> = [];
    const showToast = vi.fn();

    const reloaded = await reloadTabFromDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "notebook",
            path: "notebooks/sales.dsnb",
            version: "v2",
            cells: [{ kind: "datascript", text: "from disk" }],
          }),
        ),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => queue,
        has: () => true,
        attach: vi.fn(),
      },
      editorStateCache,
      setTabConflictBusy: (_id, action) => busyEvents.push(action),
      showToast,
    });

    expect(reloaded).toBe(true);
    expect(busyEvents).toEqual(["reload", null]);
    expect(editorStateCache.size).toBe(0);
    expect(tabs[0]!.cells).toHaveLength(1);
    expect(tabs[0]!.cells[0]!.text).toBe("from disk");
    expect(tabs[0]!.cells[0]!.id).not.toBe("old-cell-1");
    expect(tabs[0]!.activeCellId).toBe(tabs[0]!.cells[0]!.id);
    expect(tabs[0]!.loadSeq).toBe(2);
    expect(queue.getState()).toMatchObject({
      status: "idle",
      version: "v2",
      hasUnsavedChanges: false,
    });
    expect(showToast).toHaveBeenCalledWith(
      "Reloaded sales.dsnb from disk.",
    );
    queue.dispose();
  });

  it("reloads a .ds script, rotates scriptEditorId, and attaches a save queue if missing", async () => {
    let tabs: OpenTab[] = [
      makeTab({
        kind: "script",
        path: "query.ds",
        title: "query.ds",
        cells: [],
        scriptText: "old script",
        scriptEditorId: "old-script-id",
      }),
    ];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };
    const editorStateCache = new Map<string, EditorState>([
      ["old-script-id", {} as EditorState],
    ]);
    const attach = vi.fn();
    const showToast = vi.fn();

    await reloadTabFromDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "script",
            path: "query.ds",
            version: "v5",
            text: "from 'fresh.csv'",
          }),
        ),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => undefined,
        has: () => false,
        attach,
      },
      editorStateCache,
      setTabConflictBusy: vi.fn(),
      showToast,
    });

    expect(editorStateCache.size).toBe(0);
    expect(tabs[0]!.scriptText).toBe("from 'fresh.csv'");
    expect(tabs[0]!.scriptEditorId).not.toBe("old-script-id");
    expect(tabs[0]!.loadSeq).toBe(1);
    expect(attach).toHaveBeenCalledWith("tab-1", "query.ds", "v5");
    expect(showToast).toHaveBeenCalledWith("Reloaded query.ds from disk.");
  });

  it("aborts cleanly and clears busy state if the tab closes mid-reload", async () => {
    let tabs: OpenTab[] = [makeTab({ loadSeq: 1 })];
    const editorStateCache = new Map<string, EditorState>([
      ["old-cell-1", {} as EditorState],
    ]);
    const busyEvents: Array<ConflictResolutionAction | null> = [];
    const updateTabs = vi.fn();
    const showToast = vi.fn();

    await reloadTabFromDisk("tab-1", {
      runtime: {
        readFile: vi.fn(async (): Promise<FileDocument> => {
          tabs = [];
          return {
            kind: "notebook",
            path: "notebooks/sales.dsnb",
            version: "v2",
            cells: [],
          };
        }),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => undefined,
        has: () => false,
        attach: vi.fn(),
      },
      editorStateCache,
      setTabConflictBusy: (_id, action) => busyEvents.push(action),
      showToast,
    });

    expect(busyEvents).toEqual(["reload", null]);
    expect(updateTabs).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(editorStateCache.has("old-cell-1")).toBe(true);
  });

  it("shows an error toast and resets busy state when readFile fails", async () => {
    const tabs = [makeTab()];
    const busyEvents: Array<ConflictResolutionAction | null> = [];
    const showToast = vi.fn();

    const reloaded = await reloadTabFromDisk("tab-1", {
      runtime: {
        readFile: vi.fn(async () => {
          throw new Error("ENOENT");
        }),
      },
      getTabs: () => tabs,
      updateTabs: vi.fn(),
      saveQueues: {
        get: () => undefined,
        has: () => false,
        attach: vi.fn(),
      },
      editorStateCache: new Map(),
      setTabConflictBusy: (_id, action) => busyEvents.push(action),
      showToast,
    });

    expect(reloaded).toBe(false);
    expect(busyEvents).toEqual(["reload", null]);
    expect(showToast).toHaveBeenCalledWith(
      "Could not reload sales.dsnb: ENOENT",
      "error",
    );
  });

  it("transitions a text tab to read-only and disposes its save queue when disk file becomes read-only", async () => {
    let tabs: OpenTab[] = [
      makeTab({
        kind: "text",
        path: "run.sh",
        title: "run.sh",
        cells: [],
        scriptText: "echo old\n",
        scriptEditorId: "old-text-id",
        readOnly: false,
      }),
    ];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };
    const dispose = vi.fn();
    const attach = vi.fn();
    const showToast = vi.fn();

    const reloaded = await reloadTabFromDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "text",
            path: "run.sh",
            version: "v2",
            text: "#!/bin/sh\necho new\n",
            readOnly: true,
            readOnlyReason: "executable",
          }),
        ),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => undefined,
        has: () => true,
        attach,
        dispose,
      },
      editorStateCache: new Map(),
      setTabConflictBusy: vi.fn(),
      showToast,
    });

    expect(reloaded).toBe(true);
    expect(dispose).toHaveBeenCalledWith("tab-1");
    expect(attach).not.toHaveBeenCalled();
    expect(tabs[0]!.readOnly).toBe(true);
    expect(tabs[0]!.readOnlyReason).toBe("executable");
    expect(tabs[0]!.saveState).toBeNull();
    expect(tabs[0]!.scriptText).toBe("#!/bin/sh\necho new\n");
    expect(showToast).toHaveBeenCalledWith("Reloaded run.sh from disk.");
  });
});

describe("overwriteTabOnDisk", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fetches the latest on-disk version and resolves the 409 conflict with local edits", async () => {
    let writeCount = 0;
    const writeFile = vi.fn(
      async (_p: string, _doc: unknown, expectedVersion: string): Promise<WriteResult> => {
        writeCount += 1;
        if (writeCount === 1) {
          throw new RuntimeError("conflict", "409");
        }
        expect(expectedVersion).toBe("v2-disk");
        return { version: "v3" };
      },
    );

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "notebooks/sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ cells: [{ kind: "datascript", text: "my version" }] });
    await queue.flush();
    expect(queue.getState().status).toBe("conflict");

    const busyEvents: Array<ConflictResolutionAction | null> = [];
    const showToast = vi.fn();

    await overwriteTabOnDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "notebook",
            path: "notebooks/sales.dsnb",
            version: "v2-disk",
            cells: [{ kind: "datascript", text: "disk version" }],
          }),
        ),
      },
      getTabs: () => [makeTab()],
      saveQueues: {
        get: () => queue,
        has: () => true,
        attach: vi.fn(),
      },
      setTabConflictBusy: (_id, action) => busyEvents.push(action),
      showToast,
    });

    expect(busyEvents).toEqual(["overwrite", null]);
    expect(queue.getState()).toMatchObject({
      status: "idle",
      version: "v3",
      hasUnsavedChanges: false,
    });
    expect(showToast).toHaveBeenCalledWith(
      "Overwrote sales.dsnb on disk.",
    );
    queue.dispose();
  });

  it("shows an info toast if disk changed again during overwrite", async () => {
    const writeFile = vi.fn(async (): Promise<WriteResult> => {
      throw new RuntimeError("conflict", "changed again");
    });

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "notebooks/sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ cells: [{ kind: "datascript", text: "my version" }] });
    await queue.flush();

    const showToast = vi.fn();

    await overwriteTabOnDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "notebook",
            path: "notebooks/sales.dsnb",
            version: "v2",
            cells: [],
          }),
        ),
      },
      getTabs: () => [makeTab()],
      saveQueues: {
        get: () => queue,
        has: () => true,
        attach: vi.fn(),
      },
      setTabConflictBusy: vi.fn(),
      showToast,
    });

    expect(showToast).toHaveBeenCalledWith(
      "sales.dsnb changed on disk again. Review before overwriting.",
      "info",
    );
    queue.dispose();
  });

  it("aborts overwrite without writing if the queue is no longer in conflict after readFile", async () => {
    const queue = new FileSaveQueue({
      runtime: { writeFile: vi.fn(async () => ({ version: "v2" })) },
      path: "notebooks/sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    const resolveSpy = vi.spyOn(queue, "resolveConflictWithVersion");
    const busyEvents: Array<ConflictResolutionAction | null> = [];
    const showToast = vi.fn();

    await overwriteTabOnDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "notebook",
            path: "notebooks/sales.dsnb",
            version: "v2",
            cells: [],
          }),
        ),
      },
      getTabs: () => [makeTab()],
      saveQueues: {
        get: () => queue,
        has: () => true,
        attach: vi.fn(),
      },
      setTabConflictBusy: (_id, action) => busyEvents.push(action),
      showToast,
    });

    expect(resolveSpy).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(busyEvents).toEqual(["overwrite", null]);
    queue.dispose();
  });

  it("shows an error toast when overwrite fails with a non-conflict write error", async () => {
    let call = 0;
    const queue = new FileSaveQueue({
      runtime: {
        writeFile: vi.fn(async (): Promise<WriteResult> => {
          call += 1;
          if (call === 1) {
            throw new RuntimeError("conflict", "409");
          }
          throw new RuntimeError("bad_request", "invalid syntax");
        }),
      },
      path: "notebooks/sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ cells: [{ kind: "datascript", text: "edit" }] });
    await queue.flush();

    const showToast = vi.fn();
    await overwriteTabOnDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "notebook",
            path: "notebooks/sales.dsnb",
            version: "v2",
            cells: [],
          }),
        ),
      },
      getTabs: () => [makeTab()],
      saveQueues: {
        get: () => queue,
        has: () => true,
        attach: vi.fn(),
      },
      setTabConflictBusy: vi.fn(),
      showToast,
    });

    expect(showToast).toHaveBeenCalledWith(
      "Could not overwrite sales.dsnb: invalid syntax",
      "error",
    );
    queue.dispose();
  });

  it("refuses to overwrite and preserves conflict state when a text file became read-only on disk", async () => {
    const writeFile = vi.fn(async (): Promise<WriteResult> => {
      throw new RuntimeError("conflict", "409");
    });
    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "run.sh",
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ text: "local edit\n" });
    await queue.flush();
    expect(queue.getState().status).toBe("conflict");

    const tabs: OpenTab[] = [
      makeTab({
        kind: "text",
        path: "run.sh",
        title: "run.sh",
        cells: [],
        scriptText: "local edit\n",
        readOnly: false,
      }),
    ];
    const showToast = vi.fn();

    await overwriteTabOnDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "text",
            path: "run.sh",
            version: "v2",
            text: "#!/bin/sh\necho exec\n",
            readOnly: true,
            readOnlyReason: "executable",
          }),
        ),
      },
      getTabs: () => tabs,
      saveQueues: {
        get: () => queue,
        has: () => true,
        attach: vi.fn(),
      },
      setTabConflictBusy: vi.fn(),
      showToast,
    });

    // Must NOT issue a doomed second PUT or replace conflict with error.
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(queue.getState().status).toBe("conflict");
    expect(showToast).toHaveBeenCalledWith(
      "Could not overwrite run.sh: this file is now read-only on disk. Reload from disk to view the latest version.",
      "error",
    );
    queue.dispose();
  });
});

describe("retryTabSave", () => {
  it("flushes an existing save queue directly", async () => {
    const flush = vi.fn(async () => ({ ok: true as const, version: "v2" }));
    const fakeQueue = { flush } as unknown as FileSaveQueue;

    await retryTabSave("tab-1", {
      runtime: { readFile: vi.fn() },
      getTabs: () => [makeTab()],
      updateTabs: vi.fn(),
      saveQueues: {
        get: () => fakeQueue,
        has: () => true,
        attach: vi.fn(),
      },
    });

    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("recovers from autoSaveInitError by reading version, attaching queue, enqueueing latest cells, and flushing", async () => {
    let tabs: OpenTab[] = [
      makeTab({
        autoSaveInitError: "initial read failed",
        cells: [{ id: "c1", kind: "datascript", text: "latest local query" }],
      }),
    ];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };

    const enqueue = vi.fn();
    const flush = vi.fn(async () => ({ ok: true as const, version: "v2" }));
    const attachedQueue = { enqueue, flush } as unknown as FileSaveQueue;
    const attach = vi.fn(() => attachedQueue);

    await retryTabSave("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "notebook",
            path: "notebooks/sales.dsnb",
            version: "v1-recovered",
            cells: [],
          }),
        ),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => undefined,
        has: () => false,
        attach,
      },
    });

    expect(attach).toHaveBeenCalledWith(
      "tab-1",
      "notebooks/sales.dsnb",
      "v1-recovered",
    );
    expect(tabs[0]!.autoSaveInitError).toBeNull();
    expect(enqueue).toHaveBeenCalledWith({
      cells: [{ kind: "datascript", text: "latest local query" }],
    });
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("updates autoSaveInitError when recovery readFile fails again", async () => {
    let tabs: OpenTab[] = [makeTab({ autoSaveInitError: "first error" })];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };

    await retryTabSave("tab-1", {
      runtime: {
        readFile: vi.fn(async () => {
          throw new Error("still offline");
        }),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => undefined,
        has: () => false,
        attach: vi.fn(),
      },
    });

    expect(tabs[0]!.autoSaveInitError).toBe("still offline");
  });

  it("recovers a .ds script tab and skips duplicate attach if a concurrent retry already attached a queue", async () => {
    let tabs: OpenTab[] = [
      makeTab({
        kind: "script",
        path: "query.ds",
        title: "query.ds",
        scriptText: "from 'orders.csv' | take 5",
        autoSaveInitError: "init failed",
      }),
    ];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };

    const enqueue = vi.fn();
    const flush = vi.fn(async () => ({ ok: true as const, version: "v2" }));
    const attachedQueue = { enqueue, flush } as unknown as FileSaveQueue;
    let hasQueue = false;
    const attach = vi.fn(() => {
      hasQueue = true;
      return attachedQueue;
    });

    await retryTabSave("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "script",
            path: "query.ds",
            version: "v1",
            text: "",
          }),
        ),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => undefined,
        has: () => hasQueue,
        attach,
      },
    });

    expect(enqueue).toHaveBeenCalledWith({ text: "from 'orders.csv' | take 5" });
    expect(flush).toHaveBeenCalledTimes(1);

    // Simulate a second concurrent retry whose readFile finishes after hasQueue became true.
    await retryTabSave("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "script",
            path: "query.ds",
            version: "v1",
            text: "",
          }),
        ),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => undefined,
        has: () => true,
        attach,
      },
    });
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it("flips to read-only and toasts when a text tab became read-only before retryTabSave recovery", async () => {
    let tabs: OpenTab[] = [
      makeTab({
        kind: "text",
        path: "run.sh",
        title: "run.sh",
        cells: [],
        scriptText: "echo local\n",
        autoSaveInitError: "network error",
      }),
    ];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };
    const attach = vi.fn();
    const dispose = vi.fn();
    const showToast = vi.fn();

    await retryTabSave("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "text",
            path: "run.sh",
            version: "v2",
            text: "#!/bin/sh\necho disk\n",
            readOnly: true,
            readOnlyReason: "executable",
          }),
        ),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => undefined,
        has: () => false,
        attach,
        dispose,
      },
      showToast,
    });

    expect(attach).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledWith("tab-1");
    expect(tabs[0]!.readOnly).toBe(true);
    expect(tabs[0]!.readOnlyReason).toBe("executable");
    expect(tabs[0]!.unsavedReadOnlyEdits).toBe(true);
    expect(tabs[0]!.autoSaveInitError).toBeNull();
    expect(tabs[0]!.saveState).toBeNull();
    expect(showToast).toHaveBeenCalledWith(
      "run.sh is now read-only on disk; your unsaved edits could not be saved. Copy them before closing.",
      "error",
    );
  });

  it("handles reload and read-only transition for conflicted Markdown tabs (M4-27)", async () => {
    const writeFile = vi.fn(async (): Promise<WriteResult> => {
      throw new RuntimeError("conflict", "409");
    });
    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "README.md",
      initialVersion: "v1",
      debounceMs: 500,
    });
    queue.enqueue({ text: "# Local edit\n" });
    await queue.flush();
    expect(queue.getState().status).toBe("conflict");

    let tabs: OpenTab[] = [
      makeTab({
        kind: "markdown",
        path: "README.md",
        title: "README.md",
        cells: [],
        scriptText: "# Local edit\n",
        markdownEditing: true,
        readOnly: false,
      }),
    ];
    const updateTabs = (updater: (prev: OpenTab[]) => OpenTab[]) => {
      tabs = updater(tabs);
    };
    const showToast = vi.fn();
    const dispose = vi.fn();

    // Overwrite refuses when Markdown file became read-only on disk.
    await overwriteTabOnDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "markdown",
            path: "README.md",
            version: "v2",
            text: "# Now read-only\n",
            readOnly: true,
            readOnlyReason: "executable",
          }),
        ),
      },
      getTabs: () => tabs,
      saveQueues: {
        get: () => queue,
        has: () => true,
        attach: vi.fn(),
      },
      setTabConflictBusy: vi.fn(),
      showToast,
    });
    expect(showToast).toHaveBeenCalledWith(
      "Could not overwrite README.md: this file is now read-only on disk. Reload from disk to view the latest version.",
      "error",
    );

    // Reload from disk adopts the read-only state and exits edit mode.
    const reloaded = await reloadTabFromDisk("tab-1", {
      runtime: {
        readFile: vi.fn(
          async (): Promise<FileDocument> => ({
            kind: "markdown",
            path: "README.md",
            version: "v2",
            text: "# Now read-only\n",
            readOnly: true,
            readOnlyReason: "executable",
          }),
        ),
      },
      getTabs: () => tabs,
      updateTabs,
      saveQueues: {
        get: () => queue,
        has: () => true,
        attach: vi.fn(),
        dispose,
      },
      editorStateCache: new Map(),
      setTabConflictBusy: vi.fn(),
      showToast,
    });
    expect(reloaded).toBe(true);
    expect(dispose).toHaveBeenCalledWith("tab-1");
    expect(tabs[0]!.readOnly).toBe(true);
    expect(tabs[0]!.readOnlyReason).toBe("executable");
    expect(tabs[0]!.markdownEditing).toBe(false);
    expect(tabs[0]!.scriptText).toBe("# Now read-only\n");
    queue.dispose();
  });
});
