import { describe, expect, it } from "vitest";
import {
  createEmptyArrowStore,
  type CellRunOutput,
  type StatementResultState,
} from "../../components/results/index.ts";
import { SCRIPT_OUTPUT_KEY } from "../useCellExecution.ts";
import {
  computeActiveTabSubTabs,
  parseSubTabKey,
  resolvePersistedSubTabIndex,
  resolveProfileContextForOutput,
  subTabKey,
} from "../useInspectorState.ts";

function makeStatement(
  statementIndex: number,
  opts: { done?: boolean; title?: string } = {},
): StatementResultState {
  return {
    statementIndex,
    sourceCount: 1,
    store: createEmptyArrowStore([{ name: `col_${statementIndex}`, type: "long" }]),
    render: opts.title ? { kind: "table", title: opts.title } : undefined,
    rows: 0,
    truncated: false,
    durationMs: 1,
    done: opts.done ?? true,
    diagnostics: [],
  };
}

function makeOutput(
  runId: string,
  results: StatementResultState[],
  overrides: Partial<CellRunOutput> = {},
): CellRunOutput {
  return {
    runId,
    mode: "cell",
    status: "done",
    nowMicros: 0,
    rowLimit: 10_000,
    durationMs: 1,
    ok: true,
    bindingsCount: 0,
    results,
    diagnostics: [],
    transportError: null,
    cellTextSnapshot: "",
    runFingerprint: "",
    documentSignature: "",
    ...overrides,
  };
}

describe("useInspectorState helpers", () => {
  it("encodes and parses compound sub-tab keys for cells and scripts", () => {
    const cellKey = subTabKey("tab-1", "cell-4");
    expect(parseSubTabKey(cellKey)).toEqual({
      tabId: "tab-1",
      targetKey: "cell-4",
    });

    const scriptKey = subTabKey("tab-2", "script");
    expect(parseSubTabKey(scriptKey)).toEqual({
      tabId: "tab-2",
      targetKey: SCRIPT_OUTPUT_KEY,
    });

    expect(parseSubTabKey("malformed-without-sep")).toBeNull();
  });

  it("resets persisted sub-tab index to 0 when a new runId replaces an earlier run", () => {
    // Matching runId preserves index (clamped to resultCount - 1).
    expect(
      resolvePersistedSubTabIndex({ runId: "run-10", index: 1 }, "run-10", 2),
    ).toBe(1);
    expect(
      resolvePersistedSubTabIndex({ runId: "run-10", index: 5 }, "run-10", 2),
    ).toBe(1);

    // Mismatched runId (new run started while tab was inactive) resets to 0.
    expect(
      resolvePersistedSubTabIndex({ runId: "run-10", index: 1 }, "run-11", 2),
    ).toBe(0);

    const oldRunEntry = { runId: "run-10", index: 1 };
    const newRunOutput = makeOutput("run-11", [
      makeStatement(0, { title: "Orders" }),
      makeStatement(1, { title: "Regions" }),
    ]);

    // Profiler resolves sub-tab 0 (`Orders`) for the new run, not stale sub-tab 1 (`Regions`).
    const ctx = resolveProfileContextForOutput(
      newRunOutput,
      oldRunEntry,
      "cell 4",
      "cell-4:none",
      10_000,
    );
    expect(ctx.label).toBe("cell 4 · Orders");
    expect(ctx.resultKey).toBe("run-11:0");
    expect(ctx.result?.statementIndex).toBe(0);

    // `computeActiveTabSubTabs` drops stale entries whose runId no longer matches.
    const staleMap = computeActiveTabSubTabs(
      "tab-1",
      { "cell-4": newRunOutput },
      { [subTabKey("tab-1", "cell-4")]: oldRunEntry },
    );
    expect(staleMap).toEqual({});

    // Matching runId entry is projected for `NotebookCanvas`.
    const freshMap = computeActiveTabSubTabs(
      "tab-1",
      { "cell-4": newRunOutput },
      { [subTabKey("tab-1", "cell-4")]: { runId: "run-11", index: 1 } },
    );
    expect(freshMap).toEqual({ "cell-4": 1 });
  });

  it("resolves empty reasons and streaming status for script and cell outputs", () => {
    expect(
      resolveProfileContextForOutput(null, undefined, "script", "script:none", 5_000)
        .emptyReason,
    ).toBe("no_results");

    expect(
      resolveProfileContextForOutput(
        makeOutput("run-1", [], { status: "running", ok: false }),
        undefined,
        "cell 1",
        "c1:none",
        5_000,
      ),
    ).toMatchObject({ emptyReason: "running", streaming: true });

    expect(
      resolveProfileContextForOutput(
        makeOutput("run-2", [], { status: "error", ok: false }),
        undefined,
        "cell 1",
        "c1:none",
        5_000,
      ).emptyReason,
    ).toBe("error");

    expect(
      resolveProfileContextForOutput(
        makeOutput("run-3", [], { status: "cancelled", ok: false }),
        undefined,
        "cell 1",
        "c1:none",
        5_000,
      ).emptyReason,
    ).toBe("cancelled");

    expect(
      resolveProfileContextForOutput(
        makeOutput("run-4", [], { status: "done", ok: true, bindingsCount: 2 }),
        undefined,
        "cell 1",
        "c1:none",
        5_000,
      ).emptyReason,
    ).toBe("let_only");

    const streamingCtx = resolveProfileContextForOutput(
      makeOutput("run-5", [makeStatement(0, { done: false })], { status: "running" }),
      undefined,
      "cell 2",
      "c2:none",
      5_000,
    );
    expect(streamingCtx.streaming).toBe(true);
    expect(streamingCtx.label).toBe("cell 2");
  });
});
