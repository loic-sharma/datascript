// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../ui/index.ts";
import {
  appendArrowIpcBatch,
  createEmptyArrowStore,
} from "../arrowFormat.ts";

const { mockEchartsInit } = vi.hoisted(() => ({
  mockEchartsInit: vi.fn(),
}));

vi.mock("../echartsSetup.ts", () => ({
  echarts: {
    init: (...args: unknown[]) => mockEchartsInit(...args),
  },
}));

import { ChartResultsView } from "../ChartResultsView.tsx";
import { KpiCardView } from "../KpiCardView.tsx";

let originalClipboard: Clipboard | undefined;
let originalExecCommand: typeof document.execCommand | undefined;

beforeEach(() => {
  originalClipboard = navigator.clipboard;
  originalExecCommand = document.execCommand;
});

afterEach(() => {
  cleanup();
  mockEchartsInit.mockReset();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: originalClipboard,
  });
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    writable: true,
    value: originalExecCommand,
  });
  vi.restoreAllMocks();
});

describe("ChartResultsView streaming placeholder (M4-40)", () => {
  it("renders streaming placeholder without mounting ECharts for both 0-row and non-empty streaming stores", () => {
    const onCapabilitiesChange = vi.fn();
    const spec = {
      kind: "columnchart" as const,
      x: "region",
      y: ["revenue"],
    };
    const emptyStore = createEmptyArrowStore([
      { name: "region", type: "string" },
      { name: "revenue", type: "real" },
    ]);

    const { rerender } = render(
      <ChartResultsView
        spec={spec}
        store={emptyStore}
        streaming
        onCapabilitiesChange={onCapabilitiesChange}
      />,
    );

    const placeholder = screen.getByTestId("chart-streaming-placeholder");
    expect(placeholder.textContent).toBe("Loading chart data…");
    expect(screen.queryByTestId("chart-canvas-container")).toBeNull();
    expect(screen.queryByTestId("chart-degraded-state")).toBeNull();
    expect(onCapabilitiesChange).toHaveBeenLastCalledWith({
      canExportImage: false,
      isZoomed: false,
    });

    // Once batches start arriving while still streaming, placeholder shows row count.
    const ipc = tableToIPC(
      tableFromArrays({
        region: ["EMEA", "NA"],
        revenue: new Float64Array([100, 250]),
      }),
      "stream",
    );
    const partialStore = appendArrowIpcBatch(emptyStore, ipc);

    rerender(
      <ChartResultsView
        spec={spec}
        store={partialStore}
        streaming
        onCapabilitiesChange={onCapabilitiesChange}
      />,
    );

    expect(screen.getByTestId("chart-streaming-placeholder").textContent).toBe(
      "Loading chart data… (2 rows)",
    );
    expect(screen.queryByTestId("chart-canvas-container")).toBeNull();
    expect(mockEchartsInit).not.toHaveBeenCalled();
  });
});

describe("KpiCardView NULL no-op and execCommand copy fallback (M4-40)", () => {
  it("marks NULL tiles aria-disabled, ignores clicks on NULL tiles, and falls back to execCommand('copy') on clipboard rejection", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("NotAllowedError");
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    render(
      <TooltipProvider>
        <KpiCardView
          title="Summary"
          totalRows={1}
          items={[
            {
              columnName: "missing_metric",
              columnType: "real",
              typeGlyph: "#",
              isNumeric: true,
              isNull: true,
              display: "NULL",
              fullText: "",
            },
            {
              columnName: "total_revenue",
              columnType: "real",
              typeGlyph: "#",
              isNumeric: true,
              isNull: false,
              display: "42,500",
              fullText: "42500",
            },
          ]}
        />
      </TooltipProvider>,
    );

    const tiles = screen.getAllByTestId("kpi-card-tile");
    expect(tiles).toHaveLength(2);
    const nullTile = tiles[0]!;
    const valueTile = tiles[1]!;

    // 1. NULL tile has aria-disabled="true" and clicking it is a complete no-op.
    expect(nullTile.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(nullTile);
    expect(writeText).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();

    // 2. Non-null tile attempts navigator.clipboard.writeText, then falls back to execCommand("copy").
    expect(valueTile.getAttribute("aria-disabled")).toBeNull();
    await act(async () => {
      fireEvent.click(valueTile);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("42500");
    expect(execCommand).toHaveBeenCalledWith("copy");
    // Temporary textarea was cleaned up after fallback copy.
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
  });
});
