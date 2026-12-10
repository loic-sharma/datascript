// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  FileSaveQueue,
  RuntimeError,
  type FileDocument,
  type FileEntry,
  type SubscribeWorkspaceOptions,
  type WorkspaceEvent,
} from "../../runtime/index.ts";
import { useWorkspaceSync } from "../useWorkspaceSync.ts";
import { useWorkspaceTree } from "../useWorkspaceTree.ts";
import type { OpenTab } from "../types.ts";
import { createMockRuntime, makeDeferred } from "./hookTestUtils.ts";

function makeOpenNotebookTab(id: string, path: string): OpenTab {
  return {
    id,
    kind: "notebook",
    path,
    title: path.split("/").pop() ?? path,
    loading: false,
    loadError: null,
    cells: [{ id: `c-${id}`, kind: "datascript", text: "from 'orders.csv'" }],
    scriptText: "",
    scriptEditorId: `s-${id}`,
    activeCellId: `c-${id}`,
    quickPreviewDismissed: true,
    pinned: false,
    saveState: null,
  };
}

describe("useWorkspaceSync — cold-start race handling (M4-09 carry-over)", () => {
  it("triggers a rescan when the initial tree scan finished before WS /api/ws opened", () => {
    let capturedOnOpen: (() => void) | undefined;
    const subscribeWorkspace = vi.fn(
      (
        _onEvent: (ev: WorkspaceEvent) => void,
        options?: SubscribeWorkspaceOptions,
      ) => {
        capturedOnOpen = options?.onOpen;
        return () => {};
      },
    );

    const scanWorkspaceTree = vi.fn(async () => {});
    const refreshDirsForChanges = vi.fn(async () => {});
    const triggerImmediateCheck = vi.fn();

    const tabsRef = { current: [] as OpenTab[] };
    const activeTabIdRef = { current: "tab-1" };
    let initialScanDone = true;

    renderHook(() =>
      useWorkspaceSync({
        runtime: {
          subscribeWorkspace,
          readFile: vi.fn(),
        },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: () => undefined },
        scanWorkspaceTree,
        refreshDirsForChanges,
        triggerImmediateCheck,
        hasInitialScanCompleted: () => initialScanDone,
      }),
    );

    expect(subscribeWorkspace).toHaveBeenCalledTimes(1);
    expect(scanWorkspaceTree).not.toHaveBeenCalled();

    // WS opens AFTER initial scan already completed -> must trigger one catch-up rescan.
    act(() => {
      capturedOnOpen?.();
    });

    expect(scanWorkspaceTree).toHaveBeenCalledTimes(1);
    expect(triggerImmediateCheck).toHaveBeenCalledWith("tab-1");
  });

  it("does not double-scan when WS /api/ws opens before the initial tree scan completes", () => {
    let capturedOnOpen: (() => void) | undefined;
    const subscribeWorkspace = vi.fn(
      (
        _onEvent: (ev: WorkspaceEvent) => void,
        options?: SubscribeWorkspaceOptions,
      ) => {
        capturedOnOpen = options?.onOpen;
        return () => {};
      },
    );

    const scanWorkspaceTree = vi.fn(async () => {});
    const refreshDirsForChanges = vi.fn(async () => {});
    const triggerImmediateCheck = vi.fn();

    const tabsRef = { current: [] as OpenTab[] };
    const activeTabIdRef = { current: "tab-1" };
    let initialScanDone = false;

    renderHook(() =>
      useWorkspaceSync({
        runtime: {
          subscribeWorkspace,
          readFile: vi.fn(),
        },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: () => undefined },
        scanWorkspaceTree,
        refreshDirsForChanges,
        triggerImmediateCheck,
        hasInitialScanCompleted: () => initialScanDone,
      }),
    );

    // WS opens BEFORE initial scan finishes (normal startup) -> must NOT double-scan.
    act(() => {
      capturedOnOpen?.();
    });

    expect(scanWorkspaceTree).not.toHaveBeenCalled();
    expect(triggerImmediateCheck).not.toHaveBeenCalled();

    // Even if initial scan finishes later, the initial WS open was already handled.
    initialScanDone = true;
    act(() => {
      capturedOnOpen?.();
    });
    expect(scanWorkspaceTree).not.toHaveBeenCalled();
  });

  it("runs a scoped catch-up refresh when WS /api/ws opens mid-initial-scan after a folder was already listed (M4-35)", async () => {
    let capturedOnOpen: (() => void) | undefined;
    const subscribeWorkspace = vi.fn(
      (
        _onEvent: (ev: WorkspaceEvent) => void,
        options?: SubscribeWorkspaceOptions,
      ) => {
        capturedOnOpen = options?.onOpen;
        return () => {};
      },
    );

    const scanWorkspaceTree = vi.fn(async () => {});
    const refreshDirs = vi.fn(async () => {});
    const triggerImmediateCheck = vi.fn();
    let finishListener: ((completed: boolean) => void) | undefined;
    const onInitialScanFinish = vi.fn(
      (listener: (completed: boolean) => void) => {
        finishListener = listener;
        return () => {
          finishListener = undefined;
        };
      },
    );

    const tabsRef = { current: [] as OpenTab[] };
    const activeTabIdRef = { current: "tab-1" };

    renderHook(() =>
      useWorkspaceSync({
        runtime: { subscribeWorkspace, readFile: vi.fn() },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: () => undefined },
        scanWorkspaceTree,
        refreshDirs,
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck,
        hasInitialScanCompleted: () => false,
        getInitialScanListedDirs: () => ["", "notebooks"],
        onInitialScanFinish,
      }),
    );

    // WS opens while initial scan is still running after "" and "notebooks" were already listed.
    act(() => {
      capturedOnOpen?.();
    });
    expect(onInitialScanFinish).toHaveBeenCalledTimes(1);
    expect(refreshDirs).not.toHaveBeenCalled();
    expect(scanWorkspaceTree).not.toHaveBeenCalled();

    // Once the initial scan finishes, only the pre-open folders are refreshed and live check reruns.
    act(() => {
      finishListener?.(true);
    });
    expect(refreshDirs).toHaveBeenCalledTimes(1);
    expect(refreshDirs).toHaveBeenCalledWith(["", "notebooks"]);
    expect(scanWorkspaceTree).not.toHaveBeenCalled();
    expect(triggerImmediateCheck).toHaveBeenCalledWith("tab-1");
  });

  it("skips mid-scan catch-up if the initial scan is superseded or the hook unmounts before it finishes (M4-35)", () => {
    let capturedOnOpen: (() => void) | undefined;
    const subscribeWorkspace = vi.fn(
      (
        _onEvent: (ev: WorkspaceEvent) => void,
        options?: SubscribeWorkspaceOptions,
      ) => {
        capturedOnOpen = options?.onOpen;
        return () => {};
      },
    );

    const refreshDirs = vi.fn(async () => {});
    const triggerImmediateCheck = vi.fn();
    let finishListener: ((completed: boolean) => void) | undefined;
    const onInitialScanFinish = vi.fn(
      (listener: (completed: boolean) => void) => {
        finishListener = listener;
        return () => {
          finishListener = undefined;
        };
      },
    );

    const tabsRef = { current: [] as OpenTab[] };
    const activeTabIdRef = { current: "tab-1" };

    const { unmount } = renderHook(() =>
      useWorkspaceSync({
        runtime: { subscribeWorkspace, readFile: vi.fn() },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: () => undefined },
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirs,
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck,
        hasInitialScanCompleted: () => false,
        getInitialScanListedDirs: () => [""],
        onInitialScanFinish,
      }),
    );

    act(() => {
      capturedOnOpen?.();
    });
    expect(finishListener).toBeDefined();

    // Superseded initial scan (`completed = false`) -> no catch-up refresh.
    act(() => {
      finishListener?.(false);
    });
    expect(refreshDirs).not.toHaveBeenCalled();
    expect(triggerImmediateCheck).not.toHaveBeenCalled();

    unmount();

    // Unmounting while a mid-scan catch-up is still pending must unsubscribe and never fire.
    let pendingListener: ((completed: boolean) => void) | undefined;
    const unsubscribeSpy = vi.fn(() => {
      pendingListener = undefined;
    });
    const onFinishPending = vi.fn((listener: (completed: boolean) => void) => {
      pendingListener = listener;
      return unsubscribeSpy;
    });
    let unmountOnOpen: (() => void) | undefined;
    const unmountHook = renderHook(() =>
      useWorkspaceSync({
        runtime: {
          subscribeWorkspace: (_onEvent, options) => {
            unmountOnOpen = options?.onOpen;
            return () => {};
          },
          readFile: vi.fn(),
        },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: () => undefined },
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirs,
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck,
        hasInitialScanCompleted: () => false,
        getInitialScanListedDirs: () => [""],
        onInitialScanFinish: onFinishPending,
      }),
    );

    act(() => {
      unmountOnOpen?.();
    });
    expect(pendingListener).toBeDefined();

    // Unmount BEFORE the scan finishes -> unsubscribe runs and a stray callback is ignored.
    const capturedListener = pendingListener;
    unmountHook.unmount();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    expect(pendingListener).toBeUndefined();
    capturedListener?.(true);
    expect(refreshDirs).not.toHaveBeenCalled();
    expect(triggerImmediateCheck).not.toHaveBeenCalled();
  });

  it("closes the mid-scan cold-start gap end-to-end with useWorkspaceTree without double-scanning normal startup (M4-35)", async () => {
    const dirEntry = (path: string): FileEntry => ({
      name: path.split("/").pop() ?? path,
      path,
      kind: "directory",
      isHidden: false,
    });
    const nbEntry = (path: string): FileEntry => ({
      name: path.split("/").pop() ?? path,
      path,
      kind: "notebook",
      sizeBytes: 10,
      isHidden: false,
    });

    // Scenario A: WS opens mid-initial-scan AFTER "" and "notebooks" were listed while "data" is
    // already in flight (and "data/child" has not been queried yet); files created in "notebooks"
    // or "data" during that window must be discovered on catch-up without re-listing "data/child".
    const dataDeferred = makeDeferred<FileEntry[]>();
    let midScanFilesCreated = false;
    let dataCallCount = 0;
    const listCalls: string[] = [];
    const listFiles = vi.fn(async (dir = ""): Promise<FileEntry[]> => {
      listCalls.push(dir);
      if (dir === "") {
        return [dirEntry("notebooks"), dirEntry("data")];
      }
      if (dir === "notebooks") {
        return midScanFilesCreated
          ? [nbEntry("notebooks/existing.dsnb"), nbEntry("notebooks/created_mid_scan.dsnb")]
          : [nbEntry("notebooks/existing.dsnb")];
      }
      if (dir === "data") {
        dataCallCount += 1;
        if (dataCallCount === 1) {
          return dataDeferred.promise;
        }
        return [dirEntry("data/child"), nbEntry("data/created_while_inflight.dsnb")];
      }
      if (dir === "data/child") {
        return [nbEntry("data/child/post_ws.dsnb")];
      }
      return [];
    });

    let capturedOnOpen: (() => void) | undefined;
    const runtime = createMockRuntime({
      listFiles,
      subscribeWorkspace: (_onEvent, options) => {
        capturedOnOpen = options?.onOpen;
        return () => {};
      },
    });
    const triggerImmediateCheck = vi.fn();
    const tabsRef = { current: [] as OpenTab[] };
    const activeTabIdRef = { current: "tab-1" };

    const { result, unmount } = renderHook(() => {
      const tree = useWorkspaceTree({ runtime, showToast: vi.fn() });
      useWorkspaceSync({
        runtime,
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: () => undefined },
        scanWorkspaceTree: tree.scanWorkspaceTree,
        refreshDirs: tree.refreshDirs,
        refreshDirsForChanges: tree.refreshDirsForChanges,
        triggerImmediateCheck,
        hasInitialScanCompleted: tree.hasInitialScanCompleted,
        getInitialScanListedDirs: tree.getInitialScanListedDirs,
        onInitialScanFinish: tree.onInitialScanFinish,
      });
      return tree;
    });

    // Start initial scan: "" and "notebooks" resolve, "data" stays in flight.
    let scanPromise!: Promise<void>;
    await act(async () => {
      scanPromise = result.current.scanWorkspaceTree();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.hasInitialScanCompleted()).toBe(false);
    expect(result.current.getInitialScanListedDirs()).toEqual([
      "",
      "notebooks",
      "data",
    ]);

    // Files appear in "notebooks" (already listed) and "data" (in flight) BEFORE WS /api/ws opens.
    midScanFilesCreated = true;

    // WS opens mid-scan -> defers catch-up until initial scan finishes.
    act(() => {
      capturedOnOpen?.();
    });
    expect(listCalls).toEqual(["", "notebooks", "data"]);

    // Now "data" resolves (discovering "data/child", which is listed AFTER WS opened) -> initial
    // scan commits, then scoped catch-up refreshes "", "notebooks", and "data" without re-listing
    // "data/child".
    await act(async () => {
      dataDeferred.resolve([dirEntry("data/child")]);
      await scanPromise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      result.current.entriesByDir["notebooks"]?.map((e) => e.path),
    ).toEqual(["notebooks/existing.dsnb", "notebooks/created_mid_scan.dsnb"]);
    expect(result.current.entriesByDir["data"]?.map((e) => e.path)).toEqual([
      "data/child",
      "data/created_while_inflight.dsnb",
    ]);
    expect(listCalls.filter((d) => d === "notebooks")).toHaveLength(2);
    expect(listCalls.filter((d) => d === "data")).toHaveLength(2);
    expect(listCalls.filter((d) => d === "data/child")).toHaveLength(1);
    expect(triggerImmediateCheck).toHaveBeenCalledWith("tab-1");
    unmount();

    // Scenario B (normal startup): WS opens BEFORE "" resolves -> NO double scan.
    const rootDeferred = makeDeferred<FileEntry[]>();
    const normalCalls: string[] = [];
    const normalListFiles = vi.fn(async (dir = ""): Promise<FileEntry[]> => {
      normalCalls.push(dir);
      if (dir === "") {
        return rootDeferred.promise;
      }
      if (dir === "notebooks") {
        return [nbEntry("notebooks/existing.dsnb")];
      }
      return [];
    });

    let normalOnOpen: (() => void) | undefined;
    const normalRuntime = createMockRuntime({
      listFiles: normalListFiles,
      subscribeWorkspace: (_onEvent, options) => {
        normalOnOpen = options?.onOpen;
        return () => {};
      },
    });
    const normalCheck = vi.fn();

    const normalHook = renderHook(() => {
      const tree = useWorkspaceTree({ runtime: normalRuntime, showToast: vi.fn() });
      useWorkspaceSync({
        runtime: normalRuntime,
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: () => undefined },
        scanWorkspaceTree: tree.scanWorkspaceTree,
        refreshDirs: tree.refreshDirs,
        refreshDirsForChanges: tree.refreshDirsForChanges,
        triggerImmediateCheck: normalCheck,
        hasInitialScanCompleted: tree.hasInitialScanCompleted,
        getInitialScanListedDirs: tree.getInitialScanListedDirs,
        onInitialScanFinish: tree.onInitialScanFinish,
      });
      return tree;
    });

    let normalScan!: Promise<void>;
    act(() => {
      normalScan = normalHook.result.current.scanWorkspaceTree();
    });
    expect(normalHook.result.current.getInitialScanListedDirs()).toEqual([]);

    // WS opens before root finishes listing.
    act(() => {
      normalOnOpen?.();
    });

    await act(async () => {
      rootDeferred.resolve([dirEntry("notebooks")]);
      await normalScan;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(normalCalls).toEqual(["", "notebooks"]);
    expect(normalCheck).not.toHaveBeenCalled();
    normalHook.unmount();
  });
});

describe("useWorkspaceSync — rescan during rename vs real deletion (M4-16)", () => {
  it("ignores rescan not_found for oldPath arriving AFTER the tab was retargeted", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const readDeferred = makeDeferred<FileDocument>();
    const readFile = vi.fn(() => readDeferred.promise);
    const subscribeWorkspace = vi.fn((onEvent: (ev: WorkspaceEvent) => void) => {
      capturedOnEvent = onEvent;
      return () => {};
    });

    const queue = new FileSaveQueue({
      runtime: { writeFile: vi.fn() },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    const tabsRef = { current: [makeOpenNotebookTab("t1", "sales.dsnb")] };
    const activeTabIdRef = { current: "t1" };

    renderHook(() =>
      useWorkspaceSync({
        runtime: { subscribeWorkspace, readFile },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: (id) => (id === "t1" ? queue : undefined) },
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
      }),
    );

    // Rescan starts `readFile("sales.dsnb")`.
    act(() => {
      capturedOnEvent?.({ type: "workspaceChanged", rescan: true, changes: [] });
    });
    expect(readFile).toHaveBeenCalledWith("sales.dsnb");

    // Rename completes and retargets both tab and save queue to `revenue.dsnb`.
    tabsRef.current = [{ ...tabsRef.current[0]!, path: "revenue.dsnb", title: "revenue.dsnb" }];
    queue.retargetPath("revenue.dsnb");

    // Stale rescan `readFile("sales.dsnb")` now rejects with 404 -> must NOT conflict.
    await act(async () => {
      readDeferred.reject(new RuntimeError("not_found", "sales.dsnb not found"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(queue.getState().status).toBe("idle");
    expect(queue.getState().path).toBe("revenue.dsnb");
    queue.dispose();
  });

  it("ignores rescan not_found arriving BEFORE the rename response while the tab has a rename in flight", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const readDeferred = makeDeferred<FileDocument>();
    const readFile = vi.fn(() => readDeferred.promise);
    const subscribeWorkspace = vi.fn((onEvent: (ev: WorkspaceEvent) => void) => {
      capturedOnEvent = onEvent;
      return () => {};
    });

    const queue = new FileSaveQueue({
      runtime: { writeFile: vi.fn() },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    const tabsRef = { current: [makeOpenNotebookTab("t1", "sales.dsnb")] };
    const activeTabIdRef = { current: "t1" };
    const renamingTabIdsRef = { current: new Set<string>(["t1"]) };

    renderHook(() =>
      useWorkspaceSync({
        runtime: { subscribeWorkspace, readFile },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: (id) => (id === "t1" ? queue : undefined) },
        renamingTabIdsRef,
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
      }),
    );

    // Rescan fires while rename is in flight (server already renamed, client hasn't retargeted yet).
    act(() => {
      capturedOnEvent?.({ type: "workspaceChanged", rescan: true, changes: [] });
    });

    await act(async () => {
      readDeferred.reject(new RuntimeError("not_found", "sales.dsnb not found"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(queue.getState().status).toBe("idle");
    queue.dispose();
  });

  it("still raises a conflict on rescan not_found when no rename is in flight (real deletion)", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const readDeferred = makeDeferred<FileDocument>();
    const readFile = vi.fn(() => readDeferred.promise);
    const subscribeWorkspace = vi.fn((onEvent: (ev: WorkspaceEvent) => void) => {
      capturedOnEvent = onEvent;
      return () => {};
    });

    const queue = new FileSaveQueue({
      runtime: { writeFile: vi.fn() },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    const tabsRef = { current: [makeOpenNotebookTab("t1", "sales.dsnb")] };
    const activeTabIdRef = { current: "t1" };
    const renamingTabIdsRef = { current: new Set<string>() };

    renderHook(() =>
      useWorkspaceSync({
        runtime: { subscribeWorkspace, readFile },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: (id) => (id === "t1" ? queue : undefined) },
        renamingTabIdsRef,
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
      }),
    );

    act(() => {
      capturedOnEvent?.({ type: "workspaceChanged", rescan: true, changes: [] });
    });

    await act(async () => {
      readDeferred.reject(new RuntimeError("not_found", "sales.dsnb deleted"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(queue.getState().status).toBe("conflict");
    queue.dispose();
  });

  it("marks an open tab inside a removed ancestor folder as conflicted on workspaceChanged", () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const subscribeWorkspace = vi.fn((onEvent: (ev: WorkspaceEvent) => void) => {
      capturedOnEvent = onEvent;
      return () => {};
    });

    const queue = new FileSaveQueue({
      runtime: { writeFile: vi.fn() },
      path: "reports/sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });
    const tabsRef = { current: [makeOpenNotebookTab("t1", "reports/sales.dsnb")] };
    const activeTabIdRef = { current: "t1" };

    renderHook(() =>
      useWorkspaceSync({
        runtime: { subscribeWorkspace, readFile: vi.fn() },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: (id) => (id === "t1" ? queue : undefined) },
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
      }),
    );

    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [{ path: "reports", kind: "removed" }],
      });
    });

    expect(queue.getState().status).toBe("conflict");
    queue.dispose();
  });

  it("syncs open read-only text tabs on modified, removed, parent-folder removed, and rescan events (M4-26)", () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const subscribeWorkspace = vi.fn((onEvent: (ev: WorkspaceEvent) => void) => {
      capturedOnEvent = onEvent;
      return () => {};
    });

    const readOnlyEnv: OpenTab = {
      ...makeOpenNotebookTab("t-env", ".env"),
      kind: "text",
      cells: [],
      scriptText: "FOO=1\n",
      readOnly: true,
      readOnlyReason: "hiddenPath",
    };
    const readOnlyNested: OpenTab = {
      ...makeOpenNotebookTab("t-nested", ".cfg/app.env"),
      kind: "text",
      cells: [],
      scriptText: "BAR=1\n",
      readOnly: true,
      readOnlyReason: "hiddenPath",
    };
    const tabsRef = { current: [readOnlyEnv, readOnlyNested] };
    const activeTabIdRef = { current: "t-env" };
    const syncReadOnlyTabFromDisk = vi.fn(async () => {});
    const markReadOnlyTabRemoved = vi.fn();

    renderHook(() =>
      useWorkspaceSync({
        runtime: { subscribeWorkspace, readFile: vi.fn() },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: () => undefined },
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
        syncReadOnlyTabFromDisk,
        markReadOnlyTabRemoved,
      }),
    );

    // 1. External modification on `.env` triggers quiet re-fetch.
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [{ path: ".env", kind: "modified" }],
      });
    });
    expect(syncReadOnlyTabFromDisk).toHaveBeenCalledTimes(1);
    expect(syncReadOnlyTabFromDisk).toHaveBeenCalledWith("t-env", ".env");

    // 2. Direct removal of `.env` and ancestor folder removal of `.cfg` both mark removed.
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          { path: ".env", kind: "removed" },
          { path: ".cfg", kind: "removed" },
        ],
      });
    });
    expect(markReadOnlyTabRemoved).toHaveBeenCalledWith("t-env", ".env");
    expect(markReadOnlyTabRemoved).toHaveBeenCalledWith(
      "t-nested",
      ".cfg/app.env",
    );

    // 3. Rescan verifies all open read-only tabs while ignoring transient errors.
    syncReadOnlyTabFromDisk.mockClear();
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        rescan: true,
        changes: [],
      });
    });
    expect(syncReadOnlyTabFromDisk).toHaveBeenCalledWith("t-env", ".env", {
      ignoreTransientErrors: true,
    });
    expect(syncReadOnlyTabFromDisk).toHaveBeenCalledWith(
      "t-nested",
      ".cfg/app.env",
      { ignoreTransientErrors: true },
    );
  });

  it("re-syncs clean writable text tabs on versionless modified events and readOnly rescan transitions (chmod +x)", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const subscribeWorkspace = vi.fn((onEvent: (ev: WorkspaceEvent) => void) => {
      capturedOnEvent = onEvent;
      return () => {};
    });

    const queue = new FileSaveQueue({
      runtime: { writeFile: vi.fn() },
      path: "scripts/run.sh",
      initialVersion: "v1",
      debounceMs: 500,
    });
    const writableText: OpenTab = {
      ...makeOpenNotebookTab("t-sh", "scripts/run.sh"),
      kind: "text",
      cells: [],
      scriptText: "#!/bin/sh\necho hi\n",
      readOnly: false,
    };
    const tabsRef = { current: [writableText] };
    const activeTabIdRef = { current: "t-sh" };
    const syncReadOnlyTabFromDisk = vi.fn(async () => {});
    const readFile = vi.fn(
      async (): Promise<FileDocument> => ({
        kind: "text",
        path: "scripts/run.sh",
        version: "v1",
        text: "#!/bin/sh\necho hi\n",
        readOnly: true,
        readOnlyReason: "executable",
      }),
    );

    renderHook(() =>
      useWorkspaceSync({
        runtime: { subscribeWorkspace, readFile },
        enabled: true,
        tabsRef,
        activeTabIdRef,
        saveQueues: { get: (id) => (id === "t-sh" ? queue : undefined) },
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
        syncReadOnlyTabFromDisk,
      }),
    );

    // 1. Clean writable text tab receives versionless `modified` (e.g. `chmod +x`): syncs directly instead of conflict.
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [{ path: "scripts/run.sh", kind: "modified" }],
      });
    });
    expect(syncReadOnlyTabFromDisk).toHaveBeenCalledWith(
      "t-sh",
      "scripts/run.sh",
      { ignoreTransientErrors: true, allowWritable: true },
    );
    expect(queue.getState().status).toBe("idle");

    // 2. Rescan detects `fresh.readOnly === true` even when `version` is unchanged (`v1 === v1`).
    syncReadOnlyTabFromDisk.mockClear();
    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        rescan: true,
        changes: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(syncReadOnlyTabFromDisk).toHaveBeenCalledWith(
      "t-sh",
      "scripts/run.sh",
      { ignoreTransientErrors: true, allowWritable: true },
    );
    queue.dispose();
  });
});
