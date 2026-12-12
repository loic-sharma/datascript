import type { ToastVariant } from "../components/ui/index.ts";
import type { Cell, CellKind, FileEntry } from "../runtime/index.ts";
import { basenamePosix, formatDataFileSnippet } from "./paths.ts";
import type { EditableCell, OpenTab } from "./types.ts";

export type ShowToast = (text: string, variant?: ToastVariant) => void;

export interface PendingDiscardTab {
  readonly id: string;
  readonly title: string;
  readonly reason: "conflict" | "error" | "unsaved";
}

let idCounter = 0;

/** Returns a monotonically increasing client-side identifier for tabs, cells, and editors. */
export function nextClientId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

export function createScratchpadTab(): OpenTab {
  const firstCell: EditableCell = {
    id: nextClientId("cell"),
    kind: "datascript",
    text: "",
  };
  return {
    id: nextClientId("tab"),
    kind: "scratchpad",
    path: null,
    title: "Scratchpad",
    loading: false,
    loadError: null,
    cells: [firstCell],
    scriptText: "",
    scriptEditorId: nextClientId("script"),
    activeCellId: firstCell.id,
    quickPreviewDismissed: false,
    pinned: false,
    saveState: null,
  };
}

/**
 * Creates a temporary, unsaved data file tab (M4-28) pre-populated with a single
 * workspace-root-relative DataScript query (`from '<rel>'`). Never saved to disk.
 */
export function createDataFileTab(
  entry: FileEntry,
  options?: { readonly largeDataWarningBytes?: number },
): OpenTab {
  return {
    id: nextClientId("tab"),
    kind: "data",
    path: null,
    sourceEntry: entry,
    title: entry.name || basenamePosix(entry.path),
    loading: false,
    loadError: null,
    ...(options?.largeDataWarningBytes !== undefined
      ? { largeDataWarningBytes: options.largeDataWarningBytes }
      : {}),
    cells: [],
    scriptText: formatDataFileSnippet(null, entry.path),
    scriptEditorId: nextClientId("data"),
    activeCellId: null,
    quickPreviewDismissed: true,
    pinned: false,
    saveState: null,
  };
}

export function isPristineScratchpad(tab: OpenTab): boolean {
  return (
    tab.kind === "scratchpad" &&
    tab.path === null &&
    tab.cells.length === 1 &&
    tab.cells[0]!.kind === "datascript" &&
    tab.cells[0]!.text.length === 0
  );
}

/**
 * Returns `true` when the tab list contains only a single unpinned, untouched Scratchpad
 * that can be replaced in place when opening or creating a file.
 */
export function canReplaceInitialScratchpad(tabs: readonly OpenTab[]): boolean {
  return (
    tabs.length === 1 &&
    !tabs[0]!.pinned &&
    isPristineScratchpad(tabs[0]!)
  );
}

/**
 * Toggles a tab's `pinned` state while keeping all pinned tabs grouped at the left of the tab bar:
 * - Pinning moves the tab to the end of the pinned group.
 * - Unpinning moves the tab to the start of the unpinned group.
 * Returns `null` if `tabId` is not found.
 */
export function applyTogglePinTab(
  tabs: readonly OpenTab[],
  tabId: string,
): OpenTab[] | null {
  const target = tabs.find((t) => t.id === tabId);
  if (!target) {
    return null;
  }
  const nextPinned = !target.pinned;
  const updated: OpenTab = { ...target, pinned: nextPinned };
  const otherPinned = tabs.filter((t) => t.id !== tabId && Boolean(t.pinned));
  const otherUnpinned = tabs.filter((t) => t.id !== tabId && !t.pinned);
  return [...otherPinned, updated, ...otherUnpinned];
}

/**
 * Returns the IDs of all unpinned tabs other than `keepTabId` (in tab bar order).
 * Pinned tabs are always excluded so they survive "Close other tabs".
 */
export function getClosableOtherTabIds(
  tabs: readonly OpenTab[],
  keepTabId: string,
): string[] {
  return tabs
    .filter((t) => t.id !== keepTabId && !t.pinned)
    .map((t) => t.id);
}

/**
 * Returns the IDs of all unpinned tabs (in tab bar order).
 * Pinned tabs are always excluded so they survive "Close unpinned tabs".
 */
export function getClosableUnpinnedTabIds(tabs: readonly OpenTab[]): string[] {
  return tabs.filter((t) => !t.pinned).map((t) => t.id);
}

export function cellsEqual(a: readonly Cell[], b: readonly Cell[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.kind !== b[i]!.kind || a[i]!.text !== b[i]!.text) {
      return false;
    }
  }
  return true;
}

export function applyCellChange(
  cells: readonly EditableCell[],
  cellId: string,
  nextText: string,
): EditableCell[] {
  return cells.map((c) => (c.id === cellId ? { ...c, text: nextText } : c));
}

export function applyAddCell(
  cells: readonly EditableCell[],
  kind: CellKind,
  afterIndex?: number,
): { readonly nextCells: EditableCell[]; readonly newCell: EditableCell } {
  const newCell: EditableCell = {
    id: nextClientId("cell"),
    kind,
    text: "",
    ...(kind === "markdown" ? { editing: true } : {}),
  };
  const insertAt =
    afterIndex !== undefined
      ? Math.max(0, Math.min(afterIndex + 1, cells.length))
      : cells.length;
  const nextCells = [
    ...cells.slice(0, insertAt),
    newCell,
    ...cells.slice(insertAt),
  ];
  return { nextCells, newCell };
}

export function applyMoveCell(
  cells: readonly EditableCell[],
  fromIndex: number,
  toIndex: number,
): EditableCell[] | null {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    fromIndex >= cells.length ||
    toIndex < 0 ||
    toIndex >= cells.length
  ) {
    return null;
  }
  const next = [...cells];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) {
    return null;
  }
  next.splice(toIndex, 0, moved);
  return next;
}

/**
 * Resolves a pointer drag-and-drop commit against the current `cells` list using `cellId`
 * instead of a stale `pointerdown` index. Returns `null` when the dragged cell no longer
 * exists or the drop slot is a no-op.
 */
export function resolveDragMove(
  cells: readonly EditableCell[],
  cellId: string,
  dropSlot: number,
): { readonly fromIndex: number; readonly toIndex: number } | null {
  const fromIndex = cells.findIndex((c) => c.id === cellId);
  if (fromIndex === -1) {
    return null;
  }
  if (dropSlot === fromIndex || dropSlot === fromIndex + 1) {
    return null;
  }
  const toIndex = dropSlot > fromIndex ? dropSlot - 1 : dropSlot;
  if (toIndex < 0 || toIndex >= cells.length || toIndex === fromIndex) {
    return null;
  }
  return { fromIndex, toIndex };
}

export function applyConvertCellKind(
  cells: readonly EditableCell[],
  cellId: string,
  nextKind: CellKind,
  options?: { readonly editing?: boolean },
): EditableCell[] | null {
  const existing = cells.find((c) => c.id === cellId);
  if (!existing || existing.kind === nextKind) {
    return null;
  }
  const markdownEditing = options?.editing ?? true;
  return cells.map((c) =>
    c.id === cellId
      ? {
          id: c.id,
          kind: nextKind,
          text: c.text,
          ...(nextKind === "markdown" ? { editing: markdownEditing } : {}),
        }
      : c,
  );
}

export function applySetCellEditing(
  cells: readonly EditableCell[],
  cellId: string,
  editing: boolean,
): EditableCell[] {
  return cells.map((c) =>
    c.id === cellId && c.kind === "markdown" ? { ...c, editing } : c,
  );
}

export function applyDeleteCell(
  cells: readonly EditableCell[],
  activeCellId: string | null,
  cellId: string,
): {
  readonly nextCells: EditableCell[];
  readonly nextActiveCellId: string | null;
} | null {
  const idx = cells.findIndex((c) => c.id === cellId);
  if (idx === -1) {
    return null;
  }
  const nextCells = cells.filter((c) => c.id !== cellId);
  const nextActiveCellId =
    activeCellId === cellId
      ? (nextCells[Math.min(idx, nextCells.length - 1)]?.id ?? null)
      : activeCellId;
  return { nextCells, nextActiveCellId };
}

/**
 * Removes `tabId` from `tabs` and picks the next active tab ID.
 * Returns `null` if `tabId` is not found; returns `nextActiveId: null` when closing the last
 * remaining tab (caller creates a fresh Scratchpad).
 */
export function removeTabOnClose(
  tabs: readonly OpenTab[],
  tabId: string,
  activeTabId: string,
): {
  readonly closing: OpenTab;
  readonly remaining: OpenTab[];
  readonly nextActiveId: string | null;
} | null {
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) {
    return null;
  }
  const closing = tabs[idx]!;
  const remaining = tabs.filter((t) => t.id !== tabId);
  if (remaining.length === 0) {
    return { closing, remaining, nextActiveId: null };
  }
  const nextActiveId =
    activeTabId === tabId
      ? remaining[Math.min(idx, remaining.length - 1)]!.id
      : activeTabId;
  return { closing, remaining, nextActiveId };
}

/**
 * Picks the target DataScript cell for snippet insertion in a notebook or Scratchpad:
 * prefers the active cell if it is a DataScript cell, otherwise falls back to the last
 * DataScript cell in the tab.
 */
export function findSnippetTargetCell(tab: OpenTab): EditableCell | undefined {
  const activeCell = tab.cells.find((c) => c.id === tab.activeCellId);
  if (activeCell?.kind === "datascript") {
    return activeCell;
  }
  return [...tab.cells].reverse().find((c) => c.kind === "datascript");
}
