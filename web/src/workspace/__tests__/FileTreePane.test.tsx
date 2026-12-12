// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../components/ui/index.ts";
import type { FileEntry } from "../../runtime/types.ts";
import { FileTreePane, type FileTreePaneProps } from "../FileTreePane.tsx";

function makeEntry(
  path: string,
  kind: FileEntry["kind"],
  extra: Partial<FileEntry> = {},
): FileEntry {
  const name = path.includes("/") ? path.slice(path.lastIndexOf("/") + 1) : path;
  return {
    name,
    path,
    kind,
    sizeBytes: kind === "directory" ? 0 : 64,
    isHidden: name.startsWith("."),
    ...extra,
  };
}

const DEFAULT_ENTRIES: Record<string, readonly FileEntry[]> = {
  "": [
    makeEntry("data", "directory"),
    makeEntry("notebooks", "directory"),
    makeEntry("alpha.dsnb", "notebook"),
    makeEntry("beta.dsnb", "notebook"),
  ],
  data: [makeEntry("data/orders.csv", "data")],
  notebooks: [
    makeEntry("notebooks/nested", "directory"),
    makeEntry("notebooks/sales.dsnb", "notebook"),
    makeEntry("notebooks/adhoc.ds", "script"),
  ],
  "notebooks/nested": [
    makeEntry("notebooks/nested/deep_a.dsnb", "notebook"),
    makeEntry("notebooks/nested/deep_b.dsnb", "notebook"),
  ],
};

function makeProps(
  overrides: Partial<FileTreePaneProps> = {},
): FileTreePaneProps {
  return {
    rootName: "workspace",
    width: 256,
    entriesByDir: DEFAULT_ENTRIES,
    loadingDirs: new Set<string>(),
    expandedDirs: new Set<string>(["notebooks", "notebooks/nested"]),
    showHidden: false,
    workspaceFilesEnabled: true,
    fileManagementEnabled: true,
    treeError: null,
    activeFilePath: null,
    selectedSource: null,
    hostTables: ["live_orders", "live_users"],
    onToggleDir: vi.fn(),
    onCollapseAll: vi.fn(),
    onToggleHidden: vi.fn(),
    onNewNotebook: vi.fn(),
    onNewFolder: vi.fn(),
    onRequestRename: vi.fn(),
    onRequestDelete: vi.fn(),
    onRetryLoad: vi.fn(),
    onOpenFile: vi.fn(),
    onSelectSource: vi.fn(),
    onInsertHostTable: vi.fn(),
    onEscapeTree: vi.fn(),
    ...overrides,
  };
}

function renderTree(props: FileTreePaneProps) {
  return render(
    <TooltipProvider>
      <FileTreePane {...props} />
    </TooltipProvider>,
  );
}

afterEach(() => {
  cleanup();
});

describe("FileTreePane keyboard accessibility & focus stability (M4-36)", () => {
  it("keeps exactly one row at tabIndex=0, follows focus, and keeps hover buttons out of Tab order and outside role=treeitem", () => {
    const view = renderTree(makeProps());
    const treeItems = view.getAllByRole("treeitem");
    expect(treeItems.length).toBeGreaterThan(3);

    // Exactly one treeitem has tabIndex=0 initially (the first row).
    const tabbable = treeItems.filter((el) => el.getAttribute("tabindex") === "0");
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]).toBe(view.getByTestId("tree-row-data"));

    // Move focus down via ArrowDown -> tabIndex=0 follows focus.
    fireEvent.focus(view.getByTestId("tree-row-data"));
    fireEvent.keyDown(view.getByTestId("tree-row-data"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(view.getByTestId("tree-row-notebooks"));

    const tabbableAfter = view
      .getAllByRole("treeitem")
      .filter((el) => el.getAttribute("tabindex") === "0");
    expect(tabbableAfter).toHaveLength(1);
    expect(tabbableAfter[0]).toBe(view.getByTestId("tree-row-notebooks"));

    // Hover action buttons are NOT inside any role="treeitem", have tabIndex=-1, and are aria-hidden.
    const actionBtn = view.getByTestId("tree-actions-notebooks");
    expect(actionBtn.closest('[role="treeitem"]')).toBeNull();
    expect(actionBtn.getAttribute("tabindex")).toBe("-1");
    expect(actionBtn.getAttribute("aria-hidden")).toBe("true");

    // Insert buttons on Attached Tables are also outside role="treeitem", tabIndex=-1, aria-hidden.
    const tableRow = view.getByTestId("attached-table-live_orders");
    expect(tableRow.querySelector("button")).toBeNull();
    const insertBtn = tableRow.parentElement?.querySelector("button");
    expect(insertBtn).not.toBeNull();
    expect(insertBtn?.getAttribute("tabindex")).toBe("-1");
    expect(insertBtn?.getAttribute("aria-hidden")).toBe("true");

    // No non-treeitem interactive elements exist inside any treeitem.
    for (const item of view.getAllByRole("treeitem")) {
      expect(item.querySelector("button, a, input")).toBeNull();
    }
  });

  it("sets accurate aria-setsize and aria-posinset for root, nested folders, and attached tables", () => {
    const view = renderTree(makeProps());

    // Root entries: 4 items
    expect(view.getByTestId("tree-row-data").getAttribute("aria-setsize")).toBe(
      "4",
    );
    expect(view.getByTestId("tree-row-data").getAttribute("aria-posinset")).toBe(
      "1",
    );
    expect(
      view.getByTestId("tree-row-beta.dsnb").getAttribute("aria-posinset"),
    ).toBe("4");

    // `notebooks` children: 3 items (nested, sales.dsnb, adhoc.ds)
    expect(
      view.getByTestId("tree-row-notebooks/nested").getAttribute("aria-setsize"),
    ).toBe("3");
    expect(
      view.getByTestId("tree-row-notebooks/nested").getAttribute("aria-posinset"),
    ).toBe("1");
    expect(
      view
        .getByTestId("tree-row-notebooks/adhoc.ds")
        .getAttribute("aria-posinset"),
    ).toBe("3");

    // `notebooks/nested` children: 2 items (deep_a.dsnb, deep_b.dsnb)
    expect(
      view
        .getByTestId("tree-row-notebooks/nested/deep_a.dsnb")
        .getAttribute("aria-setsize"),
    ).toBe("2");
    expect(
      view
        .getByTestId("tree-row-notebooks/nested/deep_a.dsnb")
        .getAttribute("aria-posinset"),
    ).toBe("1");
    expect(
      view
        .getByTestId("tree-row-notebooks/nested/deep_b.dsnb")
        .getAttribute("aria-posinset"),
    ).toBe("2");

    // Attached tables: 2 items
    expect(
      view
        .getByTestId("attached-table-live_orders")
        .getAttribute("aria-setsize"),
    ).toBe("2");
    expect(
      view
        .getByTestId("attached-table-live_users")
        .getAttribute("aria-posinset"),
    ).toBe("2");
  });

  it("moves focus to a neighbor (not document.body) when a watcher update removes the focused file", () => {
    const initialProps = makeProps();
    const view = renderTree(initialProps);

    const salesRow = view.getByTestId("tree-row-notebooks/sales.dsnb");
    salesRow.focus();
    expect(document.activeElement).toBe(salesRow);

    // Watcher removes `notebooks/sales.dsnb` while `notebooks` remains expanded.
    const nextEntries: Record<string, readonly FileEntry[]> = {
      ...DEFAULT_ENTRIES,
      notebooks: DEFAULT_ENTRIES.notebooks!.filter(
        (e) => e.path !== "notebooks/sales.dsnb",
      ),
    };
    view.rerender(
      <TooltipProvider>
        <FileTreePane {...initialProps} entriesByDir={nextEntries} />
      </TooltipProvider>,
    );

    expect(document.activeElement).toBe(
      view.getByTestId("tree-row-notebooks/adhoc.ds"),
    );
    expect(document.activeElement).not.toBe(document.body);
  });

  it("keeps focus on the same row after a hidden-files toggle and after a rescan", () => {
    const initialProps = makeProps();
    const view = renderTree(initialProps);

    const alphaRow = view.getByTestId("tree-row-alpha.dsnb");
    alphaRow.focus();
    expect(document.activeElement).toBe(alphaRow);

    // Hidden files toggled on (adds `.env` to root entries).
    const withHidden: Record<string, readonly FileEntry[]> = {
      ...DEFAULT_ENTRIES,
      "": [makeEntry(".env", "text", { isHidden: true }), ...DEFAULT_ENTRIES[""]!],
    };
    view.rerender(
      <TooltipProvider>
        <FileTreePane
          {...initialProps}
          showHidden={true}
          entriesByDir={withHidden}
        />
      </TooltipProvider>,
    );
    expect(document.activeElement).toBe(view.getByTestId("tree-row-alpha.dsnb"));

    // Rescan replaces entriesByDir with fresh array instances.
    const rescanned: Record<string, readonly FileEntry[]> = {
      "": withHidden[""]!.map((e) => ({ ...e })),
      data: withHidden.data!.map((e) => ({ ...e })),
      notebooks: withHidden.notebooks!.map((e) => ({ ...e })),
      "notebooks/nested": withHidden["notebooks/nested"]!.map((e) => ({ ...e })),
    };
    view.rerender(
      <TooltipProvider>
        <FileTreePane
          {...initialProps}
          showHidden={true}
          entriesByDir={rescanned}
        />
      </TooltipProvider>,
    );
    expect(document.activeElement).toBe(view.getByTestId("tree-row-alpha.dsnb"));
  });

  it("keeps a single Tab stop when workspace files are disabled and only Attached Tables exist", () => {
    const view = renderTree(
      makeProps({
        workspaceFilesEnabled: false,
        entriesByDir: {},
        expandedDirs: new Set(),
        hostTables: ["live_orders", "live_users"],
      }),
    );

    const treeItems = view.getAllByRole("treeitem");
    expect(treeItems).toHaveLength(2);
    const tabbable = treeItems.filter((el) => el.getAttribute("tabindex") === "0");
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]).toBe(view.getByTestId("attached-table-live_orders"));
  });

  it("does not open row tooltips on keyboard focus, but opens on pointer hover/move", async () => {
    const view = render(
      <TooltipProvider delayDuration={0}>
        <FileTreePane {...makeProps()} />
      </TooltipProvider>,
    );
    const alphaRow = view.getByTestId("tree-row-alpha.dsnb");
    alphaRow.focus();
    fireEvent.focus(alphaRow);
    await Promise.resolve();
    expect(view.queryByRole("tooltip")).toBeNull();

    // Hovering via pointerMove (e.g. row expanding under a stationary cursor) still opens the tooltip.
    fireEvent.pointerMove(alphaRow, { pointerType: "mouse" });
    const tooltip = await view.findByRole("tooltip");
    expect(tooltip.textContent).toContain("alpha.dsnb");

    fireEvent.pointerLeave(alphaRow, { pointerType: "mouse" });
  });

  it("preserves keyboard menu auto-focus when a browser emits contextmenu right after Shift+F10", () => {
    const view = renderTree(makeProps());
    const alphaRow = view.getByTestId("tree-row-alpha.dsnb");
    alphaRow.focus();
    fireEvent.keyDown(alphaRow, { key: "F10", shiftKey: true });
    // Simulate a Windows/Linux browser firing a non-pointer contextmenu right after Shift+F10.
    fireEvent.contextMenu(alphaRow, { button: 0, clientX: 0, clientY: 0 });
    const items = view.getAllByRole("menuitem");
    expect(items.length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(items[0]);
  });
});
