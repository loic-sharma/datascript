// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { afterEach, describe, expect, it } from "vitest";
import { TooltipProvider } from "../../ui/index.ts";
import {
  appendArrowIpcBatch,
  createEmptyArrowStore,
} from "../arrowFormat.ts";
import {
  CellResultsView,
  type CellRunOutput,
  type StatementResultState,
} from "../CellResultsView.tsx";

afterEach(() => {
  cleanup();
});

function makeResult(
  statementIndex: number,
  sourceCount: number,
  values: number[],
  title?: string,
): StatementResultState {
  const columns = [{ name: "amount", type: "real" }];
  const ipc = tableToIPC(tableFromArrays({ amount: Float64Array.from(values) }), "stream");
  const store = appendArrowIpcBatch(createEmptyArrowStore(columns), ipc);
  return {
    statementIndex,
    sourceCount,
    store,
    ...(title ? { render: { kind: "table", title } } : {}),
    rows: values.length,
    truncated: false,
    durationMs: 12,
    done: true,
    diagnostics: [],
  };
}

function makeOutput(results: StatementResultState[]): CellRunOutput {
  return {
    runId: "run-1",
    mode: "cell",
    status: "done",
    nowMicros: 0,
    rowLimit: 10_000,
    durationMs: 15,
    ok: true,
    bindingsCount: 0,
    results,
    diagnostics: [],
    transportError: null,
    cellTextSnapshot: "from 'orders.csv'",
    runFingerprint: "fp-1",
    documentSignature: "sig-1",
  };
}

describe("CellResultsView single-result status bar (M4-09 carry-over)", () => {
  it("omits the single-result status bar by default so the web UI cell header keeps owning it", () => {
    const output = makeOutput([makeResult(0, 1, [10.5, 20.0])]);
    render(
      <TooltipProvider>
        <CellResultsView output={output} cellIndex={0} />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("result-single-status")).toBeNull();
    expect(screen.queryByTestId("result-source-count")).toBeNull();
  });

  it("renders row count, duration, and result-source-count when showSingleResultStatus is true", () => {
    const output = makeOutput([makeResult(0, 2, [10.5, 20.0])]);
    render(
      <TooltipProvider>
        <CellResultsView
          output={output}
          cellIndex={0}
          isNotebook={false}
          showSingleResultStatus
        />
      </TooltipProvider>,
    );
    const bar = screen.getByTestId("result-single-status");
    expect(bar.textContent).toContain("2 rows");
    expect(bar.textContent).toContain("12ms");
    const sourceCount = screen.getByTestId("result-source-count");
    expect(sourceCount.textContent).toBe("2 sources");
  });

  it("renders sub-tabs and result-subtab-status with result-source-count for multi-statement runs", () => {
    const output = makeOutput([
      makeResult(0, 1, [10.5]),
      makeResult(1, 3, [20.0, 30.0], "Second"),
    ]);
    render(
      <TooltipProvider>
        <CellResultsView output={output} cellIndex={0} showSingleResultStatus />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("result-subtabs")).toBeTruthy();
    expect(screen.getByTestId("result-subtab-status")).toBeTruthy();
    expect(screen.queryByTestId("result-single-status")).toBeNull();
    expect(screen.getByTestId("result-source-count").textContent).toBe("1 source");
  });
});

describe("CellResultsView failing sub-tab indicator and focusFailingSubTab", () => {
  function makeFailingMultiOutput(): CellRunOutput {
    const first = makeResult(0, 1, [10.5]);
    const second: StatementResultState = {
      ...makeResult(1, 1, []),
      diagnostics: [
        {
          code: "DS4003",
          severity: "error",
          message: "division by zero",
          cellIndex: 0,
          primary: null,
          secondary: [],
          help: [],
          notes: [],
        },
      ],
    };
    return {
      ...makeOutput([first, second]),
      status: "error",
      ok: false,
    };
  }

  it("marks the failing sub-tab with data-has-error but does not auto-select it by default", () => {
    const output = makeFailingMultiOutput();
    render(
      <TooltipProvider>
        <CellResultsView output={output} cellIndex={0} />
      </TooltipProvider>,
    );
    const tabs = screen.getAllByTestId("result-subtab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(tabs[0]?.getAttribute("data-has-error")).toBeNull();
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("false");
    expect(tabs[1]?.getAttribute("data-has-error")).toBe("true");
  });

  it("auto-selects the first failing sub-tab when focusFailingSubTab is true", () => {
    const output = makeFailingMultiOutput();
    render(
      <TooltipProvider>
        <CellResultsView output={output} cellIndex={0} focusFailingSubTab />
      </TooltipProvider>,
    );
    const tabs = screen.getAllByTestId("result-subtab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("false");
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(tabs[1]?.getAttribute("data-has-error")).toBe("true");
    expect(screen.getByText("division by zero")).toBeTruthy();
  });
});
