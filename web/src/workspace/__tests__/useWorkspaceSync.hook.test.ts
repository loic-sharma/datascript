// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  FileSaveQueue,
  RuntimeError,
  type FileDocument,
  type SubscribeWorkspaceOptions,
  type WorkspaceEvent,
} from "../../runtime/index.ts";
import { useWorkspaceSync } from "../useWorkspaceSync.ts";
import type { OpenTab } from "../types.ts";
import { makeDeferred } from "./hookTestUtils.ts";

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
});
