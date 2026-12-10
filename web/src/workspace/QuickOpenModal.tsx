import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Search } from "lucide-react";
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
  Kbd,
  KbdGroup,
  type FileIconKind,
} from "../components/ui/index.ts";
import type { FileEntry } from "../runtime/types.ts";
import {
  fuzzyMatch,
  fuzzyMatchFilePath,
  highlightMatchSegments,
} from "./fuzzyMatch.ts";
import {
  dirnamePosix,
  formatDataFileSnippet,
  formatSourceSnippet,
} from "./paths.ts";
import { escapeKeyDisplay, formatShortcutKeys } from "./platform.ts";

export type QuickOpenItem =
  | {
      readonly id: string;
      readonly kind: "file";
      readonly entry: FileEntry;
      readonly name: string;
      readonly dirDisplay: string;
      readonly iconKind: FileIconKind;
      readonly isOpen: boolean;
      readonly isRecent: boolean;
    }
  | {
      readonly id: string;
      readonly kind: "table";
      readonly name: string;
      readonly dirDisplay: string;
      readonly iconKind: "table";
      readonly isOpen: false;
      readonly isRecent: boolean;
    };

interface ScoredQuickOpenItem {
  readonly item: QuickOpenItem;
  readonly score: number;
  readonly nameMatches: readonly number[];
  readonly dirMatches: readonly number[];
}

export interface QuickOpenModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Workspace entries map (`useWorkspaceTree.entriesByDir`). */
  entriesByDir: Readonly<Record<string, readonly FileEntry[]>>;
  /** Attached host tables (`GET /api/info`). */
  hostTables: readonly string[];
  /** Currently open file paths (tagged `open` in Quick Open). */
  openFilePaths: ReadonlySet<string>;
  /** Recently opened/selected item keys (`file:<path>` or `table:<name>`), most recent first. */
  recentItemKeys: readonly string[];
  /** Active open document path (`null` for Scratchpad) for computing relative `from '<rel>'` hints. */
  activeFilePath: string | null;
  /** Whether hidden files are currently included in workspace scans. */
  showHidden: boolean;
  /** True while the workspace tree scan was truncated and may still be loading deeper folders. */
  treeScanTruncated?: boolean;
  onOpenFile: (entry: FileEntry) => void;
  onSelectDataFile: (entry: FileEntry) => void;
  onInsertDataFile: (entry: FileEntry) => void;
  onSelectHostTable: (name: string) => void;
  onInsertHostTable: (name: string) => void;
  /** Optional centralized focus-restoration handler shared across workspace shortcut overlays. */
  onOverlayCloseAutoFocus?: (event: Event, skipRestore: boolean) => void;
}

function HighlightedText({
  text,
  indices,
  selected,
  isDim,
}: {
  text: string;
  indices: readonly number[];
  selected: boolean;
  isDim?: boolean;
}) {
  const segments = highlightMatchSegments(text, indices);
  return (
    <>
      {segments.map((seg, i) =>
        seg.matched ? (
          <strong
            key={i}
            className="font-semibold text-text-primary"
          >
            {seg.text}
          </strong>
        ) : (
          <span
            key={i}
            className={
              isDim
                ? selected
                  ? "text-text-secondary"
                  : "text-text-tertiary"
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
 * Collects all actionable workspace files (`.dsnb`, `.ds`, plain `text`, and supported data files)
 * plus attached host tables from `entriesByDir` and `hostTables`. Non-openable (`other`, and
 * unimplemented `markdown` until M4-27) files are excluded so every result is actionable.
 */
export function collectQuickOpenItems(
  entriesByDir: Readonly<Record<string, readonly FileEntry[]>>,
  hostTables: readonly string[],
  openFilePaths: ReadonlySet<string>,
  recentItemKeys: readonly string[],
): QuickOpenItem[] {
  const recentSet = new Set(recentItemKeys);
  const seenPaths = new Set<string>();
  const fileEntries: FileEntry[] = [];

  const visit = (dir: string) => {
    const entries = entriesByDir[dir];
    if (!entries) {
      return;
    }
    for (const entry of entries) {
      if (entry.kind === "directory") {
        visit(entry.path);
      } else if (
        // Intentionally excludes `other` (including unprobed `probed: false` entries) so large
        // unprobed directories of binary assets do not flood Quick Open; those stay openable on
        // demand from the File Explorer (M4-26, M4-31).
        entry.kind === "notebook" ||
        entry.kind === "script" ||
        entry.kind === "text" ||
        entry.kind === "data"
      ) {
        if (!seenPaths.has(entry.path)) {
          seenPaths.add(entry.path);
          fileEntries.push(entry);
        }
      }
    }
  };
  visit("");

  fileEntries.sort((a, b) => a.path.localeCompare(b.path));

  const items: QuickOpenItem[] = fileEntries.map((entry) => {
    const parent = dirnamePosix(entry.path);
    const id = `file:${entry.path}`;
    return {
      id,
      kind: "file",
      entry,
      name: entry.name,
      dirDisplay: parent ? `${parent}/` : "",
      iconKind: entry.kind,
      isOpen: openFilePaths.has(entry.path),
      isRecent: recentSet.has(id) || openFilePaths.has(entry.path),
    };
  });

  const sortedTables = Array.from(new Set(hostTables)).sort((a, b) =>
    a.localeCompare(b),
  );
  for (const name of sortedTables) {
    const id = `table:${name}`;
    items.push({
      id,
      kind: "table",
      name,
      dirDisplay: "attached table",
      iconKind: "table",
      isOpen: false,
      isRecent: recentSet.has(id),
    });
  }

  return items;
}

/**
 * Quick Open modal (`Cmd/Ctrl+P`, WEB_UI.md §5, DESIGN.md §6, mock screen g).
 * Top-anchored 640px overlay over flat `--scrim` with fuzzy file/table search, Recent section on
 * empty query, `↵` open / show schema, and `⇧↵` insert relative `from '<rel>'` for data files.
 */
export function QuickOpenModal({
  open,
  onOpenChange,
  entriesByDir,
  hostTables,
  openFilePaths,
  recentItemKeys,
  activeFilePath,
  showHidden,
  treeScanTruncated = false,
  onOpenFile,
  onSelectDataFile,
  onInsertDataFile,
  onSelectHostTable,
  onInsertHostTable,
  onOverlayCloseAutoFocus,
}: QuickOpenModalProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const skipCloseAutoFocusRef = useRef(false);
  const localReturnFocusElRef = useRef<HTMLElement | null>(null);
  const shiftEnterKeys = useMemo(
    () => formatShortcutKeys("↵", { shift: true }),
    [],
  );
  const escKey = useMemo(() => escapeKeyDisplay(), []);

  // Reset search state each time Quick Open opens.
  useEffect(() => {
    if (open) {
      skipCloseAutoFocusRef.current = false;
      setQuery("");
      setSelectedIndex(0);
    }
  }, [open]);

  const allItems = useMemo(
    () =>
      collectQuickOpenItems(
        entriesByDir,
        hostTables,
        openFilePaths,
        recentItemKeys,
      ),
    [entriesByDir, hostTables, openFilePaths, recentItemKeys],
  );

  const trimmedQuery = query.trim();

  const { results, recentCount } = useMemo(() => {
    if (trimmedQuery.length === 0) {
      const rankByKey = new Map<string, number>();
      recentItemKeys.forEach((k, idx) => rankByKey.set(k, idx));

      const recent: ScoredQuickOpenItem[] = [];
      const others: ScoredQuickOpenItem[] = [];
      for (const item of allItems) {
        const entry: ScoredQuickOpenItem = {
          item,
          score: 0,
          nameMatches: [],
          dirMatches: [],
        };
        if (item.isRecent) {
          recent.push(entry);
        } else {
          others.push(entry);
        }
      }
      recent.sort((a, b) => {
        const ra = rankByKey.get(a.item.id) ?? Number.MAX_SAFE_INTEGER;
        const rb = rankByKey.get(b.item.id) ?? Number.MAX_SAFE_INTEGER;
        if (ra !== rb) {
          return ra - rb;
        }
        return a.item.name.localeCompare(b.item.name);
      });
      return {
        results: [...recent, ...others],
        recentCount: recent.length,
      };
    }

    const scored: ScoredQuickOpenItem[] = [];
    for (const item of allItems) {
      if (item.kind === "file") {
        const hit = fuzzyMatchFilePath(
          trimmedQuery,
          item.name,
          item.dirDisplay,
        );
        if (hit) {
          scored.push({
            item,
            score: hit.score + (item.isRecent ? 2 : 0),
            nameMatches: hit.nameMatches,
            dirMatches: hit.dirMatches,
          });
        }
      } else {
        const hit = fuzzyMatch(trimmedQuery, item.name);
        if (hit) {
          scored.push({
            item,
            score: hit.score + 15 + (item.isRecent ? 2 : 0),
            nameMatches: hit.matches,
            dirMatches: [],
          });
        }
      }
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.item.name.localeCompare(b.item.name) ||
        a.item.dirDisplay.localeCompare(b.item.dirDisplay),
    );
    return { results: scored, recentCount: 0 };
  }, [allItems, trimmedQuery, recentItemKeys]);

  // Clamp selection when the result list changes.
  useEffect(() => {
    setSelectedIndex(0);
  }, [trimmedQuery]);

  const safeSelectedIndex =
    results.length > 0 ? Math.min(selectedIndex, results.length - 1) : -1;
  const selectedEntry =
    safeSelectedIndex >= 0 ? (results[safeSelectedIndex] ?? null) : null;

  useEffect(() => {
    if (safeSelectedIndex >= 0) {
      rowRefs.current
        .get(safeSelectedIndex)
        ?.scrollIntoView({ block: "nearest" });
    }
  }, [safeSelectedIndex]);

  const activateItem = (item: QuickOpenItem, insertMode: boolean) => {
    // Only suppress prior-focus restoration when the action moves focus itself (inserting into
    // an editor or opening a file tab); showing Source Schema on Enter keeps prior cell/editor focus.
    const actionManagesFocus =
      insertMode || (item.kind === "file" && item.entry.kind !== "data");
    if (actionManagesFocus) {
      skipCloseAutoFocusRef.current = true;
    }
    onOpenChange(false);
    queueMicrotask(() => {
      if (item.kind === "table") {
        if (insertMode) {
          onInsertHostTable(item.name);
        } else {
          onSelectHostTable(item.name);
        }
        return;
      }
      if (item.entry.kind === "data") {
        if (insertMode) {
          onInsertDataFile(item.entry);
        } else {
          onSelectDataFile(item.entry);
        }
        return;
      }
      onOpenFile(item.entry);
    });
  };

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // Never hijack IME composition confirmation (e.g. CJK Enter).
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (results.length > 0) {
        setSelectedIndex((prev) => (prev + 1) % results.length);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (results.length > 0) {
        setSelectedIndex(
          (prev) => (prev - 1 + results.length) % results.length,
        );
      }
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      if (results.length > 0) {
        setSelectedIndex(0);
      }
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      if (results.length > 0) {
        setSelectedIndex(results.length - 1);
      }
      return;
    }
    if (e.key === "Enter" && !e.repeat && selectedEntry) {
      e.preventDefault();
      activateItem(selectedEntry.item, e.shiftKey);
    }
  };

  const selectedItem = selectedEntry?.item ?? null;
  const isSelectedDataOrTable =
    selectedItem !== null &&
    (selectedItem.kind === "table" || selectedItem.entry.kind === "data");
  const insertSnippetPreview =
    selectedItem?.kind === "table"
      ? formatSourceSnippet(
          activeFilePath,
          { kind: "table", name: selectedItem.name },
          "insert",
        )
      : selectedItem?.kind === "file" && selectedItem.entry.kind === "data"
        ? formatDataFileSnippet(activeFilePath, selectedItem.entry.path)
        : null;

  const hasTables = hostTables.length > 0;
  const countLabel =
    trimmedQuery.length > 0
      ? `${results.length} of ${allItems.length}`
      : hasTables
        ? `${allItems.length} ${allItems.length === 1 ? "item" : "items"}`
        : `${allItems.length} ${allItems.length === 1 ? "file" : "files"}`;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-scrim" />
        <DialogPrimitive.Content
          aria-label="Quick Open"
          data-testid="quick-open-modal"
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
            Quick Open
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            Search workspace notebooks, scripts, text files, data files, and
            attached tables.
          </DialogPrimitive.Description>

          {/* 44px search input row (DESIGN.md §6, mock screen g) */}
          <div className="h-11 flex items-center gap-2 px-3 border-b border-border-subtle">
            <Icon icon={Search} size={16} className="text-text-tertiary" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls="quick-open-listbox"
              aria-activedescendant={
                safeSelectedIndex >= 0
                  ? `quick-open-option-${safeSelectedIndex}`
                  : undefined
              }
              aria-label="Search files and tables"
              data-testid="quick-open-input"
              placeholder="Open file or inspect data source…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleInputKeyDown}
              className="flex-1 min-w-0 bg-transparent border-0 p-0 outline-none font-sans text-[15px] leading-5 text-text-primary placeholder:text-text-tertiary"
            />
            <span
              data-testid="quick-open-count"
              className="shrink-0 font-mono text-[12px] leading-4 text-text-tertiary tabular-nums select-none"
            >
              {countLabel}
            </span>
          </div>

          {/* Results list */}
          <div
            id="quick-open-listbox"
            role="listbox"
            aria-label="Matching files"
            data-testid="quick-open-results"
            className="max-h-[340px] overflow-y-auto py-1"
          >
            {results.length === 0 ? (
              <div
                data-testid="quick-open-empty"
                className="py-6 px-4 text-center text-[13px] leading-5 text-text-secondary"
              >
                {trimmedQuery.length > 0 ? (
                  <>
                    <p className="m-0">
                      No files match{" "}
                      <strong className="font-semibold text-text-primary">
                        “{trimmedQuery}”
                      </strong>
                      .
                    </p>
                    <p className="m-0 mt-1 text-[12px] text-text-tertiary">
                      {showHidden
                        ? treeScanTruncated
                          ? "Only loaded folders were searched."
                          : "Try a different file name or path."
                        : "Hidden files are not searched."}
                    </p>
                  </>
                ) : (
                  <p className="m-0">
                    No notebooks, scripts, text files, or data files found in
                    this workspace.
                  </p>
                )}
              </div>
            ) : (
              results.map((entry, idx) => {
                const isSelected = idx === safeSelectedIndex;
                const showRecentHeader =
                  trimmedQuery.length === 0 && recentCount > 0 && idx === 0;
                const showFilesHeader =
                  trimmedQuery.length === 0 &&
                  recentCount > 0 &&
                  idx === recentCount;

                const fullTooltip =
                  entry.item.kind === "file"
                    ? entry.item.entry.path
                    : `Attached table: ${entry.item.name}`;

                return (
                  <div key={entry.item.id} role="presentation">
                    {showRecentHeader && (
                      <div
                        aria-hidden="true"
                        className="px-4 pt-2 pb-1 font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary select-none"
                      >
                        Recent
                      </div>
                    )}
                    {showFilesHeader && (
                      <div
                        aria-hidden="true"
                        className="px-4 pt-2 pb-1 font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary select-none"
                      >
                        Workspace files
                      </div>
                    )}
                    <div
                      ref={(el) => {
                        if (el) {
                          rowRefs.current.set(idx, el);
                        } else {
                          rowRefs.current.delete(idx);
                        }
                      }}
                      id={`quick-open-option-${idx}`}
                      role="option"
                      aria-selected={isSelected}
                      title={fullTooltip}
                      data-testid="quick-open-row"
                      data-item-id={entry.item.id}
                      data-selected={isSelected ? "true" : undefined}
                      onMouseMove={() => {
                        if (selectedIndex !== idx) {
                          setSelectedIndex(idx);
                        }
                      }}
                      onClick={(e) => activateItem(entry.item, e.shiftKey)}
                      className={cn(
                        "h-8 mx-1 px-3 rounded-sm flex items-center gap-2 text-[13px] leading-5 cursor-pointer select-none",
                        isSelected ? "bg-fill-selected" : "hover:bg-fill-hover",
                      )}
                    >
                      <FileIcon
                        kind={entry.item.iconKind}
                        className={
                          isSelected
                            ? "text-text-secondary"
                            : "text-text-tertiary"
                        }
                      />
                      <span className="min-w-0 truncate">
                        <HighlightedText
                          text={entry.item.name}
                          indices={entry.nameMatches}
                          selected={isSelected}
                        />
                      </span>
                      {entry.item.isOpen && (
                        <span
                          data-testid="quick-open-open-tag"
                          className={cn(
                            "shrink-0 font-sans text-[11px] font-medium leading-4",
                            isSelected
                              ? "text-text-secondary"
                              : "text-text-tertiary",
                          )}
                        >
                          open
                        </span>
                      )}
                      {entry.item.dirDisplay && (
                        <span className="ml-auto shrink-0 max-w-[45%] truncate font-mono text-[12px] leading-4">
                          <HighlightedText
                            text={entry.item.dirDisplay}
                            indices={entry.dirMatches}
                            selected={isSelected}
                            isDim
                          />
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Keycap hint footer (DESIGN.md §6, mock screen g) */}
          <div
            data-testid="quick-open-footer"
            className="flex items-center gap-3 px-3 py-2 border-t border-border-subtle text-[12px] leading-4 text-text-tertiary select-none"
          >
            <span className="inline-flex items-center gap-1.5 shrink-0">
              <Kbd>↑↓</Kbd>
              <span>navigate</span>
            </span>
            {selectedItem && (
              <span className="inline-flex items-center gap-1.5 shrink-0">
                <Kbd>↵</Kbd>
                <span>{isSelectedDataOrTable ? "show schema" : "open"}</span>
              </span>
            )}
            {insertSnippetPreview && (
              <span className="inline-flex items-center gap-1.5 min-w-0">
                <KbdGroup keys={shiftEnterKeys} />
                <span className="shrink-0">insert</span>
                <code
                  title={insertSnippetPreview}
                  className="min-w-0 truncate font-mono text-[12px] leading-4 text-text-secondary"
                >
                  {insertSnippetPreview}
                </code>
              </span>
            )}
            <span className="ml-auto inline-flex items-center gap-1.5 shrink-0">
              <Kbd>{escKey}</Kbd>
              <span>close</span>
            </span>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
