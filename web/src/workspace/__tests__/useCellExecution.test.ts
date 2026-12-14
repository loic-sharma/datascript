import { tableFromArrays, tableToIPC } from "apache-arrow";
import { describe, expect, it } from "vitest";
import type { CellRunOutput } from "../../components/results/index.ts";
import type { CellDiagnostic } from "../../runtime/index.ts";
import { applyRunEvent } from "../useCellExecution.ts";

function makeInitialOutput(): CellRunOutput {
  return {
    runId: "r-1",
    mode: "cell",
    status: "running",
    nowMicros: 1_700_000_000_000_000,
    rowLimit: 10_000,
    durationMs: null,
    ok: false,
    bindingsCount: 0,
    results: [],
    diagnostics: [],
    transportError: null,
    cellTextSnapshot: "from 'orders.csv'",
    runFingerprint: "\x1dfrom 'orders.csv'",
    documentSignature: "sig-1",
  };
}

function makeBatchPayload(values: number[]): Uint8Array {
  const table = tableFromArrays({
    a: new Float64Array(values),
  });
  return tableToIPC(table, "stream");
}

function makeSampleDiagnostic(code: string, message: string): CellDiagnostic {
  return {
    code,
    severity: "warning",
    message,
    cellIndex: 0,
    primary: null,
    secondary: [],
    notes: [],
    help: [],
  };
}

describe("applyRunEvent", () => {
  it("applies started event by updating nowMicros and rowLimit while staying running", () => {
    const initial = makeInitialOutput();
    const next = applyRunEvent(initial, {
      type: "started",
      runId: "r-1",
      nowMicros: 1_750_000_000_000_000,
      rowLimit: 500,
    });

    expect(next.status).toBe("running");
    expect(next.nowMicros).toBe(1_750_000_000_000_000);
    expect(next.rowLimit).toBe(500);
    expect(next.results).toEqual([]);
  });

  it("handles resultStarted for new statements and replaces existing statementIndex entries", () => {
    let state = makeInitialOutput();
    state = applyRunEvent(state, {
      type: "resultStarted",
      runId: "r-1",
      statementIndex: 0,
      sourceCount: 1,
      columns: [{ name: "a", type: "real" }],
      render: { kind: "linechart", x: "a", y: ["a"] },
    });
    expect(state.results).toHaveLength(1);
    expect(state.results[0]).toMatchObject({
      statementIndex: 0,
      sourceCount: 1,
      rows: 0,
      truncated: false,
      durationMs: null,
      done: false,
      render: { kind: "linechart", x: "a", y: ["a"] },
    });

    // Adding a second statement appends to results.
    state = applyRunEvent(state, {
      type: "resultStarted",
      runId: "r-1",
      statementIndex: 1,
      sourceCount: 2,
      columns: [{ name: "b", type: "string" }],
    });
    expect(state.results).toHaveLength(2);
    expect(state.results[1]!.statementIndex).toBe(1);

    // Re-starting statement 0 replaces it in place.
    state = applyRunEvent(state, {
      type: "resultStarted",
      runId: "r-1",
      statementIndex: 0,
      sourceCount: 3,
      columns: [{ name: "c", type: "long" }],
    });
    expect(state.results).toHaveLength(2);
    expect(state.results[0]!.sourceCount).toBe(3);
    expect(state.results[0]!.store.columns).toEqual([{ name: "c", type: "long" }]);
  });

  it("appends valid Arrow IPC batches and ignores batches for unknown statementIndex", () => {
    let state = makeInitialOutput();
    state = applyRunEvent(state, {
      type: "resultStarted",
      runId: "r-1",
      statementIndex: 0,
      sourceCount: 1,
      columns: [{ name: "a", type: "real" }],
    });

    // Unknown statementIndex is a no-op returning the same reference.
    const unchanged = applyRunEvent(state, {
      type: "batch",
      runId: "r-1",
      statementIndex: 99,
      batchIndex: 0,
      rows: 2,
      payload: makeBatchPayload([1, 2]),
    });
    expect(unchanged).toBe(state);

    // Valid batches accumulate row counts and Arrow batches.
    state = applyRunEvent(state, {
      type: "batch",
      runId: "r-1",
      statementIndex: 0,
      batchIndex: 0,
      rows: 2,
      payload: makeBatchPayload([10, 20]),
    });
    state = applyRunEvent(state, {
      type: "batch",
      runId: "r-1",
      statementIndex: 0,
      batchIndex: 1,
      rows: 1,
      payload: makeBatchPayload([30]),
    });

    expect(state.status).toBe("running");
    expect(state.transportError).toBeNull();
    expect(state.results[0]!.rows).toBe(3);
    expect(state.results[0]!.store.totalRows).toBe(3);
  });

  it("fails with transportError when batch reports rows > 0 but IPC payload decodes 0 rows", () => {
    let state = makeInitialOutput();
    state = applyRunEvent(state, {
      type: "resultStarted",
      runId: "r-1",
      statementIndex: 0,
      sourceCount: 1,
      columns: [{ name: "a", type: "real" }],
    });

    state = applyRunEvent(state, {
      type: "batch",
      runId: "r-1",
      statementIndex: 0,
      batchIndex: 0,
      rows: 3,
      payload: makeBatchPayload([]),
    });

    expect(state.status).toBe("error");
    expect(state.ok).toBe(false);
    expect(state.transportError).toContain("Expected 3 rows in Arrow IPC batch, decoded 0");
  });

  it("transitions resultDone and done (ok: true and ok: false), ignoring unknown statementIndex", () => {
    const stmtDiag = makeSampleDiagnostic("DS4060", "truncated");
    const runDiag = makeSampleDiagnostic("DS2102", "always true");
    let state = makeInitialOutput();
    state = applyRunEvent(state, {
      type: "resultStarted",
      runId: "r-1",
      statementIndex: 0,
      sourceCount: 1,
      columns: [{ name: "a", type: "real" }],
    });

    const unchanged = applyRunEvent(state, {
      type: "resultDone",
      runId: "r-1",
      statementIndex: 42,
      rows: 1,
      truncated: false,
      durationMs: 2,
      diagnostics: [],
    });
    expect(unchanged).toBe(state);

    state = applyRunEvent(state, {
      type: "resultDone",
      runId: "r-1",
      statementIndex: 0,
      rows: 10,
      truncated: true,
      durationMs: 12,
      diagnostics: [stmtDiag],
    });
    expect(state.results[0]).toMatchObject({
      rows: 10,
      truncated: true,
      durationMs: 12,
      done: true,
      diagnostics: [stmtDiag],
    });

    const doneOk = applyRunEvent(state, {
      type: "done",
      runId: "r-1",
      ok: true,
      durationMs: 15,
      resultCount: 1,
      bindingsCount: 2,
      version: 1,
      diagnostics: [runDiag],
    });
    expect(doneOk).toMatchObject({
      status: "done",
      ok: true,
      durationMs: 15,
      bindingsCount: 2,
      diagnostics: [runDiag],
    });

    const doneFail = applyRunEvent(state, {
      type: "done",
      runId: "r-1",
      ok: false,
      durationMs: 16,
      resultCount: 0,
      bindingsCount: 0,
      version: 1,
      diagnostics: [runDiag],
    });
    expect(doneFail).toMatchObject({
      status: "error",
      ok: false,
      durationMs: 16,
      bindingsCount: 0,
      diagnostics: [runDiag],
    });
  });

  it("transitions cancelled and transport error events", () => {
    const initial = makeInitialOutput();
    const cancelled = applyRunEvent(initial, {
      type: "cancelled",
      runId: "r-1",
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.ok).toBe(false);
    expect(cancelled.transportError).toBeNull();

    const errored = applyRunEvent(initial, {
      type: "error",
      runId: "r-1",
      error: "WebSocket connection closed",
    });
    expect(errored.status).toBe("error");
    expect(errored.ok).toBe(false);
    expect(errored.transportError).toBe("WebSocket connection closed");
  });

  it("preserves error status and transportError if a later done { ok: true } arrives after a batch decode failure", () => {
    let state = makeInitialOutput();
    state = applyRunEvent(state, {
      type: "resultStarted",
      runId: "r-1",
      statementIndex: 0,
      sourceCount: 1,
      columns: [{ name: "a", type: "long" }],
    });

    // Malformed Arrow IPC payload triggers decode error.
    state = applyRunEvent(state, {
      type: "batch",
      runId: "r-1",
      statementIndex: 0,
      batchIndex: 0,
      rows: 1,
      payload: Uint8Array.from([0xde, 0xad, 0xbe, 0xef]),
    });
    expect(state.status).toBe("error");
    expect(state.ok).toBe(false);
    expect(state.transportError).toContain("Failed to decode Arrow IPC batch");

    // Subsequent resultDone and done { ok: true } MUST NOT clear the error state.
    state = applyRunEvent(state, {
      type: "resultDone",
      runId: "r-1",
      statementIndex: 0,
      rows: 1,
      truncated: false,
      durationMs: 4,
      diagnostics: [],
    });
    state = applyRunEvent(state, {
      type: "done",
      runId: "r-1",
      ok: true,
      durationMs: 5,
      resultCount: 1,
      bindingsCount: 0,
      version: 1,
      diagnostics: [],
    });

    expect(state.status).toBe("error");
    expect(state.ok).toBe(false);
    expect(state.transportError).toContain("Failed to decode Arrow IPC batch");
  });
});
