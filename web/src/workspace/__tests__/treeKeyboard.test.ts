import { describe, expect, it } from "vitest";
import type { FileEntry } from "../../runtime/types.ts";
import {
  EMPTY_TYPEAHEAD,
  TYPEAHEAD_TIMEOUT_MS,
  buildVisibleTreeRows,
  fileRowKey,
  parseTreeRowKey,
  resolveFallbackFocusKey,
  resolveFocusAfterDelete,
  resolveRovingRowKey,
  resolveTreeKeyDown,
  tableRowKey,
  type TreeKeyEvent,
  type TypeAheadState,
  type VisibleTreeRow,
} from "../treeKeyboard.ts";

function entry(
  path: string,
  kind: FileEntry["kind"],
  extra: Partial<FileEntry> = {},
): FileEntry {
  const name = path.includes("/") ? path.slice(path.lastIndexOf("/") + 1) : path;
  return {
    name,
    path,
    kind,
    sizeBytes: kind === "directory" ? 0 : 128,
    isHidden: name.startsWith("."),
    ...extra,
  };
}

function keyEv(
  key: string,
  mods: Partial<Omit<TreeKeyEvent, "key">> = {},
): TreeKeyEvent {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...mods,
  };
}

const SAMPLE_ENTRIES: Record<string, readonly FileEntry[]> = {
  "": [
    entry("data", "directory"),
    entry("notebooks", "directory"),
    entry("alpha.dsnb", "notebook"),
    entry("notes.txt", "text"),
    entry("readme.md", "markdown"),
    entry("binary.bin", "other", { probed: true }),
    entry("unprobed.dat", "other", { probed: false }),
  ],
  data: [entry("data/customers.csv", "data"), entry("data/orders.csv", "data")],
  notebooks: [
    entry("notebooks/my report.dsnb", "notebook"),
    entry("notebooks/sales.dsnb", "notebook"),
    entry("notebooks/sub", "directory"),
    entry("notebooks/adhoc.ds", "script"),
  ],
  "notebooks/sub": [entry("notebooks/sub/deep.dsnb", "notebook")],
};

describe("treeKeyboard", () => {
  describe("key formatting and parsing", () => {
    it("namespaces file and table keys without collision", () => {
      expect(fileRowKey("orders")).toBe("file:orders");
      expect(tableRowKey("orders")).toBe("table:orders");
      expect(fileRowKey("orders")).not.toBe(tableRowKey("orders"));
      expect(parseTreeRowKey("file:notebooks/a.dsnb")).toEqual({
        kind: "file",
        path: "notebooks/a.dsnb",
      });
      expect(parseTreeRowKey("table:live_orders")).toEqual({
        kind: "table",
        name: "live_orders",
      });
      expect(parseTreeRowKey("unknown:foo")).toBeNull();
    });
  });

  describe("buildVisibleTreeRows", () => {
    it("computes aria-setsize and aria-posinset among siblings for nested folders and attached tables", () => {
      const result = buildVisibleTreeRows({
        entriesByDir: SAMPLE_ENTRIES,
        expandedDirs: new Set(["notebooks", "notebooks/sub"]),
        loadingDirs: new Set(),
        hostTables: ["live_orders", "live_users"],
        filterQuery: "",
        canManage: true,
      });

      const byKey = new Map(result.allRows.map((r) => [r.key, r]));
      // Root has 7 entries
      expect(byKey.get("file:data")?.setSize).toBe(7);
      expect(byKey.get("file:data")?.posInSet).toBe(1);
      expect(byKey.get("file:notebooks")?.posInSet).toBe(2);
      expect(byKey.get("file:unprobed.dat")?.posInSet).toBe(7);

      // `notebooks` has 4 children
      expect(byKey.get("file:notebooks/my report.dsnb")?.setSize).toBe(4);
      expect(byKey.get("file:notebooks/my report.dsnb")?.posInSet).toBe(1);
      expect(byKey.get("file:notebooks/adhoc.ds")?.setSize).toBe(4);
      expect(byKey.get("file:notebooks/adhoc.ds")?.posInSet).toBe(4);

      // `notebooks/sub` has 1 child
      expect(byKey.get("file:notebooks/sub/deep.dsnb")?.setSize).toBe(1);
      expect(byKey.get("file:notebooks/sub/deep.dsnb")?.posInSet).toBe(1);

      // Attached tables are siblings of each other
      expect(byKey.get("table:live_orders")?.setSize).toBe(2);
      expect(byKey.get("table:live_orders")?.posInSet).toBe(1);
      expect(byKey.get("table:live_users")?.setSize).toBe(2);
      expect(byKey.get("table:live_users")?.posInSet).toBe(2);
    });

    it("omits workspace files when workspaceFilesEnabled is false while keeping attached tables", () => {
      const result = buildVisibleTreeRows({
        entriesByDir: SAMPLE_ENTRIES,
        expandedDirs: new Set(["notebooks"]),
        loadingDirs: new Set(),
        hostTables: ["live_orders"],
        filterQuery: "",
        canManage: false,
        workspaceFilesEnabled: false,
      });

      expect(result.fileRows).toEqual([]);
      expect(result.tableRows.map((r) => r.key)).toEqual(["table:live_orders"]);
      expect(result.allRows.map((r) => r.key)).toEqual(["table:live_orders"]);
    });
  });

  describe("resolveRovingRowKey", () => {
    it("prefers lastFocusedKey, else activeFilePath, else first row", () => {
      const { allRows } = buildVisibleTreeRows({
        entriesByDir: SAMPLE_ENTRIES,
        expandedDirs: new Set(),
        loadingDirs: new Set(),
        hostTables: ["live_orders"],
        filterQuery: "",
        canManage: true,
      });

      expect(
        resolveRovingRowKey(allRows, "table:live_orders", "alpha.dsnb"),
      ).toBe("table:live_orders");
      expect(
        resolveRovingRowKey(allRows, "file:missing.dsnb", "alpha.dsnb"),
      ).toBe("file:alpha.dsnb");
      expect(resolveRovingRowKey(allRows, null, "not-visible.dsnb")).toBe(
        "file:data",
      );
      expect(resolveRovingRowKey([], null, null)).toBeNull();
    });
  });

  describe("up/down/home/end/page movement without wrap-around", () => {
    const { allRows } = buildVisibleTreeRows({
      entriesByDir: SAMPLE_ENTRIES,
      expandedDirs: new Set(["data"]),
      loadingDirs: new Set(),
      hostTables: ["live_orders", "live_users"],
      filterQuery: "",
      canManage: true,
    });

    const dispatch = (focusedKey: string, ev: TreeKeyEvent, pageSize = 4) =>
      resolveTreeKeyDown({
        rows: allRows,
        focusedKey,
        event: ev,
        isFiltering: false,
        isMac: false,
        pageSize,
        typeAhead: EMPTY_TYPEAHEAD,
        now: 1_000,
      });

    it("moves down and up without wrapping at the ends, spanning into Attached Tables", () => {
      // At first row, ArrowUp stays put (no wrap)
      expect(dispatch(allRows[0]!.key, keyEv("ArrowUp")).action).toEqual({
        type: "none",
      });
      // ArrowDown moves to next row
      expect(dispatch(allRows[0]!.key, keyEv("ArrowDown")).action).toEqual({
        type: "focus",
        key: allRows[1]!.key,
      });
      // Last file row -> ArrowDown enters Attached Tables
      const lastFileIdx = allRows.findIndex((r) => r.kind === "table") - 1;
      expect(
        dispatch(allRows[lastFileIdx]!.key, keyEv("ArrowDown")).action,
      ).toEqual({
        type: "focus",
        key: "table:live_orders",
      });
      // ArrowUp from first Attached Table goes back to last file row
      expect(dispatch("table:live_orders", keyEv("ArrowUp")).action).toEqual({
        type: "focus",
        key: allRows[lastFileIdx]!.key,
      });
      // At last row, ArrowDown stays put (no wrap)
      expect(
        dispatch(allRows[allRows.length - 1]!.key, keyEv("ArrowDown")).action,
      ).toEqual({ type: "none" });
    });

    it("handles Home, End, PageDown, and PageUp clamped to bounds", () => {
      expect(dispatch(allRows[5]!.key, keyEv("Home")).action).toEqual({
        type: "focus",
        key: allRows[0]!.key,
      });
      expect(dispatch(allRows[0]!.key, keyEv("Home")).action).toEqual({
        type: "none",
      });
      expect(dispatch(allRows[0]!.key, keyEv("End")).action).toEqual({
        type: "focus",
        key: allRows[allRows.length - 1]!.key,
      });
      expect(dispatch(allRows[0]!.key, keyEv("PageDown"), 3).action).toEqual({
        type: "focus",
        key: allRows[3]!.key,
      });
      expect(
        dispatch(allRows[allRows.length - 2]!.key, keyEv("PageDown"), 5).action,
      ).toEqual({
        type: "focus",
        key: allRows[allRows.length - 1]!.key,
      });
      expect(dispatch(allRows[4]!.key, keyEv("PageUp"), 3).action).toEqual({
        type: "focus",
        key: allRows[1]!.key,
      });
      expect(dispatch(allRows[1]!.key, keyEv("PageUp"), 5).action).toEqual({
        type: "focus",
        key: allRows[0]!.key,
      });
    });
  });

  describe("ArrowRight and ArrowLeft on folders and leaves", () => {
    it("expands collapsed folder, moves to first child when expanded, ignores loading folder, and does nothing on leaves", () => {
      const { allRows } = buildVisibleTreeRows({
        entriesByDir: {
          ...SAMPLE_ENTRIES,
          empty_dir: [],
          loading_dir: [],
          "": [
            entry("data", "directory"),
            entry("notebooks", "directory"),
            entry("empty_dir", "directory"),
            entry("loading_dir", "directory"),
            entry("alpha.dsnb", "notebook"),
          ],
        },
        expandedDirs: new Set(["notebooks", "empty_dir"]),
        loadingDirs: new Set(["loading_dir"]),
        hostTables: [],
        filterQuery: "",
        canManage: true,
      });

      const run = (focusedKey: string, key: string) =>
        resolveTreeKeyDown({
          rows: allRows,
          focusedKey,
          event: keyEv(key),
          isFiltering: false,
          isMac: false,
          pageSize: 10,
          typeAhead: EMPTY_TYPEAHEAD,
          now: 1_000,
        }).action;

      // Collapsed folder -> expand
      expect(run("file:data", "ArrowRight")).toEqual({
        type: "expand-dir",
        path: "data",
      });
      // Expanded folder with children -> focus first child
      expect(run("file:notebooks", "ArrowRight")).toEqual({
        type: "focus",
        key: "file:notebooks/my report.dsnb",
      });
      // Expanded empty folder -> no-op
      expect(run("file:empty_dir", "ArrowRight")).toEqual({ type: "none" });
      // Loading folder -> stay put
      expect(run("file:loading_dir", "ArrowRight")).toEqual({ type: "none" });
      // Leaf file -> no-op
      expect(run("file:alpha.dsnb", "ArrowRight")).toEqual({ type: "none" });
    });

    it("collapses expanded folder, moves from leaf or collapsed child folder to parent, and no-ops at root", () => {
      const { allRows } = buildVisibleTreeRows({
        entriesByDir: SAMPLE_ENTRIES,
        expandedDirs: new Set(["notebooks"]),
        loadingDirs: new Set(),
        hostTables: ["live_orders"],
        filterQuery: "",
        canManage: true,
      });

      const run = (focusedKey: string) =>
        resolveTreeKeyDown({
          rows: allRows,
          focusedKey,
          event: keyEv("ArrowLeft"),
          isFiltering: false,
          isMac: false,
          pageSize: 10,
          typeAhead: EMPTY_TYPEAHEAD,
          now: 1_000,
        }).action;

      // Expanded folder -> collapse
      expect(run("file:notebooks")).toEqual({
        type: "collapse-dir",
        path: "notebooks",
      });
      // Child file -> parent folder
      expect(run("file:notebooks/sales.dsnb")).toEqual({
        type: "focus",
        key: "file:notebooks",
      });
      // Collapsed nested folder -> parent folder
      expect(run("file:notebooks/sub")).toEqual({
        type: "focus",
        key: "file:notebooks",
      });
      // Root collapsed folder / root file / attached table -> no-op
      expect(run("file:data")).toEqual({ type: "none" });
      expect(run("file:alpha.dsnb")).toEqual({ type: "none" });
      expect(run("table:live_orders")).toEqual({ type: "none" });
    });

    it("navigates parent/child in filter mode without toggling folder expansion", () => {
      const { allRows, isFiltering } = buildVisibleTreeRows({
        entriesByDir: SAMPLE_ENTRIES,
        expandedDirs: new Set(),
        loadingDirs: new Set(),
        hostTables: [],
        filterQuery: "sales",
        canManage: true,
      });

      expect(isFiltering).toBe(true);
      expect(allRows.map((r) => r.key)).toEqual([
        "file:notebooks",
        "file:notebooks/sales.dsnb",
      ]);

      const run = (focusedKey: string, key: string) =>
        resolveTreeKeyDown({
          rows: allRows,
          focusedKey,
          event: keyEv(key),
          isFiltering: true,
          isMac: false,
          pageSize: 10,
          typeAhead: EMPTY_TYPEAHEAD,
          now: 1_000,
        }).action;

      expect(run("file:notebooks", "ArrowRight")).toEqual({
        type: "focus",
        key: "file:notebooks/sales.dsnb",
      });
      expect(run("file:notebooks/sales.dsnb", "ArrowLeft")).toEqual({
        type: "focus",
        key: "file:notebooks",
      });
      // ArrowLeft / Enter / Space on folder do NOT collapse or toggle while filtering
      expect(run("file:notebooks", "ArrowLeft")).toEqual({ type: "none" });
      expect(run("file:notebooks", "Enter")).toEqual({ type: "none" });
      expect(run("file:notebooks", " ")).toEqual({ type: "none" });
    });
  });

  describe("activation and file actions", () => {
    const { allRows } = buildVisibleTreeRows({
      entriesByDir: SAMPLE_ENTRIES,
      expandedDirs: new Set(["data", "notebooks"]),
      loadingDirs: new Set(),
      hostTables: ["live_orders"],
      filterQuery: "",
      canManage: true,
    });

    const run = (
      focusedKey: string,
      ev: TreeKeyEvent,
      opts: { isMac?: boolean } = {},
    ) =>
      resolveTreeKeyDown({
        rows: allRows,
        focusedKey,
        event: ev,
        isFiltering: false,
        isMac: opts.isMac ?? false,
        pageSize: 10,
        typeAhead: EMPTY_TYPEAHEAD,
        now: 1_000,
      });

    it("opens openable files with focusDocument=true on Enter and false on Space", () => {
      for (const path of [
        "alpha.dsnb",
        "notebooks/adhoc.ds",
        "notes.txt",
        "readme.md",
        "data/orders.csv",
        "unprobed.dat",
      ]) {
        const enterRes = run(fileRowKey(path), keyEv("Enter"));
        expect(enterRes.action).toMatchObject({
          type: "open-file",
          focusDocument: true,
        });
        const spaceRes = run(fileRowKey(path), keyEv(" "));
        expect(spaceRes.action).toMatchObject({
          type: "open-file",
          focusDocument: false,
        });
      }

      // Probed binary file does nothing on Enter or Space
      expect(run("file:binary.bin", keyEv("Enter")).action).toEqual({
        type: "none",
      });
      expect(run("file:binary.bin", keyEv(" ")).action).toEqual({
        type: "none",
      });
    });

    it("inserts Attached Tables on Enter and selects them on Space", () => {
      expect(run("table:live_orders", keyEv("Enter")).action).toEqual({
        type: "insert-table",
        name: "live_orders",
      });
      expect(run("table:live_orders", keyEv(" ")).action).toEqual({
        type: "select-table",
        name: "live_orders",
      });
    });

    it("dispatches F2, Delete, Cmd+Backspace (macOS), Shift+F10, and ContextMenu only on manageable rows", () => {
      expect(run("file:alpha.dsnb", keyEv("F2")).action).toMatchObject({
        type: "rename",
      });
      expect(run("file:alpha.dsnb", keyEv("Delete")).action).toMatchObject({
        type: "delete",
      });
      expect(
        run("file:alpha.dsnb", keyEv("Backspace", { metaKey: true }), {
          isMac: true,
        }).action,
      ).toMatchObject({ type: "delete" });
      expect(
        run("file:alpha.dsnb", keyEv("Backspace", { metaKey: true }), {
          isMac: false,
        }).action,
      ).toEqual({ type: "none" });

      const shiftF10 = run("file:notebooks", keyEv("F10", { shiftKey: true }));
      expect(shiftF10.action).toMatchObject({ type: "open-menu" });
      expect(shiftF10.preventDefault).toBe(true);

      const ctxKey = run("file:notebooks", keyEv("ContextMenu"));
      expect(ctxKey.action).toMatchObject({ type: "open-menu" });
      expect(ctxKey.preventDefault).toBe(true);

      // Non-manageable entries (data, text, markdown, attached table) ignore rename/delete/menu
      for (const nonManageable of [
        "file:data/orders.csv",
        "file:notes.txt",
        "file:readme.md",
        "table:live_orders",
      ]) {
        expect(run(nonManageable, keyEv("F2")).action).toEqual({
          type: "none",
        });
        expect(run(nonManageable, keyEv("Delete")).action).toEqual({
          type: "none",
        });
        expect(
          run(nonManageable, keyEv("F10", { shiftKey: true })).action,
        ).toEqual({ type: "none" });
      }
    });

    it("handles Escape to return focus to the active document and stops propagation", () => {
      const res = run("file:alpha.dsnb", keyEv("Escape"));
      expect(res.action).toEqual({ type: "escape-tree" });
      expect(res.preventDefault).toBe(true);
      expect(res.stopPropagation).toBe(true);
    });
  });

  describe("type-ahead", () => {
    const rows: readonly VisibleTreeRow[] = buildVisibleTreeRows({
      entriesByDir: {
        "": [
          entry("alpha.dsnb", "notebook"),
          entry("apricot.dsnb", "notebook"),
          entry("avocado.dsnb", "notebook"),
          entry("my file.dsnb", "notebook"),
          entry("my_other.dsnb", "notebook"),
        ],
      },
      expandedDirs: new Set(),
      loadingDirs: new Set(),
      hostTables: ["live_orders"],
      filterQuery: "",
      canManage: true,
    }).allRows;

    const press = (
      focusedKey: string,
      key: string,
      typeAhead: TypeAheadState,
      now: number,
      shiftKey = false,
    ) =>
      resolveTreeKeyDown({
        rows,
        focusedKey,
        event: keyEv(key, { shiftKey }),
        isFiltering: false,
        isMac: false,
        pageSize: 10,
        typeAhead,
        now,
      });

    it("matches multi-character prefixes case-insensitively and handles Space inside type-ahead", () => {
      let ta = EMPTY_TYPEAHEAD;
      let focused = "file:alpha.dsnb";

      // Typing "m", "y", " ", "f" jumps to "my file.dsnb" without Space activating the row
      const r1 = press(focused, "M", ta, 1_000, true);
      expect(r1.action).toEqual({ type: "focus", key: "file:my file.dsnb" });
      focused = "file:my file.dsnb";
      ta = r1.nextTypeAhead;

      const r2 = press(focused, "y", ta, 1_100);
      expect(r2.action).toEqual({ type: "none" });
      ta = r2.nextTypeAhead;

      const r3 = press(focused, " ", ta, 1_200);
      expect(r3.action).toEqual({ type: "none" }); // stays on "my file.dsnb", NOT open-file!
      expect(r3.nextTypeAhead.buffer).toBe("my ");
      ta = r3.nextTypeAhead;

      const r4 = press(focused, "f", ta, 1_300);
      expect(r4.action).toEqual({ type: "none" });
      expect(r4.nextTypeAhead.buffer).toBe("my f");
    });

    it("cycles through matches when repeating one letter and resets after timeout", () => {
      let ta = EMPTY_TYPEAHEAD;
      let focused = "file:my file.dsnb";

      const r1 = press(focused, "a", ta, 1_000);
      expect(r1.action).toEqual({ type: "focus", key: "file:alpha.dsnb" });
      focused = "file:alpha.dsnb";
      ta = r1.nextTypeAhead;

      const r2 = press(focused, "a", ta, 1_200);
      expect(r2.action).toEqual({ type: "focus", key: "file:apricot.dsnb" });
      focused = "file:apricot.dsnb";
      ta = r2.nextTypeAhead;

      const r3 = press(focused, "a", ta, 1_400);
      expect(r3.action).toEqual({ type: "focus", key: "file:avocado.dsnb" });
      focused = "file:avocado.dsnb";
      ta = r3.nextTypeAhead;

      // After timeout, typing "l" starts a fresh search and jumps into Attached Tables!
      const r4 = press(focused, "l", ta, 1_400 + TYPEAHEAD_TIMEOUT_MS + 10);
      expect(r4.action).toEqual({ type: "focus", key: "table:live_orders" });
      expect(r4.nextTypeAhead.buffer).toBe("l");
    });

    it("handles no-match without moving focus and ignores ? for global cheat sheet", () => {
      const noMatch = press("file:alpha.dsnb", "z", EMPTY_TYPEAHEAD, 1_000);
      expect(noMatch.action).toEqual({ type: "none" });
      expect(noMatch.nextTypeAhead.buffer).toBe("z");

      const question = press(
        "file:alpha.dsnb",
        "?",
        EMPTY_TYPEAHEAD,
        1_000,
        true,
      );
      expect(question.action).toEqual({ type: "none" });
      expect(question.preventDefault).toBe(false);
    });
  });

  describe("focus stability and post-delete focus", () => {
    it("skips removed children when deleting an expanded folder", () => {
      const { allRows } = buildVisibleTreeRows({
        entriesByDir: SAMPLE_ENTRIES,
        expandedDirs: new Set(["notebooks", "notebooks/sub"]),
        loadingDirs: new Set(),
        hostTables: [],
        filterQuery: "",
        canManage: true,
      });

      expect(resolveFocusAfterDelete(allRows, "notebooks", true)).toBe(
        "file:alpha.dsnb",
      );
      expect(
        resolveFocusAfterDelete(allRows, "unprobed.dat", false),
      ).toBe("file:binary.bin");
      expect(
        resolveFocusAfterDelete([allRows[0]!], "data", true),
      ).toBeNull();
    });

    it("moves focus to collapsed parent, sibling neighbor, or nearest row on tree updates", () => {
      const expanded = buildVisibleTreeRows({
        entriesByDir: SAMPLE_ENTRIES,
        expandedDirs: new Set(["notebooks"]),
        loadingDirs: new Set(),
        hostTables: [],
        filterQuery: "",
        canManage: true,
      }).allRows;

      // 1. Collapsing parent folder moves focus to the collapsed parent.
      const collapsed = buildVisibleTreeRows({
        entriesByDir: SAMPLE_ENTRIES,
        expandedDirs: new Set(),
        loadingDirs: new Set(),
        hostTables: [],
        filterQuery: "",
        canManage: true,
      }).allRows;
      expect(
        resolveFallbackFocusKey(expanded, collapsed, "file:notebooks/sales.dsnb"),
      ).toBe("file:notebooks");

      // 2. Watcher removes focused file inside expanded folder -> moves to next sibling.
      const withoutSales = buildVisibleTreeRows({
        entriesByDir: {
          ...SAMPLE_ENTRIES,
          notebooks: SAMPLE_ENTRIES.notebooks!.filter(
            (e) => e.path !== "notebooks/sales.dsnb",
          ),
        },
        expandedDirs: new Set(["notebooks"]),
        loadingDirs: new Set(),
        hostTables: [],
        filterQuery: "",
        canManage: true,
      }).allRows;
      expect(
        resolveFallbackFocusKey(
          expanded,
          withoutSales,
          "file:notebooks/sales.dsnb",
        ),
      ).toBe("file:notebooks/sub");

      // 3. Watcher removes last child of expanded folder -> moves to parent.
      const emptyNotebooks = buildVisibleTreeRows({
        entriesByDir: {
          ...SAMPLE_ENTRIES,
          notebooks: [],
        },
        expandedDirs: new Set(["notebooks"]),
        loadingDirs: new Set(),
        hostTables: [],
        filterQuery: "",
        canManage: true,
      }).allRows;
      expect(
        resolveFallbackFocusKey(
          expanded,
          emptyNotebooks,
          "file:notebooks/sales.dsnb",
        ),
      ).toBe("file:notebooks");

      // 4. Watcher removes top-level file -> moves to nearest row by position.
      const withoutAlpha = buildVisibleTreeRows({
        entriesByDir: {
          ...SAMPLE_ENTRIES,
          "": SAMPLE_ENTRIES[""]!.filter((e) => e.path !== "alpha.dsnb"),
        },
        expandedDirs: new Set(["notebooks"]),
        loadingDirs: new Set(),
        hostTables: [],
        filterQuery: "",
        canManage: true,
      }).allRows;
      expect(
        resolveFallbackFocusKey(expanded, withoutAlpha, "file:alpha.dsnb"),
      ).toBe("file:notes.txt");
    });
  });
});
