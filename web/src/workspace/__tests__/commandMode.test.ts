import { describe, expect, it } from "vitest";
import { resolveCommandModeKey } from "../commandMode.ts";

function makeKey(
  overrides: Partial<{
    key: string;
    code: string;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    altGraph: boolean;
    repeat: boolean;
    isComposing: boolean;
    keyCode: number;
  }> = {},
) {
  return {
    key: "",
    code: "",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    getModifierState: (mod: string) =>
      mod === "AltGraph" ? Boolean(overrides.altGraph) : false,
    ...overrides,
  };
}

describe("resolveCommandModeKey", () => {
  it("resolves navigation, reordering, editing, insertion, conversion, clipboard, undo, collapse, and help keys", () => {
    const ctx = { deleteChordArmed: false, isMac: true };

    expect(resolveCommandModeKey(makeKey({ key: "j" }), ctx)).toEqual({
      type: "select_next",
    });
    expect(resolveCommandModeKey(makeKey({ key: "ArrowDown" }), ctx)).toEqual({
      type: "select_next",
    });
    expect(resolveCommandModeKey(makeKey({ key: "k" }), ctx)).toEqual({
      type: "select_prev",
    });
    expect(resolveCommandModeKey(makeKey({ key: "ArrowUp" }), ctx)).toEqual({
      type: "select_prev",
    });

    expect(
      resolveCommandModeKey(makeKey({ key: "ArrowUp", shiftKey: true }), ctx),
    ).toEqual({ type: "move_up" });
    expect(
      resolveCommandModeKey(
        makeKey({ key: "K", code: "KeyK", shiftKey: true }),
        ctx,
      ),
    ).toEqual({ type: "move_up" });
    expect(
      resolveCommandModeKey(makeKey({ key: "ArrowDown", shiftKey: true }), ctx),
    ).toEqual({ type: "move_down" });
    expect(
      resolveCommandModeKey(
        makeKey({ key: "J", code: "KeyJ", shiftKey: true }),
        ctx,
      ),
    ).toEqual({ type: "move_down" });

    expect(resolveCommandModeKey(makeKey({ key: "Enter" }), ctx)).toEqual({
      type: "enter_edit",
    });
    expect(resolveCommandModeKey(makeKey({ key: "a" }), ctx)).toEqual({
      type: "insert_above",
    });
    expect(resolveCommandModeKey(makeKey({ key: "b" }), ctx)).toEqual({
      type: "insert_below",
    });
    expect(resolveCommandModeKey(makeKey({ key: "m" }), ctx)).toEqual({
      type: "convert_to_markdown",
    });
    expect(resolveCommandModeKey(makeKey({ key: "y" }), ctx)).toEqual({
      type: "convert_to_datascript",
    });
    expect(resolveCommandModeKey(makeKey({ key: "z" }), ctx)).toEqual({
      type: "undo_structure",
    });
    expect(resolveCommandModeKey(makeKey({ key: "x" }), ctx)).toEqual({
      type: "cut_cell",
    });
    expect(resolveCommandModeKey(makeKey({ key: "c" }), ctx)).toEqual({
      type: "copy_cell",
    });
    expect(resolveCommandModeKey(makeKey({ key: "v" }), ctx)).toEqual({
      type: "paste_cell",
    });
    expect(resolveCommandModeKey(makeKey({ key: "o" }), ctx)).toEqual({
      type: "toggle_output_collapse",
    });
    expect(
      resolveCommandModeKey(makeKey({ key: "?", shiftKey: true }), ctx),
    ).toEqual({ type: "open_shortcuts" });
  });

  it("handles two-key d d delete chord and cancels on Escape or unrelated keys", () => {
    const unarmed = { deleteChordArmed: false, isMac: true };
    const armed = { deleteChordArmed: true, isMac: true };

    expect(resolveCommandModeKey(makeKey({ key: "d" }), unarmed)).toEqual({
      type: "arm_delete_chord",
    });
    expect(resolveCommandModeKey(makeKey({ key: "d" }), armed)).toEqual({
      type: "confirm_delete",
    });
    expect(resolveCommandModeKey(makeKey({ key: "Escape" }), armed)).toEqual({
      type: "cancel_delete_chord",
    });
    expect(resolveCommandModeKey(makeKey({ key: "q" }), armed)).toEqual({
      type: "cancel_delete_chord",
    });
    expect(resolveCommandModeKey(makeKey({ key: "Escape" }), unarmed)).toBeNull();
  });

  it("supports execution chords in Command Mode and ignores AltGraph on Ctrl+Alt+Enter", () => {
    expect(
      resolveCommandModeKey(makeKey({ key: "Enter", metaKey: true }), {
        deleteChordArmed: false,
        isMac: true,
      }),
    ).toEqual({ type: "run_cell" });

    expect(
      resolveCommandModeKey(makeKey({ key: "Enter", shiftKey: true }), {
        deleteChordArmed: false,
        isMac: false,
      }),
    ).toEqual({ type: "run_cell_and_advance" });

    expect(
      resolveCommandModeKey(
        makeKey({ key: "Enter", ctrlKey: true, altKey: true }),
        { deleteChordArmed: false, isMac: false },
      ),
    ).toEqual({ type: "run_statement_at_cursor" });

    // Windows European AltGraph must NOT trigger Run statement at cursor.
    expect(
      resolveCommandModeKey(
        makeKey({
          key: "Enter",
          ctrlKey: true,
          altKey: true,
          altGraph: true,
        }),
        { deleteChordArmed: false, isMac: false },
      ),
    ).toBeNull();
  });

  it("does not intercept CodeMirror editing chords (Alt+Up/Down, Cmd/Ctrl+Shift+Up/Down, Cmd/Ctrl+/)", () => {
    const ctx = { deleteChordArmed: false, isMac: true };
    expect(
      resolveCommandModeKey(makeKey({ key: "ArrowUp", altKey: true }), ctx),
    ).toBeNull();
    expect(
      resolveCommandModeKey(makeKey({ key: "ArrowDown", altKey: true }), ctx),
    ).toBeNull();
    expect(
      resolveCommandModeKey(
        makeKey({ key: "ArrowUp", metaKey: true, shiftKey: true }),
        ctx,
      ),
    ).toBeNull();
    expect(
      resolveCommandModeKey(makeKey({ key: "/", metaKey: true }), ctx),
    ).toBeNull();
  });

  it("ignores key auto-repeat for destructive/mutating keys while allowing repeat for navigation", () => {
    const unarmed = { deleteChordArmed: false, isMac: true };
    const armed = { deleteChordArmed: true, isMac: true };

    // Navigation repeats are allowed
    expect(
      resolveCommandModeKey(makeKey({ key: "j", repeat: true }), unarmed),
    ).toEqual({ type: "select_next" });
    expect(
      resolveCommandModeKey(makeKey({ key: "k", repeat: true }), unarmed),
    ).toEqual({ type: "select_prev" });
    expect(
      resolveCommandModeKey(
        makeKey({ key: "ArrowDown", repeat: true }),
        unarmed,
      ),
    ).toEqual({ type: "select_next" });
    expect(
      resolveCommandModeKey(makeKey({ key: "ArrowUp", repeat: true }), unarmed),
    ).toEqual({ type: "select_prev" });

    // Holding `d` must NEVER confirm deletion or re-arm
    expect(
      resolveCommandModeKey(makeKey({ key: "d", repeat: true }), unarmed),
    ).toBeNull();
    expect(
      resolveCommandModeKey(makeKey({ key: "d", repeat: true }), armed),
    ).toBeNull();

    // Mutating / modal / execution keys ignore repeat
    for (const key of [
      makeKey({ key: "x", repeat: true }),
      makeKey({ key: "c", repeat: true }),
      makeKey({ key: "v", repeat: true }),
      makeKey({ key: "z", repeat: true }),
      makeKey({ key: "a", repeat: true }),
      makeKey({ key: "b", repeat: true }),
      makeKey({ key: "m", repeat: true }),
      makeKey({ key: "y", repeat: true }),
      makeKey({ key: "o", repeat: true }),
      makeKey({ key: "?", shiftKey: true, repeat: true }),
      makeKey({ key: "Enter", repeat: true }),
      makeKey({ key: "ArrowUp", shiftKey: true, repeat: true }),
      makeKey({ key: "ArrowDown", shiftKey: true, repeat: true }),
      makeKey({ key: "K", code: "KeyK", shiftKey: true, repeat: true }),
      makeKey({ key: "Enter", metaKey: true, repeat: true }),
    ]) {
      expect(resolveCommandModeKey(key, unarmed)).toBeNull();
    }
  });

  it("matches Shift+K/J by Latin letter on non-QWERTY layouts and falls back to physical code on non-Latin layouts", () => {
    const ctx = { deleteChordArmed: false, isMac: true };

    // Dvorak: physical KeyK produces 'T' — must NOT reorder up
    expect(
      resolveCommandModeKey(
        makeKey({ key: "T", code: "KeyK", shiftKey: true }),
        ctx,
      ),
    ).toBeNull();

    // Dvorak: physical KeyV produces 'K' — MUST reorder up
    expect(
      resolveCommandModeKey(
        makeKey({ key: "K", code: "KeyV", shiftKey: true }),
        ctx,
      ),
    ).toEqual({ type: "move_up" });

    // Dvorak: physical KeyC produces 'J' — MUST reorder down
    expect(
      resolveCommandModeKey(
        makeKey({ key: "J", code: "KeyC", shiftKey: true }),
        ctx,
      ),
    ).toEqual({ type: "move_down" });

    // Cyrillic layout: physical KeyK produces 'Л' — falls back to physical code
    expect(
      resolveCommandModeKey(
        makeKey({ key: "Л", code: "KeyK", shiftKey: true }),
        ctx,
      ),
    ).toEqual({ type: "move_up" });
  });

  it("handles CapsLock, non-Latin layouts, and IME composition for single-key Command Mode actions", () => {
    const ctx = { deleteChordArmed: false, isMac: true };

    // CapsLock ON (`shiftKey: false` with uppercase Latin `key`) still works.
    expect(
      resolveCommandModeKey(makeKey({ key: "J", code: "KeyJ" }), ctx),
    ).toEqual({ type: "select_next" });
    expect(
      resolveCommandModeKey(makeKey({ key: "K", code: "KeyK" }), ctx),
    ).toEqual({ type: "select_prev" });
    expect(
      resolveCommandModeKey(makeKey({ key: "D", code: "KeyD" }), ctx),
    ).toEqual({ type: "arm_delete_chord" });
    expect(
      resolveCommandModeKey(makeKey({ key: "A", code: "KeyA" }), ctx),
    ).toEqual({ type: "insert_above" });
    expect(
      resolveCommandModeKey(makeKey({ key: "Z", code: "KeyZ" }), ctx),
    ).toEqual({ type: "undo_structure" });

    // Non-Latin Cyrillic layout falls back to physical KeyJ / KeyD / KeyM.
    expect(
      resolveCommandModeKey(makeKey({ key: "о", code: "KeyJ" }), ctx),
    ).toEqual({ type: "select_next" });
    expect(
      resolveCommandModeKey(makeKey({ key: "в", code: "KeyD" }), ctx),
    ).toEqual({ type: "arm_delete_chord" });
    expect(
      resolveCommandModeKey(makeKey({ key: "м", code: "KeyM" }), ctx),
    ).toEqual({ type: "convert_to_markdown" });

    // French AZERTY punctuation on physical letter keys (e.g. `,` on KeyM) must NOT fire letter actions.
    expect(
      resolveCommandModeKey(makeKey({ key: ",", code: "KeyM" }), ctx),
    ).toBeNull();
    expect(
      resolveCommandModeKey(makeKey({ key: ";", code: "KeyM" }), ctx),
    ).toBeNull();
    expect(
      resolveCommandModeKey(makeKey({ key: "é", code: "KeyA" }), ctx),
    ).toBeNull();

    // IME composition is ignored completely.
    expect(
      resolveCommandModeKey(
        makeKey({ key: "j", code: "KeyJ", isComposing: true }),
        ctx,
      ),
    ).toBeNull();
    expect(
      resolveCommandModeKey(
        makeKey({ key: "d", code: "KeyD", keyCode: 229 }),
        ctx,
      ),
    ).toBeNull();
  });
});
