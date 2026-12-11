// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { describe, expect, it, vi } from "vitest";
import {
  decodeCachedCellFrame,
  encodeCachedCellFrame,
  sha256Hex,
  type CachedOutputMatch,
  type CachedOutputPutRequest,
  type RunEvent,
  type RunHandle,
  type RunRequest,
} from "../../runtime/index.ts";
import type { CodeMirrorHandle } from "../CodeMirrorEditor.tsx";
import { computeCellRunFingerprint } from "../statementAnalysis.ts";
import type { EditableCell, OpenTab } from "../types.ts";
import {
  SCRIPT_OUTPUT_KEY,
  useCellExecution,
} from "../useCellExecution.ts";
import { computeCheckSignature } from "../useLiveCheck.ts";

function makeArrowBatch(): Uint8Array {
  const table = tableFromArrays({
    order_id: ["o-1", "o-2"],
    amount: new Float64Array([10.5, 25.0]),
  });
  return tableToIPC(table, "stream");
}

function makeNotebookTab(
  cells: EditableCell[],
  overrides: Partial<OpenTab> = {},
): OpenTab {
  return {
    id: "tab-nb",
    kind: "notebook",
    path: "notebooks/sales.dsnb",
    title: "sales.dsnb",
    loading: false,
    loadError: null,
    cells,
    scriptText: "",
    scriptEditorId: "script-0",
    activeCellId: cells[0]?.id ?? null,
    quickPreviewDismissed: false,
    saveState: null,
    loadSeq: 1,
    ...overrides,
  };
}

describe("useCellExecution local output cache integration (M4-07)", () => {
  it("hydrates matching cells on open with fromCache=true and clears stale badge on re-run", async () => {
    const cells: EditableCell[] = [
      { id: "c-1", kind: "datascript", text: "from 'orders.csv' | take 2" },
    ];
    const fp = computeCellRunFingerprint(
      cells.map(({ kind, text }) => ({ kind, text })),
      0,
    );
    const fpHash = sha256Hex(fp);
    const batch = makeArrowBatch();

    const storedFrame = encodeCachedCellFrame({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fpHash,
      cellIndex: 0,
      cachedAtMs: 1_733_800_000_000,
      mode: "cell",
      nowMicros: 1_733_800_000_000_000,
      rowLimit: 10_000,
      durationMs: 15,
      bindingsCount: 0,
      diagnostics: [],
      results: [
        {
          statementIndex: 0,
          sourceCount: 1,
          columns: [
            { name: "order_id", type: "string" },
            { name: "amount", type: "real" },
          ],
          rows: 2,
          truncated: false,
          durationMs: 14,
          diagnostics: [],
          batches: [batch],
        },
      ],
    });
    const decoded = decodeCachedCellFrame(storedFrame);
    const cachedMatch: CachedOutputMatch = {
      cellIndex: 0,
      meta: decoded.meta,
      chunks: decoded.chunks,
    };

    const putSpy = vi.fn(async (_entry: CachedOutputPutRequest) => {});
    const lookupSpy = vi.fn(async () => [cachedMatch]);
    const clearSpy = vi.fn(async () => ({ clearedEntries: 1, clearedBytes: 100 }));
    const runSpy = vi.fn(
      (_req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle => {
        queueMicrotask(() => {
          onEvent({
            type: "started",
            runId: "r-live-1",
            nowMicros: 1_733_900_000_000_000,
            rowLimit: 10_000,
          });
          onEvent({
            type: "resultStarted",
            runId: "r-live-1",
            statementIndex: 0,
            sourceCount: 1,
            columns: [
              { name: "order_id", type: "string" },
              { name: "amount", type: "real" },
            ],
          });
          onEvent({
            type: "batch",
            runId: "r-live-1",
            statementIndex: 0,
            batchIndex: 0,
            rows: 2,
            payload: batch,
          });
          onEvent({
            type: "resultDone",
            runId: "r-live-1",
            statementIndex: 0,
            rows: 2,
            truncated: false,
            durationMs: 9,
            diagnostics: [],
          });
          onEvent({
            type: "done",
            runId: "r-live-1",
            ok: true,
            durationMs: 10,
            resultCount: 1,
            bindingsCount: 0,
            version: 1,
            diagnostics: [],
          });
        });
        return { runId: "r-live-1", cancel: vi.fn() };
      },
    );

    const tabs = [makeNotebookTab(cells)];
    const tabsRef = { current: tabs };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result } = renderHook(() =>
      useCellExecution({
        runtime: {
          run: runSpy,
          putCachedOutput: putSpy,
          lookupCachedOutputs: lookupSpy,
          clearCachedOutputs: clearSpy,
        },
        tabs,
        tabsRef,
        editorHandlesRef,
        defaultRowLimit: 10_000,
      }),
    );

    // 1. Hydrates automatically from cache with `fromCache: true`.
    await waitFor(() => {
      expect(result.current.outputsByTabId["tab-nb"]?.["c-1"]).toBeDefined();
    });
    const hydrated = result.current.outputsByTabId["tab-nb"]!["c-1"]!;
    expect(hydrated.fromCache).toBe(true);
    // Hydrated outputs must not match the live document signature so stale cached diagnostic
    // jump links / Apply fix suggestions cannot target shifted or reordered cells.
    expect(hydrated.documentSignature).toBe("");
    expect(hydrated.documentSignature).not.toBe(computeCheckSignature(tabs[0]!));
    expect(hydrated.status).toBe("done");
    expect(hydrated.results).toHaveLength(1);
    expect(hydrated.results[0]!.store.totalRows).toBe(2);
    expect(hydrated.results[0]!.sourceCount).toBe(1);

    // 2. Re-running the cell replaces the cached output with a fresh run (no `fromCache`) and
    // persists the new output to cache.
    await act(async () => {
      const ok = await result.current.runCell("tab-nb", "c-1");
      expect(ok).toBe(true);
    });

    const fresh = result.current.outputsByTabId["tab-nb"]!["c-1"]!;
    expect(fresh.fromCache).toBeUndefined();
    expect(fresh.durationMs).toBe(10);
    expect(putSpy).toHaveBeenCalledTimes(1);
    const savedArg = putSpy.mock.calls[0]![0];
    expect(savedArg.path).toBe("notebooks/sales.dsnb");
    expect(savedArg.fingerprintHash).toBe(fpHash);
    expect(savedArg.results[0]!.batches).toHaveLength(1);

    // 3. Clearing the cell output also clears its cached entry on the runtime.
    act(() => {
      result.current.clearCellOutput("tab-nb", "c-1");
    });
    expect(result.current.outputsByTabId["tab-nb"]?.["c-1"]).toBeUndefined();
    expect(clearSpy).toHaveBeenCalledWith({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fpHash,
      cellIndex: 0,
    });
  });

  it("clearCachedOutputsInMemory removes hydrated outputs without touching fresh live outputs", async () => {
    const cells: EditableCell[] = [
      { id: "c-cached", kind: "datascript", text: "from 'orders.csv' | take 1" },
      { id: "c-live", kind: "datascript", text: "from 'orders.csv' | take 2" },
    ];
    const fp0 = sha256Hex(
      computeCellRunFingerprint(
        cells.map(({ kind, text }) => ({ kind, text })),
        0,
      ),
    );
    const batch = makeArrowBatch();
    const frame0 = encodeCachedCellFrame({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fp0,
      cellIndex: 0,
      cachedAtMs: 1_733_800_000_000,
      mode: "cell",
      nowMicros: 1_733_800_000_000_000,
      rowLimit: 10_000,
      durationMs: 5,
      bindingsCount: 0,
      diagnostics: [],
      results: [
        {
          statementIndex: 0,
          sourceCount: 1,
          columns: [
            { name: "order_id", type: "string" },
            { name: "amount", type: "real" },
          ],
          rows: 2,
          truncated: false,
          durationMs: 5,
          diagnostics: [],
          batches: [batch],
        },
      ],
    });
    const decoded0 = decodeCachedCellFrame(frame0);

    const tabs = [makeNotebookTab(cells)];
    const tabsRef = { current: tabs };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result } = renderHook(() =>
      useCellExecution({
        runtime: {
          run: (_req, onEvent) => {
            queueMicrotask(() => {
              onEvent({ type: "started", runId: "r-2", nowMicros: 1, rowLimit: 100 });
              onEvent({
                type: "done",
                runId: "r-2",
                ok: true,
                durationMs: 3,
                resultCount: 0,
                bindingsCount: 1,
                version: 1,
                diagnostics: [],
              });
            });
            return { runId: "r-2", cancel: vi.fn() };
          },
          lookupCachedOutputs: async () => [
            { cellIndex: 0, meta: decoded0.meta, chunks: decoded0.chunks },
          ],
          putCachedOutput: async () => {},
          clearCachedOutputs: async () => ({ clearedEntries: 1, clearedBytes: 10 }),
        },
        tabs,
        tabsRef,
        editorHandlesRef,
        defaultRowLimit: 10_000,
      }),
    );

    await waitFor(() => {
      expect(result.current.outputsByTabId["tab-nb"]?.["c-cached"]?.fromCache).toBe(
        true,
      );
    });

    await act(async () => {
      await result.current.runCell("tab-nb", "c-live");
    });
    expect(result.current.outputsByTabId["tab-nb"]?.["c-live"]?.fromCache).toBeUndefined();

    act(() => {
      result.current.clearCachedOutputsInMemory();
    });

    expect(result.current.outputsByTabId["tab-nb"]?.["c-cached"]).toBeUndefined();
    expect(result.current.outputsByTabId["tab-nb"]?.["c-live"]).toBeDefined();
  });

  it("clearCellOutput passes stored cachedCellIndex for shifted hydrated cells and moved live cells", async () => {
    const initialCells: EditableCell[] = [
      { id: "c-md", kind: "markdown", text: "# Inserted heading" },
      { id: "c-shifted", kind: "datascript", text: "from 'orders.csv' | take 2" },
      { id: "c-movable", kind: "datascript", text: "from 'customers.csv' | take 3" },
    ];
    const fpShifted = sha256Hex(
      computeCellRunFingerprint(
        initialCells.map(({ kind, text }) => ({ kind, text })),
        1,
      ),
    );
    const fpMovable = sha256Hex(
      computeCellRunFingerprint(
        initialCells.map(({ kind, text }) => ({ kind, text })),
        2,
      ),
    );
    const batch = makeArrowBatch();

    // Cache stored `c-shifted` at cellIndex 0 before the Markdown heading was inserted above it.
    const storedFrame = encodeCachedCellFrame({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fpShifted,
      cellIndex: 0,
      cachedAtMs: 1_733_800_000_000,
      mode: "cell",
      nowMicros: 1_733_800_000_000_000,
      rowLimit: 10_000,
      durationMs: 12,
      bindingsCount: 0,
      diagnostics: [],
      results: [
        {
          statementIndex: 0,
          sourceCount: 1,
          columns: [
            { name: "order_id", type: "string" },
            { name: "amount", type: "real" },
          ],
          rows: 2,
          truncated: false,
          durationMs: 11,
          diagnostics: [],
          batches: [batch],
        },
      ],
    });
    const decoded = decodeCachedCellFrame(storedFrame);

    const clearSpy = vi.fn(async () => ({ clearedEntries: 1, clearedBytes: 50 }));
    const putSpy = vi.fn(async (_entry: CachedOutputPutRequest) => {});
    const runSpy = vi.fn(
      (_req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle => {
        queueMicrotask(() => {
          onEvent({ type: "started", runId: "r-move", nowMicros: 1, rowLimit: 100 });
          onEvent({
            type: "resultStarted",
            runId: "r-move",
            statementIndex: 0,
            sourceCount: 1,
            columns: [
              { name: "order_id", type: "string" },
              { name: "amount", type: "real" },
            ],
          });
          onEvent({
            type: "batch",
            runId: "r-move",
            statementIndex: 0,
            batchIndex: 0,
            rows: 2,
            payload: batch,
          });
          onEvent({
            type: "resultDone",
            runId: "r-move",
            statementIndex: 0,
            rows: 2,
            truncated: false,
            durationMs: 4,
            diagnostics: [],
          });
          onEvent({
            type: "done",
            runId: "r-move",
            ok: true,
            durationMs: 5,
            resultCount: 1,
            bindingsCount: 0,
            version: 1,
            diagnostics: [],
          });
        });
        return { runId: "r-move", cancel: vi.fn() };
      },
    );

    const runtime = {
      run: runSpy,
      lookupCachedOutputs: vi.fn(async () => [
        // Live cellIndex is 1, while stored meta.cellIndex is 0.
        { cellIndex: 1, meta: decoded.meta, chunks: decoded.chunks },
      ]),
      putCachedOutput: putSpy,
      clearCachedOutputs: clearSpy,
    };

    const tabsRef = { current: [makeNotebookTab(initialCells)] };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result, rerender } = renderHook(
      ({ tabs }) =>
        useCellExecution({
          runtime,
          tabs,
          tabsRef,
          editorHandlesRef,
          defaultRowLimit: 10_000,
        }),
      { initialProps: { tabs: tabsRef.current } },
    );

    // 1. Hydrated shifted cell has cachedCellIndex === 0 even though its live index is 1.
    await waitFor(() => {
      expect(result.current.outputsByTabId["tab-nb"]?.["c-shifted"]).toBeDefined();
    });
    expect(
      result.current.outputsByTabId["tab-nb"]?.["c-shifted"]?.cachedCellIndex,
    ).toBe(0);

    act(() => {
      result.current.clearCellOutput("tab-nb", "c-shifted");
    });
    expect(clearSpy).toHaveBeenLastCalledWith({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fpShifted,
      cellIndex: 0,
    });

    // 2. Run `c-movable` while it is at live index 2 (persisted with cellIndex: 2), then move it
    // to index 0 before clearing. Clear must still pass cellIndex: 2.
    await act(async () => {
      const ok = await result.current.runCell("tab-nb", "c-movable");
      expect(ok).toBe(true);
    });
    expect(
      result.current.outputsByTabId["tab-nb"]?.["c-movable"]?.cachedCellIndex,
    ).toBe(2);

    const reorderedCells: EditableCell[] = [
      initialCells[2]!, // c-movable now at index 0
      initialCells[0]!,
      initialCells[1]!,
    ];
    const nextTabs = [makeNotebookTab(reorderedCells)];
    tabsRef.current = nextTabs;
    rerender({ tabs: nextTabs });

    act(() => {
      result.current.clearCellOutput("tab-nb", "c-movable");
    });
    expect(clearSpy).toHaveBeenLastCalledWith({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fpMovable,
      cellIndex: 2,
    });
  });

  it("re-hydrates cached outputs when loadSeq increments (e.g. after reload from disk)", async () => {
    const initialCells: EditableCell[] = [
      { id: "c-v1", kind: "datascript", text: "from 'orders.csv' | take 2" },
    ];
    const fp = sha256Hex(
      computeCellRunFingerprint(
        initialCells.map(({ kind, text }) => ({ kind, text })),
        0,
      ),
    );
    const batch = makeArrowBatch();
    const frame = encodeCachedCellFrame({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fp,
      cellIndex: 0,
      cachedAtMs: 1_733_800_000_000,
      mode: "cell",
      nowMicros: 1_733_800_000_000_000,
      rowLimit: 10_000,
      durationMs: 7,
      bindingsCount: 0,
      diagnostics: [],
      results: [
        {
          statementIndex: 0,
          sourceCount: 1,
          columns: [
            { name: "order_id", type: "string" },
            { name: "amount", type: "real" },
          ],
          rows: 2,
          truncated: false,
          durationMs: 6,
          diagnostics: [],
          batches: [batch],
        },
      ],
    });
    const decoded = decodeCachedCellFrame(frame);

    const lookupSpy = vi.fn(async () => [
      { cellIndex: 0, meta: decoded.meta, chunks: decoded.chunks },
    ]);
    const runtime = {
      run: vi.fn(),
      lookupCachedOutputs: lookupSpy,
      putCachedOutput: vi.fn(async () => {}),
      clearCachedOutputs: vi.fn(async () => ({ clearedEntries: 0, clearedBytes: 0 })),
    };

    const tabsV1 = [makeNotebookTab(initialCells, { loadSeq: 1 })];
    const tabsRef = { current: tabsV1 };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result, rerender } = renderHook(
      ({ tabs }) =>
        useCellExecution({
          runtime,
          tabs,
          tabsRef,
          editorHandlesRef,
          defaultRowLimit: 10_000,
        }),
      { initialProps: { tabs: tabsV1 } },
    );

    await waitFor(() => {
      expect(result.current.outputsByTabId["tab-nb"]?.["c-v1"]?.fromCache).toBe(true);
    });
    expect(lookupSpy).toHaveBeenCalledTimes(1);

    // Simulate reloadTabFromDisk: brand-new cell IDs plus incremented loadSeq.
    const reloadedCells: EditableCell[] = [
      { id: "c-v2", kind: "datascript", text: "from 'orders.csv' | take 2" },
    ];
    const tabsV2 = [makeNotebookTab(reloadedCells, { loadSeq: 2 })];
    tabsRef.current = tabsV2;
    rerender({ tabs: tabsV2 });

    await waitFor(() => {
      expect(result.current.outputsByTabId["tab-nb"]?.["c-v2"]?.fromCache).toBe(true);
    });
    expect(result.current.outputsByTabId["tab-nb"]?.["c-v1"]).toBeUndefined();
    expect(lookupSpy).toHaveBeenCalledTimes(2);
  });

  it("re-hydrates cached output for a .ds script tab after reload from disk", async () => {
    const batch = makeArrowBatch();
    const v1Text = "from 'orders.csv' | take 1";
    const v2Text = "from 'orders.csv' | take 2";
    const fpV1 = sha256Hex(
      computeCellRunFingerprint([{ kind: "datascript", text: v1Text }], 0),
    );
    const fpV2 = sha256Hex(
      computeCellRunFingerprint([{ kind: "datascript", text: v2Text }], 0),
    );

    const makeMatch = (fp: string, durationMs: number): CachedOutputMatch => {
      const frame = encodeCachedCellFrame({
        path: "query.ds",
        fingerprintHash: fp,
        cellIndex: 0,
        cachedAtMs: 1_733_800_000_000,
        mode: "cell",
        nowMicros: 1_733_800_000_000_000,
        rowLimit: 10_000,
        durationMs,
        bindingsCount: 0,
        diagnostics: [],
        results: [
          {
            statementIndex: 0,
            sourceCount: 1,
            columns: [
              { name: "order_id", type: "string" },
              { name: "amount", type: "real" },
            ],
            rows: 2,
            truncated: false,
            durationMs,
            diagnostics: [],
            batches: [batch],
          },
        ],
      });
      const decoded = decodeCachedCellFrame(frame);
      return { cellIndex: 0, meta: decoded.meta, chunks: decoded.chunks };
    };

    const lookupSpy = vi.fn(async (req: { cells: readonly { fingerprintHash: string }[] }) => {
      const hash = req.cells[0]?.fingerprintHash;
      if (hash === fpV1) {
        return [makeMatch(fpV1, 11)];
      }
      if (hash === fpV2) {
        return [makeMatch(fpV2, 22)];
      }
      return [];
    });

    const runtime = {
      run: vi.fn(),
      lookupCachedOutputs: lookupSpy,
      putCachedOutput: vi.fn(async () => {}),
      clearCachedOutputs: vi.fn(async () => ({ clearedEntries: 0, clearedBytes: 0 })),
    };

    const makeScriptTab = (
      scriptText: string,
      scriptEditorId: string,
      loadSeq: number,
    ): OpenTab => ({
      id: "tab-script",
      kind: "script",
      path: "query.ds",
      title: "query.ds",
      loading: false,
      loadError: null,
      cells: [],
      scriptText,
      scriptEditorId,
      activeCellId: null,
      quickPreviewDismissed: false,
      saveState: null,
      loadSeq,
    });

    const tabsV1 = [makeScriptTab(v1Text, "script-v1", 1)];
    const tabsRef = { current: tabsV1 };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result, rerender } = renderHook(
      ({ tabs }) =>
        useCellExecution({
          runtime,
          tabs,
          tabsRef,
          editorHandlesRef,
          defaultRowLimit: 10_000,
        }),
      { initialProps: { tabs: tabsV1 } },
    );

    await waitFor(() => {
      expect(
        result.current.outputsByTabId["tab-script"]?.[SCRIPT_OUTPUT_KEY]?.durationMs,
      ).toBe(11);
    });

    // Reloading the `.ds` script from disk replaces scriptEditorId & bumps loadSeq.
    // The old SCRIPT_OUTPUT_KEY output must be pruned so the v2 cached output hydrates.
    const tabsV2 = [makeScriptTab(v2Text, "script-v2", 2)];
    tabsRef.current = tabsV2;
    rerender({ tabs: tabsV2 });

    await waitFor(() => {
      expect(
        result.current.outputsByTabId["tab-script"]?.[SCRIPT_OUTPUT_KEY]?.durationMs,
      ).toBe(22);
    });
    expect(
      result.current.outputsByTabId["tab-script"]?.[SCRIPT_OUTPUT_KEY]?.fromCache,
    ).toBe(true);
    expect(lookupSpy).toHaveBeenCalledTimes(2);
  });

  it("discards in-flight lookupCachedOutputs results if Clear Local Output Cache or clearCellOutput runs before lookup resolves", async () => {
    const cells: EditableCell[] = [
      { id: "c-0", kind: "datascript", text: "from 'orders.csv' | take 1" },
      { id: "c-1", kind: "datascript", text: "from 'orders.csv' | take 2" },
    ];
    const wire = cells.map(({ kind, text }) => ({ kind, text }));
    const fp0 = sha256Hex(computeCellRunFingerprint(wire, 0));
    const fp1 = sha256Hex(computeCellRunFingerprint(wire, 1));
    const batch = makeArrowBatch();

    const makeMatch = (cellIndex: number, fp: string): CachedOutputMatch => {
      const frame = encodeCachedCellFrame({
        path: "notebooks/sales.dsnb",
        fingerprintHash: fp,
        cellIndex,
        cachedAtMs: 1_733_800_000_000,
        mode: "cell",
        nowMicros: 1_733_800_000_000_000,
        rowLimit: 10_000,
        durationMs: 9,
        bindingsCount: 0,
        diagnostics: [],
        results: [
          {
            statementIndex: 0,
            sourceCount: 1,
            columns: [
              { name: "order_id", type: "string" },
              { name: "amount", type: "real" },
            ],
            rows: 2,
            truncated: false,
            durationMs: 9,
            diagnostics: [],
            batches: [batch],
          },
        ],
      });
      const decoded = decodeCachedCellFrame(frame);
      return { cellIndex, meta: decoded.meta, chunks: decoded.chunks };
    };

    let resolveLookup1!: (matches: CachedOutputMatch[]) => void;
    let resolveLookup2!: (matches: CachedOutputMatch[]) => void;
    let callCount = 0;
    const lookupSpy = vi.fn(
      () =>
        new Promise<CachedOutputMatch[]>((resolve) => {
          callCount += 1;
          if (callCount === 1) {
            resolveLookup1 = resolve;
          } else {
            resolveLookup2 = resolve;
          }
        }),
    );

    const runtime = {
      run: vi.fn(),
      lookupCachedOutputs: lookupSpy,
      putCachedOutput: vi.fn(async () => {}),
      clearCachedOutputs: vi.fn(async () => ({ clearedEntries: 0, clearedBytes: 0 })),
    };

    const tabsV1 = [makeNotebookTab(cells, { loadSeq: 1 })];
    const tabsRef = { current: tabsV1 };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result, rerender } = renderHook(
      ({ tabs }) =>
        useCellExecution({
          runtime,
          tabs,
          tabsRef,
          editorHandlesRef,
          defaultRowLimit: 10_000,
        }),
      { initialProps: { tabs: tabsV1 } },
    );

    expect(lookupSpy).toHaveBeenCalledTimes(1);

    // 1. User runs "Clear Local Output Cache" while lookup #1 is still in flight.
    act(() => {
      result.current.clearCachedOutputsInMemory();
    });
    await act(async () => {
      resolveLookup1([makeMatch(0, fp0), makeMatch(1, fp1)]);
      await Promise.resolve();
    });
    expect(result.current.outputsByTabId["tab-nb"]?.["c-0"]).toBeUndefined();
    expect(result.current.outputsByTabId["tab-nb"]?.["c-1"]).toBeUndefined();

    // 2. Trigger lookup #2 (new loadSeq), clear ONLY c-0 while in flight; c-1 still hydrates while
    // c-0 stays cleared.
    const tabsV2 = [makeNotebookTab(cells, { loadSeq: 2 })];
    tabsRef.current = tabsV2;
    rerender({ tabs: tabsV2 });
    expect(lookupSpy).toHaveBeenCalledTimes(2);

    act(() => {
      result.current.clearCellOutput("tab-nb", "c-0");
    });
    await act(async () => {
      resolveLookup2([makeMatch(0, fp0), makeMatch(1, fp1)]);
      await Promise.resolve();
    });
    expect(result.current.outputsByTabId["tab-nb"]?.["c-0"]).toBeUndefined();
    expect(result.current.outputsByTabId["tab-nb"]?.["c-1"]?.fromCache).toBe(true);
  });

  it("does not overwrite or delete cached outputs on mode:'statement' or mixed-cell mode:'bindings', while persisting let-only mode:'bindings'", async () => {
    const batch = makeArrowBatch();
    const cells: EditableCell[] = [
      {
        id: "c-multi",
        kind: "datascript",
        text: "let x = 1;\nfrom 'orders.csv' | take 2;\nfrom 'customers.csv' | take 2",
      },
      {
        id: "c-let-only",
        kind: "datascript",
        text: "let threshold = 100",
      },
    ];

    const putSpy = vi.fn(async (_entry: CachedOutputPutRequest) => {});
    const clearSpy = vi.fn(async () => ({ clearedEntries: 0, clearedBytes: 0 }));
    let runSeq = 0;
    const runSpy = vi.fn(
      (req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle => {
        runSeq += 1;
        const runId = `r-${runSeq}`;
        queueMicrotask(() => {
          onEvent({ type: "started", runId, nowMicros: 1, rowLimit: 100 });
          if (req.mode === "bindings") {
            onEvent({
              type: "done",
              runId,
              ok: true,
              durationMs: 2,
              resultCount: 0,
              bindingsCount: 1,
              version: 1,
              diagnostics: [],
            });
            return;
          }
          onEvent({
            type: "resultStarted",
            runId,
            statementIndex: req.statementIndex ?? 0,
            sourceCount: 1,
            columns: [
              { name: "order_id", type: "string" },
              { name: "amount", type: "real" },
            ],
          });
          onEvent({
            type: "batch",
            runId,
            statementIndex: req.statementIndex ?? 0,
            batchIndex: 0,
            rows: 2,
            payload: batch,
          });
          onEvent({
            type: "resultDone",
            runId,
            statementIndex: req.statementIndex ?? 0,
            rows: 2,
            truncated: false,
            durationMs: 3,
            diagnostics: [],
          });
          onEvent({
            type: "done",
            runId,
            ok: true,
            durationMs: 4,
            resultCount: 1,
            bindingsCount: 1,
            version: 1,
            diagnostics: [],
          });
        });
        return { runId, cancel: vi.fn() };
      },
    );

    const tabs = [makeNotebookTab(cells)];
    const tabsRef = { current: tabs };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result } = renderHook(() =>
      useCellExecution({
        runtime: {
          run: runSpy,
          lookupCachedOutputs: vi.fn(async () => []),
          putCachedOutput: putSpy,
          clearCachedOutputs: clearSpy,
        },
        tabs,
        tabsRef,
        editorHandlesRef,
        defaultRowLimit: 10_000,
      }),
    );

    // 1. Whole-cell run on multi-statement cell persists once.
    await act(async () => {
      await result.current.runCell("tab-nb", "c-multi", { mode: "cell" });
    });
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(result.current.outputsByTabId["tab-nb"]?.["c-multi"]?.cachedCellIndex).toBe(0);

    // 2. Running one statement at cursor must NOT overwrite or clear the cell's cache,
    // and must carry `cachedCellIndex` forward.
    await act(async () => {
      await result.current.runCell("tab-nb", "c-multi", {
        mode: "statement",
        statementIndex: 1,
      });
    });
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).not.toHaveBeenCalled();
    expect(result.current.outputsByTabId["tab-nb"]?.["c-multi"]?.cachedCellIndex).toBe(0);

    // 3. Running `mode: "bindings"` on a cell that also contains query statements must NOT
    // overwrite the cell's cached query results.
    await act(async () => {
      await result.current.runCell("tab-nb", "c-multi", { mode: "bindings" });
    });
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).not.toHaveBeenCalled();

    // 4. Running `mode: "bindings"` on a `let`-only cell IS a whole-cell run and persists.
    await act(async () => {
      await result.current.runCell("tab-nb", "c-let-only", { mode: "bindings" });
    });
    expect(putSpy).toHaveBeenCalledTimes(2);
    expect(putSpy.mock.calls[1]?.[0]).toMatchObject({
      cellIndex: 1,
      mode: "bindings",
      bindingsCount: 1,
    });
  });

  it("carries cachedCellIndex across failed/cancelled runs, deletes stale cache on failure, and clears shifted cells safely", async () => {
    const batch = makeArrowBatch();
    const initialCells: EditableCell[] = [
      { id: "c-x", kind: "datascript", text: "from 'orders.csv' | take 2" },
    ];
    const fpX = sha256Hex(
      computeCellRunFingerprint(
        initialCells.map(({ kind, text }) => ({ kind, text })),
        0,
      ),
    );

    let nextOutcome: "ok" | "fail" = "ok";
    let runSeq = 0;
    const putSpy = vi.fn(async (_entry: CachedOutputPutRequest) => {});
    const clearSpy = vi.fn(async () => ({ clearedEntries: 1, clearedBytes: 20 }));
    const runSpy = vi.fn(
      (_req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle => {
        runSeq += 1;
        const runId = `r-shift-${runSeq}`;
        const outcome = nextOutcome;
        queueMicrotask(() => {
          onEvent({ type: "started", runId, nowMicros: 1, rowLimit: 100 });
          if (outcome === "fail") {
            onEvent({
              type: "done",
              runId,
              ok: false,
              durationMs: 2,
              resultCount: 0,
              bindingsCount: 0,
              version: 1,
              diagnostics: [],
            });
            return;
          }
          onEvent({
            type: "resultStarted",
            runId,
            statementIndex: 0,
            sourceCount: 1,
            columns: [
              { name: "order_id", type: "string" },
              { name: "amount", type: "real" },
            ],
          });
          onEvent({
            type: "batch",
            runId,
            statementIndex: 0,
            batchIndex: 0,
            rows: 2,
            payload: batch,
          });
          onEvent({
            type: "resultDone",
            runId,
            statementIndex: 0,
            rows: 2,
            truncated: false,
            durationMs: 3,
            diagnostics: [],
          });
          onEvent({
            type: "done",
            runId,
            ok: true,
            durationMs: 4,
            resultCount: 1,
            bindingsCount: 0,
            version: 1,
            diagnostics: [],
          });
        });
        return { runId, cancel: vi.fn() };
      },
    );

    const runtime = {
      run: runSpy,
      lookupCachedOutputs: vi.fn(async () => []),
      putCachedOutput: putSpy,
      clearCachedOutputs: clearSpy,
    };

    const tabsRef = { current: [makeNotebookTab(initialCells)] };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result, rerender } = renderHook(
      ({ tabs }) =>
        useCellExecution({
          runtime,
          tabs,
          tabsRef,
          editorHandlesRef,
          defaultRowLimit: 10_000,
        }),
      { initialProps: { tabs: tabsRef.current } },
    );

    // 1. Run c-x at idx 0 successfully (stored at cellIndex 0).
    await act(async () => {
      await result.current.runCell("tab-nb", "c-x");
    });
    expect(result.current.outputsByTabId["tab-nb"]?.["c-x"]?.cachedCellIndex).toBe(0);

    // 2. Insert a Markdown cell above so c-x moves to idx 1, then re-run and fail.
    const movedCells: EditableCell[] = [
      { id: "c-md", kind: "markdown", text: "# Inserted" },
      initialCells[0]!,
    ];
    tabsRef.current = [makeNotebookTab(movedCells)];
    rerender({ tabs: tabsRef.current });

    nextOutcome = "fail";
    await act(async () => {
      await result.current.runCell("tab-nb", "c-x");
    });

    // Failing whole-cell re-run deletes the carried-forward cellIndex 0 entry and preserves
    // cachedCellIndex = 0 on the output so Clear Output also targets cellIndex 0.
    expect(clearSpy).toHaveBeenLastCalledWith({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fpX,
      cellIndex: 0,
    });
    expect(result.current.outputsByTabId["tab-nb"]?.["c-x"]?.cachedCellIndex).toBe(0);

    act(() => {
      result.current.clearCellOutput("tab-nb", "c-x");
    });
    expect(clearSpy).toHaveBeenLastCalledWith({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fpX,
      cellIndex: 0,
    });

    // 3. Clearing a unique cell with no prior output/cachedCellIndex omits cellIndex so any
    // shifted entry for (path, fingerprintHash) is removed.
    act(() => {
      result.current.clearCellOutput("tab-nb", "c-x");
    });
    expect(clearSpy).toHaveBeenLastCalledWith({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fpX,
    });

    // 4. When duplicate cells share the same fingerprint and cachedCellIndex is unknown,
    // clearCellOutput keeps cellIndex to avoid wiping the sibling duplicate's cache.
    const dupCells: EditableCell[] = [
      { id: "c-md", kind: "markdown", text: "# Inserted" },
      { id: "c-x", kind: "datascript", text: "from 'orders.csv' | take 2" },
      { id: "c-x-dup", kind: "datascript", text: "from 'orders.csv' | take 2" },
    ];
    tabsRef.current = [makeNotebookTab(dupCells)];
    rerender({ tabs: tabsRef.current });

    act(() => {
      result.current.clearCellOutput("tab-nb", "c-x-dup");
    });
    expect(clearSpy).toHaveBeenLastCalledWith({
      path: "notebooks/sales.dsnb",
      fingerprintHash: fpX,
      cellIndex: 2,
    });
  });
});
