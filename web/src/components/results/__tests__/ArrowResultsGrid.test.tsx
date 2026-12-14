// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  Field,
  Float64,
  Schema,
  Table,
  Utf8,
  tableFromArrays,
  tableToIPC,
  vectorFromArray,
} from "apache-arrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SchemaColumn } from "../../../runtime/types.ts";
import { TooltipProvider } from "../../ui/index.ts";
import {
  appendArrowIpcBatch,
  createEmptyArrowStore,
  type ArrowResultStore,
} from "../arrowFormat.ts";
import { ArrowResultsGrid } from "../ArrowResultsGrid.tsx";

const VIEWPORT_WIDTH = 640;
const VIEWPORT_HEIGHT = 320;

let originalClientWidthDesc: PropertyDescriptor | undefined;
let originalClientHeightDesc: PropertyDescriptor | undefined;
let originalClipboard: Clipboard | undefined;

function installVirtualizerLayoutMocks(): void {
  originalClientWidthDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  originalClientHeightDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight",
  );

  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.dataset?.testid === "results-grid-scroll" ? VIEWPORT_WIDTH : 100;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.dataset?.testid === "results-grid-scroll" ? VIEWPORT_HEIGHT : 28;
    },
  });
}

function restoreVirtualizerLayoutMocks(): void {
  if (originalClientWidthDesc) {
    Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidthDesc);
  }
  if (originalClientHeightDesc) {
    Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeightDesc);
  }
}

function makeSampleStore(): ArrowResultStore {
  const columns: SchemaColumn[] = [
    { name: "name", type: "string" },
    { name: "amount", type: "real" },
  ];
  const schema = new Schema([
    new Field("name", new Utf8(), true),
    new Field("amount", new Float64(), true),
  ]);
  const tbl = new Table(schema, {
    name: vectorFromArray(
      ["Charlie", "<script>alert(1)</script>", "Alpha\tOne\nTwo"],
      new Utf8(),
    ),
    amount: vectorFromArray([30.5, 10.0, 20.25], new Float64()),
  });
  return appendArrowIpcBatch(
    createEmptyArrowStore(columns),
    tableToIPC(tbl, "stream"),
  );
}

function makeWideStore(columnCount: number, rowCount: number): ArrowResultStore {
  const columns: SchemaColumn[] = [];
  const arrays: Record<string, string[]> = {};
  for (let c = 0; c < columnCount; c += 1) {
    const name = `col_${c}`;
    columns.push({ name, type: "string" });
    arrays[name] = Array.from({ length: rowCount }, (_, r) => `r${r}c${c}`);
  }
  const ipc = tableToIPC(tableFromArrays(arrays), "stream");
  return appendArrowIpcBatch(createEmptyArrowStore(columns), ipc);
}

beforeEach(() => {
  installVirtualizerLayoutMocks();
  originalClipboard = navigator.clipboard;
});

afterEach(() => {
  cleanup();
  restoreVirtualizerLayoutMocks();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: originalClipboard,
  });
  vi.restoreAllMocks();
});

describe("ArrowResultsGrid virtualization, resizing, copy, and empty states (M4-40)", () => {
  it("horizontally virtualizes 60 columns and updates mounted columns on horizontal scroll", async () => {
    const store = makeWideStore(60, 3);
    render(
      <TooltipProvider>
        <ArrowResultsGrid store={store} rowLimit={10_000} />
      </TooltipProvider>,
    );

    // At scrollLeft = 0, leftmost columns are mounted while col_59 is virtualized out.
    expect(screen.getByTestId("grid-col-header-col_0")).toBeTruthy();
    expect(screen.queryByTestId("grid-col-header-col_59")).toBeNull();
    const initialHeaders = screen
      .getAllByRole("columnheader")
      .filter((el) => el.hasAttribute("data-col-name"));
    expect(initialHeaders.length).toBeGreaterThan(0);
    expect(initialHeaders.length).toBeLessThan(20);

    // Scroll far right and verify col_59 mounts while col_0 unmounts.
    const scrollEl = screen.getByTestId("results-grid-scroll");
    Object.defineProperty(scrollEl, "scrollLeft", {
      configurable: true,
      writable: true,
      value: 7_500,
    });
    fireEvent.scroll(scrollEl);

    await waitFor(() => {
      expect(screen.getByTestId("grid-col-header-col_59")).toBeTruthy();
    });
    expect(screen.queryByTestId("grid-col-header-col_0")).toBeNull();
  });

  it("resizes columns on pointer drag (clamped to min/max) and resets width on double-click", () => {
    const store = makeSampleStore();
    render(
      <TooltipProvider>
        <ArrowResultsGrid store={store} rowLimit={10_000} />
      </TooltipProvider>,
    );

    const header = screen.getByTestId("grid-col-header-name");
    const initialWidth = Number.parseInt(header.style.width, 10);
    expect(initialWidth).toBe(132);

    const handle = screen.getByTestId("grid-col-resize-name");

    // Drag right by +80px -> 212px.
    fireEvent.pointerDown(handle, { button: 0, clientX: 200 });
    expect(document.body.style.cursor).toBe("col-resize");
    fireEvent(
      window,
      new MouseEvent("pointermove", { clientX: 280, bubbles: true }),
    );
    expect(screen.getByTestId("grid-col-header-name").style.width).toBe("212px");

    // Drag way left -> clamped at MIN_COL_WIDTH (64px).
    fireEvent(
      window,
      new MouseEvent("pointermove", { clientX: -400, bubbles: true }),
    );
    expect(screen.getByTestId("grid-col-header-name").style.width).toBe("64px");

    // Drag way right -> clamped at MAX_COL_WIDTH (600px).
    fireEvent(
      window,
      new MouseEvent("pointermove", { clientX: 2_000, bubbles: true }),
    );
    expect(screen.getByTestId("grid-col-header-name").style.width).toBe("600px");

    // Finish drag -> body styles cleaned up.
    fireEvent(window, new MouseEvent("pointerup", { bubbles: true }));
    expect(document.body.style.cursor).toBe("");

    // Double-clicking the resize handle resets column width to its initial estimate.
    fireEvent.doubleClick(handle);
    expect(screen.getByTestId("grid-col-header-name").style.width).toBe(
      `${initialWidth}px`,
    );
  });

  it("copies selected cell and selected row on Cmd/Ctrl+C and renders <script> literally without executing HTML", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const store = makeSampleStore();
    const { container } = render(
      <TooltipProvider>
        <ArrowResultsGrid store={store} rowLimit={10_000} />
      </TooltipProvider>,
    );

    // Ensure raw <script> cell text is rendered as text, never as an HTML <script> node.
    expect(container.querySelector("script")).toBeNull();
    const cells = screen.getAllByTestId("grid-cell");
    const scriptCell = cells.find(
      (el) => el.textContent === "<script>alert(1)</script>",
    );
    expect(scriptCell).toBeTruthy();

    // Select the script cell, then press Ctrl+C on the grid container.
    fireEvent.click(scriptCell!);
    expect(writeText).toHaveBeenCalledWith("<script>alert(1)</script>");
    writeText.mockClear();

    const scrollEl = screen.getByTestId("results-grid-scroll");
    fireEvent.keyDown(scrollEl, { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("<script>alert(1)</script>");

    // Select row 3 (index 2: "Alpha\tOne\nTwo" / 20.25), then press Cmd+C.
    const rowButtons = screen.getAllByTestId("grid-row-number");
    fireEvent.click(rowButtons[2]!);
    expect(writeText).toHaveBeenLastCalledWith("Alpha One Two\t20.25");
    writeText.mockClear();

    fireEvent.keyDown(scrollEl, { key: "c", metaKey: true });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("Alpha One Two\t20.25");
  });

  it("copy-table-button writes TSV reflecting current client-side sort order (asc and desc)", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const store = makeSampleStore();
    render(
      <TooltipProvider>
        <ArrowResultsGrid store={store} rowLimit={10_000} />
      </TooltipProvider>,
    );

    const amountSortBtn = screen.getByTestId("grid-col-sort-amount");
    const copyTableBtn = screen.getByTestId("copy-table-button");

    // 1. Sort ascending by amount: 10, 20.25, 30.5.
    fireEvent.click(amountSortBtn);
    fireEvent.click(copyTableBtn);
    expect(writeText).toHaveBeenLastCalledWith(
      [
        "name\tamount",
        "<script>alert(1)</script>\t10",
        "Alpha One Two\t20.25",
        "Charlie\t30.5",
      ].join("\n"),
    );

    // 2. Click again for descending by amount: 30.5, 20.25, 10.
    fireEvent.click(amountSortBtn);
    fireEvent.click(copyTableBtn);
    expect(writeText).toHaveBeenLastCalledWith(
      [
        "name\tamount",
        "Charlie\t30.5",
        "Alpha One Two\t20.25",
        "<script>alert(1)</script>\t10",
      ].join("\n"),
    );
  });

  it("renders 0-row and 0-column Web UI states cleanly (streaming vs completed)", () => {
    // 0-column completed state
    const emptyColStore = createEmptyArrowStore([]);
    const { rerender } = render(
      <TooltipProvider>
        <ArrowResultsGrid store={emptyColStore} rowLimit={10_000} streaming={false} />
      </TooltipProvider>,
    );
    expect(screen.getByText("Query returned no columns.")).toBeTruthy();

    // 0-column streaming state
    rerender(
      <TooltipProvider>
        <ArrowResultsGrid store={emptyColStore} rowLimit={10_000} streaming />
      </TooltipProvider>,
    );
    expect(screen.getByText("Running query…")).toBeTruthy();

    // 0-row state with columns present
    const zeroRowStore = createEmptyArrowStore([
      { name: "order_id", type: "string" },
      { name: "amount", type: "real" },
    ]);
    rerender(
      <TooltipProvider>
        <ArrowResultsGrid store={zeroRowStore} rowLimit={10_000} streaming={false} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("grid-col-header-order_id")).toBeTruthy();
    expect(screen.getByTestId("grid-col-header-amount")).toBeTruthy();
    expect(screen.getByTestId("grid-empty-rows").textContent).toBe("0 rows returned");
    expect(screen.getByTestId("results-grid-footer").textContent).toContain(
      "0 rows · 2 columns",
    );
  });
});
