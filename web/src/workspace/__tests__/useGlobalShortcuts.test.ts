import { describe, expect, it, vi } from "vitest";
import {
  createGlobalShortcutHandler,
  matchesShortcutLetter,
  type ShortcutKeyEvent,
  type UseGlobalShortcutsOptions,
} from "../useGlobalShortcuts.ts";

function makeEvent(
  overrides: Partial<Omit<ShortcutKeyEvent, "preventDefault">> = {},
): ShortcutKeyEvent & { preventDefault: ReturnType<typeof vi.fn<() => void>> } {
  return {
    key: "",
    code: "",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: vi.fn<() => void>(),
    ...overrides,
  };
}

describe("matchesShortcutLetter", () => {
  it("matches Latin layouts by logical key (e.g. Dvorak)", () => {
    // On Dvorak, logical 'b' sits on physical KeyN.
    expect(matchesShortcutLetter({ key: "b", code: "KeyN" }, "b", "KeyB")).toBe(
      true,
    );
    expect(matchesShortcutLetter({ key: "B", code: "KeyN" }, "b", "KeyB")).toBe(
      true,
    );
    // Physical KeyB produces logical 'x' on Dvorak and must not trigger 'b'.
    expect(matchesShortcutLetter({ key: "x", code: "KeyB" }, "b", "KeyB")).toBe(
      false,
    );
  });

  it("falls back to physical code on non-Latin layouts", () => {
    expect(
      matchesShortcutLetter({ key: "и", code: "KeyB" }, "b", "KeyB"),
    ).toBe(true);
    expect(
      matchesShortcutLetter({ key: "ы", code: "KeyS" }, "s", "KeyS"),
    ).toBe(true);
    expect(
      matchesShortcutLetter({ key: "и", code: "KeyB" }, "s", "KeyS"),
    ).toBe(false);
  });
});

describe("createGlobalShortcutHandler", () => {
  function setup(
    overrides: Partial<UseGlobalShortcutsOptions> = {},
    mac = true,
  ) {
    const options: UseGlobalShortcutsOptions = {
      isReady: true,
      isModalOpen: false,
      onToggleLeftPane: vi.fn(),
      onToggleRightPane: vi.fn(),
      onSave: vi.fn(),
      ...overrides,
    };
    const handler = createGlobalShortcutHandler(() => options, () => mac);
    return { options, handler };
  }

  it("handles Cmd+B, Cmd+Shift+B, and Cmd+S on macOS and ignores Ctrl+B", () => {
    const { options, handler } = setup({}, true);

    const cmdB = makeEvent({ key: "b", code: "KeyB", metaKey: true });
    handler(cmdB);
    expect(cmdB.preventDefault).toHaveBeenCalledTimes(1);
    expect(options.onToggleLeftPane).toHaveBeenCalledTimes(1);

    // Emacs-style Ctrl+B on macOS must not be hijacked.
    const ctrlB = makeEvent({ key: "b", code: "KeyB", ctrlKey: true });
    handler(ctrlB);
    expect(ctrlB.preventDefault).not.toHaveBeenCalled();
    expect(options.onToggleLeftPane).toHaveBeenCalledTimes(1);

    const cmdShiftB = makeEvent({
      key: "B",
      code: "KeyB",
      metaKey: true,
      shiftKey: true,
    });
    handler(cmdShiftB);
    expect(cmdShiftB.preventDefault).toHaveBeenCalledTimes(1);
    expect(options.onToggleRightPane).toHaveBeenCalledTimes(1);

    const cmdS = makeEvent({ key: "s", code: "KeyS", metaKey: true });
    handler(cmdS);
    expect(cmdS.preventDefault).toHaveBeenCalledTimes(1);
    expect(options.onSave).toHaveBeenCalledTimes(1);

    // Cmd+Shift+S is not bound and must neither preventDefault nor invoke onSave.
    const cmdShiftS = makeEvent({
      key: "S",
      code: "KeyS",
      metaKey: true,
      shiftKey: true,
    });
    handler(cmdShiftS);
    expect(cmdShiftS.preventDefault).not.toHaveBeenCalled();
    expect(options.onSave).toHaveBeenCalledTimes(1);
  });

  it("uses Ctrl on non-macOS and ignores Meta and Alt combinations", () => {
    const { options, handler } = setup({}, false);

    const ctrlB = makeEvent({ key: "b", code: "KeyB", ctrlKey: true });
    handler(ctrlB);
    expect(options.onToggleLeftPane).toHaveBeenCalledTimes(1);

    const metaB = makeEvent({ key: "b", code: "KeyB", metaKey: true });
    handler(metaB);
    expect(options.onToggleLeftPane).toHaveBeenCalledTimes(1);

    const ctrlAltS = makeEvent({
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      altKey: true,
    });
    handler(ctrlAltS);
    expect(ctrlAltS.preventDefault).not.toHaveBeenCalled();
    expect(options.onSave).not.toHaveBeenCalled();
  });

  it("always suppresses browser Save dialog on Cmd/Ctrl+S even while connecting or with a modal open", () => {
    const connecting = setup({ isReady: false }, true);
    const saveWhileLoading = makeEvent({
      key: "s",
      code: "KeyS",
      metaKey: true,
    });
    connecting.handler(saveWhileLoading);
    expect(saveWhileLoading.preventDefault).toHaveBeenCalledTimes(1);
    expect(connecting.options.onSave).not.toHaveBeenCalled();

    const modalOpen = setup({ isModalOpen: true }, true);
    const saveInModal = makeEvent({ key: "s", code: "KeyS", metaKey: true });
    modalOpen.handler(saveInModal);
    expect(saveInModal.preventDefault).toHaveBeenCalledTimes(1);
    expect(modalOpen.options.onSave).not.toHaveBeenCalled();

    const toggleInModal = makeEvent({ key: "b", code: "KeyB", metaKey: true });
    modalOpen.handler(toggleInModal);
    expect(toggleInModal.preventDefault).not.toHaveBeenCalled();
    expect(modalOpen.options.onToggleLeftPane).not.toHaveBeenCalled();
  });

  it("handles Cmd/Ctrl+Shift+Enter (Run all) and Cmd/Ctrl+. (Cancel run)", () => {
    const onRunAll = vi.fn();
    const onCancelRun = vi.fn();
    const { handler } = setup({ onRunAll, onCancelRun }, true);

    const runAllEvt = makeEvent({
      key: "Enter",
      code: "Enter",
      metaKey: true,
      shiftKey: true,
    });
    handler(runAllEvt);
    expect(runAllEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(onRunAll).toHaveBeenCalledTimes(1);

    const cancelEvt = makeEvent({
      key: ".",
      code: "Period",
      metaKey: true,
    });
    handler(cancelEvt);
    expect(cancelEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(onCancelRun).toHaveBeenCalledTimes(1);
  });
});
