import { describe, expect, it } from "vitest";
import type { Cell } from "../../runtime/index.ts";
import { disambiguateTabHints } from "../paths.ts";
import {
  applyAddCell,
  applyCellChange,
  applyConvertCellKind,
  applyDeleteCell,
  applyMoveCell,
  applySetCellEditing,
  applyTogglePinTab,
  canReplaceInitialScratchpad,
  cellsEqual,
  createDataFileTab,
  createScratchpadTab,
  findSnippetTargetCell,
  getClosableOtherTabIds,
  getClosableUnpinnedTabIds,
  isPristineScratchpad,
  removeTabOnClose,
  resolveDragMove,
} from "../tabHelpers.ts";
import {
  canOpenFileEntry,
  getTabDisplayPath,
  getTabSaveStatus,
  getTabSaveStatusLabel,
  type OpenTab,
} from "../types.ts";

function makeNotebookTab(overrides: Partial<OpenTab> = {}): OpenTab {
  return {
    id: "tab-1",
    kind: "notebook",
    path: "notebooks/sales.dsnb",
    title: "sales.dsnb",
    loading: false,
    loadError: null,
    cells: [{ id: "c1", kind: "datascript", text: "from 'orders.csv'" }],
    scriptText: "",
    scriptEditorId: "script-1",
    activeCellId: "c1",
    quickPreviewDismissed: true,
    saveState: null,
    ...overrides,
  };
}

describe("tabHelpers", () => {
  it("identifies pristine vs modified Scratchpads", () => {
    const scratch = createScratchpadTab();
    expect(isPristineScratchpad(scratch)).toBe(true);

    const withText: OpenTab = {
      ...scratch,
      cells: [{ ...scratch.cells[0]!, text: "from 'a.csv'" }],
    };
    expect(isPristineScratchpad(withText)).toBe(false);

    const saved = makeNotebookTab({
      cells: [{ id: "c1", kind: "datascript", text: "" }],
    });
    expect(isPristineScratchpad(saved)).toBe(false);
  });

  it("compares cell lists by kind and text", () => {
    const a: Cell[] = [
      { kind: "markdown", text: "# Hi" },
      { kind: "datascript", text: "from 'a.csv'" },
    ];
    expect(cellsEqual(a, [...a])).toBe(true);
    expect(
      cellsEqual(a, [
        { kind: "markdown", text: "# Hi" },
        { kind: "datascript", text: "from 'b.csv'" },
      ]),
    ).toBe(false);
    expect(cellsEqual(a, a.slice(0, 1))).toBe(false);
  });

  it("applies cell change, insertion, and deletion with active-cell fallback", () => {
    const initial = [
      { id: "c1", kind: "markdown" as const, text: "# Title" },
      { id: "c2", kind: "datascript" as const, text: "from 'a.csv'" },
    ];

    const changed = applyCellChange(initial, "c2", "from 'b.csv'");
    expect(changed[1]!.text).toBe("from 'b.csv'");

    const { nextCells: added, newCell } = applyAddCell(
      changed,
      "datascript",
      0,
    );
    expect(added.map((c) => c.id)).toEqual(["c1", newCell.id, "c2"]);

    const deleted = applyDeleteCell(added, newCell.id, newCell.id);
    expect(deleted?.nextCells.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(deleted?.nextActiveCellId).toBe("c2");

    // Deleting a non-active cell keeps the current active cell unchanged.
    const deletedInactive = applyDeleteCell(deleted!.nextCells, "c2", "c1");
    expect(deletedInactive?.nextCells.map((c) => c.id)).toEqual(["c2"]);
    expect(deletedInactive?.nextActiveCellId).toBe("c2");

    // Deleting the last remaining cell clears activeCellId to null.
    const deletedLast = applyDeleteCell(
      deletedInactive!.nextCells,
      "c2",
      "c2",
    );
    expect(deletedLast?.nextCells).toEqual([]);
    expect(deletedLast?.nextActiveCellId).toBeNull();

    // Deleting a non-existent cell returns null.
    expect(applyDeleteCell(added, "c1", "missing")).toBeNull();
  });

  it("removes a tab and selects the next active tab on close", () => {
    const t1 = makeNotebookTab({ id: "t1" });
    const t2 = makeNotebookTab({ id: "t2" });
    const t3 = makeNotebookTab({ id: "t3" });

    // Closing an unknown tab returns null.
    expect(removeTabOnClose([t1, t2], "missing", "t1")).toBeNull();

    // Closing inactive tab leaves active tab unchanged.
    expect(removeTabOnClose([t1, t2, t3], "t1", "t2")).toEqual({
      closing: t1,
      remaining: [t2, t3],
      nextActiveId: "t2",
    });

    // Closing active middle tab activates the neighbor at the same index.
    expect(removeTabOnClose([t1, t2, t3], "t2", "t2")).toEqual({
      closing: t2,
      remaining: [t1, t3],
      nextActiveId: "t3",
    });

    // Closing active last tab activates the new last tab.
    expect(removeTabOnClose([t1, t2, t3], "t3", "t3")).toEqual({
      closing: t3,
      remaining: [t1, t2],
      nextActiveId: "t2",
    });

    // Closing the only tab returns nextActiveId: null (caller creates a fresh Scratchpad).
    expect(removeTabOnClose([t1], "t1", "t1")).toEqual({
      closing: t1,
      remaining: [],
      nextActiveId: null,
    });
  });

  it("chooses the active DataScript cell or falls back to the last DataScript cell", () => {
    const tab = makeNotebookTab({
      cells: [
        { id: "c1", kind: "datascript", text: "first" },
        { id: "c2", kind: "markdown", text: "prose" },
        { id: "c3", kind: "datascript", text: "last" },
      ],
      activeCellId: "c1",
    });
    expect(findSnippetTargetCell(tab)?.id).toBe("c1");

    // When active cell is markdown, fall back to the last DataScript cell.
    expect(findSnippetTargetCell({ ...tab, activeCellId: "c2" })?.id).toBe(
      "c3",
    );

    // When no DataScript cell exists, returns undefined.
    const mdOnly = makeNotebookTab({
      cells: [{ id: "m1", kind: "markdown", text: "only prose" }],
      activeCellId: "m1",
    });
    expect(findSnippetTargetCell(mdOnly)).toBeUndefined();
  });

  it("reorders cells, converts cell kinds preserving text, and toggles Markdown editing state", () => {
    const initial = [
      { id: "c1", kind: "markdown" as const, text: "# Title" },
      { id: "c2", kind: "datascript" as const, text: "let x = 1;" },
      { id: "c3", kind: "datascript" as const, text: "from 'a.csv'" },
    ];

    expect(applyMoveCell(initial, 0, 0)).toBeNull();
    expect(applyMoveCell(initial, -1, 1)).toBeNull();
    expect(applyMoveCell(initial, 0, 5)).toBeNull();

    const moved = applyMoveCell(initial, 2, 0);
    expect(moved?.map((c) => c.id)).toEqual(["c3", "c1", "c2"]);

    // Adding a new Markdown cell starts in edit mode; inserting at afterIndex = -1 prepends.
    const { nextCells: prepended, newCell: newMd } = applyAddCell(
      initial,
      "markdown",
      -1,
    );
    expect(prepended[0]?.id).toBe(newMd.id);
    expect(newMd.editing).toBe(true);

    // Converting DataScript -> Markdown preserves text and opens edit mode.
    const converted = applyConvertCellKind(initial, "c2", "markdown");
    expect(converted?.[1]).toEqual({
      id: "c2",
      kind: "markdown",
      text: "let x = 1;",
      editing: true,
    });
    expect(applyConvertCellKind(initial, "c2", "datascript")).toBeNull();

    // Toggling editing state affects only Markdown cells.
    const toggled = applySetCellEditing(converted!, "c2", false);
    expect(toggled[1]?.editing).toBe(false);
    const unchangedDs = applySetCellEditing(initial, "c2", true);
    expect(unchangedDs[1]?.editing).toBeUndefined();
  });

  it("resolves pointer drag commits by cellId even if the cell list mutates mid-drag", () => {
    const cells = [
      { id: "c1", kind: "markdown" as const, text: "# A" },
      { id: "c2", kind: "datascript" as const, text: "let x = 1;" },
      { id: "c3", kind: "datascript" as const, text: "from 'a.csv'" },
    ];

    // Normal drag of c3 (index 2) to slot 0 moves index 2 -> 0.
    expect(resolveDragMove(cells, "c3", 0)).toEqual({
      fromIndex: 2,
      toIndex: 0,
    });
    // Dropping on adjacent slots (2 or 3) is a no-op.
    expect(resolveDragMove(cells, "c3", 2)).toBeNull();
    expect(resolveDragMove(cells, "c3", 3)).toBeNull();

    // If c1 was removed mid-drag, c3 is now at index 1 — dropping at slot 0 moves index 1 -> 0 (not stale index 2).
    const afterDeleteAbove = cells.slice(1);
    expect(resolveDragMove(afterDeleteAbove, "c3", 0)).toEqual({
      fromIndex: 1,
      toIndex: 0,
    });

    // If the dragged cell itself was removed mid-drag, abort cleanly with null.
    const afterDeleteDragged = cells.slice(0, 2);
    expect(resolveDragMove(afterDeleteDragged, "c3", 0)).toBeNull();
  });

  it("pins and unpins tabs while keeping pinned tabs grouped at the left", () => {
    const t1 = makeNotebookTab({ id: "t1", title: "a.dsnb", pinned: false });
    const t2 = makeNotebookTab({ id: "t2", title: "b.dsnb", pinned: false });
    const t3 = makeNotebookTab({ id: "t3", title: "c.dsnb", pinned: false });

    // Unknown tab returns null.
    expect(applyTogglePinTab([t1, t2], "missing")).toBeNull();

    // Pinning t3 moves it to index 0 (end of pinned group).
    const step1 = applyTogglePinTab([t1, t2, t3], "t3")!;
    expect(step1.map((t) => [t.id, Boolean(t.pinned)])).toEqual([
      ["t3", true],
      ["t1", false],
      ["t2", false],
    ]);

    // Pinning t2 appends it to the end of the pinned group (after t3).
    const step2 = applyTogglePinTab(step1, "t2")!;
    expect(step2.map((t) => [t.id, Boolean(t.pinned)])).toEqual([
      ["t3", true],
      ["t2", true],
      ["t1", false],
    ]);

    // Unpinning t3 moves it to the start of the unpinned group (right after t2).
    const step3 = applyTogglePinTab(step2, "t3")!;
    expect(step3.map((t) => [t.id, Boolean(t.pinned)])).toEqual([
      ["t2", true],
      ["t3", false],
      ["t1", false],
    ]);

    // Close-other / close-unpinned always exclude pinned tabs.
    expect(getClosableOtherTabIds(step2, "t1")).toEqual([]);
    expect(getClosableOtherTabIds(step3, "t3")).toEqual(["t1"]);
    expect(getClosableOtherTabIds(step3, "t2")).toEqual(["t3", "t1"]);
    expect(getClosableUnpinnedTabIds(step3)).toEqual(["t3", "t1"]);
  });

  it("does not replace a single pristine Scratchpad once pinned", () => {
    const scratch = createScratchpadTab();
    expect(canReplaceInitialScratchpad([scratch])).toBe(true);
    expect(
      canReplaceInitialScratchpad([{ ...scratch, pinned: true }]),
    ).toBe(false);
    expect(
      canReplaceInitialScratchpad([scratch, makeNotebookTab({ id: "t2" })]),
    ).toBe(false);
  });

  it("classifies openable explorer entries including text, markdown, and unprobed other files", () => {
    expect(
      canOpenFileEntry({ name: "a.dsnb", path: "a.dsnb", kind: "notebook", isHidden: false }),
    ).toBe(true);
    expect(
      canOpenFileEntry({ name: "a.ds", path: "a.ds", kind: "script", isHidden: false }),
    ).toBe(true);
    expect(
      canOpenFileEntry({ name: "notes.txt", path: "notes.txt", kind: "text", isHidden: false }),
    ).toBe(true);
    expect(
      canOpenFileEntry({ name: ".env", path: ".env", kind: "text", isHidden: true }),
    ).toBe(true);
    expect(
      canOpenFileEntry({ name: "README.md", path: "README.md", kind: "markdown", isHidden: false }),
    ).toBe(true);
    expect(
      canOpenFileEntry({ name: "orders.csv", path: "orders.csv", kind: "data", isHidden: false }),
    ).toBe(true);
    expect(
      canOpenFileEntry({ name: "sub", path: "sub", kind: "directory", isHidden: false }),
    ).toBe(false);
    // Probed `other` entries stay unopenable.
    expect(
      canOpenFileEntry({ name: "blob.bin", path: "blob.bin", kind: "other", isHidden: false }),
    ).toBe(false);
    expect(
      canOpenFileEntry({
        name: "blob.bin",
        path: "blob.bin",
        kind: "other",
        probed: true,
        isHidden: false,
      }),
    ).toBe(false);
    // Unprobed `other` (`probed: false`) opens on demand, including `.md` (M4-27 / M4-31).
    expect(
      canOpenFileEntry({
        name: "cloud.txt",
        path: "cloud.txt",
        kind: "other",
        probed: false,
        isHidden: false,
      }),
    ).toBe(true);
    expect(
      canOpenFileEntry({
        name: "README.md",
        path: "README.md",
        kind: "other",
        probed: false,
        isHidden: false,
      }),
    ).toBe(true);
    expect(
      canOpenFileEntry({
        name: "NOTES.MD",
        path: "NOTES.MD",
        kind: "other",
        probed: false,
        isHidden: false,
      }),
    ).toBe(true);
    // A bare `.md` dotfile is NOT a Markdown extension (matches server logic).
    expect(
      canOpenFileEntry({
        name: ".md",
        path: ".md",
        kind: "other",
        probed: false,
        isHidden: true,
      }),
    ).toBe(true);
  });

  it("creates temporary data file tabs with root-relative query and temporary save status (M4-28)", () => {
    const tab = createDataFileTab({
      name: "orders.csv",
      path: "data/orders.csv",
      kind: "data",
      sizeBytes: 128,
      isHidden: false,
    });
    expect(tab.kind).toBe("data");
    expect(tab.path).toBeNull();
    expect(tab.sourceEntry?.path).toBe("data/orders.csv");
    expect(tab.title).toBe("orders.csv");
    expect(tab.scriptText).toBe("from 'data/orders.csv'");
    expect(tab.loading).toBe(false);
    expect(tab.saveState).toBeNull();
    expect(getTabDisplayPath(tab)).toBe("data/orders.csv");
    expect(getTabSaveStatus(tab)).toBe("temporary");
    expect(getTabSaveStatusLabel("temporary")).toBe("Temporary (not saved)");

    // Paths containing apostrophes are properly escaped as DataScript string literals.
    const quotedTab = createDataFileTab({
      name: "o'reilly.csv",
      path: "data/o'reilly.csv",
      kind: "data",
      isHidden: false,
    });
    expect(quotedTab.scriptText).toBe("from 'data/o\\'reilly.csv'");

    // Same-basename data file tabs in different folders disambiguate cleanly via getTabDisplayPath.
    const tab2024 = createDataFileTab({
      name: "orders.csv",
      path: "data/2024/orders.csv",
      kind: "data",
      isHidden: false,
    });
    const tab2025 = createDataFileTab({
      name: "orders.csv",
      path: "data/2025/orders.csv",
      kind: "data",
      isHidden: false,
    });
    const hints = disambiguateTabHints(
      [tab2024, tab2025].map((t) => ({
        id: t.id,
        title: t.title,
        path: getTabDisplayPath(t),
      })),
    );
    expect(hints[tab2024.id]).toBe("…/2024");
    expect(hints[tab2025.id]).toBe("…/2025");
  });
});
