// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useGlobalShortcuts,
  type UseGlobalShortcutsOptions,
} from "../useGlobalShortcuts.ts";

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  "platform",
);

function stubNavigatorPlatform(platform: string): void {
  Object.defineProperty(window.navigator, "platform", {
    configurable: true,
    value: platform,
  });
}

function restoreNavigatorPlatform(): void {
  if (originalPlatformDescriptor) {
    Object.defineProperty(
      Navigator.prototype,
      "platform",
      originalPlatformDescriptor,
    );
  }
  // Remove own override on window.navigator if set.
  Reflect.deleteProperty(window.navigator, "platform");
}

function dispatchKeyDown(
  target: EventTarget,
  init: KeyboardEventInit,
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe("useGlobalShortcuts (renderHook)", () => {
  beforeEach(() => {
    stubNavigatorPlatform("MacIntel");
  });

  afterEach(() => {
    cleanup();
    restoreNavigatorPlatform();
    vi.restoreAllMocks();
  });

  it("registers a capture-phase window keydown listener on mount and removes it cleanly on unmount", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const onToggleLeftPane = vi.fn();
    const options: UseGlobalShortcutsOptions = {
      isReady: true,
      isModalOpen: false,
      onToggleLeftPane,
      onToggleRightPane: vi.fn(),
      onSave: vi.fn(),
    };

    const { unmount } = renderHook(() => useGlobalShortcuts(options), {
      reactStrictMode: true,
    });

    const keydownAddCalls = addSpy.mock.calls.filter(
      ([type]) => type === "keydown",
    );
    // StrictMode runs mount -> cleanup -> remount, leaving exactly one active capture listener.
    expect(keydownAddCalls).toHaveLength(2);
    for (const [, , capture] of keydownAddCalls) {
      expect(capture).toBe(true);
    }
    const keydownRemoveBeforeUnmount = removeSpy.mock.calls.filter(
      ([type]) => type === "keydown",
    );
    expect(keydownRemoveBeforeUnmount).toHaveLength(1);
    expect(keydownRemoveBeforeUnmount[0]![1]).toBe(keydownAddCalls[0]![1]);
    expect(keydownRemoveBeforeUnmount[0]![2]).toBe(true);

    // Empirically verify capture phase: a target/bubble listener on a child element that calls
    // stopPropagation() cannot block the window capture-phase shortcut listener.
    const child = document.createElement("button");
    document.body.appendChild(child);
    const childListener = vi.fn((e: KeyboardEvent) => {
      e.stopPropagation();
    });
    child.addEventListener("keydown", childListener);

    const beforeUnmount = dispatchKeyDown(child, {
      key: "b",
      code: "KeyB",
      metaKey: true,
    });
    expect(beforeUnmount.defaultPrevented).toBe(true);
    expect(onToggleLeftPane).toHaveBeenCalledTimes(1);

    // Unmounting removes the capture-phase listener so subsequent keydowns are ignored.
    unmount();

    const keydownRemoveCalls = removeSpy.mock.calls.filter(
      ([type]) => type === "keydown",
    );
    expect(keydownRemoveCalls.length).toBe(keydownAddCalls.length);
    const lastAddedListener = keydownAddCalls[keydownAddCalls.length - 1]![1];
    const lastRemovedCall =
      keydownRemoveCalls[keydownRemoveCalls.length - 1]!;
    expect(lastRemovedCall[1]).toBe(lastAddedListener);
    expect(lastRemovedCall[2]).toBe(true);

    const afterUnmount = dispatchKeyDown(child, {
      key: "b",
      code: "KeyB",
      metaKey: true,
    });
    expect(afterUnmount.defaultPrevented).toBe(false);
    expect(onToggleLeftPane).toHaveBeenCalledTimes(1);

    child.removeEventListener("keydown", childListener);
    child.remove();
  });

  it("picks up live updates when isReady, isModalOpen, and callbacks change without re-registering the listener", () => {
    const addSpy = vi.spyOn(window, "addEventListener");

    const firstLeft = vi.fn();
    const firstRight = vi.fn();
    const firstSave = vi.fn();
    const firstRunAll = vi.fn();
    const firstCancel = vi.fn();

    const { rerender } = renderHook(
      (props: UseGlobalShortcutsOptions) => useGlobalShortcuts(props),
      {
        initialProps: {
          isReady: false,
          isModalOpen: false,
          onToggleLeftPane: firstLeft,
          onToggleRightPane: firstRight,
          onSave: firstSave,
          onRunAll: firstRunAll,
          onCancelRun: firstCancel,
        },
        reactStrictMode: true,
      },
    );

    const initialKeydownRegistrations = addSpy.mock.calls.filter(
      ([type]) => type === "keydown",
    ).length;

    // While isReady === false, workspace shortcuts are suppressed, except Cmd+S still calls
    // preventDefault() to block the browser's native Save Page As dialog.
    const cmdBNotReady = dispatchKeyDown(window, {
      key: "b",
      code: "KeyB",
      metaKey: true,
    });
    expect(cmdBNotReady.defaultPrevented).toBe(false);
    expect(firstLeft).not.toHaveBeenCalled();

    const cmdSNotReady = dispatchKeyDown(window, {
      key: "s",
      code: "KeyS",
      metaKey: true,
    });
    expect(cmdSNotReady.defaultPrevented).toBe(true);
    expect(firstSave).not.toHaveBeenCalled();

    // Flip isReady -> true and pass fresh callback instances.
    const secondLeft = vi.fn();
    const secondRight = vi.fn();
    const secondSave = vi.fn();
    const secondRunAll = vi.fn();
    const secondCancel = vi.fn();

    rerender({
      isReady: true,
      isModalOpen: false,
      onToggleLeftPane: secondLeft,
      onToggleRightPane: secondRight,
      onSave: secondSave,
      onRunAll: secondRunAll,
      onCancelRun: secondCancel,
    });

    // The effect has an empty dependency array; rerenders must NOT re-register window listeners.
    expect(
      addSpy.mock.calls.filter(([type]) => type === "keydown").length,
    ).toBe(initialKeydownRegistrations);

    expect(
      dispatchKeyDown(window, { key: "b", code: "KeyB", metaKey: true })
        .defaultPrevented,
    ).toBe(true);
    expect(
      dispatchKeyDown(window, {
        key: "B",
        code: "KeyB",
        metaKey: true,
        shiftKey: true,
      }).defaultPrevented,
    ).toBe(true);
    expect(
      dispatchKeyDown(window, { key: "s", code: "KeyS", metaKey: true })
        .defaultPrevented,
    ).toBe(true);
    expect(
      dispatchKeyDown(window, {
        key: "Enter",
        code: "Enter",
        metaKey: true,
        shiftKey: true,
      }).defaultPrevented,
    ).toBe(true);
    expect(
      dispatchKeyDown(window, { key: ".", code: "Period", metaKey: true })
        .defaultPrevented,
    ).toBe(true);

    expect(firstLeft).not.toHaveBeenCalled();
    expect(secondLeft).toHaveBeenCalledTimes(1);
    expect(secondRight).toHaveBeenCalledTimes(1);
    expect(secondSave).toHaveBeenCalledTimes(1);
    expect(secondRunAll).toHaveBeenCalledTimes(1);
    expect(secondCancel).toHaveBeenCalledTimes(1);

    // Flip isModalOpen -> true: shortcuts pause again, while Cmd+S still blocks native Save.
    rerender({
      isReady: true,
      isModalOpen: true,
      onToggleLeftPane: secondLeft,
      onToggleRightPane: secondRight,
      onSave: secondSave,
      onRunAll: secondRunAll,
      onCancelRun: secondCancel,
    });

    expect(
      dispatchKeyDown(window, { key: "b", code: "KeyB", metaKey: true })
        .defaultPrevented,
    ).toBe(false);
    expect(
      dispatchKeyDown(window, { key: "s", code: "KeyS", metaKey: true })
        .defaultPrevented,
    ).toBe(true);
    expect(
      dispatchKeyDown(window, {
        key: "Enter",
        code: "Enter",
        metaKey: true,
        shiftKey: true,
      }).defaultPrevented,
    ).toBe(false);
    expect(secondLeft).toHaveBeenCalledTimes(1);
    expect(secondSave).toHaveBeenCalledTimes(1);
    expect(secondRunAll).toHaveBeenCalledTimes(1);

    // Flip isModalOpen -> false: shortcuts resume immediately.
    rerender({
      isReady: true,
      isModalOpen: false,
      onToggleLeftPane: secondLeft,
      onToggleRightPane: secondRight,
      onSave: secondSave,
      onRunAll: secondRunAll,
      onCancelRun: secondCancel,
    });

    expect(
      dispatchKeyDown(window, { key: "b", code: "KeyB", metaKey: true })
        .defaultPrevented,
    ).toBe(true);
    expect(secondLeft).toHaveBeenCalledTimes(2);
  });

  it("binds Ctrl (not Meta) on non-macOS platforms", () => {
    stubNavigatorPlatform("Linux x86_64");
    const onToggleLeftPane = vi.fn();
    const onSave = vi.fn();

    renderHook(
      () =>
        useGlobalShortcuts({
          isReady: true,
          isModalOpen: false,
          onToggleLeftPane,
          onToggleRightPane: vi.fn(),
          onSave,
        }),
      { reactStrictMode: true },
    );

    expect(
      dispatchKeyDown(window, { key: "b", code: "KeyB", metaKey: true })
        .defaultPrevented,
    ).toBe(false);
    expect(onToggleLeftPane).not.toHaveBeenCalled();

    expect(
      dispatchKeyDown(window, { key: "b", code: "KeyB", ctrlKey: true })
        .defaultPrevented,
    ).toBe(true);
    expect(onToggleLeftPane).toHaveBeenCalledTimes(1);

    expect(
      dispatchKeyDown(window, { key: "s", code: "KeyS", ctrlKey: true })
        .defaultPrevented,
    ).toBe(true);
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
