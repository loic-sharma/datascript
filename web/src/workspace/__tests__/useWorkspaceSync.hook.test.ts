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
  type WriteResult,
} from "../../runtime/index.ts";
import { useOpenTabs } from "../useOpenTabs.ts";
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

describe("useWorkspaceSync — cross-window rename provenance (M4-37)", () => {
  it("remaps open clean and dirty file tabs and save queue targets without flagging them as deleted", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const writeFile = vi.fn(
      async (): Promise<WriteResult> => ({ version: "v2" }),
    );
    const readFile = vi.fn(async (path: string): Promise<FileDocument> => {
      if (path === "sales.dsnb") {
        return {
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        };
      }
      return {
        kind: "script",
        path,
        version: "v10",
        text: "let x = 1;\n",
      };
    });
    const runtime = createMockRuntime({
      readFile,
      writeFile,
      subscribeWorkspace: (onEvent) => {
        capturedOnEvent = onEvent;
        return () => {};
      },
    });
    const triggerImmediateCheck = vi.fn();

    const { result } = renderHook(() => {
      const tabsState = useOpenTabs({ runtime, showToast: vi.fn() });
      useWorkspaceSync({
        runtime,
        enabled: true,
        tabsRef: tabsState.tabsRef,
        activeTabIdRef: tabsState.activeTabIdRef,
        saveQueues: tabsState.saveQueues,
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck,
        retargetTabsForRename: tabsState.retargetTabsForRename,
      });
      return tabsState;
    });

    // Open both a clean script tab and a notebook tab, then make the notebook tab dirty.
    await act(async () => {
      result.current.handleOpenFile({
        name: "query.ds",
        path: "query.ds",
        kind: "script",
        isHidden: false,
      });
      result.current.handleOpenFile({
        name: "sales.dsnb",
        path: "sales.dsnb",
        kind: "notebook",
        isHidden: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const salesTab = result.current.tabs.find((t) => t.path === "sales.dsnb")!;
    const queryTab = result.current.tabs.find((t) => t.path === "query.ds")!;
    act(() => {
      result.current.handleCellChange(
        salesTab.id,
        salesTab.cells[0]!.id,
        "from 'orders.csv' | take 5",
      );
    });
    expect(
      result.current.saveQueues.get(salesTab.id)?.getState().hasUnsavedChanges,
    ).toBe(true);

    // Another window renames `sales.dsnb` -> `revenue.dsnb` (unchanged disk version `v1`).
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "revenue.dsnb",
            kind: "created",
            version: "v1",
            renamedFrom: "sales.dsnb",
          },
          { path: "sales.dsnb", kind: "removed" },
        ],
      });
    });

    const renamedSales = result.current.tabs.find((t) => t.id === salesTab.id)!;
    expect(renamedSales.path).toBe("revenue.dsnb");
    expect(renamedSales.title).toBe("revenue.dsnb");
    expect(renamedSales.saveState?.path).toBe("revenue.dsnb");
    expect(renamedSales.saveState?.status).toBe("pending");
    expect(renamedSales.saveState?.hasUnsavedChanges).toBe(true);
    expect(renamedSales.saveState?.version).toBe("v1");

    // Flushing the dirty tab writes directly to the new path with preserved `expectedVersion`.
    await act(async () => {
      await result.current.saveQueues.get(salesTab.id)?.flush();
    });
    expect(writeFile).toHaveBeenCalledWith(
      "revenue.dsnb",
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv' | take 5" }],
      },
      "v1",
    );
    expect(
      result.current.saveQueues.get(salesTab.id)?.getState().status,
    ).toBe("idle");

    // Another window renames the clean script `query.ds` -> `analysis.ds` with unchanged version.
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "analysis.ds",
            kind: "created",
            version: "v10",
            renamedFrom: "query.ds",
          },
          { path: "query.ds", kind: "removed" },
        ],
      });
    });

    const renamedQuery = result.current.tabs.find((t) => t.id === queryTab.id)!;
    expect(renamedQuery.path).toBe("analysis.ds");
    expect(renamedQuery.title).toBe("analysis.ds");
    expect(renamedQuery.saveState?.path).toBe("analysis.ds");
    expect(renamedQuery.saveState?.status).toBe("idle");
    expect(renamedQuery.saveState?.version).toBe("v10");
    // Renames re-trigger live checking so relative source paths re-resolve against the new directory.
    expect(triggerImmediateCheck).toHaveBeenCalledTimes(2);
  });

  it("remaps open tabs inside a renamed folder, preserves dirty state, and remaps expanded tree folders", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const writeFile = vi.fn(
      async (): Promise<WriteResult> => ({ version: "v2" }),
    );
    const readFile = vi.fn(async (path: string): Promise<FileDocument> => {
      if (path.endsWith(".dsnb")) {
        return {
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        };
      }
      if (path.endsWith(".ds")) {
        return {
          kind: "script",
          path,
          version: "v5",
          text: "print 1\n",
        };
      }
      return {
        kind: "text",
        path,
        version: "v9",
        text: "[.ShellClassInfo]\n",
        readOnly: true,
        readOnlyReason: "hiddenPath",
      };
    });
    const listFiles = vi.fn(async (dir = ""): Promise<FileEntry[]> => {
      if (dir === "") {
        return [
          {
            name: "archive_reports",
            path: "archive_reports",
            kind: "directory",
            isHidden: false,
          },
        ];
      }
      if (dir === "reports") {
        return [
          {
            name: "sub",
            path: "reports/sub",
            kind: "directory",
            isHidden: false,
          },
          {
            name: "sales.dsnb",
            path: "reports/sales.dsnb",
            kind: "notebook",
            isHidden: false,
          },
        ];
      }
      if (dir === "archive_reports") {
        return [
          {
            name: "sub",
            path: "archive_reports/sub",
            kind: "directory",
            isHidden: false,
          },
          {
            name: "sales.dsnb",
            path: "archive_reports/sales.dsnb",
            kind: "notebook",
            isHidden: false,
          },
        ];
      }
      if (dir === "archive_reports/sub") {
        return [
          {
            name: "q1.ds",
            path: "archive_reports/sub/q1.ds",
            kind: "script",
            isHidden: false,
          },
        ];
      }
      return [];
    });

    const runtime = createMockRuntime({
      readFile,
      writeFile,
      listFiles,
      subscribeWorkspace: (onEvent) => {
        capturedOnEvent = onEvent;
        return () => {};
      },
    });

    const { result } = renderHook(() => {
      const tree = useWorkspaceTree({ runtime, showToast: vi.fn() });
      const tabsState = useOpenTabs({ runtime, showToast: vi.fn() });
      useWorkspaceSync({
        runtime,
        enabled: true,
        tabsRef: tabsState.tabsRef,
        activeTabIdRef: tabsState.activeTabIdRef,
        saveQueues: tabsState.saveQueues,
        scanWorkspaceTree: tree.scanWorkspaceTree,
        refreshDirsForChanges: tree.refreshDirsForChanges,
        triggerImmediateCheck: vi.fn(),
        syncReadOnlyTabFromDisk: tabsState.syncReadOnlyTabFromDisk,
        markReadOnlyTabRemoved: tabsState.markReadOnlyTabRemoved,
        retargetTabsForRename: tabsState.retargetTabsForRename,
      });
      return { tree, tabsState };
    });

    // Expand `reports` in the tree and open a notebook, a dirty nested script, and a read-only clutter text tab.
    await act(async () => {
      await result.current.tree.handleToggleDir("reports");
      result.current.tabsState.handleOpenFile({
        name: "sales.dsnb",
        path: "reports/sales.dsnb",
        kind: "notebook",
        isHidden: false,
      });
      result.current.tabsState.handleOpenFile({
        name: "q1.ds",
        path: "reports/sub/q1.ds",
        kind: "script",
        isHidden: false,
      });
      result.current.tabsState.handleOpenFile({
        name: "desktop.ini",
        path: "reports/desktop.ini",
        kind: "text",
        isHidden: true,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.tree.expandedDirs.has("reports")).toBe(true);
    const salesTab = result.current.tabsState.tabs.find(
      (t) => t.path === "reports/sales.dsnb",
    )!;
    const scriptTab = result.current.tabsState.tabs.find(
      (t) => t.path === "reports/sub/q1.ds",
    )!;
    const clutterTab = result.current.tabsState.tabs.find(
      (t) => t.path === "reports/desktop.ini",
    )!;

    // Make the nested script dirty.
    act(() => {
      result.current.tabsState.handleScriptChange(scriptTab.id, "print 2\n");
    });
    expect(
      result.current.tabsState.saveQueues.get(scriptTab.id)?.getState()
        .hasUnsavedChanges,
    ).toBe(true);

    // Another window renames `reports` -> `archive_reports`.
    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "archive_reports",
            kind: "created",
            renamedFrom: "reports",
          },
          {
            path: "archive_reports/sales.dsnb",
            kind: "created",
            version: "v1",
            renamedFrom: "reports/sales.dsnb",
          },
          {
            path: "archive_reports/sub",
            kind: "created",
            renamedFrom: "reports/sub",
          },
          {
            path: "archive_reports/sub/q1.ds",
            kind: "created",
            version: "v5",
            renamedFrom: "reports/sub/q1.ds",
          },
          { path: "reports", kind: "removed" },
          { path: "reports/sales.dsnb", kind: "removed" },
          { path: "reports/sub", kind: "removed" },
          { path: "reports/sub/q1.ds", kind: "removed" },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const nextSales = result.current.tabsState.tabs.find(
      (t) => t.id === salesTab.id,
    )!;
    const nextScript = result.current.tabsState.tabs.find(
      (t) => t.id === scriptTab.id,
    )!;
    const nextClutter = result.current.tabsState.tabs.find(
      (t) => t.id === clutterTab.id,
    )!;

    expect(nextSales.path).toBe("archive_reports/sales.dsnb");
    expect(nextSales.saveState?.path).toBe("archive_reports/sales.dsnb");
    expect(nextSales.saveState?.status).toBe("idle");

    expect(nextScript.path).toBe("archive_reports/sub/q1.ds");
    expect(nextScript.saveState?.path).toBe("archive_reports/sub/q1.ds");
    expect(nextScript.saveState?.status).toBe("pending");
    expect(nextScript.saveState?.hasUnsavedChanges).toBe(true);

    // Read-only clutter text tab (not emitted as a per-file change) remapped via ancestor folder!
    expect(nextClutter.path).toBe("archive_reports/desktop.ini");
    expect(nextClutter.loadError).toBeNull();

    // Expanded folder in the File Explorer remapped from `reports` -> `archive_reports`.
    expect(result.current.tree.expandedDirs.has("reports")).toBe(false);
    expect(result.current.tree.expandedDirs.has("archive_reports")).toBe(true);
    expect(
      result.current.tree.entriesByDir["archive_reports"]?.map((e) => e.path),
    ).toEqual(["archive_reports/sub", "archive_reports/sales.dsnb"]);

    // Saving the dirty nested script targets the new path cleanly.
    await act(async () => {
      await result.current.tabsState.saveQueues.get(scriptTab.id)?.flush();
    });
    expect(writeFile).toHaveBeenCalledWith(
      "archive_reports/sub/q1.ds",
      { text: "print 2\n" },
      "v5",
    );
  });

  it("remaps open tabs and expanded folders before rescanning on a large folder rename (rescan: true with top-level provenance)", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const writeFile = vi.fn(
      async (): Promise<WriteResult> => ({ version: "v11" }),
    );
    const readFile = vi.fn(async (path: string): Promise<FileDocument> => {
      if (path === "old_big/sales.dsnb") {
        return {
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "print 1" }],
        };
      }
      if (path === "old_big/sub/dirty.ds") {
        return {
          kind: "script",
          path,
          version: "v10",
          text: "print 10\n",
        };
      }
      if (path === "old_big/stale.dsnb") {
        return {
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "print 2" }],
        };
      }
      if (path === "old_big/desktop.ini") {
        return {
          kind: "text",
          path,
          version: "v9",
          text: "[.ShellClassInfo]\n",
          readOnly: true,
          readOnlyReason: "hiddenPath",
        };
      }
      throw new RuntimeError("not_found", `${path} not found`);
    });
    const listCalls: string[] = [];
    let renamedOnDisk = false;
    const listFiles = vi.fn(async (dir = ""): Promise<FileEntry[]> => {
      listCalls.push(dir);
      if (!renamedOnDisk) {
        if (dir === "") {
          return [
            {
              name: "old_big",
              path: "old_big",
              kind: "directory",
              isHidden: false,
            },
          ];
        }
        if (dir === "old_big") {
          return [
            {
              name: "sub",
              path: "old_big/sub",
              kind: "directory",
              isHidden: false,
            },
            {
              name: "sales.dsnb",
              path: "old_big/sales.dsnb",
              kind: "notebook",
              isHidden: false,
            },
          ];
        }
        if (dir === "old_big/sub") {
          return [
            {
              name: "dirty.ds",
              path: "old_big/sub/dirty.ds",
              kind: "script",
              isHidden: false,
            },
          ];
        }
        return [];
      }
      if (dir === "") {
        return [
          {
            name: "new_big",
            path: "new_big",
            kind: "directory",
            isHidden: false,
          },
        ];
      }
      if (dir === "new_big") {
        return [
          {
            name: "sub",
            path: "new_big/sub",
            kind: "directory",
            isHidden: false,
          },
          {
            name: "sales.dsnb",
            path: "new_big/sales.dsnb",
            kind: "notebook",
            isHidden: false,
          },
        ];
      }
      if (dir === "new_big/sub") {
        return [
          {
            name: "dirty.ds",
            path: "new_big/sub/dirty.ds",
            kind: "script",
            isHidden: false,
          },
        ];
      }
      throw new RuntimeError("not_found", `${dir} not found`);
    });
    const runtime = createMockRuntime({
      readFile,
      writeFile,
      listFiles,
      subscribeWorkspace: (onEvent) => {
        capturedOnEvent = onEvent;
        return () => {};
      },
    });

    const { result } = renderHook(() => {
      const tree = useWorkspaceTree({ runtime, showToast: vi.fn() });
      const tabsState = useOpenTabs({ runtime, showToast: vi.fn() });
      useWorkspaceSync({
        runtime,
        enabled: true,
        tabsRef: tabsState.tabsRef,
        activeTabIdRef: tabsState.activeTabIdRef,
        saveQueues: tabsState.saveQueues,
        scanWorkspaceTree: tree.scanWorkspaceTree,
        refreshDirsForChanges: tree.refreshDirsForChanges,
        remapExpandedDirsForChanges: tree.remapExpandedDirsForChanges,
        triggerImmediateCheck: vi.fn(),
        syncReadOnlyTabFromDisk: tabsState.syncReadOnlyTabFromDisk,
        markReadOnlyTabRemoved: tabsState.markReadOnlyTabRemoved,
        retargetTabsForRename: tabsState.retargetTabsForRename,
      });
      return { tree, tabsState };
    });

    await act(async () => {
      await result.current.tree.handleToggleDir("old_big");
      await result.current.tree.handleToggleDir("old_big/sub");
      result.current.tabsState.handleOpenFile({
        name: "sales.dsnb",
        path: "old_big/sales.dsnb",
        kind: "notebook",
        isHidden: false,
      });
      result.current.tabsState.handleOpenFile({
        name: "dirty.ds",
        path: "old_big/sub/dirty.ds",
        kind: "script",
        isHidden: false,
      });
      result.current.tabsState.handleOpenFile({
        name: "stale.dsnb",
        path: "old_big/stale.dsnb",
        kind: "notebook",
        isHidden: false,
      });
      result.current.tabsState.handleOpenFile({
        name: "desktop.ini",
        path: "old_big/desktop.ini",
        kind: "text",
        isHidden: true,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const dirtyTab = result.current.tabsState.tabs.find(
      (t) => t.path === "old_big/sub/dirty.ds",
    )!;
    act(() => {
      result.current.tabsState.handleScriptChange(dirtyTab.id, "print 11\n");
    });

    expect(result.current.tree.expandedDirs.has("old_big")).toBe(true);
    expect(result.current.tree.expandedDirs.has("old_big/sub")).toBe(true);

    readFile.mockClear();
    listCalls.length = 0;
    renamedOnDisk = true;
    // Simulate `old_big` no longer existing on disk after the large folder rename (`stale.dsnb`
    // also diverged to `v2` on disk).
    readFile.mockImplementation(async (path: string) => {
      if (path === "new_big/sales.dsnb") {
        return {
          kind: "notebook",
          path,
          version: "v1",
          cells: [{ kind: "datascript", text: "print 1" }],
        };
      }
      if (path === "new_big/sub/dirty.ds") {
        return {
          kind: "script",
          path,
          version: "v10",
          text: "print 10\n",
        };
      }
      if (path === "new_big/stale.dsnb") {
        return {
          kind: "notebook",
          path,
          version: "v2",
          cells: [{ kind: "datascript", text: "print 200" }],
        };
      }
      if (path === "new_big/desktop.ini") {
        return {
          kind: "text",
          path,
          version: "v9",
          text: "[.ShellClassInfo]\n",
          readOnly: true,
          readOnlyReason: "hiddenPath",
        };
      }
      throw new RuntimeError("not_found", `${path} not found`);
    });

    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        rescan: true,
        changes: [
          { path: "new_big", kind: "created", renamedFrom: "old_big" },
          { path: "old_big", kind: "removed" },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Expanded dirs remapped BEFORE `scanWorkspaceTree()` ran, so `old_big` is never queried.
    expect(result.current.tree.expandedDirs.has("old_big")).toBe(false);
    expect(result.current.tree.expandedDirs.has("old_big/sub")).toBe(false);
    expect(result.current.tree.expandedDirs.has("new_big")).toBe(true);
    expect(result.current.tree.expandedDirs.has("new_big/sub")).toBe(true);
    expect(listCalls).not.toContain("old_big");
    expect(listCalls).not.toContain("old_big/sub");
    expect(listCalls).toContain("new_big");
    expect(listCalls).toContain("new_big/sub");

    // Clean, dirty, diverged, and read-only tabs all remapped to `new_big/...` without stale reads.
    expect(readFile).toHaveBeenCalledWith("new_big/sales.dsnb");
    expect(readFile).toHaveBeenCalledWith("new_big/sub/dirty.ds");
    expect(readFile).toHaveBeenCalledWith("new_big/stale.dsnb");
    // Read-only text tab fetched only once (from directory retarget, not duplicated by rescan).
    expect(
      readFile.mock.calls.filter(([p]) => p === "new_big/desktop.ini"),
    ).toHaveLength(1);
    expect(
      readFile.mock.calls.some(([p]) => p.startsWith("old_big/")),
    ).toBe(false);

    const cleanTab = result.current.tabsState.tabs.find(
      (t) => t.path === "new_big/sales.dsnb",
    )!;
    expect(cleanTab.saveState?.path).toBe("new_big/sales.dsnb");
    expect(cleanTab.saveState?.status).toBe("idle");

    const nextDirty = result.current.tabsState.tabs.find(
      (t) => t.id === dirtyTab.id,
    )!;
    expect(nextDirty.path).toBe("new_big/sub/dirty.ds");
    expect(nextDirty.saveState?.path).toBe("new_big/sub/dirty.ds");
    expect(nextDirty.saveState?.status).toBe("pending");
    expect(nextDirty.saveState?.hasUnsavedChanges).toBe(true);

    const staleTab = result.current.tabsState.tabs.find(
      (t) => t.path === "new_big/stale.dsnb",
    )!;
    expect(staleTab.saveState?.path).toBe("new_big/stale.dsnb");
    expect(staleTab.saveState?.status).toBe("conflict");

    const readOnlyTab = result.current.tabsState.tabs.find(
      (t) => t.path === "new_big/desktop.ini",
    )!;
    expect(readOnlyTab.loadError).toBeNull();

    // Flushing the dirty tab writes to the remapped path with preserved version.
    await act(async () => {
      await result.current.tabsState.saveQueues.get(dirtyTab.id)?.flush();
    });
    expect(writeFile).toHaveBeenCalledWith(
      "new_big/sub/dirty.ds",
      { text: "print 11\n" },
      "v10",
    );
  });

  it("surfaces a conflict at the new path when disk version diverged, and handles kind-changing renames safely", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const readFile = vi.fn(async (path: string): Promise<FileDocument> => {
      if (path.endsWith(".ds")) {
        return {
          kind: "script",
          path,
          version: "v2",
          text: "print 1\n",
        };
      }
      return {
        kind: "notebook",
        path,
        version: "v1",
        cells: [{ kind: "datascript", text: "print 1" }],
      };
    });
    const runtime = createMockRuntime({
      readFile,
      subscribeWorkspace: (onEvent) => {
        capturedOnEvent = onEvent;
        return () => {};
      },
    });
    const cancelTabRuns = vi.fn();

    const { result } = renderHook(() => {
      const tabsState = useOpenTabs({ runtime, showToast: vi.fn() });
      useWorkspaceSync({
        runtime,
        enabled: true,
        tabsRef: tabsState.tabsRef,
        activeTabIdRef: tabsState.activeTabIdRef,
        saveQueues: tabsState.saveQueues,
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
        retargetTabsForRename: tabsState.retargetTabsForRename,
        cancelTabRuns,
      });
      return tabsState;
    });

    await act(async () => {
      result.current.handleOpenFile({
        name: "stale.dsnb",
        path: "stale.dsnb",
        kind: "notebook",
        isHidden: false,
      });
      result.current.handleOpenFile({
        name: "clean_convert.dsnb",
        path: "clean_convert.dsnb",
        kind: "notebook",
        isHidden: false,
      });
      result.current.handleOpenFile({
        name: "dirty_convert.dsnb",
        path: "dirty_convert.dsnb",
        kind: "notebook",
        isHidden: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const staleTab = result.current.tabs.find((t) => t.path === "stale.dsnb")!;
    const cleanConvertTab = result.current.tabs.find(
      (t) => t.path === "clean_convert.dsnb",
    )!;
    const dirtyConvertTab = result.current.tabs.find(
      (t) => t.path === "dirty_convert.dsnb",
    )!;

    // Make `dirty_convert.dsnb` dirty before another window converts it to `.ds`.
    act(() => {
      result.current.handleCellChange(
        dirtyConvertTab.id,
        dirtyConvertTab.cells[0]!.id,
        "print 999",
      );
    });

    // 1. Diverged version rename (`v2 !== v1`): remaps to new path AND enters conflict there.
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "renamed_stale.dsnb",
            kind: "created",
            version: "v2",
            renamedFrom: "stale.dsnb",
          },
          { path: "stale.dsnb", kind: "removed" },
        ],
      });
    });
    const nextStale = result.current.tabs.find((t) => t.id === staleTab.id)!;
    expect(nextStale.path).toBe("renamed_stale.dsnb");
    expect(nextStale.saveState?.path).toBe("renamed_stale.dsnb");
    expect(nextStale.saveState?.status).toBe("conflict");

    // 2. Clean `.dsnb` -> `.ds` rename: cancels runs and reloads cleanly as script.
    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "clean_convert.ds",
            kind: "created",
            version: "v2",
            renamedFrom: "clean_convert.dsnb",
          },
          { path: "clean_convert.dsnb", kind: "removed" },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cancelTabRuns).toHaveBeenCalledWith(cleanConvertTab.id);
    const nextClean = result.current.tabs.find(
      (t) => t.id === cleanConvertTab.id,
    )!;
    expect(nextClean.kind).toBe("script");
    expect(nextClean.path).toBe("clean_convert.ds");
    expect(nextClean.saveState?.status).toBe("idle");

    // 3. Dirty `.dsnb` -> `.ds` rename: preserves unsaved edits in conflict instead of silently discarding them.
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "dirty_convert.ds",
            kind: "created",
            version: "v2",
            renamedFrom: "dirty_convert.dsnb",
          },
          { path: "dirty_convert.dsnb", kind: "removed" },
        ],
      });
    });
    const nextDirty = result.current.tabs.find(
      (t) => t.id === dirtyConvertTab.id,
    )!;
    expect(nextDirty.kind).toBe("notebook");
    expect(nextDirty.cells[0]?.text).toBe("print 999");
    expect(nextDirty.saveState?.status).toBe("conflict");
  });

  it("quietly transitions a clean Markdown tab to read-only on modified without version and refreshes on rescan", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const readFile = vi
      .fn<() => Promise<FileDocument>>()
      .mockResolvedValueOnce({
        path: "README.md",
        kind: "markdown",
        version: "v1",
        text: "# Initial\n",
      })
      .mockResolvedValueOnce({
        path: "README.md",
        kind: "markdown",
        version: "v2",
        text: "# Executable now\n",
        readOnly: true,
        readOnlyReason: "executable",
      })
      .mockResolvedValueOnce({
        path: "README.md",
        kind: "markdown",
        version: "v3",
        text: "# Updated on disk\n",
        readOnly: true,
        readOnlyReason: "executable",
      });
    const runtime = createMockRuntime({
      readFile,
      subscribeWorkspace: (onEvent) => {
        capturedOnEvent = onEvent;
        return () => {};
      },
    });

    const { result } = renderHook(() => {
      const tabsState = useOpenTabs({ runtime, showToast: vi.fn() });
      useWorkspaceSync({
        runtime,
        enabled: true,
        tabsRef: tabsState.tabsRef,
        activeTabIdRef: tabsState.activeTabIdRef,
        saveQueues: tabsState.saveQueues,
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
        syncReadOnlyTabFromDisk: tabsState.syncReadOnlyTabFromDisk,
      });
      return tabsState;
    });

    await act(async () => {
      result.current.handleOpenFile({
        name: "README.md",
        path: "README.md",
        kind: "markdown",
        isHidden: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const tabId = result.current.tabs.find((t) => t.path === "README.md")!.id;
    act(() => {
      result.current.handleSetMarkdownEditing(tabId, true);
    });
    expect(result.current.tabs.find((t) => t.id === tabId)?.markdownEditing).toBe(
      true,
    );

    // 1. Metadata-only change (`chmod +x` -> `modified` without `version`): flips clean `.md` tab to read-only and exits edit mode.
    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [{ path: "README.md", kind: "modified" }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const roTab = result.current.tabs.find((t) => t.id === tabId)!;
    expect(roTab.readOnly).toBe(true);
    expect(roTab.readOnlyReason).toBe("executable");
    expect(roTab.markdownEditing).toBe(false);
    expect(roTab.scriptText).toBe("# Executable now\n");

    // 2. Rescan refreshes an open read-only Markdown tab quietly from disk.
    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        rescan: true,
        changes: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const refreshedTab = result.current.tabs.find((t) => t.id === tabId)!;
    expect(refreshedTab.readOnly).toBe(true);
    expect(refreshedTab.scriptText).toBe("# Updated on disk\n");
  });

  it("handles cross-window .md <-> .txt renames cleanly and preserves unsaved edits on dirty text/markdown switches", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const readFile = vi.fn(async (filePath: string): Promise<FileDocument> => {
      if (filePath.endsWith(".md")) {
        return {
          kind: "markdown",
          path: filePath,
          version: "v1",
          text: `# ${filePath}\n`,
        };
      }
      return {
        kind: "text",
        path: filePath,
        version: "v1",
        text: `plain ${filePath}\n`,
      };
    });
    const writeFile = vi.fn(
      async (filePath: string): Promise<{ version: string }> => ({
        version: `saved:${filePath}`,
      }),
    );
    const runtime = createMockRuntime({
      readFile,
      writeFile,
      subscribeWorkspace: (onEvent) => {
        capturedOnEvent = onEvent;
        return () => {};
      },
    });

    const { result } = renderHook(() => {
      const tabsState = useOpenTabs({ runtime, showToast: vi.fn() });
      useWorkspaceSync({
        runtime,
        enabled: true,
        tabsRef: tabsState.tabsRef,
        activeTabIdRef: tabsState.activeTabIdRef,
        saveQueues: tabsState.saveQueues,
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
        retargetTabsForRename: tabsState.retargetTabsForRename,
      });
      return tabsState;
    });

    await act(async () => {
      result.current.handleOpenFile({
        name: "clean.md",
        path: "clean.md",
        kind: "markdown",
        isHidden: false,
      });
      result.current.handleOpenFile({
        name: "clean.txt",
        path: "clean.txt",
        kind: "text",
        isHidden: false,
      });
      result.current.handleOpenFile({
        name: "dirty.txt",
        path: "dirty.txt",
        kind: "text",
        isHidden: false,
      });
      result.current.handleOpenFile({
        name: "dirty.md",
        path: "dirty.md",
        kind: "markdown",
        isHidden: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const cleanMdId = result.current.tabs.find((t) => t.path === "clean.md")!.id;
    const cleanTxtId = result.current.tabs.find((t) => t.path === "clean.txt")!.id;
    const dirtyTxtId = result.current.tabs.find((t) => t.path === "dirty.txt")!.id;
    const dirtyMdId = result.current.tabs.find((t) => t.path === "dirty.md")!.id;

    // Make `dirty.txt` and `dirty.md` have pending unsaved edits.
    act(() => {
      result.current.handleScriptChange(dirtyTxtId, "# Draft heading\n");
      result.current.handleScriptChange(dirtyMdId, "Edited markdown as text\n");
    });

    // 1. Clean `.md` -> `.txt` switches kind to `"text"` and reloads as text.
    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "clean_now.txt",
            kind: "created",
            version: "v1",
            renamedFrom: "clean.md",
          },
          { path: "clean.md", kind: "removed" },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const nextCleanMd = result.current.tabs.find((t) => t.id === cleanMdId)!;
    expect(nextCleanMd.kind).toBe("text");
    expect(nextCleanMd.path).toBe("clean_now.txt");
    expect(nextCleanMd.markdownEditing).toBeUndefined();

    // 2. Clean `.txt` -> `.md` switches kind to `"markdown"` (rendered by default).
    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "clean_now.md",
            kind: "created",
            version: "v1",
            renamedFrom: "clean.txt",
          },
          { path: "clean.txt", kind: "removed" },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const nextCleanTxt = result.current.tabs.find((t) => t.id === cleanTxtId)!;
    expect(nextCleanTxt.kind).toBe("markdown");
    expect(nextCleanTxt.path).toBe("clean_now.md");
    expect(nextCleanTxt.markdownEditing).toBe(false);

    // 3. Dirty `.txt` -> `.md` remaps path & save queue, switches kind in place, and flushes to `.md`.
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "dirty_now.md",
            kind: "created",
            version: "v1",
            renamedFrom: "dirty.txt",
          },
          { path: "dirty.txt", kind: "removed" },
        ],
      });
    });
    const nextDirtyTxt = result.current.tabs.find((t) => t.id === dirtyTxtId)!;
    expect(nextDirtyTxt.kind).toBe("markdown");
    expect(nextDirtyTxt.path).toBe("dirty_now.md");
    expect(nextDirtyTxt.markdownEditing).toBe(true);
    expect(nextDirtyTxt.scriptText).toBe("# Draft heading\n");

    await act(async () => {
      await result.current.saveQueues.get(dirtyTxtId)?.flush();
    });
    expect(writeFile).toHaveBeenCalledWith(
      "dirty_now.md",
      { text: "# Draft heading\n" },
      "v1",
    );

    // 4. Dirty `.md` -> `.txt` remaps path & save queue, switches kind in place, and flushes to `.txt`.
    act(() => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        changes: [
          {
            path: "dirty_now.txt",
            kind: "created",
            version: "v1",
            renamedFrom: "dirty.md",
          },
          { path: "dirty.md", kind: "removed" },
        ],
      });
    });
    const nextDirtyMd = result.current.tabs.find((t) => t.id === dirtyMdId)!;
    expect(nextDirtyMd.kind).toBe("text");
    expect(nextDirtyMd.path).toBe("dirty_now.txt");
    expect(nextDirtyMd.markdownEditing).toBeUndefined();
    expect(nextDirtyMd.scriptText).toBe("Edited markdown as text\n");

    await act(async () => {
      await result.current.saveQueues.get(dirtyMdId)?.flush();
    });
    expect(writeFile).toHaveBeenCalledWith(
      "dirty_now.txt",
      { text: "Edited markdown as text\n" },
      "v1",
    );
  });

  it("skips rescan re-fetches and preserves large read-only/plain-text and gated tabs across rescan and folder rename (M4-29)", async () => {
    let capturedOnEvent: ((ev: WorkspaceEvent) => void) | undefined;
    const readFile = vi.fn(async (filePath: string): Promise<FileDocument> => {
      if (filePath.endsWith(".md")) {
        return {
          path: filePath,
          kind: "markdown",
          version: "v-md",
          text: "# Big doc\n",
          readOnly: false,
        };
      }
      return {
        path: filePath,
        kind: "text",
        version: "v-txt",
        text: "big log line\n",
        readOnly: false,
      };
    });
    const runtime = createMockRuntime({
      readFile,
      subscribeWorkspace: (onEvent) => {
        capturedOnEvent = onEvent;
        return () => {};
      },
    });

    const { result } = renderHook(() => {
      const tabsState = useOpenTabs({ runtime, showToast: vi.fn() });
      useWorkspaceSync({
        runtime,
        enabled: true,
        tabsRef: tabsState.tabsRef,
        activeTabIdRef: tabsState.activeTabIdRef,
        saveQueues: tabsState.saveQueues,
        scanWorkspaceTree: vi.fn(async () => {}),
        refreshDirsForChanges: vi.fn(async () => {}),
        triggerImmediateCheck: vi.fn(),
        retargetTabsForRename: tabsState.retargetTabsForRename,
        syncReadOnlyTabFromDisk: tabsState.syncReadOnlyTabFromDisk,
      });
      return tabsState;
    });

    // Open: (a) large text opened read-only, (b) large Markdown opened as plain text,
    // (c) gated confirm_open file, (d) gated too_large file — all under `docs/`.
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
    await act(async () => {
      result.current.handleConfirmOpenLargeFile(logTabId, { readOnly: true });
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      result.current.handleOpenFile({
        name: "huge.md",
        path: "docs/huge.md",
        kind: "markdown",
        sizeBytes: 512 * 1024,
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
      await Promise.resolve();
    });

    act(() => {
      result.current.handleOpenFile({
        name: "pending.log",
        path: "docs/pending.log",
        kind: "text",
        sizeBytes: 4 * 1024 * 1024,
        isHidden: false,
      });
    });
    const confirmTabId = result.current.activeTab.id;

    act(() => {
      result.current.handleOpenFile({
        name: "giant.log",
        path: "docs/giant.log",
        kind: "text",
        sizeBytes: 20 * 1024 * 1024,
        isHidden: false,
      });
    });
    const tooLargeTabId = result.current.activeTab.id;

    expect(readFile).toHaveBeenCalledTimes(2);
    readFile.mockClear();

    // 1. WebSocket reconnect / overflow `ev.rescan` must NOT re-fetch any of these tabs,
    // must keep `largeFile` / `largeMarkdown` read-only without save queues, and keep `huge.md`
    // in plain-text (`kind: "text"`) mode.
    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        rescan: true,
        changes: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(readFile).not.toHaveBeenCalled();
    const logTabAfterRescan = result.current.tabs.find((t) => t.id === logTabId)!;
    expect(logTabAfterRescan.readOnly).toBe(true);
    expect(logTabAfterRescan.readOnlyReason).toBe("largeFile");
    expect(result.current.saveQueues.has(logTabId)).toBe(false);

    const mdTabAfterRescan = result.current.tabs.find((t) => t.id === mdTabId)!;
    expect(mdTabAfterRescan.kind).toBe("text");
    expect(mdTabAfterRescan.readOnly).toBe(true);
    expect(mdTabAfterRescan.readOnlyReason).toBe("largeMarkdown");
    expect(result.current.saveQueues.has(mdTabId)).toBe(false);

    expect(
      result.current.tabs.find((t) => t.id === confirmTabId)?.largeFileGate
        ?.kind,
    ).toBe("confirm_open");
    expect(
      result.current.tabs.find((t) => t.id === tooLargeTabId)?.largeFileGate,
    ).toEqual({
      kind: "too_large",
      sizeBytes: 20 * 1024 * 1024,
      maxBytes: 16 * 1024 * 1024,
    });

    // 2. Ancestor folder rename (`docs` -> `archive`, even paired with `rescan: true`) updates
    // paths in place without calling `readFile`, attaching save queues, or clearing gates/mode.
    await act(async () => {
      capturedOnEvent?.({
        type: "workspaceChanged",
        rescan: true,
        changes: [
          { path: "archive", kind: "created", renamedFrom: "docs" },
          { path: "docs", kind: "removed" },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(readFile).not.toHaveBeenCalled();
    const renamedLog = result.current.tabs.find((t) => t.id === logTabId)!;
    expect(renamedLog.path).toBe("archive/big.log");
    expect(renamedLog.readOnly).toBe(true);
    expect(renamedLog.readOnlyReason).toBe("largeFile");
    expect(result.current.saveQueues.has(logTabId)).toBe(false);

    const renamedMd = result.current.tabs.find((t) => t.id === mdTabId)!;
    expect(renamedMd.path).toBe("archive/huge.md");
    expect(renamedMd.kind).toBe("text");
    expect(renamedMd.readOnly).toBe(true);
    expect(renamedMd.readOnlyReason).toBe("largeMarkdown");
    expect(result.current.saveQueues.has(mdTabId)).toBe(false);

    const renamedConfirm = result.current.tabs.find(
      (t) => t.id === confirmTabId,
    )!;
    expect(renamedConfirm.path).toBe("archive/pending.log");
    expect(renamedConfirm.largeFileGate?.kind).toBe("confirm_open");
    expect(result.current.saveQueues.has(confirmTabId)).toBe(false);

    const renamedTooLarge = result.current.tabs.find(
      (t) => t.id === tooLargeTabId,
    )!;
    expect(renamedTooLarge.path).toBe("archive/giant.log");
    expect(renamedTooLarge.largeFileGate).toEqual({
      kind: "too_large",
      sizeBytes: 20 * 1024 * 1024,
      maxBytes: 16 * 1024 * 1024,
    });
  });
});
