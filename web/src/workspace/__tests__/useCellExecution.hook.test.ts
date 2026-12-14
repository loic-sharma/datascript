// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_CACHE_ENTRY_BYTES,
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

describe("useCellExecution orchestration, cancellation, and cache overflow (M4-40)", () => {
  it("runAll and runCellAndBelow share one nowMicros clock (D-015), skip markdown cells, and stop on first failure", async () => {
    const cells: EditableCell[] = [
      { id: "c-md", kind: "markdown", text: "# Intro" },
      { id: "c-1", kind: "datascript", text: "from 'a.csv'" },
      { id: "c-2", kind: "datascript", text: "from 'b.csv'" },
      { id: "c-3", kind: "datascript", text: "from 'c.csv'" },
    ];
    const batch = makeArrowBatch();

    let fakeNowMs = 1_750_000_000_000;
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNowMs);

    try {
      const receivedReqs: RunRequest[] = [];
      let failCellIndex: number | null = null;
      let runSeq = 0;

      const runSpy = vi.fn(
        (req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle => {
          receivedReqs.push(req);
          runSeq += 1;
          const runId = `r-batch-${runSeq}`;
          // Advance wall clock between cells to prove batch cells share the initial timestamp.
          fakeNowMs += 5_000;
          const shouldFail = failCellIndex === req.targetCellIndex;
          queueMicrotask(() => {
            onEvent({
              type: "started",
              runId,
              nowMicros: req.nowMicros ?? 0,
              rowLimit: 10_000,
            });
            if (shouldFail) {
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

      const tabs = [makeNotebookTab(cells)];
      const tabsRef = { current: tabs };
      const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

      const { result } = renderHook(() =>
        useCellExecution({
          runtime: {
            run: runSpy,
            lookupCachedOutputs: vi.fn(async () => []),
            putCachedOutput: vi.fn(async () => {}),
            clearCachedOutputs: vi.fn(async () => ({ clearedEntries: 0, clearedBytes: 0 })),
          },
          tabs,
          tabsRef,
          editorHandlesRef,
          defaultRowLimit: 10_000,
        }),
      );

      // 1. runAll skips c-md and executes c-1, c-2, c-3 with one shared nowMicros.
      const expectedClock1 = fakeNowMs * 1_000;
      await act(async () => {
        await result.current.runAll("tab-nb");
      });

      expect(receivedReqs.map((r) => r.targetCellIndex)).toEqual([1, 2, 3]);
      expect(receivedReqs.map((r) => r.nowMicros)).toEqual([
        expectedClock1,
        expectedClock1,
        expectedClock1,
      ]);

      // 2. runCellAndBelow starts at c-2, stops when c-2 fails, and never runs c-3;
      // c-1's previous output remains visible.
      receivedReqs.length = 0;
      failCellIndex = 2;
      const expectedClock2 = fakeNowMs * 1_000;
      await act(async () => {
        await result.current.runCellAndBelow("tab-nb", "c-2");
      });

      expect(receivedReqs.map((r) => r.targetCellIndex)).toEqual([2]);
      expect(receivedReqs[0]!.nowMicros).toBe(expectedClock2);
      expect(result.current.outputsByTabId["tab-nb"]?.["c-1"]?.status).toBe("done");
      expect(result.current.outputsByTabId["tab-nb"]?.["c-2"]?.status).toBe("error");
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("cancels a running cell's prior run when re-run and ignores stale events from the old runId", async () => {
    const cells: EditableCell[] = [
      { id: "c-1", kind: "datascript", text: "from 'orders.csv'" },
    ];
    const batch = makeArrowBatch();

    const runs: Array<{
      runId: string;
      onEvent: (ev: RunEvent) => void;
      cancel: ReturnType<typeof vi.fn>;
    }> = [];

    const runSpy = vi.fn(
      (_req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle => {
        const runId = `r-rerun-${runs.length + 1}`;
        const cancel = vi.fn();
        runs.push({ runId, onEvent, cancel });
        return { runId, cancel };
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
          putCachedOutput: vi.fn(async () => {}),
          clearCachedOutputs: vi.fn(async () => ({ clearedEntries: 0, clearedBytes: 0 })),
        },
        tabs,
        tabsRef,
        editorHandlesRef,
        defaultRowLimit: 10_000,
      }),
    );

    let firstPromise!: Promise<boolean>;
    act(() => {
      firstPromise = result.current.runCell("tab-nb", "c-1");
    });
    expect(runs).toHaveLength(1);
    expect(result.current.isTabRunning("tab-nb")).toBe(true);

    let secondPromise!: Promise<boolean>;
    act(() => {
      secondPromise = result.current.runCell("tab-nb", "c-1");
    });
    expect(runs).toHaveLength(2);
    expect(runs[0]!.cancel).toHaveBeenCalledTimes(1);
    await expect(firstPromise).resolves.toBe(false);

    // Late events from the superseded first run must not overwrite the second run's output.
    act(() => {
      runs[0]!.onEvent({
        type: "error",
        runId: runs[0]!.runId,
        error: "stale failure from run 1",
      });
    });
    expect(result.current.outputsByTabId["tab-nb"]?.["c-1"]?.runId).toBe("r-rerun-2");
    expect(result.current.outputsByTabId["tab-nb"]?.["c-1"]?.status).toBe("running");

    // Completing the second run resolves it to true and updates the output.
    act(() => {
      const r2 = runs[1]!;
      r2.onEvent({ type: "started", runId: r2.runId, nowMicros: 10, rowLimit: 100 });
      r2.onEvent({
        type: "resultStarted",
        runId: r2.runId,
        statementIndex: 0,
        sourceCount: 1,
        columns: [
          { name: "order_id", type: "string" },
          { name: "amount", type: "real" },
        ],
      });
      r2.onEvent({
        type: "batch",
        runId: r2.runId,
        statementIndex: 0,
        batchIndex: 0,
        rows: 2,
        payload: batch,
      });
      r2.onEvent({
        type: "resultDone",
        runId: r2.runId,
        statementIndex: 0,
        rows: 2,
        truncated: false,
        durationMs: 7,
        diagnostics: [],
      });
      r2.onEvent({
        type: "done",
        runId: r2.runId,
        ok: true,
        durationMs: 8,
        resultCount: 1,
        bindingsCount: 0,
        version: 1,
        diagnostics: [],
      });
    });

    await expect(secondPromise).resolves.toBe(true);
    expect(result.current.outputsByTabId["tab-nb"]?.["c-1"]?.status).toBe("done");
    expect(result.current.outputsByTabId["tab-nb"]?.["c-1"]?.durationMs).toBe(8);
    expect(result.current.isTabRunning("tab-nb")).toBe(false);
  });

  it("cancelTarget stops a batch only when cancelling the currently executing batch cell", async () => {
    const cells: EditableCell[] = [
      { id: "c-0", kind: "datascript", text: "from 'other.csv'" },
      { id: "c-1", kind: "datascript", text: "from 'one.csv'" },
      { id: "c-2", kind: "datascript", text: "from 'two.csv'" },
      { id: "c-3", kind: "datascript", text: "from 'three.csv'" },
    ];

    const pendingByCellIndex = new Map<
      number,
      {
        runId: string;
        onEvent: (ev: RunEvent) => void;
        cancel: ReturnType<typeof vi.fn>;
      }
    >();
    const startedCellIndices: number[] = [];
    let runSeq = 0;

    const runSpy = vi.fn(
      (req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle => {
        runSeq += 1;
        const runId = `r-ct-${runSeq}`;
        startedCellIndices.push(req.targetCellIndex);
        const cancel = vi.fn(() => {
          onEvent({ type: "cancelled", runId });
        });
        pendingByCellIndex.set(req.targetCellIndex, { runId, onEvent, cancel });
        return { runId, cancel };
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
          putCachedOutput: vi.fn(async () => {}),
          clearCachedOutputs: vi.fn(async () => ({ clearedEntries: 0, clearedBytes: 0 })),
        },
        tabs,
        tabsRef,
        editorHandlesRef,
        defaultRowLimit: 10_000,
      }),
    );

    // Start c-0 independently, then start a batch from c-1 -> c-2 -> c-3.
    let c0Promise!: Promise<boolean>;
    let batchPromise!: Promise<void>;
    act(() => {
      c0Promise = result.current.runCell("tab-nb", "c-0");
      batchPromise = result.current.runCellAndBelow("tab-nb", "c-1");
    });
    expect(startedCellIndices).toEqual([0, 1]);

    // Cancelling c-0 (not the active batch cell) must NOT abort the c-1 -> c-2 -> c-3 batch.
    act(() => {
      result.current.cancelTarget("tab-nb", "c-0");
    });
    await expect(c0Promise).resolves.toBe(false);
    expect(result.current.outputsByTabId["tab-nb"]?.["c-0"]?.status).toBe("cancelled");

    // Finish c-1 cleanly; the batch must advance to c-2.
    await act(async () => {
      const c1 = pendingByCellIndex.get(1)!;
      c1.onEvent({ type: "started", runId: c1.runId, nowMicros: 1, rowLimit: 100 });
      c1.onEvent({
        type: "done",
        runId: c1.runId,
        ok: true,
        durationMs: 2,
        resultCount: 0,
        bindingsCount: 1,
        version: 1,
        diagnostics: [],
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(startedCellIndices).toEqual([0, 1, 2]);
    });

    // Now cancel c-2 (the active batch cell): c-2 cancels and c-3 MUST NOT start.
    await act(async () => {
      result.current.cancelTarget("tab-nb", "c-2");
      await batchPromise;
    });

    expect(startedCellIndices).toEqual([0, 1, 2]);
    expect(pendingByCellIndex.get(2)!.cancel).toHaveBeenCalledTimes(1);
    expect(result.current.outputsByTabId["tab-nb"]?.["c-2"]?.status).toBe("cancelled");
  });

  it("skips putCachedOutput and clears stale cache when streamed batches exceed MAX_CACHE_ENTRY_BYTES (>8 MiB)", async () => {
    const cells: EditableCell[] = [
      { id: "c-big", kind: "datascript", text: "from 'big.parquet'" },
    ];

    // Build a valid ~4.5 MiB Arrow IPC batch and stream it twice so total exceeds 8 MiB.
    const halfPlusBytes = Math.floor(MAX_CACHE_ENTRY_BYTES / 2) + 512 * 1024;
    const largeValues = new Float64Array(Math.ceil(halfPlusBytes / 8));
    const bigBatch = tableToIPC(tableFromArrays({ v: largeValues }), "stream");
    expect(bigBatch.byteLength).toBeGreaterThan(MAX_CACHE_ENTRY_BYTES / 2);
    expect(bigBatch.byteLength * 2).toBeGreaterThan(MAX_CACHE_ENTRY_BYTES);

    const putSpy = vi.fn(async (_entry: CachedOutputPutRequest) => {});
    const clearSpy = vi.fn(async () => ({ clearedEntries: 1, clearedBytes: 100 }));
    const runSpy = vi.fn(
      (_req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle => {
        const runId = "r-big";
        queueMicrotask(() => {
          onEvent({ type: "started", runId, nowMicros: 1, rowLimit: 10_000 });
          onEvent({
            type: "resultStarted",
            runId,
            statementIndex: 0,
            sourceCount: 1,
            columns: [{ name: "v", type: "real" }],
          });
          onEvent({
            type: "batch",
            runId,
            statementIndex: 0,
            batchIndex: 0,
            rows: largeValues.length,
            payload: bigBatch,
          });
          onEvent({
            type: "batch",
            runId,
            statementIndex: 0,
            batchIndex: 1,
            rows: largeValues.length,
            payload: bigBatch,
          });
          onEvent({
            type: "resultDone",
            runId,
            statementIndex: 0,
            rows: largeValues.length * 2,
            truncated: false,
            durationMs: 12,
            diagnostics: [],
          });
          onEvent({
            type: "done",
            runId,
            ok: true,
            durationMs: 13,
            resultCount: 1,
            bindingsCount: 0,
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

    await act(async () => {
      const ok = await result.current.runCell("tab-nb", "c-big");
      expect(ok).toBe(true);
    });

    const out = result.current.outputsByTabId["tab-nb"]?.["c-big"];
    expect(out?.status).toBe("done");
    expect(out?.results[0]?.rows).toBe(largeValues.length * 2);
    expect(putSpy).not.toHaveBeenCalled();
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });

  it("replays synchronous onEvent callbacks emitted before runtime.run returns its RunHandle", async () => {
    const cells: EditableCell[] = [
      { id: "c-sync", kind: "datascript", text: "from 'orders.csv' | take 2" },
    ];
    const batch = makeArrowBatch();
    const putSpy = vi.fn(async (_entry: CachedOutputPutRequest) => {});

    const runSpy = vi.fn(
      (_req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle => {
        const runId = "r-sync-1";
        // Emit the full lifecycle synchronously BEFORE returning the RunHandle.
        onEvent({ type: "started", runId, nowMicros: 999, rowLimit: 250 });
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
          durationMs: 1,
          diagnostics: [],
        });
        onEvent({
          type: "done",
          runId,
          ok: true,
          durationMs: 2,
          resultCount: 1,
          bindingsCount: 0,
          version: 1,
          diagnostics: [],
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
          clearCachedOutputs: vi.fn(async () => ({ clearedEntries: 0, clearedBytes: 0 })),
        },
        tabs,
        tabsRef,
        editorHandlesRef,
        defaultRowLimit: 10_000,
      }),
    );

    await act(async () => {
      const ok = await result.current.runCell("tab-nb", "c-sync");
      expect(ok).toBe(true);
    });

    const out = result.current.outputsByTabId["tab-nb"]?.["c-sync"];
    expect(out).toMatchObject({
      runId: "r-sync-1",
      status: "done",
      ok: true,
      nowMicros: 999,
      rowLimit: 250,
      durationMs: 2,
    });
    expect(out?.results[0]?.store.totalRows).toBe(2);
    expect(putSpy).toHaveBeenCalledTimes(1);
  });

  it("cancels all active runs and settles pending promises to false on unmount", async () => {
    const cells: EditableCell[] = [
      { id: "c-1", kind: "datascript", text: "from 'orders.csv'" },
      { id: "c-2", kind: "datascript", text: "from 'customers.csv'" },
    ];
    const cancels: Array<ReturnType<typeof vi.fn>> = [];

    const runSpy = vi.fn((): RunHandle => {
      const cancel = vi.fn();
      cancels.push(cancel);
      return { runId: `r-unmount-${cancels.length}`, cancel };
    });

    const tabs = [makeNotebookTab(cells)];
    const tabsRef = { current: tabs };
    const editorHandlesRef = { current: new Map<string, CodeMirrorHandle>() };

    const { result, unmount } = renderHook(() =>
      useCellExecution({
        runtime: {
          run: runSpy,
          lookupCachedOutputs: vi.fn(async () => []),
          putCachedOutput: vi.fn(async () => {}),
          clearCachedOutputs: vi.fn(async () => ({ clearedEntries: 0, clearedBytes: 0 })),
        },
        tabs,
        tabsRef,
        editorHandlesRef,
        defaultRowLimit: 10_000,
      }),
    );

    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = result.current.runCell("tab-nb", "c-1");
      p2 = result.current.runCell("tab-nb", "c-2");
    });
    expect(cancels).toHaveLength(2);

    unmount();

    expect(cancels[0]).toHaveBeenCalledTimes(1);
    expect(cancels[1]).toHaveBeenCalledTimes(1);
    await expect(p1).resolves.toBe(false);
    await expect(p2).resolves.toBe(false);
  });
});
