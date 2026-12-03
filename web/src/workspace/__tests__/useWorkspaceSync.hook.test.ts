// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SubscribeWorkspaceOptions, WorkspaceEvent } from "../../runtime/index.ts";
import { useWorkspaceSync } from "../useWorkspaceSync.ts";
import type { OpenTab } from "../types.ts";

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
