import { useEffect, useRef } from "react";
import { isMacPlatform } from "./platform.ts";

export interface ShortcutKeyEvent {
  readonly key: string;
  readonly code: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  preventDefault(): void;
}

/**
 * Matches a modifier+letter shortcut by logical key (`event.key`) on Latin keyboard layouts
 * (QWERTY, Dvorak, Colemak, AZERTY, etc.), falling back to physical `event.code` only when
 * `event.key` is not an ASCII letter (e.g. non-Latin keyboard layouts).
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

export interface UseGlobalShortcutsOptions {
  /** Whether the workspace connection is ready to handle workspace shortcuts. */
  readonly isReady: boolean;
  /** Whether any modal dialog is open (suppresses workspace shortcuts). */
  readonly isModalOpen: boolean;
  readonly onToggleLeftPane: () => void;
  readonly onToggleRightPane: () => void;
  readonly onSave: () => void;
  readonly onRunAll?: () => void;
  readonly onCancelRun?: () => void;
}

/**
 * Builds the `keydown` handler for global workspace shortcuts (`Cmd/Ctrl+B`, `Cmd/Ctrl+Shift+B`,
 * `Cmd/Ctrl+S`, `Cmd/Ctrl+Shift+Enter`, `Cmd/Ctrl+.`). Always suppresses the browser's native
 * "Save Page As" dialog on `Cmd/Ctrl+S`, even while connecting or when a modal dialog is open.
 */
export function createGlobalShortcutHandler(
  getOptions: () => UseGlobalShortcutsOptions,
  isMac: () => boolean = isMacPlatform,
): (event: ShortcutKeyEvent) => void {
  return (event: ShortcutKeyEvent) => {
    // Match strictly Cmd on macOS (preserving Emacs-style Ctrl+B in CodeMirror) and Ctrl elsewhere.
    const mac = isMac();
    const mod = mac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
    if (!mod || event.altKey) {
      return;
    }

    const isSaveShortcut =
      matchesShortcutLetter(event, "s", "KeyS") && !event.shiftKey;
    if (isSaveShortcut) {
      // Always suppress the browser's native "Save Page As" dialog, even while connecting.
      event.preventDefault();
    }

    const options = getOptions();
    if (!options.isReady || options.isModalOpen) {
      return;
    }

    if (matchesShortcutLetter(event, "b", "KeyB") && !event.shiftKey) {
      event.preventDefault();
      options.onToggleLeftPane();
      return;
    }

    if (matchesShortcutLetter(event, "b", "KeyB") && event.shiftKey) {
      event.preventDefault();
      options.onToggleRightPane();
      return;
    }

    if (event.key === "Enter" && event.shiftKey && options.onRunAll) {
      event.preventDefault();
      options.onRunAll();
      return;
    }

    if (
      (event.key === "." || event.code === "Period") &&
      !event.shiftKey &&
      options.onCancelRun
    ) {
      event.preventDefault();
      options.onCancelRun();
      return;
    }

    if (isSaveShortcut) {
      options.onSave();
    }
  };
}

/**
 * Registers capture-phase global keyboard shortcuts (`Cmd/Ctrl+B`, `Cmd/Ctrl+Shift+B`,
 * `Cmd/Ctrl+S`) on `window` with modal-dialog and connection-state guards.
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
