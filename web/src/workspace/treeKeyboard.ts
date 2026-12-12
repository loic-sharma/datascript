import type { FileEntry } from "../runtime/types.ts";
import { canOpenFileEntry } from "./types.ts";
import { getAncestorDirs } from "./useWorkspaceTree.ts";

/** Type-ahead prefix buffer timeout in milliseconds (M4-36). */
export const TYPEAHEAD_TIMEOUT_MS = 500;

/** Default `TreeRow` height in pixels from `DESIGN.md §4` (used for `PageUp`/`PageDown`). */
export const DEFAULT_TREE_ROW_HEIGHT_PX = 24;

/**
 * Namespaced key for a workspace file or directory row, matching `recentItemKeys`
 * in `WorkspaceShell.tsx` so a folder and an attached table with the same name never collide.
 */
export function fileRowKey(path: string): string {
  return `file:${path}`;
}

/** Namespaced key for an Attached Table row. */
export function tableRowKey(name: string): string {
  return `table:${name}`;
}

export type ParsedTreeRowKey =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "table"; readonly name: string };

/** Parses a namespaced tree row key back into its kind and identifier. */
export function parseTreeRowKey(key: string): ParsedTreeRowKey | null {
  if (key.startsWith("file:")) {
    return { kind: "file", path: key.slice("file:".length) };
  }
  if (key.startsWith("table:")) {
    return { kind: "table", name: key.slice("table:".length) };
  }
  return null;
}

export interface VisibleFileTreeRow {
  readonly kind: "file";
  readonly key: string;
  readonly name: string;
  readonly entry: FileEntry;
  readonly depth: number;
  readonly parentKey: string | null;
  readonly isDirectory: boolean;
  readonly expanded: boolean;
  readonly loading: boolean;
  readonly canManage: boolean;
  readonly openable: boolean;
  readonly setSize: number;
  readonly posInSet: number;
}

export interface VisibleTableTreeRow {
  readonly kind: "table";
  readonly key: string;
  readonly name: string;
  readonly depth: 0;
  readonly parentKey: null;
  readonly isDirectory: false;
  readonly expanded: false;
  readonly loading: false;
  readonly canManage: false;
  readonly openable: false;
  readonly setSize: number;
  readonly posInSet: number;
}

export type VisibleTreeRow = VisibleFileTreeRow | VisibleTableTreeRow;

export interface BuildVisibleTreeRowsOptions {
  readonly entriesByDir: Readonly<Record<string, readonly FileEntry[]>>;
  readonly expandedDirs: ReadonlySet<string>;
  readonly loadingDirs: ReadonlySet<string>;
  readonly hostTables: readonly string[];
  readonly filterQuery: string;
  readonly canManage: boolean;
  readonly workspaceFilesEnabled?: boolean;
}

export interface VisibleTreeRowsResult {
  readonly fileRows: readonly VisibleFileTreeRow[];
  readonly tableRows: readonly VisibleTableTreeRow[];
  readonly allRows: readonly VisibleTreeRow[];
  readonly isFiltering: boolean;
}

interface RawFileTreeItem {
  readonly entry: FileEntry;
  readonly depth: number;
  readonly parentKey: string | null;
  readonly expanded: boolean;
}

function collectFilteredItems(
  dir: string,
  depth: number,
  parentKey: string | null,
  entriesByDir: Readonly<Record<string, readonly FileEntry[]>>,
  queryLower: string,
): RawFileTreeItem[] {
  const entries = entriesByDir[dir] ?? [];
  const items: RawFileTreeItem[] = [];

  for (const entry of entries) {
    if (entry.kind === "directory") {
      const childMatches = collectFilteredItems(
        entry.path,
        depth + 1,
        fileRowKey(entry.path),
        entriesByDir,
        queryLower,
      );
      const nameMatches = entry.name.toLowerCase().includes(queryLower);
      if (nameMatches || childMatches.length > 0) {
        items.push({
          entry,
          depth,
          parentKey,
          expanded: childMatches.length > 0,
        });
        items.push(...childMatches);
      }
    } else if (
      entry.name.toLowerCase().includes(queryLower) ||
      entry.path.toLowerCase().includes(queryLower)
    ) {
      items.push({ entry, depth, parentKey, expanded: false });
    }
  }

  return items;
}

function collectExpandedItems(
  dir: string,
  depth: number,
  parentKey: string | null,
  entriesByDir: Readonly<Record<string, readonly FileEntry[]>>,
  expandedDirs: ReadonlySet<string>,
): RawFileTreeItem[] {
  const entries = entriesByDir[dir] ?? [];
  const items: RawFileTreeItem[] = [];

  for (const entry of entries) {
    if (entry.kind === "directory") {
      const isExpanded = expandedDirs.has(entry.path);
      items.push({ entry, depth, parentKey, expanded: isExpanded });
      if (isExpanded) {
        items.push(
          ...collectExpandedItems(
            entry.path,
            depth + 1,
            fileRowKey(entry.path),
            entriesByDir,
            expandedDirs,
          ),
        );
      }
    } else {
      items.push({ entry, depth, parentKey, expanded: false });
    }
  }

  return items;
}

/**
 * Builds the flat visible File Explorer row list (files/folders followed by Attached Tables)
 * along with sibling `aria-setsize` and 1-based `aria-posinset` metadata.
 */
export function buildVisibleTreeRows(
  options: BuildVisibleTreeRowsOptions,
): VisibleTreeRowsResult {
  const {
    entriesByDir,
    expandedDirs,
    loadingDirs,
    hostTables,
    filterQuery,
    canManage,
    workspaceFilesEnabled = true,
  } = options;
  const trimmed = filterQuery.trim();
  const isFiltering = trimmed.length > 0;
  const queryLower = trimmed.toLowerCase();

  const rawFiles: RawFileTreeItem[] = workspaceFilesEnabled
    ? isFiltering
      ? collectFilteredItems("", 0, null, entriesByDir, queryLower)
      : collectExpandedItems("", 0, null, entriesByDir, expandedDirs)
    : [];

  // Count visible siblings per parentKey so `aria-setsize` / `aria-posinset` are accurate
  // in both expanded and filtered views.
  const siblingCounts = new Map<string | null, number>();
  for (const item of rawFiles) {
    siblingCounts.set(
      item.parentKey,
      (siblingCounts.get(item.parentKey) ?? 0) + 1,
    );
  }
  const siblingOffsets = new Map<string | null, number>();

  const fileRows: VisibleFileTreeRow[] = rawFiles.map((item) => {
    const pos = (siblingOffsets.get(item.parentKey) ?? 0) + 1;
    siblingOffsets.set(item.parentKey, pos);
    const isDirectory = item.entry.kind === "directory";
    const isDataScriptFile =
      item.entry.kind === "notebook" || item.entry.kind === "script";
    return {
      kind: "file",
      key: fileRowKey(item.entry.path),
      name: item.entry.name,
      entry: item.entry,
      depth: item.depth,
      parentKey: item.parentKey,
      isDirectory,
      expanded: item.expanded,
      loading: isDirectory && loadingDirs.has(item.entry.path),
      canManage: canManage && (isDataScriptFile || isDirectory),
      openable: !isDirectory && canOpenFileEntry(item.entry),
      setSize: siblingCounts.get(item.parentKey) ?? 1,
      posInSet: pos,
    };
  });

  const visibleTables = isFiltering
    ? hostTables.filter((name) => name.toLowerCase().includes(queryLower))
    : hostTables;

  const tableRows: VisibleTableTreeRow[] = visibleTables.map((name, idx) => ({
    kind: "table",
    key: tableRowKey(name),
    name,
    depth: 0,
    parentKey: null,
    isDirectory: false,
    expanded: false,
    loading: false,
    canManage: false,
    openable: false,
    setSize: visibleTables.length,
    posInSet: idx + 1,
  }));

  return {
    fileRows,
    tableRows,
    allRows: [...fileRows, ...tableRows],
    isFiltering,
  };
}

/**
 * Resolves the single row key that receives `tabIndex={0}` (roving tabindex):
 * 1. `lastFocusedKey` if currently visible;
 * 2. else the active document's row (`file:<activeFilePath>`) if visible;
 * 3. else the first visible row;
 * 4. else `null` when no rows are visible.
 */
export function resolveRovingRowKey(
  rows: readonly VisibleTreeRow[],
  lastFocusedKey: string | null,
  activeFilePath: string | null,
): string | null {
  if (rows.length === 0) {
    return null;
  }
  if (lastFocusedKey !== null && rows.some((r) => r.key === lastFocusedKey)) {
    return lastFocusedKey;
  }
  if (activeFilePath !== null) {
    const activeKey = fileRowKey(activeFilePath);
    if (rows.some((r) => r.key === activeKey)) {
      return activeKey;
    }
  }
  return rows[0]!.key;
}

/**
 * Computes the next focus key after an explicit delete of `deletedPath` from `rowsBeforeDelete`:
 * - Skips any removed descendant rows when deleting an expanded directory.
 * - Moves to the next visible row after the deleted entry/subtree, else the previous row.
 * - Returns `null` when the deleted entry/subtree was the last remaining content in the tree.
 */
export function resolveFocusAfterDelete(
  rowsBeforeDelete: readonly VisibleTreeRow[],
  deletedPath: string,
  isDirectory: boolean,
): string | null {
  const targetKey = fileRowKey(deletedPath);
  const idx = rowsBeforeDelete.findIndex((r) => r.key === targetKey);
  if (idx === -1) {
    return null;
  }

  let afterIdx = idx + 1;
  if (isDirectory) {
    const childPrefix = `${deletedPath}/`;
    while (afterIdx < rowsBeforeDelete.length) {
      const candidate = rowsBeforeDelete[afterIdx]!;
      if (
        candidate.kind === "file" &&
        candidate.entry.path.startsWith(childPrefix)
      ) {
        afterIdx += 1;
      } else {
        break;
      }
    }
  }

  if (afterIdx < rowsBeforeDelete.length) {
    return rowsBeforeDelete[afterIdx]!.key;
  }
  if (idx > 0) {
    return rowsBeforeDelete[idx - 1]!.key;
  }
  return null;
}

/**
 * Keeps focus stable when the visible tree changes underneath a focused row (watcher update,
 * rescan, hidden-files toggle, filter change, or parent folder collapse):
 * 1. Keep `focusedKey` if it is still visible.
 * 2. If an ancestor folder collapsed, focus the nearest collapsed visible ancestor.
 * 3. If the row disappeared inside a still-expanded parent, prefer the next remaining sibling
 *    (or previous sibling), else that parent folder.
 * 4. Otherwise focus the nearest visible ancestor, else the nearest row by position.
 * 5. Returns `null` when no rows remain visible.
 */
export function resolveFallbackFocusKey(
  previousRows: readonly VisibleTreeRow[],
  nextRows: readonly VisibleTreeRow[],
  focusedKey: string,
): string | null {
  if (nextRows.length === 0) {
    return null;
  }
  const nextByKey = new Map<string, VisibleTreeRow>();
  for (const row of nextRows) {
    nextByKey.set(row.key, row);
  }
  if (nextByKey.has(focusedKey)) {
    return focusedKey;
  }

  const parsed = parseTreeRowKey(focusedKey);
  const ancestorKeys =
    parsed?.kind === "file"
      ? getAncestorDirs(parsed.path).reverse().map(fileRowKey)
      : [];

  // If any ancestor folder is now visible and collapsed, focus the nearest collapsed ancestor.
  for (const ancestorKey of ancestorKeys) {
    const ancestor = nextByKey.get(ancestorKey);
    if (ancestor && ancestor.isDirectory && !ancestor.expanded) {
      return ancestorKey;
    }
  }

  const prevIndex = previousRows.findIndex((r) => r.key === focusedKey);
  const prevRow = prevIndex >= 0 ? previousRows[prevIndex] : undefined;

  // If the row vanished while its parent folder stayed visible & expanded (e.g. watcher deleted
  // or hidden-toggled a single file), move to a neighboring sibling first, then the parent.
  if (prevRow && prevRow.parentKey !== null && nextByKey.has(prevRow.parentKey)) {
    for (let i = prevIndex + 1; i < previousRows.length; i += 1) {
      const candidate = previousRows[i]!;
      if (
        candidate.parentKey === prevRow.parentKey &&
        nextByKey.has(candidate.key)
      ) {
        return candidate.key;
      }
    }
    for (let i = prevIndex - 1; i >= 0; i -= 1) {
      const candidate = previousRows[i]!;
      if (
        candidate.parentKey === prevRow.parentKey &&
        nextByKey.has(candidate.key)
      ) {
        return candidate.key;
      }
    }
    return prevRow.parentKey;
  }

  // Fallback to nearest visible ancestor (e.g. parent removed, grandparent still visible).
  for (const ancestorKey of ancestorKeys) {
    if (nextByKey.has(ancestorKey)) {
      return ancestorKey;
    }
  }

  // Nearest row by position.
  if (prevIndex >= 0) {
    return nextRows[Math.min(prevIndex, nextRows.length - 1)]!.key;
  }
  return nextRows[0]!.key;
}

export interface TypeAheadState {
  readonly buffer: string;
  readonly lastTimestamp: number;
}

export const EMPTY_TYPEAHEAD: TypeAheadState = {
  buffer: "",
  lastTimestamp: 0,
};

export interface TreeKeyEvent {
  readonly key: string;
  readonly code?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
}

export type TreeKeyAction =
  | { readonly type: "none" }
  | { readonly type: "focus"; readonly key: string }
  | { readonly type: "expand-dir"; readonly path: string }
  | { readonly type: "collapse-dir"; readonly path: string }
  | { readonly type: "toggle-dir"; readonly path: string }
  | {
      readonly type: "open-file";
      readonly entry: FileEntry;
      readonly focusDocument: boolean;
    }
  | { readonly type: "select-table"; readonly name: string }
  | { readonly type: "insert-table"; readonly name: string }
  | { readonly type: "rename"; readonly entry: FileEntry }
  | { readonly type: "delete"; readonly entry: FileEntry }
  | { readonly type: "open-menu"; readonly entry: FileEntry }
  | { readonly type: "escape-tree" };

export interface ResolveTreeKeyDownInput {
  readonly rows: readonly VisibleTreeRow[];
  readonly focusedKey: string;
  readonly event: TreeKeyEvent;
  readonly isFiltering: boolean;
  readonly isMac: boolean;
  readonly pageSize: number;
  readonly typeAhead: TypeAheadState;
  readonly now: number;
}

export interface ResolveTreeKeyDownResult {
  readonly action: TreeKeyAction;
  readonly preventDefault: boolean;
  readonly stopPropagation: boolean;
  readonly nextTypeAhead: TypeAheadState;
}

function findPrefixMatch(
  rows: readonly VisibleTreeRow[],
  startIndex: number,
  prefixLower: string,
): VisibleTreeRow | null {
  const len = rows.length;
  if (len === 0 || prefixLower.length === 0) {
    return null;
  }
  for (let offset = 0; offset < len; offset += 1) {
    const row = rows[(startIndex + offset) % len]!;
    if (row.name.toLowerCase().startsWith(prefixLower)) {
      return row;
    }
  }
  return null;
}

function isRepeatedChar(text: string, ch: string): boolean {
  if (text.length === 0) {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== ch) {
      return false;
    }
  }
  return true;
}

function resolveTypeAhead(
  rows: readonly VisibleTreeRow[],
  currentIndex: number,
  key: string,
  typeAhead: TypeAheadState,
  now: number,
): ResolveTreeKeyDownResult {
  const ch = key.toLowerCase();
  const isActive =
    typeAhead.buffer.length > 0 &&
    now - typeAhead.lastTimestamp <= TYPEAHEAD_TIMEOUT_MS;
  const current = rows[currentIndex]!;

  if (!isActive) {
    const match = findPrefixMatch(
      rows,
      (currentIndex + 1) % rows.length,
      ch,
    );
    const nextTypeAhead: TypeAheadState = { buffer: ch, lastTimestamp: now };
    if (match && match.key !== current.key) {
      return {
        action: { type: "focus", key: match.key },
        preventDefault: true,
        stopPropagation: false,
        nextTypeAhead,
      };
    }
    return {
      action: { type: "none" },
      preventDefault: true,
      stopPropagation: false,
      nextTypeAhead,
    };
  }

  const extended = typeAhead.buffer + ch;
  const extendedMatch = findPrefixMatch(rows, currentIndex, extended);
  if (extendedMatch) {
    return {
      action:
        extendedMatch.key !== current.key
          ? { type: "focus", key: extendedMatch.key }
          : { type: "none" },
      preventDefault: true,
      stopPropagation: false,
      nextTypeAhead: { buffer: extended, lastTimestamp: now },
    };
  }

  // Repeating one letter cycles through every matching row (WAI-ARIA APG / VS Code).
  if (isRepeatedChar(typeAhead.buffer, ch)) {
    const cycleMatch = findPrefixMatch(
      rows,
      (currentIndex + 1) % rows.length,
      ch,
    );
    return {
      action:
        cycleMatch && cycleMatch.key !== current.key
          ? { type: "focus", key: cycleMatch.key }
          : { type: "none" },
      preventDefault: true,
      stopPropagation: false,
      nextTypeAhead: { buffer: ch, lastTimestamp: now },
    };
  }

  return {
    action: { type: "none" },
    preventDefault: true,
    stopPropagation: false,
    nextTypeAhead: { buffer: extended, lastTimestamp: now },
  };
}

/**
 * Pure keyboard dispatcher for the File Explorer (`M4-36`), implementing the WAI-ARIA tree view
 * pattern with VS Code Explorer ergonomics across both workspace files and Attached Tables.
 */
export function resolveTreeKeyDown(
  input: ResolveTreeKeyDownInput,
): ResolveTreeKeyDownResult {
  const {
    rows,
    focusedKey,
    event,
    isFiltering,
    isMac,
    pageSize,
    typeAhead,
    now,
  } = input;

  const passthrough: ResolveTreeKeyDownResult = {
    action: { type: "none" },
    preventDefault: false,
    stopPropagation: false,
    nextTypeAhead: typeAhead,
  };

  if (event.isComposing || event.keyCode === 229) {
    return passthrough;
  }

  const currentIndex = rows.findIndex((r) => r.key === focusedKey);
  if (currentIndex === -1) {
    return passthrough;
  }
  const current = rows[currentIndex]!;

  // macOS `Cmd+Backspace` opens the delete confirmation dialog on manageable rows.
  if (
    isMac &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key === "Backspace"
  ) {
    if (current.kind === "file" && current.canManage) {
      return {
        action: { type: "delete", entry: current.entry },
        preventDefault: true,
        stopPropagation: false,
        nextTypeAhead: EMPTY_TYPEAHEAD,
      };
    }
    return passthrough;
  }

  // Never hijack modifier shortcuts (`Cmd/Ctrl+*`, `Alt+*`).
  if (event.metaKey || event.ctrlKey || event.altKey) {
    return passthrough;
  }

  // `Escape` leaves the File Explorer and returns focus to the active document.
  if (!event.shiftKey && event.key === "Escape") {
    return {
      action: { type: "escape-tree" },
      preventDefault: true,
      stopPropagation: true,
      nextTypeAhead: EMPTY_TYPEAHEAD,
    };
  }

  // `Shift+F10` or `ContextMenu` opens the Actions menu on manageable rows.
  if (
    (event.shiftKey && event.key === "F10") ||
    (!event.shiftKey && event.key === "ContextMenu")
  ) {
    if (current.kind === "file" && current.canManage) {
      return {
        action: { type: "open-menu", entry: current.entry },
        preventDefault: true,
        stopPropagation: false,
        nextTypeAhead: EMPTY_TYPEAHEAD,
      };
    }
    return {
      action: { type: "none" },
      preventDefault: false,
      stopPropagation: false,
      nextTypeAhead: EMPTY_TYPEAHEAD,
    };
  }

  if (!event.shiftKey) {
    switch (event.key) {
      case "ArrowDown": {
        const nextIdx = Math.min(rows.length - 1, currentIndex + 1);
        return {
          action:
            nextIdx !== currentIndex
              ? { type: "focus", key: rows[nextIdx]!.key }
              : { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "ArrowUp": {
        const nextIdx = Math.max(0, currentIndex - 1);
        return {
          action:
            nextIdx !== currentIndex
              ? { type: "focus", key: rows[nextIdx]!.key }
              : { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "Home": {
        const first = rows[0]!;
        return {
          action:
            first.key !== current.key
              ? { type: "focus", key: first.key }
              : { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "End": {
        const last = rows[rows.length - 1]!;
        return {
          action:
            last.key !== current.key
              ? { type: "focus", key: last.key }
              : { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "PageDown": {
        const step = Math.max(1, Math.floor(pageSize));
        const nextIdx = Math.min(rows.length - 1, currentIndex + step);
        return {
          action:
            nextIdx !== currentIndex
              ? { type: "focus", key: rows[nextIdx]!.key }
              : { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "PageUp": {
        const step = Math.max(1, Math.floor(pageSize));
        const nextIdx = Math.max(0, currentIndex - step);
        return {
          action:
            nextIdx !== currentIndex
              ? { type: "focus", key: rows[nextIdx]!.key }
              : { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "ArrowRight": {
        if (current.kind === "file" && current.isDirectory) {
          if (isFiltering) {
            const firstChild = rows[currentIndex + 1];
            return {
              action:
                firstChild && firstChild.parentKey === current.key
                  ? { type: "focus", key: firstChild.key }
                  : { type: "none" },
              preventDefault: true,
              stopPropagation: false,
              nextTypeAhead: EMPTY_TYPEAHEAD,
            };
          }
          if (current.loading) {
            return {
              action: { type: "none" },
              preventDefault: true,
              stopPropagation: false,
              nextTypeAhead: EMPTY_TYPEAHEAD,
            };
          }
          if (!current.expanded) {
            return {
              action: { type: "expand-dir", path: current.entry.path },
              preventDefault: true,
              stopPropagation: false,
              nextTypeAhead: EMPTY_TYPEAHEAD,
            };
          }
          const firstChild = rows[currentIndex + 1];
          return {
            action:
              firstChild && firstChild.parentKey === current.key
                ? { type: "focus", key: firstChild.key }
                : { type: "none" },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        return {
          action: { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "ArrowLeft": {
        if (
          !isFiltering &&
          current.kind === "file" &&
          current.isDirectory &&
          current.expanded
        ) {
          return {
            action: { type: "collapse-dir", path: current.entry.path },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        if (
          current.parentKey !== null &&
          rows.some((r) => r.key === current.parentKey)
        ) {
          return {
            action: { type: "focus", key: current.parentKey },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        return {
          action: { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "Enter": {
        if (current.kind === "table") {
          return {
            action: { type: "insert-table", name: current.name },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        if (current.isDirectory) {
          return {
            action: isFiltering
              ? { type: "none" }
              : { type: "toggle-dir", path: current.entry.path },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        if (current.openable) {
          return {
            action: {
              type: "open-file",
              entry: current.entry,
              focusDocument: true,
            },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        return {
          action: { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case " ": {
        const typeAheadActive =
          typeAhead.buffer.length > 0 &&
          now - typeAhead.lastTimestamp <= TYPEAHEAD_TIMEOUT_MS;
        if (typeAheadActive) {
          return resolveTypeAhead(rows, currentIndex, " ", typeAhead, now);
        }
        if (current.kind === "table") {
          return {
            action: { type: "select-table", name: current.name },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        if (current.isDirectory) {
          return {
            action: isFiltering
              ? { type: "none" }
              : { type: "toggle-dir", path: current.entry.path },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        if (current.openable) {
          return {
            action: {
              type: "open-file",
              entry: current.entry,
              focusDocument: false,
            },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        return {
          action: { type: "none" },
          preventDefault: true,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "F2": {
        if (current.kind === "file" && current.canManage) {
          return {
            action: { type: "rename", entry: current.entry },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        return {
          action: { type: "none" },
          preventDefault: false,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      case "Delete": {
        if (current.kind === "file" && current.canManage) {
          return {
            action: { type: "delete", entry: current.entry },
            preventDefault: true,
            stopPropagation: false,
            nextTypeAhead: EMPTY_TYPEAHEAD,
          };
        }
        return {
          action: { type: "none" },
          preventDefault: false,
          stopPropagation: false,
          nextTypeAhead: EMPTY_TYPEAHEAD,
        };
      }
      default:
        break;
    }
  }

  // Type-ahead: printable single character (with optional Shift), ignoring `?` (owned by global
  // shortcuts cheat sheet) and `Space` when no type-ahead is active.
  if (event.key.length === 1 && event.key !== "?" && event.key !== " ") {
    return resolveTypeAhead(rows, currentIndex, event.key, typeAhead, now);
  }

  return passthrough;
}
