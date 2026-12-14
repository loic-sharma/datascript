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

describe("useCellExport defensive edge cases (M4-40)", () => {
  const baseOutput = {
    runId: "r-edge",
    mode: "cell" as const,
    status: "done" as const,
    nowMicros: 1_000,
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
      path: "sales.dsnb",
      cells: [{ kind: "datascript" as const, text: "from 'orders.csv'" }],
      targetCellIndex: 0,
    },
  };

  it("ignores stale resolutions, rejections, and onFailed callbacks from superseded overlapping attempts", async () => {
    type PendingCall = {
      resolve: () => void;
      reject: (err: unknown) => void;
      onFailed?: (ev: ExportFailedEvent) => void;
    };
    const calls: PendingCall[] = [];
    const exportResult = vi.fn(
      (_req: ExportRequest, opts?: ExportResultOptions) =>
        new Promise<void>((resolve, reject) => {
          calls.push({ resolve, reject, onFailed: opts?.onFailed });
        }),
    );

    const { result } = renderHook(() =>
      useCellExport({
        runtime: { exportResult },
        outputsByTabId: { "tab-1": { "c-1": baseOutput } },
      }),
    );

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.exportStatement(baseOutput, 0, "csv");
    });
    expect(result.current.isExporting("r-edge", 0)).toBe(true);

    // Start an overlapping second export for the same (runId, statementIndex).
    act(() => {
      p2 = result.current.exportStatement(baseOutput, 0, "ndjson");
    });
    expect(calls).toHaveLength(2);
    expect(result.current.isExporting("r-edge", 0)).toBe(true);

    // Stale attempt 1 rejects and also fires its stale onFailed callback while attempt 2 is active.
    await act(async () => {
      calls[0]!.onFailed?.({
        type: "exportFailed",
        exportId: "exp-stale",
        cellIndex: 0,
        statementIndex: 0,
        format: "csv",
        diagnostic: {
          code: "DS4002",
          severity: "error",
          message: "stale failure",
          cellIndex: 0,
          primary: null,
          secondary: [],
          help: [],
          notes: [],
        },
      });
      calls[0]!.reject(new RuntimeError("server_error", "stale 500", { status: 500 }));
      await p1;
    });

    // Attempt 2 must remain exporting with no stale error.
    expect(result.current.isExporting("r-edge", 0)).toBe(true);
    expect(result.current.getExportError("r-edge", 0)).toBeNull();

    // Completing attempt 2 clears exporting and sets attempt 2's feedback.
    await act(async () => {
      calls[1]!.resolve();
      await p2;
    });
    expect(result.current.isExporting("r-edge", 0)).toBe(false);
    expect(result.current.getExportFeedback("r-edge", 0)).toBe("Exporting NDJSON…");
    expect(result.current.getExportError("r-edge", 0)).toBeNull();
  });

  it("falls back to plain RuntimeError message on non-diagnostic 429 and 500 failures", async () => {
    const exportResult = vi
      .fn<(req: ExportRequest, opts?: ExportResultOptions) => Promise<void>>()
      .mockRejectedValueOnce(
        new RuntimeError("bad_request", "Too many concurrent exports", {
          status: 429,
        }),
      )
      .mockRejectedValueOnce(
        new RuntimeError("server_error", "Internal server error", {
          status: 500,
        }),
      );

    const { result } = renderHook(() =>
      useCellExport({
        runtime: { exportResult },
        outputsByTabId: { "tab-1": { "c-1": baseOutput } },
      }),
    );

    await act(async () => {
      await result.current.exportStatement(baseOutput, 0, "csv");
    });
    expect(result.current.getExportError("r-edge", 0)).toEqual({
      format: "csv",
      diagnostics: [],
      message: "Too many concurrent exports",
      cellTextSnapshot: "from 'orders.csv'",
      cellIndex: 0,
    });

    await act(async () => {
      await result.current.exportStatement(baseOutput, 0, "parquet");
    });
    expect(result.current.getExportError("r-edge", 0)).toEqual({
      format: "parquet",
      diagnostics: [],
      message: "Internal server error",
      cellTextSnapshot: "from 'orders.csv'",
      cellIndex: 0,
    });
  });

  it("no-ops cleanly when exportSnapshot is missing", async () => {
    const exportResult = vi.fn(async () => {});
    const { exportSnapshot: _omitted, ...outputWithoutSnapshot } = baseOutput;

    expect(buildExportRequest(outputWithoutSnapshot, 0, "csv")).toBeNull();

    const { result } = renderHook(() =>
      useCellExport({
        runtime: { exportResult },
        outputsByTabId: { "tab-1": { "c-1": outputWithoutSnapshot } },
      }),
    );

    await act(async () => {
      await result.current.exportStatement(outputWithoutSnapshot, 0, "csv");
    });
    expect(exportResult).not.toHaveBeenCalled();
    expect(result.current.isExporting("r-edge", 0)).toBe(false);
    expect(result.current.getExportError("r-edge", 0)).toBeNull();
    expect(result.current.getExportFeedback("r-edge", 0)).toBeNull();
  });

  it("clears pending feedback timers and ignores late callbacks after unmount", async () => {
    vi.useFakeTimers();
    try {
      let resolvePending!: () => void;
      let capturedOnFailed: ((ev: ExportFailedEvent) => void) | undefined;
      const exportResult = vi
        .fn<(req: ExportRequest, opts?: ExportResultOptions) => Promise<void>>()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(
          (_req, opts) =>
            new Promise<void>((resolve) => {
              capturedOnFailed = opts?.onFailed;
              resolvePending = resolve;
            }),
        );

      const { result, unmount } = renderHook(() =>
        useCellExport({
          runtime: { exportResult },
          outputsByTabId: { "tab-1": { "c-1": baseOutput } },
        }),
      );

      // 1. Trigger a completed export on statement 0 so a 2s feedback timer is armed.
      await act(async () => {
        await result.current.exportStatement(baseOutput, 0, "csv");
      });
      expect(result.current.getExportFeedback("r-edge", 0)).toBe("Exporting CSV…");
      expect(vi.getTimerCount()).toBe(1);

      // 2. Start an in-flight export on statement 1, then unmount before it settles.
      let pendingPromise!: Promise<void>;
      act(() => {
        pendingPromise = result.current.exportStatement(baseOutput, 1, "ndjson");
      });

      unmount();
      // Unmount cleared the armed feedback timer.
      expect(vi.getTimerCount()).toBe(0);

      // Late mid-stream failure and promise settlement after unmount must not throw.
      capturedOnFailed?.({
        type: "exportFailed",
        exportId: "exp-after-unmount",
        cellIndex: 0,
        statementIndex: 1,
        format: "ndjson",
        diagnostic: {
          code: "DS4002",
          severity: "error",
          message: "late",
          cellIndex: 0,
          primary: null,
          secondary: [],
          help: [],
          notes: [],
        },
      });
      resolvePending();
      await pendingPromise;
    } finally {
      vi.useRealTimers();
    }
  });
});
