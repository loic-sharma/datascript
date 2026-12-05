// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeBase64 } from "../convert.ts";
import type {
  ArrowRunResultPayload,
  HostToWebviewMessage,
  VsCodeApi,
  WebviewToHostMessage,
} from "../protocol.ts";
import { ResultsWebviewApp } from "../ResultsWebviewApp.tsx";

afterEach(() => {
  cleanup();
  document.body.className = "";
  delete document.documentElement.dataset.theme;
});

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function makeMockVsCodeApi(): {
  api: VsCodeApi;
  posted: WebviewToHostMessage[];
} {
  const posted: WebviewToHostMessage[] = [];
  const api: VsCodeApi = {
    postMessage: vi.fn((msg: WebviewToHostMessage) => {
      posted.push(msg);
    }),
    getState: vi.fn(() => undefined),
    setState: vi.fn(),
  };
  return { api, posted };
}

function sendHostMessage(msg: HostToWebviewMessage): void {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: msg }));
  });
}

describe("ResultsWebviewApp", () => {
  it("round-trips base64 Arrow IPC bytes cleanly", () => {
    const ipc = tableToIPC(
      tableFromArrays({ n: Int32Array.from([1, 2, 3]) }),
      "stream",
    );
    const decoded = decodeBase64(bytesToBase64(ipc));
    expect(Array.from(decoded)).toEqual(Array.from(ipc));
  });

  it("posts ready on mount, shows running + cancel button, and renders single-result status + grid", () => {
    const { api, posted } = makeMockVsCodeApi();
    render(<ResultsWebviewApp vscodeApi={api} />);
    expect(posted).toEqual([{ type: "ready" }]);

    sendHostMessage({
      type: "runStarted",
      runId: "1",
      title: "orders.ds (whole file)",
      documentText: "from 'orders.csv'\n",
      rowLimit: 10_000,
    });
    expect(screen.getByTestId("vscode-results-title").textContent).toBe(
      "orders.ds (whole file)",
    );
    const cancelBtn = screen.getByTestId("webview-cancel-button");
    fireEvent.click(cancelBtn);
    expect(posted).toContainEqual({ type: "cancel", runId: "1" });

    const ipc = tableToIPC(
      tableFromArrays({
        order_id: Int32Array.from([1, 2]),
        amount: Float64Array.from([10.5, 20.0]),
      }),
      "stream",
    );
    const result: ArrowRunResultPayload = {
      output: "",
      failed: false,
      rowLimit: 10_000,
      durationMs: 14,
      nowMicros: 0,
      diagnosticsVersion: 1,
      diagnostics: [],
      results: [
        {
          statementIndex: 0,
          sourceCount: 1,
          columns: [
            { name: "order_id", type: "long" },
            { name: "amount", type: "real" },
          ],
          arrowIpc: bytesToBase64(ipc),
          rows: 2,
          truncated: false,
          durationMs: 10,
          diagnostics: [],
        },
      ],
    };
    sendHostMessage({
      type: "runCompleted",
      runId: "1",
      title: "orders.ds (whole file)",
      documentText: "from 'orders.csv'\n",
      result,
    });

    expect(screen.queryByTestId("webview-cancel-button")).toBeNull();
    expect(screen.getByTestId("result-single-status").textContent).toContain("2 rows");
    expect(screen.getByTestId("result-source-count").textContent).toBe("1 source");
    expect(screen.getByTestId("arrow-results-grid")).toBeTruthy();
  });

  it("renders multi-statement sub-tabs, truncation notice with DS4060, and diagnostic cards", () => {
    const { api } = makeMockVsCodeApi();
    render(<ResultsWebviewApp vscodeApi={api} />);

    const ipc1 = tableToIPC(tableFromArrays({ n: Int32Array.from([1, 2]) }), "stream");
    const ipc2 = tableToIPC(tableFromArrays({ total: Float64Array.from([30.5]) }), "stream");

    sendHostMessage({
      type: "runCompleted",
      runId: "2",
      title: "report.ds (whole file)",
      documentText: "from 'many.csv';\nfrom 'orders.csv' | summarize total = sum(amount)\n",
      result: {
        output: "",
        failed: false,
        rowLimit: 2,
        durationMs: 25,
        diagnosticsVersion: 1,
        diagnostics: [],
        results: [
          {
            statementIndex: 0,
            sourceCount: 1,
            columns: [{ name: "n", type: "long" }],
            arrowIpc: bytesToBase64(ipc1),
            rows: 2,
            truncated: true,
            durationMs: 10,
            diagnostics: [
              {
                code: "DS4060",
                severity: "info",
                message: "result truncated to the first 2 rows",
                file: "report.ds",
                primary: {
                  span: {
                    file: "report.ds",
                    start: 0,
                    end: 15,
                    line: 1,
                    column: 1,
                    endLine: 1,
                    endColumn: 16,
                  },
                  message: "more rows were available",
                },
                secondary: [],
                help: [],
                notes: [],
              },
            ],
          },
          {
            statementIndex: 1,
            sourceCount: 1,
            columns: [{ name: "total", type: "real" }],
            arrowIpc: bytesToBase64(ipc2),
            rows: 1,
            truncated: false,
            durationMs: 5,
            render: { kind: "table", title: "Totals" },
            diagnostics: [],
          },
        ],
      },
    });

    const tabs = screen.getAllByTestId("result-subtab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.textContent).toContain("Result 1");
    expect(tabs[1]!.textContent).toContain("Totals");
    expect(screen.getByTestId("truncation-notice").textContent).toContain(
      "Showing first 2 rows",
    );
    const diagCard = screen.getByTestId("diagnostic-card");
    expect(diagCard.dataset.diagnosticCode).toBe("DS4060");
  });

  it("renders compile/runtime diagnostic cards, cancelled state, and syncs VS Code theme classes", () => {
    document.body.className = "vscode-light";
    const { api } = makeMockVsCodeApi();
    render(<ResultsWebviewApp vscodeApi={api} />);
    expect(document.documentElement.dataset.theme).toBe("light");

    sendHostMessage({
      type: "runCompleted",
      runId: "3",
      title: "bad.ds (whole file)",
      documentText: "from 'orders.csv' | project amout\n",
      result: {
        output: "",
        failed: true,
        rowLimit: 10_000,
        durationMs: 3,
        diagnosticsVersion: 1,
        diagnostics: [
          {
            code: "DS1001",
            severity: "error",
            message: "unknown column `amout`",
            file: "bad.ds",
            primary: {
              span: {
                file: "bad.ds",
                start: 28,
                end: 33,
                line: 1,
                column: 29,
                endLine: 1,
                endColumn: 34,
              },
              message: "no column named `amout` here",
            },
            secondary: [],
            help: [
              {
                message: "a column with a similar name exists: `amount`",
                suggestion: null,
              },
            ],
            notes: [],
          },
        ],
        results: [],
      },
    });

    const card = screen.getByTestId("diagnostic-card");
    expect(card.dataset.diagnosticCode).toBe("DS1001");
    expect(card.textContent).toContain("unknown column");

    sendHostMessage({
      type: "runCancelled",
      runId: "4",
      title: "slow.ds (whole file)",
      durationMs: 250,
    });
    expect(screen.getByTestId("cell-output-cancelled").textContent).toContain(
      "Query cancelled",
    );
  });

  it("handles runRefused, 0-row Arrow IPC results, rowLimitChanged, and secondary-label jumpToSpan", () => {
    const { api, posted } = makeMockVsCodeApi();
    render(<ResultsWebviewApp vscodeApi={api} />);

    // 1. Refused run renders transport error banner.
    sendHostMessage({
      type: "runRefused",
      runId: "5",
      title: "bad.ds (statement 9)",
      statement: 9,
      message: "statement 9 is out of range",
    });
    expect(screen.getByTestId("cell-run-error").textContent).toContain(
      "statement 9 is out of range",
    );

    // 2. 0-row Arrow IPC result preserves schema and renders 0 rows state cleanly.
    const emptyIpc = tableToIPC(
      tableFromArrays({ order_id: Int32Array.from([]) }),
      "stream",
    );
    sendHostMessage({
      type: "rowLimitChanged",
      rowLimit: 500,
    });
    sendHostMessage({
      type: "runCompleted",
      runId: "6",
      title: "empty.ds (whole file)",
      documentText: "from 'orders.csv' | where order_id < 0\n",
      result: {
        output: "",
        failed: false,
        durationMs: 4,
        diagnosticsVersion: 1,
        diagnostics: [],
        results: [
          {
            statementIndex: 0,
            sourceCount: 1,
            columns: [{ name: "order_id", type: "long" }],
            arrowIpc: bytesToBase64(emptyIpc),
            rows: 0,
            truncated: false,
            durationMs: 3,
            diagnostics: [],
          },
        ],
      },
    });
    expect(screen.getByTestId("result-single-status").textContent).toContain("0 rows");
    expect(screen.getByTestId("grid-empty-rows").textContent).toContain("0 rows returned");

    // 3. Clicking a secondary diagnostic jump link posts `jumpToSpan` with 1-based line/column.
    sendHostMessage({
      type: "runCompleted",
      runId: "7",
      title: "dup.ds (whole file)",
      documentText: "let x = 1;\nlet x = 2;\nfrom 'orders.csv'\n",
      result: {
        output: "",
        failed: true,
        rowLimit: 500,
        durationMs: 2,
        diagnosticsVersion: 1,
        diagnostics: [
          {
            code: "DS1003",
            severity: "error",
            message: "`x` is already defined",
            file: "dup.ds",
            primary: {
              span: {
                file: "dup.ds",
                start: 15,
                end: 16,
                line: 2,
                column: 5,
                endLine: 2,
                endColumn: 6,
              },
              message: "defined again here",
            },
            secondary: [
              {
                span: {
                  file: "dup.ds",
                  start: 4,
                  end: 5,
                  line: 1,
                  column: 5,
                  endLine: 1,
                  endColumn: 6,
                },
                message: "first defined here",
              },
            ],
            help: [],
            notes: [],
          },
        ],
        results: [],
      },
    });
    fireEvent.click(screen.getByTestId("diagnostic-jump-link"));
    expect(posted).toContainEqual({
      type: "jumpToSpan",
      line: 1,
      column: 5,
      endLine: 1,
      endColumn: 6,
    });
  });

  it("preserves mid-run rowLimitChanged across runCompleted and focuses failing multi-statement sub-tabs", () => {
    const { api } = makeMockVsCodeApi();
    render(<ResultsWebviewApp vscodeApi={api} />);

    // 1. User starts a run with 2 rows, then updates panelMaxRows to 5000 while it is running.
    sendHostMessage({
      type: "runStarted",
      runId: "8",
      title: "multi.ds (whole file)",
      documentText: "from 'a.csv';\nfrom 'b.csv' | extend y = 1 / 0\n",
      rowLimit: 2,
    });
    sendHostMessage({
      type: "rowLimitChanged",
      rowLimit: 5_000,
    });

    const ipc1 = tableToIPC(tableFromArrays({ a: Int32Array.from([1, 2]) }), "stream");
    const ipc2 = tableToIPC(tableFromArrays({ b: Int32Array.from([]) }), "stream");

    // 2. Statement 1 succeeds (truncated at 2), statement 2 fails mid-stream with DS4003.
    sendHostMessage({
      type: "runCompleted",
      runId: "8",
      title: "multi.ds (whole file)",
      documentText: "from 'a.csv';\nfrom 'b.csv' | extend y = 1 / 0\n",
      result: {
        output: "",
        failed: true,
        rowLimit: 2,
        durationMs: 18,
        diagnosticsVersion: 1,
        diagnostics: [],
        results: [
          {
            statementIndex: 0,
            sourceCount: 1,
            columns: [{ name: "a", type: "long" }],
            arrowIpc: bytesToBase64(ipc1),
            rows: 2,
            truncated: true,
            durationMs: 6,
            diagnostics: [],
          },
          {
            statementIndex: 1,
            sourceCount: 1,
            columns: [{ name: "b", type: "long" }],
            arrowIpc: bytesToBase64(ipc2),
            rows: 0,
            truncated: false,
            durationMs: 8,
            diagnostics: [
              {
                code: "DS4003",
                severity: "error",
                message: "integer division by zero",
                file: "multi.ds",
                primary: {
                  span: {
                    file: "multi.ds",
                    start: 40,
                    end: 45,
                    line: 2,
                    column: 27,
                    endLine: 2,
                    endColumn: 32,
                  },
                  message: "divisor is zero",
                },
                secondary: [],
                help: [],
                notes: [],
              },
            ],
          },
        ],
      },
    });

    // Failing sub-tab (Result 2) is auto-selected and marked with data-has-error="true".
    const tabs = screen.getAllByTestId("result-subtab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("false");
    expect(tabs[0]!.getAttribute("data-has-error")).toBeNull();
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(tabs[1]!.getAttribute("data-has-error")).toBe("true");
    expect(screen.getByTestId("diagnostic-card").dataset.diagnosticCode).toBe("DS4003");

    // Switching back to Result 1 shows the truncated result with the updated rowLimit (5,000)
    // in the row-limit picker rather than reverting to 2.
    fireEvent.click(tabs[0]!);
    expect(screen.getByTestId("row-limit-select").textContent).toContain("5,000");
  });

  it("posts no rendered summaries by default and reports once setReportRender is enabled", async () => {
    const { api, posted } = makeMockVsCodeApi();
    render(<ResultsWebviewApp vscodeApi={api} />);

    const ipc = tableToIPC(tableFromArrays({ x: Int32Array.from([1, 2]) }), "stream");
    sendHostMessage({
      type: "runStarted",
      runId: "9",
      title: "quiet.ds",
      documentText: "from 'a.csv'",
      rowLimit: 10_000,
    });
    sendHostMessage({
      type: "runCompleted",
      runId: "9",
      title: "quiet.ds",
      documentText: "from 'a.csv'",
      result: {
        output: "",
        failed: false,
        rowLimit: 10_000,
        durationMs: 4,
        diagnosticsVersion: 1,
        diagnostics: [],
        results: [
          {
            statementIndex: 0,
            sourceCount: 1,
            columns: [{ name: "x", type: "long" }],
            arrowIpc: bytesToBase64(ipc),
            rows: 2,
            truncated: false,
            durationMs: 3,
            diagnostics: [],
          },
        ],
      },
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(posted.filter((m) => m.type === "rendered")).toHaveLength(0);

    sendHostMessage({ type: "setReportRender", enabled: true });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const renderedMsgs = posted.filter(
      (m): m is Extract<WebviewToHostMessage, { type: "rendered" }> => m.type === "rendered",
    );
    expect(renderedMsgs).toHaveLength(1);
    expect(renderedMsgs[0]!.summary.runId).toBe("9");
    expect(renderedMsgs[0]!.summary.status).toBe("done");
    expect(renderedMsgs[0]!.summary.decodedRows).toBe(2);
  });
});
