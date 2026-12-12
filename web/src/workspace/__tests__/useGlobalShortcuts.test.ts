import { describe, expect, it, vi } from "vitest";
import {
  createGlobalShortcutHandler,
  isModAltEnterShortcut,
  isTextInputTarget,
  matchesShortcutLetter,
  type ShortcutKeyEvent,
  type UseGlobalShortcutsOptions,
} from "../useGlobalShortcuts.ts";

function makeEvent(
  overrides: Partial<
    Omit<ShortcutKeyEvent, "preventDefault" | "stopPropagation">
  > = {},
): ShortcutKeyEvent & {
  preventDefault: ReturnType<typeof vi.fn<() => void>>;
  stopPropagation: ReturnType<typeof vi.fn<() => void>>;
} {
  return {
    key: "",
    code: "",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    preventDefault: vi.fn<() => void>(),
    stopPropagation: vi.fn<() => void>(),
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

  it("handles Cmd+Shift+E (macOS) and Ctrl+Shift+E (Win/Linux) for Focus File Explorer", () => {
    const onFocusMac = vi.fn();
    const macSetup = setup({ onFocusFileExplorer: onFocusMac }, true);
    const cmdShiftE = makeEvent({
      key: "E",
      code: "KeyE",
      metaKey: true,
      shiftKey: true,
    });
    macSetup.handler(cmdShiftE);
    expect(cmdShiftE.preventDefault).toHaveBeenCalledTimes(1);
    expect(onFocusMac).toHaveBeenCalledTimes(1);

    // Bare Cmd+E without Shift must not trigger Focus File Explorer.
    const cmdE = makeEvent({ key: "e", code: "KeyE", metaKey: true });
    macSetup.handler(cmdE);
    expect(cmdE.preventDefault).not.toHaveBeenCalled();
    expect(onFocusMac).toHaveBeenCalledTimes(1);

    // Non-macOS uses Ctrl+Shift+E.
    const onFocusLin = vi.fn();
    const linSetup = setup({ onFocusFileExplorer: onFocusLin }, false);
    const ctrlShiftE = makeEvent({
      key: "E",
      code: "KeyE",
      ctrlKey: true,
      shiftKey: true,
    });
    linSetup.handler(ctrlShiftE);
    expect(ctrlShiftE.preventDefault).toHaveBeenCalledTimes(1);
    expect(onFocusLin).toHaveBeenCalledTimes(1);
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

  it("handles Cmd/Ctrl+K, Cmd/Ctrl+Shift+P (Command Palette) and Cmd/Ctrl+P (Quick Open) across macOS and Windows/Linux", () => {
    const onOpenCommandPalette = vi.fn();
    const onOpenQuickOpen = vi.fn();
    const macSetup = setup({ onOpenCommandPalette, onOpenQuickOpen }, true);

    // Cmd+K opens Command Palette on macOS.
    const cmdK = makeEvent({ key: "k", code: "KeyK", metaKey: true });
    macSetup.handler(cmdK);
    expect(cmdK.preventDefault).toHaveBeenCalledTimes(1);
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);

    // Emacs Ctrl+K on macOS must NOT open Command Palette.
    const ctrlK = makeEvent({ key: "k", code: "KeyK", ctrlKey: true });
    macSetup.handler(ctrlK);
    expect(ctrlK.preventDefault).not.toHaveBeenCalled();
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);

    // Cmd+Shift+P alias opens Command Palette on macOS.
    const cmdShiftP = makeEvent({
      key: "P",
      code: "KeyP",
      metaKey: true,
      shiftKey: true,
    });
    macSetup.handler(cmdShiftP);
    expect(cmdShiftP.preventDefault).toHaveBeenCalledTimes(1);
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(2);

    // Cmd+P opens Quick Open on macOS (including non-Latin physical KeyP fallback).
    const cmdP = makeEvent({ key: "з", code: "KeyP", metaKey: true });
    macSetup.handler(cmdP);
    expect(cmdP.preventDefault).toHaveBeenCalledTimes(1);
    expect(onOpenQuickOpen).toHaveBeenCalledTimes(1);

    // Windows / Linux uses Ctrl (not Meta).
    const winPalette = vi.fn();
    const winQuickOpen = vi.fn();
    const winSetup = setup(
      { onOpenCommandPalette: winPalette, onOpenQuickOpen: winQuickOpen },
      false,
    );

    const ctrlP = makeEvent({ key: "p", code: "KeyP", ctrlKey: true });
    winSetup.handler(ctrlP);
    expect(ctrlP.preventDefault).toHaveBeenCalledTimes(1);
    expect(winQuickOpen).toHaveBeenCalledTimes(1);

    const metaP = makeEvent({ key: "p", code: "KeyP", metaKey: true });
    winSetup.handler(metaP);
    expect(metaP.preventDefault).not.toHaveBeenCalled();
    expect(winQuickOpen).toHaveBeenCalledTimes(1);

    const ctrlShiftP = makeEvent({
      key: "P",
      code: "KeyP",
      ctrlKey: true,
      shiftKey: true,
    });
    winSetup.handler(ctrlShiftP);
    expect(ctrlShiftP.preventDefault).toHaveBeenCalledTimes(1);
    expect(winPalette).toHaveBeenCalledTimes(1);
  });

  it("matches Alt+W and Alt+N strictly on KeyboardEvent.code and suppresses them inside text inputs & CodeMirror", () => {
    const onCloseActiveTab = vi.fn();
    const onNewScratchpad = vi.fn();
    const { handler } = setup({ onCloseActiveTab, onNewScratchpad }, true);

    const nonInputTarget = { tagName: "DIV" } as unknown as EventTarget;
    const inputTarget = {
      tagName: "INPUT",
      type: "text",
    } as unknown as EventTarget;
    const textareaTarget = { tagName: "TEXTAREA" } as unknown as EventTarget;
    const cmTarget = {
      tagName: "DIV",
      isContentEditable: true,
      closest: (sel: string) =>
        sel.includes(".cm-editor") ? ({} as Element) : null,
    } as unknown as EventTarget;

    // On macOS, Option+W emits key="∑" with code="KeyW", and Option+N emits key="Dead" with code="KeyN".
    const optW = makeEvent({
      key: "∑",
      code: "KeyW",
      altKey: true,
      target: nonInputTarget,
    });
    handler(optW);
    expect(optW.preventDefault).toHaveBeenCalledTimes(1);
    expect(onCloseActiveTab).toHaveBeenCalledTimes(1);

    const optN = makeEvent({
      key: "Dead",
      code: "KeyN",
      altKey: true,
      target: nonInputTarget,
    });
    handler(optN);
    expect(optN.preventDefault).toHaveBeenCalledTimes(1);
    expect(onNewScratchpad).toHaveBeenCalledTimes(1);

    // Inside text inputs, textareas, and CodeMirror, Alt+W / Alt+N are suppressed (preserving macOS Option dead keys).
    for (const target of [inputTarget, textareaTarget, cmTarget]) {
      const wInInput = makeEvent({
        key: "∑",
        code: "KeyW",
        altKey: true,
        target,
      });
      handler(wInInput);
      expect(wInInput.preventDefault).not.toHaveBeenCalled();

      const nInInput = makeEvent({
        key: "Dead",
        code: "KeyN",
        altKey: true,
        target,
      });
      handler(nInInput);
      expect(nInInput.preventDefault).not.toHaveBeenCalled();
    }
    expect(onCloseActiveTab).toHaveBeenCalledTimes(1);
    expect(onNewScratchpad).toHaveBeenCalledTimes(1);

    // AltGraph on European layouts must NOT trigger Alt+W or Alt+N.
    const altGrW = makeEvent({
      key: "w",
      code: "KeyW",
      altKey: true,
      target: nonInputTarget,
      getModifierState: (m) => m === "AltGraph",
    });
    handler(altGrW);
    expect(altGrW.preventDefault).not.toHaveBeenCalled();
    expect(onCloseActiveTab).toHaveBeenCalledTimes(1);
  });

  it("opens shortcuts sheet on ? only outside text inputs and suppresses workspace shortcuts behind overlays", () => {
    const onOpenShortcutsSheet = vi.fn();
    const onOpenCommandPalette = vi.fn();
    const onToggleLeftPane = vi.fn();
    const { handler } = setup(
      { onOpenShortcutsSheet, onOpenCommandPalette, onToggleLeftPane },
      true,
    );

    const cmTarget = {
      tagName: "DIV",
      isContentEditable: true,
    } as unknown as EventTarget;
    const questionInEditor = makeEvent({
      key: "?",
      code: "Slash",
      shiftKey: true,
      target: cmTarget,
    });
    handler(questionInEditor);
    expect(questionInEditor.preventDefault).not.toHaveBeenCalled();
    expect(onOpenShortcutsSheet).not.toHaveBeenCalled();

    const questionOutside = makeEvent({
      key: "?",
      code: "Slash",
      shiftKey: true,
      target: { tagName: "ARTICLE" } as unknown as EventTarget,
    });
    handler(questionOutside);
    expect(questionOutside.preventDefault).toHaveBeenCalledTimes(1);
    expect(onOpenShortcutsSheet).toHaveBeenCalledTimes(1);

    // While an overlay is open, Cmd+B and ? are suppressed, while Cmd+K still toggles/switches.
    const overlaySetup = setup(
      {
        activeOverlay: "quick-open",
        onOpenCommandPalette,
        onToggleLeftPane,
        onOpenShortcutsSheet,
      },
      true,
    );
    const cmdBBehind = makeEvent({ key: "b", code: "KeyB", metaKey: true });
    overlaySetup.handler(cmdBBehind);
    expect(cmdBBehind.preventDefault).not.toHaveBeenCalled();
    expect(onToggleLeftPane).not.toHaveBeenCalled();

    const cmdKSwitch = makeEvent({ key: "k", code: "KeyK", metaKey: true });
    overlaySetup.handler(cmdKSwitch);
    expect(cmdKSwitch.preventDefault).toHaveBeenCalledTimes(1);
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
  });

  it("never intercepts CodeMirror editing bindings (Alt+Up/Down, Cmd/Ctrl+Shift+Up/Down, Cmd/Ctrl+/)", () => {
    const { handler } = setup(
      {
        onOpenCommandPalette: vi.fn(),
        onOpenQuickOpen: vi.fn(),
        onCloseActiveTab: vi.fn(),
        onNewScratchpad: vi.fn(),
      },
      true,
    );

    const cmBindings = [
      makeEvent({ key: "ArrowUp", code: "ArrowUp", altKey: true }),
      makeEvent({ key: "ArrowDown", code: "ArrowDown", altKey: true }),
      makeEvent({
        key: "ArrowUp",
        code: "ArrowUp",
        metaKey: true,
        shiftKey: true,
      }),
      makeEvent({
        key: "ArrowDown",
        code: "ArrowDown",
        metaKey: true,
        shiftKey: true,
      }),
      makeEvent({ key: "/", code: "Slash", metaKey: true }),
    ];

    for (const evt of cmBindings) {
      handler(evt);
      expect(evt.preventDefault).not.toHaveBeenCalled();
    }
  });

  it("ignores key-repeat and IME composition while still preventing browser Save/Print defaults, and stops propagation on ?", () => {
    const onSave = vi.fn();
    const onOpenQuickOpen = vi.fn();
    const onOpenCommandPalette = vi.fn();
    const onToggleLeftPane = vi.fn();
    const onToggleRightPane = vi.fn();
    const onCloseActiveTab = vi.fn();
    const onNewScratchpad = vi.fn();
    const onRunAll = vi.fn();
    const onOpenShortcutsSheet = vi.fn();
    const { handler } = setup(
      {
        onSave,
        onOpenQuickOpen,
        onOpenCommandPalette,
        onToggleLeftPane,
        onToggleRightPane,
        onCloseActiveTab,
        onNewScratchpad,
        onRunAll,
        onOpenShortcutsSheet,
      },
      true,
    );

    const nonInput = { tagName: "DIV" } as unknown as EventTarget;

    // Repeated Cmd+S and Cmd+P suppress native browser Save/Print dialogs without firing actions.
    const repeatSave = makeEvent({
      key: "s",
      code: "KeyS",
      metaKey: true,
      repeat: true,
    });
    handler(repeatSave);
    expect(repeatSave.preventDefault).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();

    const repeatPrint = makeEvent({
      key: "p",
      code: "KeyP",
      metaKey: true,
      repeat: true,
    });
    handler(repeatPrint);
    expect(repeatPrint.preventDefault).toHaveBeenCalledTimes(1);
    expect(onOpenQuickOpen).not.toHaveBeenCalled();

    // Repeated toggles/tab chords/run-all never re-fire.
    for (const ev of [
      makeEvent({ key: "k", code: "KeyK", metaKey: true, repeat: true }),
      makeEvent({ key: "b", code: "KeyB", metaKey: true, repeat: true }),
      makeEvent({
        key: "B",
        code: "KeyB",
        metaKey: true,
        shiftKey: true,
        repeat: true,
      }),
      makeEvent({
        key: "Enter",
        code: "Enter",
        metaKey: true,
        shiftKey: true,
        repeat: true,
      }),
      makeEvent({
        key: "w",
        code: "KeyW",
        altKey: true,
        repeat: true,
        target: nonInput,
      }),
      makeEvent({
        key: "n",
        code: "KeyN",
        altKey: true,
        repeat: true,
        target: nonInput,
      }),
      makeEvent({
        key: "?",
        code: "Slash",
        shiftKey: true,
        repeat: true,
        target: nonInput,
      }),
    ]) {
      handler(ev);
      expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    }
    expect(onOpenCommandPalette).not.toHaveBeenCalled();
    expect(onToggleLeftPane).not.toHaveBeenCalled();
    expect(onToggleRightPane).not.toHaveBeenCalled();
    expect(onRunAll).not.toHaveBeenCalled();
    expect(onCloseActiveTab).not.toHaveBeenCalled();
    expect(onNewScratchpad).not.toHaveBeenCalled();
    expect(onOpenShortcutsSheet).not.toHaveBeenCalled();

    // IME composition suppresses global shortcuts (including ? and Alt+N).
    const composingQ = makeEvent({
      key: "?",
      code: "Slash",
      shiftKey: true,
      isComposing: true,
      target: nonInput,
    });
    handler(composingQ);
    expect(composingQ.preventDefault).not.toHaveBeenCalled();
    expect(onOpenShortcutsSheet).not.toHaveBeenCalled();

    const ime229 = makeEvent({
      key: "k",
      code: "KeyK",
      metaKey: true,
      keyCode: 229,
    });
    handler(ime229);
    expect(onOpenCommandPalette).not.toHaveBeenCalled();

    // Capture-phase `?` calls stopPropagation so cell-level `?` handlers do not double-fire.
    const questionEv = makeEvent({
      key: "?",
      code: "Slash",
      shiftKey: true,
      target: { tagName: "ARTICLE" } as unknown as EventTarget,
    });
    handler(questionEv);
    expect(questionEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(questionEv.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onOpenShortcutsSheet).toHaveBeenCalledTimes(1);
  });
});

describe("isModAltEnterShortcut & isTextInputTarget", () => {
  it("matches Cmd+Alt+Enter on macOS and Ctrl+Alt+Enter on Win/Linux while ignoring AltGraph", () => {
    expect(
      isModAltEnterShortcut(
        makeEvent({ key: "Enter", code: "Enter", metaKey: true, altKey: true }),
        () => true,
      ),
    ).toBe(true);

    expect(
      isModAltEnterShortcut(
        makeEvent({ key: "Enter", code: "Enter", ctrlKey: true, altKey: true }),
        () => false,
      ),
    ).toBe(true);

    // Windows European AltGraph (AltGr) MUST be ignored!
    expect(
      isModAltEnterShortcut(
        makeEvent({
          key: "Enter",
          code: "Enter",
          ctrlKey: true,
          altKey: true,
          getModifierState: (mod) => mod === "AltGraph",
        }),
        () => false,
      ),
    ).toBe(false);

    // Shift+Mod+Alt+Enter is not Run statement at cursor.
    expect(
      isModAltEnterShortcut(
        makeEvent({
          key: "Enter",
          code: "Enter",
          metaKey: true,
          altKey: true,
          shiftKey: true,
        }),
        () => true,
      ),
    ).toBe(false);
  });

  it("distinguishes text-entry controls from buttons, checkboxes, and cell frames", () => {
    expect(isTextInputTarget({ tagName: "INPUT", type: "text" } as unknown as EventTarget)).toBe(true);
    expect(isTextInputTarget({ tagName: "INPUT", type: "search" } as unknown as EventTarget)).toBe(true);
    expect(isTextInputTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(isTextInputTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(isTextInputTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(
      isTextInputTarget({
        tagName: "DIV",
        getAttribute: (a: string) => (a === "role" ? "textbox" : null),
      } as unknown as EventTarget),
    ).toBe(true);

    expect(isTextInputTarget({ tagName: "INPUT", type: "checkbox" } as unknown as EventTarget)).toBe(false);
    expect(isTextInputTarget({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(false);
    expect(isTextInputTarget({ tagName: "ARTICLE" } as unknown as EventTarget)).toBe(false);
    expect(isTextInputTarget(null)).toBe(false);
  });
});
