import type { CellKind } from "../runtime/types.ts";
import { applyMoveCell } from "./tabHelpers.ts";
import type { EditableCell } from "./types.ts";

/** Maximum number of structural undo entries retained per open notebook tab. */
export const MAX_CELL_UNDO_HISTORY = 50;

/**
 * Operation-based structural undo entry for Cell Command Mode `z` (WEB_UI.md §5).
 * Because entries record the inverse of a single cell structure mutation (delete, move,
 * convert, insert) rather than a whole-notebook snapshot, text edits made to other cells
 * are never clobbered when undoing a structural change.
 */
export type CellStructureUndoEntry =
  | {
      readonly kind: "delete";
      readonly cell: EditableCell;
      readonly index: number;
      readonly prevActiveCellId: string | null;
    }
  | {
      readonly kind: "move";
      readonly cellId: string;
      readonly fromIndex: number;
      readonly toIndex: number;
    }
  | {
      readonly kind: "convert";
      readonly cellId: string;
      readonly prevKind: CellKind;
    }
  | {
      readonly kind: "insert";
      readonly cellId: string;
      readonly prevActiveCellId: string | null;
      /** Cell text at insertion time (`""` for new cells, clipboard text for paste). */
      readonly initialText: string;
    };

export interface CellStructureUndoResult {
  readonly nextCells: EditableCell[];
  readonly nextActiveCellId: string | null;
  readonly focusCellId: string | null;
  readonly announcement: string;
}

/**
 * Pushes a new entry onto a bounded per-tab undo stack (pure helper).
 */
export function pushCellUndoEntry(
  stack: readonly CellStructureUndoEntry[],
  entry: CellStructureUndoEntry,
  maxEntries: number = MAX_CELL_UNDO_HISTORY,
): CellStructureUndoEntry[] {
  const next = [...stack, entry];
  return next.length > maxEntries ? next.slice(next.length - maxEntries) : next;
}

/**
 * Applies the inverse of `entry` to `cells` and returns the updated cell list plus the cell ID
 * that should receive Command Mode focus. Returns `null` if the entry can no longer be applied
 * (e.g. the referenced cell no longer exists).
 */
export function applyCellStructureUndo(
  cells: readonly EditableCell[],
  entry: CellStructureUndoEntry,
): CellStructureUndoResult | null {
  switch (entry.kind) {
    case "delete": {
      const insertAt = Math.max(0, Math.min(entry.index, cells.length));
      // Restore rendered Markdown in view mode so Command Mode focus lands cleanly on the frame.
      const restoredCell: EditableCell =
        entry.cell.kind === "markdown"
          ? { id: entry.cell.id, kind: "markdown", text: entry.cell.text, editing: false }
          : { id: entry.cell.id, kind: "datascript", text: entry.cell.text };
      const nextCells = [
        ...cells.slice(0, insertAt),
        restoredCell,
        ...cells.slice(insertAt),
      ];
      return {
        nextCells,
        nextActiveCellId: restoredCell.id,
        focusCellId: restoredCell.id,
        announcement: `Restored deleted cell at position ${insertAt + 1} of ${nextCells.length}.`,
      };
    }

    case "move": {
      const currentIdx = cells.findIndex((c) => c.id === entry.cellId);
      if (currentIdx === -1) {
        return null;
      }
      const targetIdx = Math.max(0, Math.min(entry.fromIndex, cells.length - 1));
      const nextCells = applyMoveCell(cells, currentIdx, targetIdx);
      if (!nextCells) {
        return null;
      }
      return {
        nextCells,
        nextActiveCellId: entry.cellId,
        focusCellId: entry.cellId,
        announcement: `Moved cell back to position ${targetIdx + 1} of ${nextCells.length}.`,
      };
    }

    case "convert": {
      const idx = cells.findIndex((c) => c.id === entry.cellId);
      if (idx === -1) {
        return null;
      }
      // Restore Markdown in rendered view mode (`editing: false`, matching `delete` undo)
      // so Command Mode focus lands cleanly on the cell frame without a hybrid edit+command state.
      const nextCells = cells.map((c) =>
        c.id === entry.cellId
          ? {
              id: c.id,
              kind: entry.prevKind,
              text: c.text,
              ...(entry.prevKind === "markdown" ? { editing: false } : {}),
            }
          : c,
      );
      const label = entry.prevKind === "markdown" ? "Markdown" : "DataScript";
      return {
        nextCells,
        nextActiveCellId: entry.cellId,
        focusCellId: entry.cellId,
        announcement: `Converted cell back to ${label}.`,
      };
    }

    case "insert": {
      const idx = cells.findIndex((c) => c.id === entry.cellId);
      if (idx === -1) {
        return null;
      }
      // Never delete a newly inserted cell after the user has edited its text — otherwise
      // `Shift+Enter` -> type -> `Esc` -> `z` would permanently discard typed work.
      if (cells[idx]!.text !== entry.initialText) {
        return null;
      }
      const nextCells = cells.filter((c) => c.id !== entry.cellId);
      const fallbackActive =
        entry.prevActiveCellId &&
        nextCells.some((c) => c.id === entry.prevActiveCellId)
          ? entry.prevActiveCellId
          : (nextCells[Math.min(idx, nextCells.length - 1)]?.id ?? null);
      return {
        nextCells,
        nextActiveCellId: fallbackActive,
        focusCellId: fallbackActive,
        announcement: "Undid cell insert.",
      };
    }
  }
}
