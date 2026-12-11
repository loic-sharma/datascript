import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CellDiagnostic,
  CheckRequest,
  CheckResponse,
} from "../../runtime/types.ts";
import type { OpenTab } from "../types.ts";
import {
  EMPTY_TAB_CHECK_STATE,
  LiveCheckScheduler,
  canApplySuggestionForTab,
  computeCheckSignature,
  type TabCheckState,
} from "../useLiveCheck.ts";

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeNotebookTab(overrides: Partial<OpenTab> = {}): OpenTab {
  return {
    id: "tab-1",
    kind: "notebook",
    path: "notebooks/sales.dsnb",
    title: "sales.dsnb",
    loading: false,
    loadError: null,
    cells: [
      { id: "c-md", kind: "markdown", text: "# Notes" },
      { id: "c-ds", kind: "datascript", text: "from 'orders.csv'" },
    ],
    scriptText: "",
    scriptEditorId: "script-1",
    activeCellId: "c-ds",
    quickPreviewDismissed: true,
    saveState: null,
    ...overrides,
  };
}

function makeScriptTab(overrides: Partial<OpenTab> = {}): OpenTab {
  return {
    id: "tab-script",
    kind: "script",
    path: "query.ds",
    title: "query.ds",
    loading: false,
    loadError: null,
    cells: [],
    scriptText: "from 'orders.csv'",
    scriptEditorId: "script-1",
    activeCellId: null,
    quickPreviewDismissed: true,
    saveState: null,
    ...overrides,
  };
}

function makeDiag(code: string, cellIndex: number | null): CellDiagnostic {
  return {
    code,
    severity: "error",
    message: `diagnostic ${code}`,
    cellIndex,
    primary:
      cellIndex !== null
        ? {
            span: {
              cellIndex,
              start: 0,
              end: 4,
              line: 1,
              column: 1,
              endLine: 1,
              endColumn: 5,
            },
            message: "here",
          }
        : null,
    secondary: [],
    help: [],
    notes: [],
  };
}

describe("LiveCheckScheduler & stale-fix guards", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces edits even when the initial check rejects with an error", async () => {
    const check = vi.fn(async (_req: CheckRequest): Promise<CheckResponse> => {
      throw new Error("500 internal error");
    });
    const states: Record<string, TabCheckState> = {};
    const scheduler = new LiveCheckScheduler({
      runtime: { check },
      debounceMs: 250,
      onStateChange: (tabId, updater) => {
        states[tabId] = updater(states[tabId] ?? EMPTY_TAB_CHECK_STATE);
      },
    });

    const tabV1 = makeNotebookTab();
    // Initial check fires immediately (0ms) and fails.
    scheduler.schedule(tabV1);
    await Promise.resolve();
    await Promise.resolve();
    expect(check).toHaveBeenCalledTimes(1);
    expect(states[tabV1.id]?.checkError).toBe("500 internal error");

    // 3 quick edits within the debounce window must coalesce into 1 call after 250ms, NOT 3 immediate calls.
    scheduler.schedule(
      makeNotebookTab({
        cells: [
          { id: "c-md", kind: "markdown", text: "# Notes" },
          { id: "c-ds", kind: "datascript", text: "from 'orders.csv' | t" },
        ],
      }),
    );
    vi.advanceTimersByTime(50);
    scheduler.schedule(
      makeNotebookTab({
        cells: [
          { id: "c-md", kind: "markdown", text: "# Notes" },
          { id: "c-ds", kind: "datascript", text: "from 'orders.csv' | ta" },
        ],
      }),
    );
    vi.advanceTimersByTime(50);
    scheduler.schedule(
      makeNotebookTab({
        cells: [
          { id: "c-md", kind: "markdown", text: "# Notes" },
          { id: "c-ds", kind: "datascript", text: "from 'orders.csv' | take 5" },
        ],
      }),
    );

    // Still only the initial call before debounce expires.
    expect(check).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(250);
    await Promise.resolve();
    await Promise.resolve();
    expect(check).toHaveBeenCalledTimes(2);
    expect(check.mock.calls[1]?.[0]).toMatchObject({
      cells: [
        { kind: "markdown", text: "# Notes" },
        { kind: "datascript", text: "from 'orders.csv' | take 5" },
      ],
    });

    scheduler.dispose();
  });

  it("discards stale in-flight check responses that resolve during a newer edit's debounce window", async () => {
    const first = makeDeferred<CheckResponse>();
    const second = makeDeferred<CheckResponse>();
    let callCount = 0;
    const check = vi.fn((_req: CheckRequest) => {
      callCount += 1;
      return callCount === 1 ? first.promise : second.promise;
    });

    const states: Record<string, TabCheckState> = {};
    const scheduler = new LiveCheckScheduler({
      runtime: { check },
      debounceMs: 250,
      onStateChange: (tabId, updater) => {
        states[tabId] = updater(states[tabId] ?? EMPTY_TAB_CHECK_STATE);
      },
    });

    const tabV1 = makeNotebookTab();
    scheduler.schedule(tabV1);
    expect(check).toHaveBeenCalledTimes(1);

    // Edit while check #1 is still in flight -> bumps sequence immediately and schedules debounce.
    const tabV2 = makeNotebookTab({
      cells: [
        { id: "c-md", kind: "markdown", text: "# Notes" },
        { id: "c-ds", kind: "datascript", text: "from 'orders.csv' | take 1" },
      ],
    });
    scheduler.schedule(tabV2);

    // Slow check #1 resolves during the debounce window -> MUST be discarded!
    first.resolve({
      version: 1,
      cells: [
        { cellIndex: 0, diagnostics: [], inScopeLets: [] },
        {
          cellIndex: 1,
          diagnostics: [makeDiag("DS1001", 1)],
          inScopeLets: [],
        },
      ],
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(states[tabV1.id]?.diagnosticsByCellId["c-ds"]).toBeUndefined();
    expect(states[tabV1.id]?.checkedSignature).toBeNull();

    // Debounce fires check #2 and its fresh result is applied.
    vi.advanceTimersByTime(250);
    expect(check).toHaveBeenCalledTimes(2);
    second.resolve({
      version: 1,
      cells: [
        { cellIndex: 0, diagnostics: [], inScopeLets: [] },
        {
          cellIndex: 1,
          diagnostics: [makeDiag("DS1002", 1)],
          inScopeLets: [],
        },
      ],
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(states[tabV2.id]?.diagnosticsByCellId["c-ds"]?.map((d) => d.code)).toEqual([
      "DS1002",
    ]);
    expect(states[tabV2.id]?.checkedSignature).toBe(
      computeCheckSignature(tabV2),
    );

    scheduler.dispose();
  });

  it("ignores Markdown prose edits for check signatures and refuses stale Apply fix on DataScript edits or reorders", async () => {
    const check = vi.fn(
      async (): Promise<CheckResponse> => ({
        version: 1,
        cells: [
          { cellIndex: 0, diagnostics: [], inScopeLets: [] },
          {
            cellIndex: 1,
            diagnostics: [makeDiag("DS1001", 1)],
            inScopeLets: [],
          },
        ],
      }),
    );

    const states: Record<string, TabCheckState> = {};
    const scheduler = new LiveCheckScheduler({
      runtime: { check },
      debounceMs: 250,
      onStateChange: (tabId, updater) => {
        states[tabId] = updater(states[tabId] ?? EMPTY_TAB_CHECK_STATE);
      },
    });

    const tabV1 = makeNotebookTab();
    scheduler.schedule(tabV1);
    await Promise.resolve();
    await Promise.resolve();
    expect(check).toHaveBeenCalledTimes(1);
    expect(canApplySuggestionForTab(tabV1, states[tabV1.id])).toBe(true);

    // Editing Markdown cell text does not change signature, does not trigger check, and keeps Apply fix enabled.
    const tabMdEdited = makeNotebookTab({
      cells: [
        { id: "c-md", kind: "markdown", text: "# Updated prose paragraph" },
        { id: "c-ds", kind: "datascript", text: "from 'orders.csv'" },
      ],
    });
    expect(computeCheckSignature(tabMdEdited)).toBe(
      computeCheckSignature(tabV1),
    );
    scheduler.schedule(tabMdEdited);
    vi.advanceTimersByTime(500);
    expect(check).toHaveBeenCalledTimes(1);
    expect(canApplySuggestionForTab(tabMdEdited, states[tabV1.id])).toBe(true);

    // Editing DataScript cell immediately marks Apply fix stale (refused) until re-check completes.
    const tabDsEdited = makeNotebookTab({
      cells: [
        { id: "c-md", kind: "markdown", text: "# Updated prose paragraph" },
        { id: "c-ds", kind: "datascript", text: "from 'orders.csv' | take 2" },
      ],
    });
    expect(canApplySuggestionForTab(tabDsEdited, states[tabV1.id])).toBe(false);

    // Reordering cells changes signature and marks Apply fix / jump links stale until re-checked.
    const tabReordered = makeNotebookTab({
      cells: [
        { id: "c-ds", kind: "datascript", text: "from 'orders.csv'" },
        { id: "c-md", kind: "markdown", text: "# Notes" },
      ],
    });
    expect(computeCheckSignature(tabReordered)).not.toBe(
      computeCheckSignature(tabV1),
    );
    expect(canApplySuggestionForTab(tabReordered, states[tabV1.id])).toBe(
      false,
    );
    // Checked text snapshot stays anchored to the checked revision while edits are pending.
    expect(states[tabV1.id]?.checkedTextByCellId["c-ds"]).toBe(
      "from 'orders.csv'",
    );

    scheduler.dispose();
  });

  it("stores unattached diagnostics for .ds script tabs and supports explicit immediate re-check", async () => {
    const unattached = makeDiag("DS9001", null);
    const check = vi.fn(
      async (): Promise<CheckResponse> => ({
        version: 1,
        cells: [
          {
            cellIndex: 0,
            diagnostics: [],
            inScopeLets: [
              {
                name: "threshold",
                kind: "scalar",
                cellIndex: 0,
                type: "long",
                value: "100",
              },
            ],
          },
        ],
        unattachedDiagnostics: [unattached],
      }),
    );

    const states: Record<string, TabCheckState> = {};
    const scheduler = new LiveCheckScheduler({
      runtime: { check },
      debounceMs: 250,
      onStateChange: (tabId, updater) => {
        states[tabId] = updater(states[tabId] ?? EMPTY_TAB_CHECK_STATE);
      },
    });

    const scriptTab = makeScriptTab();
    scheduler.schedule(scriptTab);
    await Promise.resolve();
    await Promise.resolve();

    expect(states[scriptTab.id]?.scriptDiagnostics).toEqual([]);
    expect(states[scriptTab.id]?.scriptInScopeLets).toEqual([
      {
        name: "threshold",
        kind: "scalar",
        cellIndex: 0,
        type: "long",
        value: "100",
      },
    ]);
    expect(states[scriptTab.id]?.unattachedDiagnostics).toEqual([unattached]);

    // Explicit `forceImmediate` runs immediately even for the same signature (e.g. Reload / Retry).
    scheduler.schedule(scriptTab, { forceImmediate: true });
    expect(check).toHaveBeenCalledTimes(2);

    // Subsequent edit still debounces after an explicit immediate check.
    scheduler.schedule(makeScriptTab({ scriptText: "from 'orders.csv' | take 1" }));
    expect(check).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(250);
    expect(check).toHaveBeenCalledTimes(3);

    scheduler.dispose();
  });

  it("never calls runtime.check for plain text or Markdown tabs", async () => {
    const check = vi.fn();
    const scheduler = new LiveCheckScheduler({
      runtime: { check },
      debounceMs: 250,
      onStateChange: vi.fn(),
    });

    const textTab = makeScriptTab({
      id: "tab-text",
      kind: "text",
      path: "notes.txt",
      title: "notes.txt",
      scriptText: "plain text content",
    });
    const markdownTab = makeScriptTab({
      id: "tab-md",
      kind: "markdown",
      path: "README.md",
      title: "README.md",
      scriptText: "# Title\n\n```ds\nfrom 'orders.csv'\n```\n",
    });

    scheduler.schedule(textTab);
    scheduler.schedule(textTab, { forceImmediate: true });
    scheduler.schedule(markdownTab);
    scheduler.schedule(markdownTab, { forceImmediate: true });
    vi.advanceTimersByTime(1000);
    await Promise.resolve();

    expect(check).not.toHaveBeenCalled();
    scheduler.dispose();
  });

  it("checks temporary data file tabs as workspace-root-relative queries (M4-28)", async () => {
    const check = vi.fn(
      async (): Promise<CheckResponse> => ({
        version: 1,
        cells: [{ cellIndex: 0, diagnostics: [], inScopeLets: [] }],
      }),
    );

    const states: Record<string, TabCheckState> = {};
    const scheduler = new LiveCheckScheduler({
      runtime: { check },
      debounceMs: 250,
      onStateChange: (tabId, updater) => {
        states[tabId] = updater(states[tabId] ?? EMPTY_TAB_CHECK_STATE);
      },
    });

    const dataTab = makeScriptTab({
      id: "tab-data",
      kind: "data",
      path: null,
      sourceEntry: {
        name: "orders.csv",
        path: "data/orders.csv",
        kind: "data",
        isHidden: false,
      },
      title: "orders.csv",
      scriptText: "from 'data/orders.csv'",
    });

    scheduler.schedule(dataTab);
    await Promise.resolve();
    await Promise.resolve();

    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith({ text: "from 'data/orders.csv'" });
    expect(states[dataTab.id]?.checkedSignature).toBe(
      computeCheckSignature(dataTab),
    );
    expect(canApplySuggestionForTab(dataTab, states[dataTab.id])).toBe(true);

    scheduler.dispose();
  });
});
