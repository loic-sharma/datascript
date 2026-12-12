import { useEffect, useRef } from "react";
import { isMacPlatform } from "./platform.ts";

export interface ShortcutKeyEvent {
  readonly key: string;
  readonly code: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly target?: EventTarget | null;
  getModifierState?(keyArg: string): boolean;
  preventDefault(): void;
  stopPropagation?(): void;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/**
 * Returns `true` when `event` carries the `AltGraph` (`AltGr`) modifier used on European
 * Windows/Linux keyboard layouts (WEB_UI.md §5).
 */
export function isAltGraphEvent(
  event: Pick<ShortcutKeyEvent, "getModifierState">,
): boolean {
  return (
    typeof event.getModifierState === "function" &&
    event.getModifierState("AltGraph")
  );
}

/**
 * Returns `true` when `target` is inside a text-entry control (`<input>` of text-like type,
 * `<textarea>`, `<select>`, `[contenteditable]`, `[role="textbox"]`, or a CodeMirror editor).
 * Used to suppress browser-safe `Alt+W`/`Alt+N` chords and `?` inside text inputs so macOS
 * `Option` dead keys and typing remain completely intact (WEB_UI.md §5).
 */
export function isTextInputTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") {
    return false;
  }
  const el = target as Partial<HTMLElement> & {
    tagName?: string;
    type?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => Element | null;
  };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (tag === "INPUT") {
    const type = typeof el.type === "string" ? el.type.toLowerCase() : "text";
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  if (el.isContentEditable) {
    return true;
  }
  if (typeof el.getAttribute === "function") {
    const ce = el.getAttribute("contenteditable");
    if (ce !== null && ce.toLowerCase() !== "false") {
      return true;
    }
    if (el.getAttribute("role") === "textbox") {
      return true;
    }
  }
  if (typeof el.closest === "function") {
    if (
      el.closest(
        '.cm-editor, [contenteditable="true"], [contenteditable=""], [role="textbox"]',
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Matches a modifier+letter shortcut by logical key (`event.key`) on Latin keyboard layouts
 * (QWERTY, Dvorak, Colemak, AZERTY, etc.), falling back to physical `event.code` when
 * `event.key` is not an ASCII letter (e.g. non-Latin keyboard layouts or Option dead keys).
 */
export function matchesShortcutLetter(
  event: Pick<ShortcutKeyEvent, "key" | "code">,
  letter: string,
  fallbackCode: string,
): boolean {
  if (/^[a-z]$/i.test(event.key)) {
    return event.key.toLowerCase() === letter;
  }
  return event.code === fallbackCode;
}

/**
 * Matches `Cmd+Alt+Enter` (macOS) or `Ctrl+Alt+Enter` (Windows/Linux) for "Run statement at
 * cursor", strictly ignoring `AltGraph` events on Windows European layouts (WEB_UI.md §5).
 */
export function isModAltEnterShortcut(
  event: Pick<
    ShortcutKeyEvent,
    "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "getModifierState"
  >,
  isMac: () => boolean = isMacPlatform,
): boolean {
  if (
    (event.key !== "Enter" && event.code !== "Enter") ||
    event.shiftKey ||
    !event.altKey
  ) {
    return false;
  }
  if (isAltGraphEvent(event)) {
    return false;
  }
  const mac = isMac();
  return mac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

export type ActiveShortcutOverlay =
  | "quick-open"
  | "command-palette"
  | "shortcuts"
  | null;

export interface UseGlobalShortcutsOptions {
  /** Whether the workspace connection is ready to handle workspace shortcuts. */
  readonly isReady: boolean;
  /** Whether a blocking modal dialog (e.g. Rename, Delete, Save, Fullscreen) is open. */
  readonly isModalOpen: boolean;
  /** Currently open shortcut overlay (Quick Open, Command Palette, or Shortcuts sheet). */
  readonly activeOverlay?: ActiveShortcutOverlay;
  readonly onToggleLeftPane: () => void;
  readonly onToggleRightPane: () => void;
  readonly onFocusFileExplorer?: () => void;
  readonly onSave: () => void;
  readonly onRunAll?: () => void;
  readonly onCancelRun?: () => void;
  readonly onOpenCommandPalette?: () => void;
  readonly onOpenQuickOpen?: () => void;
  readonly onOpenShortcutsSheet?: () => void;
  readonly onCloseActiveTab?: () => void;
  readonly onNewScratchpad?: () => void;
}

/**
 * Builds the `keydown` handler for global workspace shortcuts (`Cmd/Ctrl+K`, `Cmd/Ctrl+Shift+P`,
 * `Cmd/Ctrl+P`, `Cmd/Ctrl+B`, `Cmd/Ctrl+Shift+B`, `Cmd/Ctrl+S`, `Cmd/Ctrl+Shift+Enter`,
 * `Cmd/Ctrl+.`, `Alt+W`, `Alt+N`, and `?`).
 *
 * - Always suppresses the browser's native "Save Page As" dialog on `Cmd/Ctrl+S`, even while
 *   connecting or when a modal dialog is open.
 * - Matches `Alt+W` and `Alt+N` strictly on `KeyboardEvent.code` (`KeyW` / `KeyN`) and ONLY
 *   outside text inputs, preserving macOS `Option` dead keys inside CodeMirror and inputs.
 * - Ignores `AltGraph` events on European Windows/Linux keyboard layouts.
 */
export function createGlobalShortcutHandler(
  getOptions: () => UseGlobalShortcutsOptions,
  isMac: () => boolean = isMacPlatform,
): (event: ShortcutKeyEvent) => void {
  return (event: ShortcutKeyEvent) => {
    const mac = isMac();
    const mod = mac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;

    const isSaveShortcut =
      mod &&
      !event.altKey &&
      !event.shiftKey &&
      matchesShortcutLetter(event, "s", "KeyS");
    if (isSaveShortcut) {
      // Always suppress the browser's native "Save Page As" dialog, even while connecting or repeating.
      event.preventDefault();
    }

    // Never fire global workspace shortcuts during IME composition.
    if (event.isComposing || event.keyCode === 229) {
      return;
    }

    const options = getOptions();
    if (!options.isReady || options.isModalOpen) {
      return;
    }

    const isRepeat = Boolean(event.repeat);

    // Command Palette (`Cmd/Ctrl+K` primary, `Cmd/Ctrl+Shift+P` alias) and Quick Open
    // (`Cmd/Ctrl+P`) work even while another shortcut overlay is open (toggling or switching).
    // Still suppress browser defaults (Print / browser search) on key-repeat without re-firing.
    if (mod && !event.altKey) {
      if (
        !event.shiftKey &&
        matchesShortcutLetter(event, "k", "KeyK") &&
        options.onOpenCommandPalette
      ) {
        event.preventDefault();
        if (!isRepeat) {
          options.onOpenCommandPalette();
        }
        return;
      }

      if (
        event.shiftKey &&
        matchesShortcutLetter(event, "p", "KeyP") &&
        options.onOpenCommandPalette
      ) {
        event.preventDefault();
        if (!isRepeat) {
          options.onOpenCommandPalette();
        }
        return;
      }

      if (
        !event.shiftKey &&
        matchesShortcutLetter(event, "p", "KeyP") &&
        options.onOpenQuickOpen
      ) {
        event.preventDefault();
        if (!isRepeat) {
          options.onOpenQuickOpen();
        }
        return;
      }
    }

    // Suppress all other workspace shortcuts while Quick Open, Command Palette, or the
    // Shortcuts cheat sheet is open.
    if (options.activeOverlay) {
      return;
    }

    // Browser-safe `Alt+W` / `Alt+N` chords (matched on `KeyboardEvent.code`, outside text inputs).
    if (
      event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !isAltGraphEvent(event)
    ) {
      if (isTextInputTarget(event.target)) {
        return;
      }
      if (event.code === "KeyW" && options.onCloseActiveTab) {
        event.preventDefault();
        if (!isRepeat) {
          options.onCloseActiveTab();
        }
        return;
      }
      if (event.code === "KeyN" && options.onNewScratchpad) {
        event.preventDefault();
        if (!isRepeat) {
          options.onNewScratchpad();
        }
        return;
      }
      return;
    }

    // Keyboard shortcuts cheat sheet (`?`, outside text inputs).
    // Stop propagation so capture-phase handling does not double-fire cell-level `?` handlers.
    if (
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      event.key === "?" &&
      options.onOpenShortcutsSheet &&
      !isTextInputTarget(event.target)
    ) {
      event.preventDefault();
      event.stopPropagation?.();
      if (!isRepeat) {
        options.onOpenShortcutsSheet();
      }
      return;
    }

    // Remaining shortcuts require strict `Cmd` (macOS) or `Ctrl` (Win/Linux) without `Alt`.
    if (!mod || event.altKey) {
      return;
    }

    if (matchesShortcutLetter(event, "b", "KeyB") && !event.shiftKey) {
      event.preventDefault();
      if (!isRepeat) {
        options.onToggleLeftPane();
      }
      return;
    }

    if (matchesShortcutLetter(event, "b", "KeyB") && event.shiftKey) {
      event.preventDefault();
      if (!isRepeat) {
        options.onToggleRightPane();
      }
      return;
    }

    if (
      matchesShortcutLetter(event, "e", "KeyE") &&
      event.shiftKey &&
      options.onFocusFileExplorer
    ) {
      event.preventDefault();
      if (!isRepeat) {
        options.onFocusFileExplorer();
      }
      return;
    }

    if (
      (event.key === "Enter" || event.code === "Enter") &&
      event.shiftKey &&
      options.onRunAll
    ) {
      event.preventDefault();
      if (!isRepeat) {
        options.onRunAll();
      }
      return;
    }

    if (
      (event.key === "." || event.code === "Period") &&
      !event.shiftKey &&
      options.onCancelRun
    ) {
      event.preventDefault();
      if (!isRepeat) {
        options.onCancelRun();
      }
      return;
    }

    if (isSaveShortcut && !isRepeat) {
      options.onSave();
    }
  };
}

/**
 * Registers capture-phase global keyboard shortcuts on `window` with modal-dialog,
 * overlay, and connection-state guards.
 */
export function useGlobalShortcuts(options: UseGlobalShortcutsOptions): void {
  const optionsRef = useRef<UseGlobalShortcutsOptions>(options);
  optionsRef.current = options;

  useEffect(() => {
    const onKeyDown = createGlobalShortcutHandler(() => optionsRef.current);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);
}
