import {
  isModAltEnterShortcut,
  type ShortcutKeyEvent,
} from "./useGlobalShortcuts.ts";

/**
 * Matches a single-letter Command Mode shortcut (no Cmd/Ctrl/Alt modifier):
 * - Matches ASCII Latin letters case-insensitively (handles CapsLock and QWERTY/Dvorak/AZERTY).
 * - Returns `false` for any other single printable ASCII/Latin character (e.g. AZERTY `,` on
 *   physical `KeyM`, `;`, `é`, digits) so punctuation keys never fire letter commands.
 * - Falls back to physical `event.code` only on non-Latin layouts (e.g. Cyrillic `м` on `KeyM`)
 *   or `"Dead"` keys.
 */
export function matchesCommandModeLetter(
  event: Pick<ShortcutKeyEvent, "key" | "code">,
  letter: string,
  fallbackCode: string,
): boolean {
  if (/^[a-z]$/i.test(event.key)) {
    return event.key.toLowerCase() === letter;
  }
  if (
    event.key.length === 1 &&
    /^[\u0020-\u007E\u00A0-\u024F]$/.test(event.key)
  ) {
    return false;
  }
  return event.code === fallbackCode;
}

/** Window in milliseconds for completing the two-key `d d` delete chord in Command Mode. */
export const DELETE_CHORD_TIMEOUT_MS = 800;

export type CommandModeAction =
  | { readonly type: "select_next" }
  | { readonly type: "select_prev" }
  | { readonly type: "move_up" }
  | { readonly type: "move_down" }
  | { readonly type: "enter_edit" }
  | { readonly type: "run_cell" }
  | { readonly type: "run_cell_and_advance" }
  | { readonly type: "run_statement_at_cursor" }
  | { readonly type: "insert_above" }
  | { readonly type: "insert_below" }
  | { readonly type: "convert_to_markdown" }
  | { readonly type: "convert_to_datascript" }
  | { readonly type: "arm_delete_chord" }
  | { readonly type: "confirm_delete" }
  | { readonly type: "cancel_delete_chord" }
  | { readonly type: "undo_structure" }
  | { readonly type: "cut_cell" }
  | { readonly type: "copy_cell" }
  | { readonly type: "paste_cell" }
  | { readonly type: "toggle_output_collapse" }
  | { readonly type: "open_shortcuts" };

export interface CommandModeKeyContext {
  /** True when the first `d` of `d d` was pressed within `DELETE_CHORD_TIMEOUT_MS`. */
  readonly deleteChordArmed: boolean;
  /** Platform flag for matching `Cmd/Ctrl+Enter` and `Cmd/Ctrl+Alt+Enter`. */
  readonly isMac: boolean;
}

/**
 * Pure key resolver for Cell Command Mode (`WEB_UI.md §5`).
 * Called only when keyboard focus is on a cell frame (`<article data-testid="notebook-cell">`)
 * outside editors and text inputs.
 */
export function resolveCommandModeKey(
  event: Pick<
    ShortcutKeyEvent,
    | "key"
    | "code"
    | "metaKey"
    | "ctrlKey"
    | "shiftKey"
    | "altKey"
    | "repeat"
    | "isComposing"
    | "keyCode"
    | "getModifierState"
  >,
  ctx: CommandModeKeyContext,
): CommandModeAction | null {
  if (event.isComposing || event.keyCode === 229) {
    return null;
  }

  const isRepeat = Boolean(event.repeat);
  const mod = ctx.isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;

  // Execution chords remain available even while focused on the cell frame in Command Mode
  // (never fire on OS key repeat).
  if (!isRepeat) {
    if (isModAltEnterShortcut(event, () => ctx.isMac)) {
      return { type: "run_statement_at_cursor" };
    }
    if (mod && !event.altKey && !event.shiftKey && event.key === "Enter") {
      return { type: "run_cell" };
    }
    if (
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      event.shiftKey &&
      event.key === "Enter"
    ) {
      return { type: "run_cell_and_advance" };
    }
  }

  // Command Mode single-key / Shift-modified chords never carry Cmd/Ctrl/Alt.
  if (event.metaKey || event.ctrlKey || event.altKey) {
    return null;
  }

  // `Escape` cancels a pending `d` chord without leaving Command Mode.
  if (event.key === "Escape") {
    return ctx.deleteChordArmed ? { type: "cancel_delete_chord" } : null;
  }

  // Navigation allows key-repeat so holding `j`/`k`/`ArrowDown`/`ArrowUp` scrolls smoothly.
  // Letter matching is case-insensitive (handles CapsLock) with physical `code` fallback only on
  // non-Latin keyboard layouts (so AZERTY/QWERTZ punctuation never misfires).
  if (!event.shiftKey) {
    if (
      event.key === "ArrowDown" ||
      matchesCommandModeLetter(event, "j", "KeyJ")
    ) {
      return { type: "select_next" };
    }
    if (
      event.key === "ArrowUp" ||
      matchesCommandModeLetter(event, "k", "KeyK")
    ) {
      return { type: "select_prev" };
    }
  }

  // All destructive, structural, toggle, clipboard, and modal actions ignore OS key-repeat
  // (so holding `d` never arms + confirms delete on repeat).
  if (isRepeat) {
    return null;
  }

  // Help cheat sheet (`?`, which naturally carries Shift on US layouts).
  if (event.key === "?") {
    return { type: "open_shortcuts" };
  }

  // Reordering: `Shift+Up` / `Shift+Down` / `Shift+K` / `Shift+J`
  // (letter matching follows Latin logical keys with physical `code` fallback on non-Latin layouts).
  if (event.shiftKey) {
    if (
      event.key === "ArrowUp" ||
      matchesCommandModeLetter(event, "k", "KeyK")
    ) {
      return { type: "move_up" };
    }
    if (
      event.key === "ArrowDown" ||
      matchesCommandModeLetter(event, "j", "KeyJ")
    ) {
      return { type: "move_down" };
    }
    return ctx.deleteChordArmed ? { type: "cancel_delete_chord" } : null;
  }

  // Two-key `d d` delete chord.
  if (matchesCommandModeLetter(event, "d", "KeyD")) {
    return ctx.deleteChordArmed
      ? { type: "confirm_delete" }
      : { type: "arm_delete_chord" };
  }

  // Edit, structure, clipboard, and output collapse.
  if (event.key === "Enter") {
    return { type: "enter_edit" };
  }
  if (matchesCommandModeLetter(event, "a", "KeyA")) {
    return { type: "insert_above" };
  }
  if (matchesCommandModeLetter(event, "b", "KeyB")) {
    return { type: "insert_below" };
  }
  if (matchesCommandModeLetter(event, "m", "KeyM")) {
    return { type: "convert_to_markdown" };
  }
  if (matchesCommandModeLetter(event, "y", "KeyY")) {
    return { type: "convert_to_datascript" };
  }
  if (matchesCommandModeLetter(event, "z", "KeyZ")) {
    return { type: "undo_structure" };
  }
  if (matchesCommandModeLetter(event, "x", "KeyX")) {
    return { type: "cut_cell" };
  }
  if (matchesCommandModeLetter(event, "c", "KeyC")) {
    return { type: "copy_cell" };
  }
  if (matchesCommandModeLetter(event, "v", "KeyV")) {
    return { type: "paste_cell" };
  }
  if (matchesCommandModeLetter(event, "o", "KeyO")) {
    return { type: "toggle_output_collapse" };
  }

  return ctx.deleteChordArmed ? { type: "cancel_delete_chord" } : null;
}
