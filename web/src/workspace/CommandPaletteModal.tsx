import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ArrowLeft, Search, type LucideIcon } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { cn } from "../components/ui/cn.ts";
import {
  FileIcon,
  Icon,
  IconButton,
  Kbd,
  KbdGroup,
} from "../components/ui/index.ts";
import type { FileEntry } from "../runtime/types.ts";
import {
  fuzzyMatch,
  fuzzyMatchFilePath,
  highlightMatchSegments,
} from "./fuzzyMatch.ts";
import { dirnamePosix } from "./paths.ts";
import { escapeKeyDisplay } from "./platform.ts";

export interface PaletteCommand {
  readonly id: string;
  readonly category: string;
  readonly label: string;
  readonly keywords?: readonly string[];
  readonly icon: LucideIcon;
  readonly shortcut?: readonly string[];
  readonly disabled?: boolean;
  readonly tone?: "default" | "danger";
  /**
   * When set, selecting this command switches the palette into an inline workspace entry picker
   * (for M4-16 Rename / Delete of any `.dsnb`, `.ds`, or folder) instead of closing immediately.
   */
  readonly opensEntryPicker?: "rename" | "delete";
  /**
   * True when `run()` switches directly to another shortcut overlay (Quick Open or Keyboard
   * Shortcuts). The palette hands off directly to `run()` without dipping `activeOverlay`
   * through `null` so the pre-palette focused element is preserved across the switch.
   */
  readonly switchesOverlay?: boolean;
  /**
   * True when `run()` intentionally transfers focus (e.g. opens another dialog/overlay, focuses
   * an editor, or focuses a Command Mode cell frame / empty canvas). When omitted or `false`,
   * Radix Dialog restores focus to the previously focused element so keyboard users are never
   * stranded on `document.body`.
   */
  readonly managesFocus?: boolean;
  readonly run: () => void;
}

export interface CommandPaletteModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  commands: readonly PaletteCommand[];
  /** Manageable workspace entries (`.dsnb`, `.ds`, folders) for Rename/Delete entry pickers. */
  manageableEntries: readonly FileEntry[];
  onPickRenameEntry: (entry: FileEntry) => void;
  onPickDeleteEntry: (entry: FileEntry) => void;
  /** Optional centralized focus-restoration handler shared across workspace shortcut overlays. */
  onOverlayCloseAutoFocus?: (event: Event, skipRestore: boolean) => void;
}

function HighlightedLabel({
  text,
  indices,
  selected,
  danger,
}: {
  text: string;
  indices: readonly number[];
  selected: boolean;
  danger?: boolean;
}) {
  const segments = highlightMatchSegments(text, indices);
  return (
    <>
      {segments.map((seg, i) =>
        seg.matched ? (
          <strong
            key={i}
            className={cn(
              "font-semibold",
              danger ? "text-error" : "text-text-primary",
            )}
          >
            {seg.text}
          </strong>
        ) : (
          <span
            key={i}
            className={
              danger
                ? "text-error"
                : selected
                  ? "text-text-primary"
                  : "text-text-secondary"
            }
          >
            {seg.text}
          </span>
        ),
      )}
    </>
  );
}

/**
 * Command Palette (`Cmd/Ctrl+K` primary, `Cmd/Ctrl+Shift+P` alias; WEB_UI.md §5, DESIGN.md §6).
 * Reaches every workspace, file, tab, cell, execution, view, and help action, including M4-16's
 * new folder, rename, and delete, M4-02's close tab, and M4-17's pin tab.
 */
export function CommandPaletteModal({
  open,
  onOpenChange,
  commands,
  manageableEntries,
  onPickRenameEntry,
  onPickDeleteEntry,
  onOverlayCloseAutoFocus,
}: CommandPaletteModalProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [entryPickerMode, setEntryPickerMode] = useState<
    "rename" | "delete" | null
  >(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const skipCloseAutoFocusRef = useRef(false);
  const localReturnFocusElRef = useRef<HTMLElement | null>(null);
  const escKey = useMemo(() => escapeKeyDisplay(), []);

  useEffect(() => {
    if (open) {
      skipCloseAutoFocusRef.current = false;
      setQuery("");
      setSelectedIndex(0);
      setEntryPickerMode(null);
    }
  }, [open]);

  const trimmedQuery = query.trim();

  const availableCommands = useMemo(
    () => commands.filter((cmd) => !cmd.disabled),
    [commands],
  );

  const matchedCommands = useMemo(() => {
    if (entryPickerMode !== null) {
      return [];
    }
    if (trimmedQuery.length === 0) {
      return availableCommands.map((cmd) => ({
        cmd,
        score: 0,
        labelMatches: [] as readonly number[],
      }));
    }

    const scored: Array<{
      cmd: PaletteCommand;
      score: number;
      labelMatches: readonly number[];
    }> = [];

    for (const cmd of availableCommands) {
      const labelHit = fuzzyMatch(trimmedQuery, cmd.label);
      const fullHit = fuzzyMatch(trimmedQuery, `${cmd.category}: ${cmd.label}`);
      const keywordScore = cmd.keywords
        ? cmd.keywords.reduce((best, kw) => {
            const hit = fuzzyMatch(trimmedQuery, kw);
            return hit && hit.score > best ? hit.score : best;
          }, -Infinity)
        : -Infinity;

      let bestScore = -Infinity;
      let labelMatches: readonly number[] = [];

      if (labelHit && labelHit.score + 20 > bestScore) {
        bestScore = labelHit.score + 20;
        labelMatches = labelHit.matches;
      }
      if (fullHit && fullHit.score > bestScore) {
        bestScore = fullHit.score;
        const prefixLen = cmd.category.length + 2;
        labelMatches = fullHit.matches
          .filter((idx) => idx >= prefixLen)
          .map((idx) => idx - prefixLen);
      }
      if (keywordScore > bestScore) {
        bestScore = keywordScore;
        labelMatches = labelHit?.matches ?? [];
      }

      if (bestScore > -Infinity) {
        scored.push({ cmd, score: bestScore, labelMatches });
      }
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.cmd.category.localeCompare(b.cmd.category) ||
        a.cmd.label.localeCompare(b.cmd.label),
    );
    return scored;
  }, [availableCommands, entryPickerMode, trimmedQuery]);

  const matchedEntries = useMemo(() => {
    if (entryPickerMode === null) {
      return [];
    }
    if (trimmedQuery.length === 0) {
      return manageableEntries.map((entry) => {
        const parent = dirnamePosix(entry.path);
        return {
          entry,
          dirDisplay: parent ? `${parent}/` : "",
          score: 0,
          nameMatches: [] as readonly number[],
        };
      });
    }
    const scored: Array<{
      entry: FileEntry;
      dirDisplay: string;
      score: number;
      nameMatches: readonly number[];
    }> = [];
    for (const entry of manageableEntries) {
      const parent = dirnamePosix(entry.path);
      const dirDisplay = parent ? `${parent}/` : "";
      const hit = fuzzyMatchFilePath(trimmedQuery, entry.name, dirDisplay);
      if (hit) {
        scored.push({
          entry,
          dirDisplay,
          score: hit.score,
          nameMatches: hit.nameMatches,
        });
      }
    }
    scored.sort(
      (a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path),
    );
    return scored;
  }, [entryPickerMode, manageableEntries, trimmedQuery]);

  const itemCount =
    entryPickerMode === null ? matchedCommands.length : matchedEntries.length;

  useEffect(() => {
    setSelectedIndex(0);
  }, [trimmedQuery, entryPickerMode]);

  const safeSelectedIndex =
    itemCount > 0 ? Math.min(selectedIndex, itemCount - 1) : -1;

  useEffect(() => {
    if (safeSelectedIndex >= 0) {
      rowRefs.current
        .get(safeSelectedIndex)
        ?.scrollIntoView({ block: "nearest" });
    }
  }, [safeSelectedIndex]);

  const invokeCommand = (cmd: PaletteCommand) => {
    if (cmd.opensEntryPicker) {
      setEntryPickerMode(cmd.opensEntryPicker);
      setQuery("");
      setSelectedIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }
    if (cmd.switchesOverlay) {
      // Transition directly to the target overlay without dipping `activeOverlay` through `null`
      // so `WorkspaceShell` preserves `overlayReturnFocusRef` for when the next overlay closes.
      cmd.run();
      return;
    }
    // Only suppress Radix Dialog's default focus restoration when the invoked command
    // explicitly moves focus to another target (dialog, overlay, editor, or cell frame);
    // non-focusing commands (toggles, pin, copy, collapse) restore the caller's prior focus.
    if (cmd.managesFocus) {
      skipCloseAutoFocusRef.current = true;
    }
    onOpenChange(false);
    // Defer execution by one microtask so Radix Dialog finishes closing before any secondary
    // modal (e.g. New Notebook, Rename, Delete, Save Scratchpad) mounts or focuses.
    queueMicrotask(() => {
      cmd.run();
    });
  };

  const invokeEntryPick = (entry: FileEntry) => {
    const mode = entryPickerMode;
    skipCloseAutoFocusRef.current = true;
    onOpenChange(false);
    queueMicrotask(() => {
      if (mode === "rename") {
        onPickRenameEntry(entry);
      } else if (mode === "delete") {
        onPickDeleteEntry(entry);
      }
    });
  };

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // Never hijack IME composition confirmation (e.g. CJK Enter).
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (itemCount > 0) {
        setSelectedIndex((prev) => (prev + 1) % itemCount);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (itemCount > 0) {
        setSelectedIndex((prev) => (prev - 1 + itemCount) % itemCount);
      }
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      if (itemCount > 0) {
        setSelectedIndex(0);
      }
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      if (itemCount > 0) {
        setSelectedIndex(itemCount - 1);
      }
      return;
    }
    if (e.key === "Backspace" && query.length === 0 && entryPickerMode !== null) {
      e.preventDefault();
      setEntryPickerMode(null);
      return;
    }
    if (e.key === "Enter" && !e.repeat && safeSelectedIndex >= 0) {
      e.preventDefault();
      if (entryPickerMode === null) {
        const picked = matchedCommands[safeSelectedIndex];
        if (picked) {
          invokeCommand(picked.cmd);
        }
      } else {
        const picked = matchedEntries[safeSelectedIndex];
        if (picked) {
          invokeEntryPick(picked.entry);
        }
      }
    }
  };

  const totalCount =
    entryPickerMode === null
      ? availableCommands.length
      : manageableEntries.length;
  const countLabel =
    trimmedQuery.length > 0
      ? `${itemCount} of ${totalCount}`
      : entryPickerMode === null
        ? `${totalCount} commands`
        : `${totalCount} ${totalCount === 1 ? "item" : "items"}`;

  const placeholder =
    entryPickerMode === "rename"
      ? "Choose a notebook, script, or folder to rename…"
      : entryPickerMode === "delete"
        ? "Choose a notebook, script, or folder to delete…"
        : "Type a command…";

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-scrim" />
        <DialogPrimitive.Content
          aria-label="Command Palette"
          data-testid="command-palette-modal"
          onOpenAutoFocus={(e) => {
            if (!onOverlayCloseAutoFocus) {
              const active = document.activeElement;
              localReturnFocusElRef.current =
                active instanceof HTMLElement && active !== document.body
                  ? active
                  : null;
            }
            e.preventDefault();
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(e) => {
            const skipRestore = skipCloseAutoFocusRef.current;
            skipCloseAutoFocusRef.current = false;
            if (onOverlayCloseAutoFocus) {
              onOverlayCloseAutoFocus(e, skipRestore);
              return;
            }
            const prevEl = localReturnFocusElRef.current;
            localReturnFocusElRef.current = null;
            if (skipRestore) {
              e.preventDefault();
              return;
            }
            if (prevEl && prevEl.isConnected) {
              e.preventDefault();
              prevEl.focus();
            }
          }}
          className={cn(
            "fixed left-1/2 top-[88px] z-50 -translate-x-1/2",
            "w-[640px] max-w-[calc(100vw-32px)] rounded-lg border border-border-default bg-surface-overlay shadow-overlay outline-none overflow-hidden",
          )}
        >
          <DialogPrimitive.Title className="sr-only">
            Command Palette
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            Run any workspace, file, tab, cell, or view command by name.
          </DialogPrimitive.Description>

          {/* 44px input row */}
          <div className="h-11 flex items-center gap-2 px-3 border-b border-border-subtle">
            {entryPickerMode !== null ? (
              <IconButton
                aria-label="Back to commands"
                onClick={() => {
                  setEntryPickerMode(null);
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                <Icon icon={ArrowLeft} size={16} />
              </IconButton>
            ) : (
              <Icon icon={Search} size={16} className="text-text-tertiary" />
            )}
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls="command-palette-listbox"
              aria-activedescendant={
                safeSelectedIndex >= 0
                  ? `command-palette-option-${safeSelectedIndex}`
                  : undefined
              }
              aria-label={
                entryPickerMode === "rename"
                  ? "Select item to rename"
                  : entryPickerMode === "delete"
                    ? "Select item to delete"
                    : "Filter commands"
              }
              data-testid="command-palette-input"
              placeholder={placeholder}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleInputKeyDown}
              className="flex-1 min-w-0 bg-transparent border-0 p-0 outline-none font-sans text-[15px] leading-5 text-text-primary placeholder:text-text-tertiary"
            />
            <span
              data-testid="command-palette-count"
              className="shrink-0 font-mono text-[12px] leading-4 text-text-tertiary tabular-nums select-none"
            >
              {countLabel}
            </span>
          </div>

          {/* Results list */}
          <div
            id="command-palette-listbox"
            role="listbox"
            aria-label={
              entryPickerMode === null ? "Commands" : "Workspace items"
            }
            data-testid="command-palette-results"
            className="max-h-[360px] overflow-y-auto py-1"
          >
            {itemCount === 0 ? (
              <div
                data-testid="command-palette-empty"
                className="py-6 px-4 text-center text-[13px] leading-5 text-text-secondary"
              >
                {entryPickerMode !== null && manageableEntries.length === 0 ? (
                  <p className="m-0">
                    No notebooks, scripts, or folders available.
                  </p>
                ) : (
                  <p className="m-0">
                    No matching{" "}
                    {entryPickerMode === null ? "commands" : "items"} for{" "}
                    <strong className="font-semibold text-text-primary">
                      “{trimmedQuery}”
                    </strong>
                    .
                  </p>
                )}
              </div>
            ) : entryPickerMode === null ? (
              matchedCommands.map(({ cmd, labelMatches }, idx) => {
                const isSelected = idx === safeSelectedIndex;
                const isDanger = cmd.tone === "danger";
                return (
                  <div
                    key={cmd.id}
                    ref={(el) => {
                      if (el) {
                        rowRefs.current.set(idx, el);
                      } else {
                        rowRefs.current.delete(idx);
                      }
                    }}
                    id={`command-palette-option-${idx}`}
                    role="option"
                    aria-selected={isSelected}
                    data-testid="command-palette-row"
                    data-command-id={cmd.id}
                    data-selected={isSelected ? "true" : undefined}
                    onMouseMove={() => {
                      if (selectedIndex !== idx) {
                        setSelectedIndex(idx);
                      }
                    }}
                    onClick={() => invokeCommand(cmd)}
                    className={cn(
                      "h-8 mx-1 px-3 rounded-sm flex items-center gap-2 text-[13px] leading-5 cursor-pointer select-none",
                      isSelected ? "bg-fill-selected" : "hover:bg-fill-hover",
                    )}
                  >
                    <Icon
                      icon={cmd.icon}
                      size={16}
                      className={
                        isDanger
                          ? "text-error"
                          : isSelected
                            ? "text-text-secondary"
                            : "text-text-tertiary"
                      }
                    />
                    <span className="min-w-0 truncate">
                      <span
                        className={cn(
                          "mr-1.5",
                          isSelected
                            ? "text-text-secondary"
                            : "text-text-tertiary",
                        )}
                      >
                        {cmd.category}:
                      </span>
                      <HighlightedLabel
                        text={cmd.label}
                        indices={labelMatches}
                        selected={isSelected}
                        danger={isDanger}
                      />
                    </span>
                    {cmd.shortcut && cmd.shortcut.length > 0 && (
                      <KbdGroup
                        keys={cmd.shortcut}
                        className="ml-auto shrink-0"
                      />
                    )}
                  </div>
                );
              })
            ) : (
              matchedEntries.map(({ entry, dirDisplay, nameMatches }, idx) => {
                const isSelected = idx === safeSelectedIndex;
                return (
                  <div
                    key={entry.path}
                    ref={(el) => {
                      if (el) {
                        rowRefs.current.set(idx, el);
                      } else {
                        rowRefs.current.delete(idx);
                      }
                    }}
                    id={`command-palette-option-${idx}`}
                    role="option"
                    aria-selected={isSelected}
                    title={entry.path}
                    data-testid="command-palette-entry-row"
                    data-entry-path={entry.path}
                    data-selected={isSelected ? "true" : undefined}
                    onMouseMove={() => {
                      if (selectedIndex !== idx) {
                        setSelectedIndex(idx);
                      }
                    }}
                    onClick={() => invokeEntryPick(entry)}
                    className={cn(
                      "h-8 mx-1 px-3 rounded-sm flex items-center gap-2 text-[13px] leading-5 cursor-pointer select-none",
                      isSelected ? "bg-fill-selected" : "hover:bg-fill-hover",
                    )}
                  >
                    <FileIcon
                      kind={entry.kind}
                      className={
                        isSelected
                          ? "text-text-secondary"
                          : "text-text-tertiary"
                      }
                    />
                    <span className="min-w-0 truncate">
                      <HighlightedLabel
                        text={entry.name}
                        indices={nameMatches}
                        selected={isSelected}
                      />
                    </span>
                    {dirDisplay && (
                      <span
                        className={cn(
                          "ml-auto shrink-0 max-w-[45%] truncate font-mono text-[12px] leading-4",
                          isSelected
                            ? "text-text-secondary"
                            : "text-text-tertiary",
                        )}
                      >
                        {dirDisplay}
                      </span>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Footer hints */}
          <div className="flex items-center gap-3 px-3 py-2 border-t border-border-subtle text-[12px] leading-4 text-text-tertiary select-none">
            <span className="inline-flex items-center gap-1.5">
              <Kbd>↑↓</Kbd>
              <span>navigate</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd>↵</Kbd>
              <span>
                {entryPickerMode === "rename"
                  ? "rename"
                  : entryPickerMode === "delete"
                    ? "delete"
                    : "run"}
              </span>
            </span>
            {entryPickerMode !== null && (
              <span className="inline-flex items-center gap-1.5">
                <Kbd>⌫</Kbd>
                <span>back</span>
              </span>
            )}
            <span className="ml-auto inline-flex items-center gap-1.5">
              <Kbd>{escKey}</Kbd>
              <span>close</span>
            </span>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
