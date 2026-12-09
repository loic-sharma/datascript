import { describe, expect, it } from "vitest";
import {
  applyCellStructureUndo,
  MAX_CELL_UNDO_HISTORY,
  pushCellUndoEntry,
  type CellStructureUndoEntry,
} from "../cellStructureUndo.ts";
import type { EditableCell } from "../types.ts";

const CELL_A: EditableCell = { id: "cell-a", kind: "markdown", text: "# Intro" };
const CELL_B: EditableCell = {
  id: "cell-b",
  kind: "datascript",
  text: "from 'orders.csv' | take 5",
};
const CELL_C: EditableCell = {
  id: "cell-c",
  kind: "datascript",
  text: "from 'customers.csv' | take 3",
};

describe("cellStructureUndo", () => {
  it("undoes cell delete by restoring the cell at its original index without clobbering other cells' edits", () => {
    const editedC: EditableCell = { ...CELL_C, text: "from 'customers.csv' | take 99" };
    const afterDelete = [CELL_A, editedC];
    const entry: CellStructureUndoEntry = {
      kind: "delete",
      cell: CELL_B,
      index: 1,
      prevActiveCellId: CELL_B.id,
    };

    const undone = applyCellStructureUndo(afterDelete, entry);
    expect(undone).not.toBeNull();
    expect(undone!.nextCells.map((c) => c.id)).toEqual([
      "cell-a",
      "cell-b",
      "cell-c",
    ]);
    // Other cell's subsequent edit is preserved intact.
    expect(undone!.nextCells[2]!.text).toBe("from 'customers.csv' | take 99");
    expect(undone!.focusCellId).toBe("cell-b");
  });

  it("undoes cell move back to its prior index", () => {
    const moved = [CELL_B, CELL_A, CELL_C];
    const entry: CellStructureUndoEntry = {
      kind: "move",
      cellId: CELL_B.id,
      fromIndex: 1,
      toIndex: 0,
    };

    const undone = applyCellStructureUndo(moved, entry);
    expect(undone).not.toBeNull();
    expect(undone!.nextCells.map((c) => c.id)).toEqual([
      "cell-a",
      "cell-b",
      "cell-c",
    ]);
    expect(undone!.focusCellId).toBe("cell-b");
  });

  it("undoes cell kind conversion preserving text and restores Markdown in view mode", () => {
    const converted: EditableCell[] = [
      CELL_A,
      { id: CELL_B.id, kind: "markdown", text: CELL_B.text, editing: false },
    ];
    const entry: CellStructureUndoEntry = {
      kind: "convert",
      cellId: CELL_B.id,
      prevKind: "datascript",
    };

    const undone = applyCellStructureUndo(converted, entry);
    expect(undone).not.toBeNull();
    expect(undone!.nextCells[1]).toEqual({
      id: CELL_B.id,
      kind: "datascript",
      text: CELL_B.text,
    });

    // Undoing Markdown -> DataScript always restores Markdown with `editing: false`
    // so Command Mode focus lands cleanly on the frame without a hybrid edit+command state.
    const undoneMd = applyCellStructureUndo(
      [{ id: CELL_A.id, kind: "datascript", text: CELL_A.text }],
      {
        kind: "convert",
        cellId: CELL_A.id,
        prevKind: "markdown",
      },
    );
    expect(undoneMd?.nextCells[0]).toEqual({
      id: CELL_A.id,
      kind: "markdown",
      text: CELL_A.text,
      editing: false,
    });
  });

  it("undoes an unedited cell insert and skips undoing an insert whose text was edited", () => {
    const inserted: EditableCell = { id: "cell-new", kind: "datascript", text: "" };
    const cells = [CELL_A, inserted, CELL_B];
    const entry: CellStructureUndoEntry = {
      kind: "insert",
      cellId: inserted.id,
      prevActiveCellId: CELL_A.id,
      initialText: "",
    };

    const undone = applyCellStructureUndo(cells, entry);
    expect(undone).not.toBeNull();
    expect(undone!.nextCells.map((c) => c.id)).toEqual(["cell-a", "cell-b"]);
    expect(undone!.nextActiveCellId).toBe("cell-a");

    // Once the user types into the newly inserted cell, undo must skip this entry
    // rather than permanently discarding the typed text.
    const editedInserted: EditableCell = {
      ...inserted,
      text: "from 'orders.csv' | take 10",
    };
    expect(
      applyCellStructureUndo([CELL_A, editedInserted, CELL_B], entry),
    ).toBeNull();
  });

  it("caps undo stack depth at MAX_CELL_UNDO_HISTORY", () => {
    let stack: CellStructureUndoEntry[] = [];
    for (let i = 0; i < MAX_CELL_UNDO_HISTORY + 10; i++) {
      stack = pushCellUndoEntry(stack, {
        kind: "insert",
        cellId: `cell-${i}`,
        prevActiveCellId: null,
        initialText: "",
      });
    }
    expect(stack).toHaveLength(MAX_CELL_UNDO_HISTORY);
    expect(stack[0]).toEqual({
      kind: "insert",
      cellId: "cell-10",
      prevActiveCellId: null,
      initialText: "",
    });
  });
});
