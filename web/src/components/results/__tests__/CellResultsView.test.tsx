// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("CellResultsView Export full result menu and error footer (M4-14)", () => {
  function makeExportableOutput(truncated = true): CellRunOutput {
    const res: StatementResultState = {
      ...makeResult(0, 1, [10.5, 20.0]),
      truncated,
    };
    return {
      ...makeOutput([res]),
      exportSnapshot: {
        path: "notebooks/sales.dsnb",
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
      },
    };
  }

  it("hides the export menu when exportFormats is empty", () => {
    render(
      <TooltipProvider>
        <CellResultsView
          output={makeExportableOutput(true)}
          cellIndex={0}
          exportFormats={[]}
          onExportResult={vi.fn()}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("export-result-button")).toBeNull();
  });

  it("renders Export full result button when truncated and surfaces export-error-footer with dismiss", () => {
    const onDismiss = vi.fn();
    render(
      <TooltipProvider>
        <CellResultsView
          output={makeExportableOutput(true)}
          cellIndex={0}
          exportFormats={["csv", "ndjson"]}
          onExportResult={vi.fn()}
          getStatementExportError={() => ({
            format: "csv",
            diagnostics: [
              {
                code: "DS3001",
                severity: "error",
                message: "file not found: `orders.csv`",
                cellIndex: 0,
                primary: null,
                secondary: [],
                help: [],
                notes: [],
              },
            ],
            message: null,
            cellTextSnapshot: "from 'orders.csv'",
            cellIndex: 0,
          })}
          onDismissExportError={onDismiss}
        />
      </TooltipProvider>,
    );

    const btn = screen.getByTestId("export-result-button");
    expect(btn.textContent).toBe("Export");
    expect(btn.getAttribute("aria-label")).toBe("Export full result");

    const errorFooter = screen.getByTestId("export-error-footer");
    expect(errorFooter.textContent).toContain("Export failed (CSV)");
    expect(errorFooter.textContent).toContain("DS3001");
    expect(errorFooter.textContent).toContain("file not found");

    fireEvent.click(screen.getByTestId("dismiss-export-error"));
    expect(onDismiss).toHaveBeenCalledWith(0);
  });

  it("slices upstream cell text from exportSnapshot when an export failure points into an upstream let", () => {
    const output: CellRunOutput = {
      ...makeExportableOutput(true),
      cellTextSnapshot: "from upstream_src | take 5",
      exportSnapshot: {
        path: "notebooks/sales.dsnb",
        cells: [
          {
            kind: "datascript",
            text: "let upstream_src = from 'deleted.csv';",
          },
          { kind: "datascript", text: "from upstream_src | take 5" },
        ],
        targetCellIndex: 1,
      },
    };

    render(
      <TooltipProvider>
        <CellResultsView
          output={output}
          cellIndex={1}
          isNotebook
          exportFormats={["csv", "ndjson"]}
          onExportResult={vi.fn()}
          onJumpToSpan={vi.fn()}
          getStatementExportError={() => ({
            format: "csv",
            diagnostics: [
              {
                code: "DS3001",
                severity: "error",
                message: "file not found: `deleted.csv`",
                cellIndex: 0,
                primary: {
                  span: {
                    cellIndex: 0,
                    start: 24,
                    end: 37,
                    line: 1,
                    column: 25,
                    endLine: 1,
                    endColumn: 38,
                  },
                  message: "not found",
                },
                secondary: [
                  {
                    span: {
                      cellIndex: 1,
                      start: 5,
                      end: 17,
                      line: 1,
                      column: 6,
                      endLine: 1,
                      endColumn: 18,
                    },
                    message: "referenced here",
                  },
                ],
                help: [],
                notes: [],
              },
            ],
            message: null,
            cellTextSnapshot: "from upstream_src | take 5",
            cellIndex: 1,
          })}
        />
      </TooltipProvider>,
    );

    const errorFooter = screen.getByTestId("export-error-footer");
    expect(errorFooter.textContent).toContain("let upstream_src = from 'deleted.csv';");
    expect(errorFooter.textContent).not.toContain("from upstream_src | take 5");
    // Primary span is in upstream cell 0, so DiagnosticCard attributes the error to cell 1
    // and renders the downstream reference as "Go to cell 2".
    expect(errorFooter.textContent).toContain("cell 1 · 1:25");
    expect(errorFooter.textContent).toContain("Go to cell 2");
  });

  it("mounts only one export-error-footer in grid fullscreen and closes fullscreen on diagnostic jump", () => {
    const onJumpToSpan = vi.fn();
    const output: CellRunOutput = {
      ...makeExportableOutput(true),
      cellTextSnapshot: "from 'orders.csv'",
    };

    render(
      <TooltipProvider>
        <CellResultsView
          output={output}
          cellIndex={0}
          isNotebook
          exportFormats={["csv", "ndjson"]}
          onExportResult={vi.fn()}
          onJumpToSpan={onJumpToSpan}
          getStatementExportError={() => ({
            format: "csv",
            diagnostics: [
              {
                code: "DS3001",
                severity: "error",
                message: "file not found: `orders.csv`",
                cellIndex: 0,
                primary: {
                  span: {
                    cellIndex: 0,
                    start: 5,
                    end: 17,
                    line: 1,
                    column: 6,
                    endLine: 1,
                    endColumn: 18,
                  },
                  message: "not found",
                },
                secondary: [
                  {
                    span: {
                      cellIndex: 0,
                      start: 0,
                      end: 4,
                      line: 1,
                      column: 1,
                      endLine: 1,
                      endColumn: 5,
                    },
                    message: "in this query",
                  },
                ],
                help: [],
                notes: [],
              },
            ],
            message: null,
            cellTextSnapshot: "from 'orders.csv'",
            cellIndex: 0,
          })}
        />
      </TooltipProvider>,
    );

    // Inline view mounts exactly one export-error-footer.
    expect(screen.getAllByTestId("export-error-footer")).toHaveLength(1);

    // Open grid fullscreen: still exactly one export-error-footer, rendered inside the overlay.
    fireEvent.click(screen.getByTestId("grid-expand-fullscreen"));
    expect(screen.getByTestId("grid-fullscreen-overlay")).toBeTruthy();
    const footers = screen.getAllByTestId("export-error-footer");
    expect(footers).toHaveLength(1);
    expect(
      screen.getByTestId("grid-fullscreen-overlay").contains(footers[0]!),
    ).toBe(true);

    // Clicking the diagnostic jump link closes fullscreen and forwards the span.
    fireEvent.click(screen.getByTestId("diagnostic-jump-link"));
    expect(onJumpToSpan).toHaveBeenCalledWith(
      expect.objectContaining({ cellIndex: 0, start: 0, end: 4 }),
    );
    expect(screen.queryByTestId("grid-fullscreen-overlay")).toBeNull();
  });

  it("keeps loading button accessible without applying disabled styling while exporting", () => {
    render(
      <TooltipProvider>
        <CellResultsView
          output={makeExportableOutput(true)}
          cellIndex={0}
          exportFormats={["csv", "ndjson"]}
          isStatementExporting={() => true}
          onExportResult={vi.fn()}
        />
      </TooltipProvider>,
    );

    const btn = screen.getByTestId("export-result-button") as HTMLButtonElement;
    expect(btn.textContent).toContain("Exporting…");
    expect(btn.getAttribute("aria-busy")).toBe("true");
    // Must not use `text-text-disabled` (which drops contrast below WCAG AA 4.5:1).
    expect(btn.className).not.toContain("text-text-disabled");
  });
});
