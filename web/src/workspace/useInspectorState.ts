import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { FocusedProfilerColumn } from "../components/inspector/index.ts";
import type { CellRunOutput } from "../components/results/index.ts";
import type { WorkspaceEvent } from "../runtime/index.ts";
import type {
  ActiveProfileContext,
  InspectorMode,
  InspectorTab,
  ProfileEmptyReason,
} from "./InspectorPane.tsx";
import {
  isDataScriptSingleEditorTab,
  isNonDataScriptTab,
  isNotebookTab,
  type OpenTab,
  type SelectedSource,
} from "./types.ts";
import {
  SCRIPT_OUTPUT_KEY,
  type CellExecutionHandle,
} from "./useCellExecution.ts";

export const DEFAULT_INSPECTOR_WIDTH = 320;

/** Persisted multi-statement sub-tab selection scoped to a specific `runId`. */
export interface PersistedSubTab {
  readonly runId: string;
  readonly index: number;
}

/** Encodes `(tabId, target)` as a map key for persisted multi-statement sub-tab selections. */
export function subTabKey(tabId: string, target: string | "script"): string {
  const targetKey = target === "script" ? SCRIPT_OUTPUT_KEY : target;
  return `${tabId}\0${targetKey}`;
}

/** Decodes a compound key produced by `subTabKey`, returning `null` if malformed. */
export function parseSubTabKey(
  compoundKey: string,
): { readonly tabId: string; readonly targetKey: string } | null {
  const sep = compoundKey.indexOf("\0");
  if (sep < 0) {
    return null;
  }
  return {
    tabId: compoundKey.slice(0, sep),
    targetKey: compoundKey.slice(sep + 1),
  };
}

/**
 * Resolves the active sub-tab index for a given run output. Any entry recorded for an earlier
 * `runId` is ignored and defaults to `0` so background runs started while another tab is active
 * always open on sub-tab 0 when returning.
 */
export function resolvePersistedSubTabIndex(
  entry: PersistedSubTab | undefined,
  runId: string,
  resultCount: number,
): number {
  if (!entry || entry.runId !== runId || resultCount <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(entry.index, resultCount - 1));
}

/**
 * Builds an `ActiveProfileContext` for either a `.ds` script or a DataScript notebook cell from
 * its `CellRunOutput`, persisted sub-tab entry, base label, and workspace default row limit.
 */
export function resolveProfileContextForOutput(
  output: CellRunOutput | null,
  entry: PersistedSubTab | undefined,
  label: string,
  emptyResultKey: string,
  defaultRowLimit: number,
): ActiveProfileContext {
  if (!output) {
    return {
      label,
      resultKey: emptyResultKey,
      result: null,
      rowLimit: defaultRowLimit,
      streaming: false,
      emptyReason: "no_results",
    };
  }

  if (output.results.length > 0) {
    const idx = resolvePersistedSubTabIndex(
      entry,
      output.runId,
      output.results.length,
    );
    const res = output.results[idx]!;
    const subTitle =
      output.results.length > 1
        ? res.render?.title?.trim() || `Result ${idx + 1}`
        : null;
    return {
      label: subTitle ? `${label} · ${subTitle}` : label,
      resultKey: `${output.runId}:${res.statementIndex}`,
      result: res,
      rowLimit: output.rowLimit,
      streaming: !res.done && output.status === "running",
      emptyReason: "no_results",
    };
  }

  const emptyReason: ProfileEmptyReason =
    output.status === "running"
      ? "running"
      : output.status === "error"
        ? "error"
        : output.status === "cancelled"
          ? "cancelled"
          : output.ok && output.bindingsCount > 0
            ? "let_only"
            : "no_results";
  return {
    label,
    resultKey: `${output.runId}:empty`,
    result: null,
    rowLimit: output.rowLimit,
    streaming: output.status === "running",
    emptyReason,
  };
}

/**
 * Projects `activeSubTabByOutputKey` down to the current tab's `target -> index` map, filtering
 * out entries whose `runId` no longer matches the target's latest run output.
 */
export function computeActiveTabSubTabs(
  tabId: string,
  tabOutputs: Readonly<Record<string, CellRunOutput>> | undefined,
  activeSubTabByOutputKey: Readonly<Record<string, PersistedSubTab>>,
): Record<string, number> {
  const map: Record<string, number> = {};
  for (const [compoundKey, entry] of Object.entries(activeSubTabByOutputKey)) {
    const parsed = parseSubTabKey(compoundKey);
    if (!parsed || parsed.tabId !== tabId) {
      continue;
    }
    const out = tabOutputs?.[parsed.targetKey];
    if (!out || out.runId !== entry.runId) {
      continue;
    }
    map[parsed.targetKey === SCRIPT_OUTPUT_KEY ? "script" : parsed.targetKey] =
      entry.index;
  }
  return map;
}

export interface UseInspectorStateOptions {
  readonly tabs: readonly OpenTab[];
  readonly activeTab: OpenTab;
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly handleFocusCell: (tabId: string, cellId: string) => void;
  readonly execution: Pick<
    CellExecutionHandle,
    | "outputsByTabId"
    | "clearCellOutput"
    | "runAll"
    | "runCell"
    | "runStatementAtCursor"
    | "runCellAndBelow"
    | "runScript"
  >;
  readonly defaultRowLimit: number;
}

/**
 * Owns right-pane Contextual Inspector state (collapsed-by-default visibility, width, mode,
 * selected source + live schema refresh nonce, focused profiler column, run-scoped multi-statement
 * sub-tab persistence, and focus/run handlers) for `WorkspaceShell`.
 */
export function useInspectorState({
  tabs,
  activeTab,
  tabsRef,
  handleFocusCell,
  execution,
  defaultRowLimit,
}: UseInspectorStateOptions) {
  // Right pane starts collapsed per WEB_UI.md §4.3.
  const [rightOpen, setRightOpen] = useState(false);
  const [rightWidth, setRightWidth] = useState(DEFAULT_INSPECTOR_WIDTH);
  const [selectedSource, setSelectedSource] = useState<SelectedSource | null>(
    null,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("inspector");
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>("profile");
  const [focusedProfileColumn, setFocusedProfileColumn] =
    useState<FocusedProfilerColumn | null>(null);
  const [activeSubTabByOutputKey, setActiveSubTabByOutputKey] = useState<
    Record<string, PersistedSubTab>
  >({});
  const [schemaRefreshNonce, setSchemaRefreshNonce] = useState(0);

  const selectedSourceRef = useRef<SelectedSource | null>(null);
  selectedSourceRef.current = selectedSource;
  const prevActiveTabIdRef = useRef<string>(activeTab.id);
  const suppressInspectorFocusSwitchRef = useRef(false);
  const outputsByTabIdRef = useRef(execution.outputsByTabId);
  outputsByTabIdRef.current = execution.outputsByTabId;

  // Keep `selectedSource` synchronized with the data file behind an active data file tab
  // whenever switching to that tab (M4-04 carry-over on M4-28), without force-opening a
  // collapsed right pane or overriding an explicit selection made while staying on the same tab.
  useEffect(() => {
    if (prevActiveTabIdRef.current === activeTab.id) {
      return;
    }
    prevActiveTabIdRef.current = activeTab.id;
    if (activeTab.kind === "data" && activeTab.sourceEntry) {
      setSelectedSource({ kind: "file", entry: activeTab.sourceEntry });
    }
  }, [activeTab.id, activeTab.kind, activeTab.sourceEntry]);

  // Prune persisted multi-statement sub-tab selections when tabs close or cells are deleted.
  useEffect(() => {
    const validTabMap = new Map(tabs.map((t) => [t.id, t]));
    setActiveSubTabByOutputKey((prev) => {
      let changed = false;
      const next: Record<string, PersistedSubTab> = {};
      for (const [compoundKey, entry] of Object.entries(prev)) {
        const parsed = parseSubTabKey(compoundKey);
        const tab = parsed ? validTabMap.get(parsed.tabId) : undefined;
        const stillExists =
          parsed !== null &&
          tab !== undefined &&
          (parsed.targetKey === SCRIPT_OUTPUT_KEY
            ? isDataScriptSingleEditorTab(tab)
            : tab.cells.some((c) => c.id === parsed.targetKey));
        if (stillExists) {
          next[compoundKey] = entry;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [tabs]);

  const clearFocusedColumn = useCallback(() => {
    setFocusedProfileColumn(null);
  }, []);

  const handleToggleRightPane = useCallback(() => {
    setFocusedProfileColumn(null);
    setRightOpen((prev) => !prev);
  }, []);

  const handleCloseRightPane = useCallback(() => {
    setFocusedProfileColumn(null);
    setRightOpen(false);
  }, []);

  const handleSelectSource = useCallback((source: SelectedSource) => {
    setFocusedProfileColumn(null);
    setSelectedSource(source);
    setInspectorTab("inspector");
    setInspectorMode("source");
    setRightOpen(true);
  }, []);

  const handleWorkspaceChanged = useCallback(
    (ev: Extract<WorkspaceEvent, { type: "workspaceChanged" }>) => {
      const cur = selectedSourceRef.current;
      if (!cur || cur.kind !== "file") {
        return;
      }
      if (ev.rescan || ev.changes.some((c) => c.path === cur.entry.path)) {
        setSchemaRefreshNonce((n) => n + 1);
      }
    },
    [],
  );

  const runKeepingInspectorMode = useCallback((fn: () => void) => {
    suppressInspectorFocusSwitchRef.current = true;
    try {
      fn();
    } finally {
      suppressInspectorFocusSwitchRef.current = false;
    }
  }, []);

  const withProfileFocusReset = useCallback(
    <Args extends unknown[]>(fn: (...args: Args) => void) =>
      (...args: Args) => {
        setFocusedProfileColumn(null);
        setInspectorMode("profile");
        fn(...args);
      },
    [],
  );

  const handleClearCellOutput = useCallback(
    (tabId: string, cellId: string) => {
      execution.clearCellOutput(tabId, cellId);
      const key = subTabKey(tabId, cellId);
      setActiveSubTabByOutputKey((prev) => {
        if (!(key in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[key];
        return next;
      });
    },
    [execution],
  );

  const handleInspectColumn = useCallback(
    (
      tabId: string,
      target: string | "script",
      statementIndex: number,
      columnName: string,
      colIndex: number,
    ) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (tab && isNotebookTab(tab) && target !== "script") {
        handleFocusCell(tabId, target);
      }
      const targetKey = target === "script" ? SCRIPT_OUTPUT_KEY : target;
      const output = outputsByTabIdRef.current[tabId]?.[targetKey];
      if (output) {
        const subTabIdx = output.results.findIndex(
          (r) => r.statementIndex === statementIndex,
        );
        if (subTabIdx >= 0) {
          const key = subTabKey(tabId, target);
          setActiveSubTabByOutputKey((prev) => ({
            ...prev,
            [key]: { runId: output.runId, index: subTabIdx },
          }));
        }
      }
      setFocusedProfileColumn((prev) => ({
        name: columnName,
        colIndex,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
      setInspectorTab("inspector");
      setInspectorMode("profile");
      setRightOpen(true);
    },
    [tabsRef, handleFocusCell],
  );

  const handleActiveSubTabChange = useCallback(
    (tabId: string, target: string | "script", subTabIndex: number) => {
      const targetKey = target === "script" ? SCRIPT_OUTPUT_KEY : target;
      const output = outputsByTabIdRef.current[tabId]?.[targetKey];
      if (!output) {
        return;
      }
      const key = subTabKey(tabId, target);
      setActiveSubTabByOutputKey((prev) => {
        const existing = prev[key];
        if (
          existing &&
          existing.runId === output.runId &&
          existing.index === subTabIndex
        ) {
          return prev;
        }
        return { ...prev, [key]: { runId: output.runId, index: subTabIndex } };
      });
    },
    [],
  );

  // Focusing a different cell switches the Contextual Inspector to Result Profile when that cell
  // has results (without auto-opening the right pane if collapsed; WEB_UI.md §4.3).
  const handleFocusCellWithInspector = useCallback(
    (tabId: string, cellId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const changed = tab?.activeCellId !== cellId;
      handleFocusCell(tabId, cellId);
      if (changed && !suppressInspectorFocusSwitchRef.current) {
        setFocusedProfileColumn(null);
        const cellOutput = outputsByTabIdRef.current[tabId]?.[cellId];
        if (cellOutput && cellOutput.results.length > 0) {
          setInspectorMode("profile");
        }
      }
    },
    [tabsRef, handleFocusCell],
  );

  const handleRunAllWithInspector = useCallback(
    (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || isNonDataScriptTab(tab) || Boolean(tab.largeFileGate)) {
        return;
      }
      setFocusedProfileColumn(null);
      const isSingleEditorDs = isDataScriptSingleEditorTab(tab);
      const activeCell = isSingleEditorDs
        ? null
        : (tab.cells.find((c) => c.id === tab.activeCellId) ?? tab.cells[0]);
      if (isSingleEditorDs || activeCell?.kind === "datascript") {
        setInspectorMode("profile");
      }
      void execution.runAll(tabId);
    },
    [tabsRef, execution],
  );

  const handleRunCellWithInspector = useMemo(
    () =>
      withProfileFocusReset((tabId: string, cellId: string) => {
        void execution.runCell(tabId, cellId);
      }),
    [withProfileFocusReset, execution],
  );

  const handleRunStatementAtCursorWithInspector = useMemo(
    () =>
      withProfileFocusReset((tabId: string, target: string | "script") => {
        void execution.runStatementAtCursor(tabId, target);
      }),
    [withProfileFocusReset, execution],
  );

  const handleRunCellAndBelowWithInspector = useMemo(
    () =>
      withProfileFocusReset((tabId: string, cellId: string) => {
        void execution.runCellAndBelow(tabId, cellId);
      }),
    [withProfileFocusReset, execution],
  );

  const handleRunScriptWithInspector = useMemo(
    () =>
      withProfileFocusReset((tabId: string) => {
        void execution.runScript(tabId);
      }),
    [withProfileFocusReset, execution],
  );

  // Compute the contextual Result Profile payload for the currently focused cell or `.ds` script.
  const activeTabOutputs = execution.outputsByTabId[activeTab.id];
  const activeProfileContext = useMemo<ActiveProfileContext | null>(() => {
    if (activeTab.kind === "text") {
      return {
        label: "text file",
        resultKey: `${activeTab.id}:text`,
        result: null,
        rowLimit: defaultRowLimit,
        streaming: false,
        emptyReason: "text_file",
      };
    }
    if (activeTab.kind === "markdown") {
      return {
        label: "Markdown file",
        resultKey: `${activeTab.id}:markdown`,
        result: null,
        rowLimit: defaultRowLimit,
        streaming: false,
        emptyReason: "markdown_file",
      };
    }
    if (isDataScriptSingleEditorTab(activeTab)) {
      const label = activeTab.kind === "data" ? "data view" : "script";
      return resolveProfileContextForOutput(
        activeTabOutputs?.[SCRIPT_OUTPUT_KEY] ?? null,
        activeSubTabByOutputKey[subTabKey(activeTab.id, "script")],
        label,
        `${activeTab.kind}:none`,
        defaultRowLimit,
      );
    }

    const activeCellIndex = activeTab.activeCellId
      ? activeTab.cells.findIndex((c) => c.id === activeTab.activeCellId)
      : activeTab.cells.length > 0
        ? 0
        : -1;
    if (activeCellIndex < 0) {
      return {
        label: "notebook",
        resultKey: "notebook:none",
        result: null,
        rowLimit: defaultRowLimit,
        streaming: false,
        emptyReason: "no_cell",
      };
    }

    const cell = activeTab.cells[activeCellIndex]!;
    const cellLabel = `cell ${activeCellIndex + 1}`;
    if (cell.kind === "markdown") {
      return {
        label: cellLabel,
        resultKey: `${cell.id}:markdown`,
        result: null,
        rowLimit: defaultRowLimit,
        streaming: false,
        emptyReason: "markdown",
      };
    }

    return resolveProfileContextForOutput(
      activeTabOutputs?.[cell.id] ?? null,
      activeSubTabByOutputKey[subTabKey(activeTab.id, cell.id)],
      cellLabel,
      `${cell.id}:none`,
      defaultRowLimit,
    );
  }, [activeTab, activeTabOutputs, activeSubTabByOutputKey, defaultRowLimit]);

  const activeTabSubTabs = useMemo(
    () =>
      computeActiveTabSubTabs(
        activeTab.id,
        activeTabOutputs,
        activeSubTabByOutputKey,
      ),
    [activeTab.id, activeTabOutputs, activeSubTabByOutputKey],
  );

  return {
    rightOpen,
    rightWidth,
    setRightWidth,
    selectedSource,
    inspectorTab,
    setInspectorTab,
    inspectorMode,
    setInspectorMode,
    focusedProfileColumn,
    schemaRefreshNonce,
    activeProfileContext,
    activeTabSubTabs,
    clearFocusedColumn,
    handleToggleRightPane,
    handleCloseRightPane,
    handleSelectSource,
    handleWorkspaceChanged,
    runKeepingInspectorMode,
    withProfileFocusReset,
    handleClearCellOutput,
    handleInspectColumn,
    handleActiveSubTabChange,
    handleFocusCellWithInspector,
    handleRunAllWithInspector,
    handleRunCellWithInspector,
    handleRunStatementAtCursorWithInspector,
    handleRunCellAndBelowWithInspector,
    handleRunScriptWithInspector,
  };
}
