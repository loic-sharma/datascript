import { describe, expect, it } from "vitest";
import type { CellRunOutput } from "../../components/results/index.ts";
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

describe("applyRunEvent", () => {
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
