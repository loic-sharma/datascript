// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  RuntimeError,
  type CellDiagnostic,
  type ExportFailedEvent,
  type ExportRequest,
  type ExportResultOptions,
  type RunEvent,
  type RunRequest,
} from "../../runtime/index.ts";
import type { CodeMirrorHandle } from "../CodeMirrorEditor.tsx";
import type { OpenTab } from "../types.ts";
import { useCellExecution } from "../useCellExecution.ts";
import { buildExportRequest, useCellExport } from "../useCellExport.ts";

function makeNotebookTab(cells: Array<{ id: string; kind: "datascript" | "markdown"; text: string }>): OpenTab {
  return {
    id: "tab-1",
    kind: "notebook",
    path: "notebooks/sales.dsnb",
    title: "sales.dsnb",
    cells: cells.map((c) => ({ ...c, editing: false })),
    scriptText: "",
    scriptEditorId: "script-1",
    saveState: null,
    loading: false,
    loadError: null,
    activeCellId: cells[0]?.id ?? null,
    quickPreviewDismissed: true,
    pinned: false,
  };
}

describe("M4-14 run-time export snapshot capture & useCellExport", () => {
  it("captures an immutable run-time snapshot and keeps it intact after editing cells into Stale state", async () => {
    const fixedNowMicros = 1_705_276_800_000_000;
    const runtime = {
      run: vi.fn((req: RunRequest, onEvent: (ev: RunEvent) => void) => {
        const runId = "r-1";
        queueMicrotask(() => {
          onEvent({
            type: "started",
            runId,
            nowMicros: fixedNowMicros,
            rowLimit: req.rowLimit ?? 10_000,
          });
          onEvent({
            type: "resultStarted",
            runId,
            statementIndex: 1,
            sourceCount: 1,
            columns: [{ name: "amount", type: "real" }],
          });
          onEvent({
            type: "resultDone",
            runId,
            statementIndex: 1,
            rows: 10_000,
            truncated: true,
            durationMs: 25,
            diagnostics: [],
          });
          onEvent({
            type: "done",
            runId,
            ok: true,
            durationMs: 30,
            resultCount: 1,
            bindingsCount: 0,
            version: 1,
            diagnostics: [],
          });
        });
        return { runId, cancel() {} };
      }),
      exportResult: vi.fn(
        async (_req: ExportRequest, _opts?: ExportResultOptions) => {},
      ),
    };

    const initialTab = makeNotebookTab([
      { id: "c-md", kind: "markdown", text: "# Revenue" },
      { id: "c-let", kind: "datascript", text: "let orders = from '../data/orders.csv';" },
      {
        id: "c-query",
        kind: "datascript",
        text: "from orders | take 5;\nfrom orders | where timestamp >= ago(7d)",
      },
    ]);
    const tabsRef = { current: [initialTab] };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result, rerender } = renderHook(
      ({ tabs }) => {
        const exec = useCellExecution({
          runtime,
          tabs,
          tabsRef,
          editorHandlesRef,
          defaultRowLimit: 10_000,
        });
        const exp = useCellExport({
          runtime,
          outputsByTabId: exec.outputsByTabId,
        });
        return { exec, exp };
      },
      { initialProps: { tabs: [initialTab] } },
    );

    await act(async () => {
      await result.current.exec.runCell("tab-1", "c-query");
    });

    const outputBeforeEdit = result.current.exec.outputsByTabId["tab-1"]?.["c-query"];
    expect(outputBeforeEdit).toBeDefined();
    expect(outputBeforeEdit?.nowMicros).toBe(fixedNowMicros);
    expect(outputBeforeEdit?.exportSnapshot).toEqual({
      path: "notebooks/sales.dsnb",
      targetCellIndex: 2,
      cells: [
        { kind: "markdown", text: "# Revenue" },
        { kind: "datascript", text: "let orders = from '../data/orders.csv';" },
        {
          kind: "datascript",
          text: "from orders | take 5;\nfrom orders | where timestamp >= ago(7d)",
        },
      ],
    });

    // Now edit the upstream `let`, edit the target cell into Stale state, AND insert a new cell
    // above it so its live index shifts from 2 to 3.
    const editedTab = makeNotebookTab([
      { id: "c-inserted", kind: "markdown", text: "## Inserted header" },
      { id: "c-md", kind: "markdown", text: "# Revenue (edited)" },
      { id: "c-let", kind: "datascript", text: "let orders = from '../data/other.csv';" },
      { id: "c-query", kind: "datascript", text: "from orders | take 1" },
    ]);
    tabsRef.current = [editedTab];
    rerender({ tabs: [editedTab] });

    // Export statement 1 from the Stale output: must send the original immutable snapshot!
    const staleOutput = result.current.exec.outputsByTabId["tab-1"]?.["c-query"]!;
    const req = buildExportRequest(staleOutput, 1, "csv");
    expect(req).toEqual({
      path: "notebooks/sales.dsnb",
      targetCellIndex: 2,
      statementIndex: 1,
      nowMicros: fixedNowMicros,
      format: "csv",
      cells: [
        { kind: "markdown", text: "# Revenue" },
        { kind: "datascript", text: "let orders = from '../data/orders.csv';" },
        {
          kind: "datascript",
          text: "from orders | take 5;\nfrom orders | where timestamp >= ago(7d)",
        },
      ],
    });

    await act(async () => {
      await result.current.exp.exportStatement(staleOutput, 1, "csv");
    });

    expect(runtime.exportResult).toHaveBeenCalledTimes(1);
    expect(runtime.exportResult.mock.calls[0]?.[0]).toEqual(req);
    expect(result.current.exp.getExportFeedback("r-1", 1)).toBe("Exporting CSV…");
  });

  it("surfaces POST /api/export diagnostics and WS exportFailed events in footer state and supports dismiss & prune", async () => {
    let capturedOnFailed: ((ev: ExportFailedEvent) => void) | undefined;
    const ds3001: CellDiagnostic = {
      code: "DS3001",
      severity: "error",
      message: "file not found: `orders.csv`",
      cellIndex: 0,
      primary: null,
      secondary: [],
      help: [],
      notes: [],
    };
    const ds4003: CellDiagnostic = {
      code: "DS4003",
      severity: "error",
      message: "integer division by zero",
      cellIndex: 0,
      primary: null,
      secondary: [],
      help: [],
      notes: [],
    };

    const exportResult = vi
      .fn<(req: ExportRequest, opts?: ExportResultOptions) => Promise<void>>()
      // 1st call: POST fails with CellDiagnostic
      .mockRejectedValueOnce(
        new RuntimeError("not_found", ds3001.message, {
          status: 404,
          cellDiagnostics: [ds3001],
        }),
      )
      // 2nd call: POST succeeds, then fails mid-stream via WS `exportFailed`
      .mockImplementationOnce(async (_req, opts) => {
        capturedOnFailed = opts?.onFailed;
      });

    const output = {
      runId: "r-10",
      mode: "cell" as const,
      status: "done" as const,
      nowMicros: 1000,
      rowLimit: 100,
      durationMs: 10,
      ok: true,
      bindingsCount: 0,
      results: [],
      diagnostics: [],
      transportError: null,
      cellTextSnapshot: "from 'orders.csv'",
      runFingerprint: "fp",
      documentSignature: "sig",
      exportSnapshot: {
        path: null,
        cells: [{ kind: "datascript" as const, text: "from 'orders.csv'" }],
        targetCellIndex: 0,
      },
    };

    const { result, rerender } = renderHook(
      ({ outputsByTabId }) =>
        useCellExport({
          runtime: { exportResult },
          outputsByTabId,
        }),
      {
        initialProps: {
          outputsByTabId: { "tab-1": { "c-1": output } } as Record<
            string,
            Record<string, typeof output>
          >,
        },
      },
    );

    // 1. POST diagnostic failure attaches `ds3001` to the footer.
    await act(async () => {
      await result.current.exportStatement(output, 0, "csv");
    });
    expect(result.current.getExportError("r-10", 0)).toMatchObject({
      format: "csv",
      diagnostics: [ds3001],
      message: null,
      cellIndex: 0,
    });

    // Dismissing clears the footer error.
    act(() => {
      result.current.dismissExportError("r-10", 0);
    });
    expect(result.current.getExportError("r-10", 0)).toBeNull();

    // 2. Mid-stream WS `exportFailed` attaches `ds4003` to the footer.
    await act(async () => {
      await result.current.exportStatement(output, 0, "ndjson");
    });
    expect(capturedOnFailed).toBeDefined();
    act(() => {
      capturedOnFailed!({
        type: "exportFailed",
        exportId: "exp-1",
        cellIndex: 0,
        statementIndex: 0,
        format: "ndjson",
        diagnostic: ds4003,
      });
    });
    expect(result.current.getExportError("r-10", 0)).toMatchObject({
      format: "ndjson",
      diagnostics: [ds4003],
      message: null,
    });
    // Feedback cleared when mid-stream failure arrives.
    expect(result.current.getExportFeedback("r-10", 0)).toBeNull();

    // 3. Re-running the cell (`runId` changes to `r-11`) prunes stale `r-10` export errors.
    rerender({
      outputsByTabId: {
        "tab-1": { "c-1": { ...output, runId: "r-11" } },
      },
    });
    expect(result.current.getExportError("r-10", 0)).toBeNull();
  });
});
