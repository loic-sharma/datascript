import {
  ChartLine,
  Check,
  CircleAlert,
  Download,
  Image,
  Maximize2,
  RotateCcw,
  Table,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Cell,
  CellDiagnostic,
  CellSuggestion,
  CellUtf16Span,
  RenderKind,
  RenderSpec,
  RunMode,
} from "../../runtime/types.ts";
import { DiagnosticCard } from "../diagnostics/index.ts";
import { cn } from "../ui/cn.ts";
import {
  Icon,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  SegmentedControl,
  Tooltip,
} from "../ui/index.ts";
import {
  formatDurationMs,
  formatRowCount,
  formatSourceCount,
  formatTruncationLabel,
  type ArrowResultStore,
} from "./arrowFormat.ts";
import { ArrowResultsGrid } from "./ArrowResultsGrid.tsx";
import { ExportResultMenu, formatExportOptionLabel } from "./ExportResultMenu.tsx";
import { isVisualRenderSpec } from "./chartOptions.ts";
import {
  ChartResultsView,
  type ChartExportCapabilities,
  type ChartExportFile,
  type ChartResultsHandle,
  type ChartViewState,
} from "./ChartResultsView.tsx";
import type { ChartResolvedTheme } from "./chartTheme.ts";
import type { SortDirection } from "./sortInQuery.ts";

/**
 * Immutable cell context captured when a run starts so **Export full result** (D-066, M4-14)
 * always re-executes the exact snapshot that produced the grid, even after the user edits the
 * notebook into a Stale state.
 */
export interface ExportSnapshot {
  /** Workspace-relative POSIX path at run time (`null` for unsaved Scratchpad). */
  readonly path: string | null;
  /** Immutable cell snapshot (`{ kind, text }[]`) in document order (Markdown included). */
  readonly cells: readonly Cell[];
  /** 0-based index of the target DataScript cell in `cells` at run time (Markdown included). */
  readonly targetCellIndex: number;
}

/**
 * Failure state attached to a result footer when `POST /api/export` returns diagnostics or a
 * streaming download fails mid-stream via `WS /api/ws` `exportFailed` (M4-14).
 */
export interface ExportFailureState {
  readonly format: string;
  readonly diagnostics: readonly CellDiagnostic[];
  readonly message: string | null;
  readonly cellTextSnapshot: string;
  readonly cellIndex: number;
}

export interface StatementResultState {
  readonly statementIndex: number;
  readonly sourceCount: number;
  readonly store: ArrowResultStore;
  readonly render?: RenderSpec;
  readonly rows: number;
  readonly truncated: boolean;
  readonly durationMs: number | null;
  readonly done: boolean;
  readonly diagnostics: readonly CellDiagnostic[];
}

export interface CellRunOutput {
  readonly runId: string;
  /** Execution mode used to produce this output (`"cell"`, `"statement"`, or `"bindings"`). */
  readonly mode: RunMode;
  /** Target query statement index when `mode === "statement"`. */
  readonly statementIndex?: number;
  readonly status: "running" | "done" | "error" | "cancelled";
  readonly nowMicros: number | null;
  readonly rowLimit: number;
  readonly durationMs: number | null;
  readonly ok: boolean;
  readonly bindingsCount: number;
  readonly results: readonly StatementResultState[];
  /** Check-phase / `DS1085` / query-start diagnostics emitted by `done`. */
  readonly diagnostics: readonly CellDiagnostic[];
  /** Protocol-level error message (from WS `error` frame), if any. */
  readonly transportError: string | null;
  /** Snapshot of the cell text at run time for anchoring run diagnostic snippets. */
  readonly cellTextSnapshot: string;
  /** Staleness fingerprint captured when the run started (`computeCellRunFingerprint`). */
  readonly runFingerprint: string;
  /** Structural document signature at run start (for validating `DS1085` jump links & Apply fix). */
  readonly documentSignature: string;
  /** Immutable run-time cell snapshot for **Export full result** (D-066, M4-14). */
  readonly exportSnapshot?: ExportSnapshot;
  /** True when restored from local output cache across reloads (M4-07); marked Stale until re-run. */
  readonly fromCache?: boolean;
  /**
   * 0-based cell index under which this output is stored in the local output cache (M4-07).
   * Preserved across cell insertions, deletions, and reorders so clearing a shifted cell
   * removes the exact cached entry instead of missing on its current live index.
   */
  readonly cachedCellIndex?: number;
}

export interface CellResultsViewProps {
  output: CellRunOutput;
  /** 0-based cell index in the notebook (`0` for `.ds` scripts). */
  cellIndex: number;
  /** True for `.dsnb` notebooks / Scratchpads; false for `.ds` scripts. */
  isNotebook?: boolean;
  /** Optional explicit theme for charts (defaults to live `<html data-theme>`). */
  theme?: ChartResolvedTheme;
  /** Workspace default row limit preference (for the truncation footer picker). */
  workspaceRowLimit?: number;
  /** Whether run-time diagnostics' jump links are still valid for current cell positions. */
  canJumpFromRun?: boolean;
  /** Whether Apply fix suggestions on run diagnostics match the current text. */
  canApplyFix?: boolean;
  onApplyFix?: (suggestion: CellSuggestion) => void;
  onJumpToSpan?: (span: CellUtf16Span) => void;
  onSortInQuery?: (
    statementIndex: number,
    columnName: string,
    direction: SortDirection,
  ) => void;
  /** Invoked when the user clicks a chart kind from the quiet **Visualize (`| render`)** helper. */
  onVisualize?: (
    statementIndex: number,
    kind: Exclude<RenderKind, "table">,
  ) => void;
  onInspectColumn?: (
    columnName: string,
    statementIndex: number,
    colIndex: number,
  ) => void;
  /** Optional persisted sub-tab index for restoring multi-statement selection across tab switches. */
  initialSubTabIndex?: number;
  /** Notifies parent shells when the selected multi-statement result sub-tab changes. */
  onActiveSubTabChange?: (subTabIndex: number) => void;
  /**
   * When true, renders the per-result `rows · duration · N sources` status bar even for
   * single-result runs (used by standalone viewers like the VS Code results panel; defaults to
   * `false` so the web UI cell header keeps owning the single-result status).
   */
  showSingleResultStatus?: boolean;
  /** When true, expands the grid/chart body to fill vertical flex height (standalone panels). */
  fillHeight?: boolean;
  /**
   * When true, auto-selects the first sub-tab carrying an error diagnostic once a multi-statement
   * run ends in `"error"` (opt-in for standalone viewers like the VS Code results panel; defaults
   * to `false` so `ds ui` never overrides the user's sub-tab selection).
   */
  focusFailingSubTab?: boolean;
  /** Optional custom chart export handler (e.g. VS Code webview `postMessage` save dialog). */
  onExportChartFile?: (file: ChartExportFile) => void;
  /** Formats advertised by `Runtime.capabilities.exportFormats` (M4-14, D-066). */
  exportFormats?: readonly string[];
  /** True when the cell or an upstream `let` has been edited since this run started. */
  isStale?: boolean;
  /** Returns whether a full-result export is currently starting for `statementIndex`. */
  isStatementExporting?: (statementIndex: number) => boolean;
  /** Returns any active export error for `statementIndex` (`POST` diagnostics or WS `exportFailed`). */
  getStatementExportError?: (statementIndex: number) => ExportFailureState | null;
  /** Returns brief feedback text when an export download starts for `statementIndex`. */
  getStatementExportFeedback?: (statementIndex: number) => string | null;
  /** Invoked when the user triggers **Export full result** for `statementIndex` and `format`. */
  onExportResult?: (statementIndex: number, format: string) => void;
  /** Invoked when the user dismisses the export error panel for `statementIndex`. */
  onDismissExportError?: (statementIndex: number) => void;
  onChangeRowLimit?: (nextLimit: number) => void;
  onFullscreenChange?: (open: boolean) => void;
  className?: string;
}

type OutputViewMode = "chart" | "table";

const INITIAL_CHART_CAPS: ChartExportCapabilities = {
  canExportImage: false,
  supportsZoom: false,
  isZoomed: false,
  isDegraded: false,
};

function getSubTabTitle(result: StatementResultState, displayIdx: number): string {
  const renderTitle = result.render?.title?.trim();
  if (renderTitle && renderTitle.length > 0) {
    return renderTitle;
  }
  return `Result ${displayIdx + 1}`;
}

/**
 * Complete output frame below a DataScript cell or script editor:
 * - Multi-statement sub-tabs (`Result 1`, `Result 2`, …, or `render` title, D-065)
 * - Per-result status bar (`rows · duration · N sources`)
 * - Chart / KPI card (`ChartResultsView`) with Chart | Table `SegmentedControl`, PNG/SVG export,
 *   zoom reset, and fullscreen expand for `| render` queries (M4-03)
 * - Virtualized Arrow results grid (`ArrowResultsGrid`) with quiet **Visualize (`| render`)**
 *   helper for plain table queries (M4-09, M4-03)
 * - `let`-only validation confirmation (`✓ validated · N bindings · Xms`, `DS0004` suppressed)
 * - Run-phase diagnostics (`DS1085` upstream-block cards with jump link, `DS4060` truncation info,
 *   runtime errors)
 */
export function CellResultsView({
  output,
  cellIndex,
  isNotebook = true,
  theme,
  workspaceRowLimit,
  canJumpFromRun = true,
  canApplyFix = false,
  onApplyFix,
  onJumpToSpan,
  onSortInQuery,
  onVisualize,
  onInspectColumn,
  initialSubTabIndex = 0,
  onActiveSubTabChange,
  showSingleResultStatus = false,
  fillHeight = false,
  focusFailingSubTab = false,
  onExportChartFile,
  exportFormats,
  isStale = false,
  isStatementExporting,
  getStatementExportError,
  getStatementExportFeedback,
  onExportResult,
  onDismissExportError,
  onChangeRowLimit,
  onFullscreenChange,
  className,
}: CellResultsViewProps) {
  const [selectedSubTab, setSelectedSubTab] = useState(initialSubTabIndex);
  const prevRunIdRef = useRef(output.runId);
  const autoFocusedErrorRunRef = useRef<string | null>(null);
  // Per-statement Chart/Table view override within the current run; clears when `runId` changes.
  const [viewModeByStmt, setViewModeByStmt] = useState<
    Record<number, OutputViewMode>
  >({});
  const [chartFullscreenState, setChartFullscreenState] = useState(false);
  const [gridFullscreenOpen, setGridFullscreenOpen] = useState(false);
  const [chartCaps, setChartCaps] =
    useState<ChartExportCapabilities>(INITIAL_CHART_CAPS);

  const inlineChartRef = useRef<ChartResultsHandle | null>(null);
  const fullscreenChartRef = useRef<ChartResultsHandle | null>(null);
  const savedChartViewStateByStmtRef = useRef<
    Record<number, ChartViewState | null>
  >({});
  const activeStmtIndexRef = useRef<number | null>(null);
  const fullscreenDialogRef = useRef<HTMLDivElement | null>(null);
  const fullscreenCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const isFullscreenRef = useRef(false);
  const lastReportedFullscreenRef = useRef(false);
  const onFullscreenChangeRef = useRef(onFullscreenChange);
  onFullscreenChangeRef.current = onFullscreenChange;
  const onActiveSubTabChangeRef = useRef(onActiveSubTabChange);
  onActiveSubTabChangeRef.current = onActiveSubTabChange;

  const snapshotActiveChartViewState = useCallback(() => {
    const stmtIdx = activeStmtIndexRef.current;
    if (stmtIdx === null) {
      return;
    }
    const handle = isFullscreenRef.current
      ? fullscreenChartRef.current
      : inlineChartRef.current;
    const live = handle?.getViewState();
    if (live) {
      savedChartViewStateByStmtRef.current[stmtIdx] = live;
    }
  }, []);

  const setChartFullscreen = useCallback(
    (next: boolean) => {
      if (next !== isFullscreenRef.current) {
        snapshotActiveChartViewState();
      }
      setChartFullscreenState(next);
    },
    [snapshotActiveChartViewState],
  );

  const handleGridFullscreenChange = useCallback((open: boolean) => {
    setGridFullscreenOpen(open);
    onFullscreenChangeRef.current?.(open);
  }, []);

  // Notify parent of fullscreen changes outside state updaters (React StrictMode-safe).
  useEffect(() => {
    isFullscreenRef.current = chartFullscreenState;
    if (lastReportedFullscreenRef.current !== chartFullscreenState) {
      lastReportedFullscreenRef.current = chartFullscreenState;
      onFullscreenChangeRef.current?.(chartFullscreenState);
    }
  }, [chartFullscreenState]);

  // Reset sub-tab index, view mode overrides, saved zoom/legend state, and chart fullscreen ONLY
  // when a new run actually starts (not on remount after switching tabs, preserving sub-tab choice).
  useEffect(() => {
    if (prevRunIdRef.current === output.runId) {
      return;
    }
    prevRunIdRef.current = output.runId;
    autoFocusedErrorRunRef.current = null;
    setSelectedSubTab(0);
    onActiveSubTabChangeRef.current?.(0);
    setViewModeByStmt({});
    savedChartViewStateByStmtRef.current = {};
    setChartCaps(INITIAL_CHART_CAPS);
    setChartFullscreenState(false);
  }, [output.runId]);

  // When opt-in `focusFailingSubTab` is enabled and a multi-statement run ends with a mid-stream
  // error, switch once per run to the first failing sub-tab so the error card is immediately visible.
  useEffect(() => {
    if (
      !focusFailingSubTab ||
      output.status !== "error" ||
      output.results.length <= 1 ||
      autoFocusedErrorRunRef.current === output.runId
    ) {
      return;
    }
    const failingIdx = output.results.findIndex((res) =>
      res.diagnostics.some((d) => d.severity === "error"),
    );
    if (failingIdx >= 0) {
      autoFocusedErrorRunRef.current = output.runId;
      setSelectedSubTab(failingIdx);
      onActiveSubTabChangeRef.current?.(failingIdx);
    }
  }, [focusFailingSubTab, output.runId, output.status, output.results]);

  // Clear global fullscreen state on unmount only when this instance owned it.
  useEffect(() => {
    return () => {
      if (lastReportedFullscreenRef.current) {
        lastReportedFullscreenRef.current = false;
        isFullscreenRef.current = false;
        onFullscreenChangeRef.current?.(false);
      }
    };
  }, []);

  // Manage fullscreen focus (move focus into dialog, trap Tab, restore focus on close) and
  // close on Escape (bubble phase so Radix menus consume Escape first).
  useEffect(() => {
    if (!chartFullscreenState) {
      return;
    }
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const focusRafId = requestAnimationFrame(() => {
      fullscreenCloseBtnRef.current?.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        setChartFullscreen(false);
        return;
      }
      if (e.key === "Tab" && fullscreenDialogRef.current) {
        const focusable = Array.from(
          fullscreenDialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusable.length === 0) {
          return;
        }
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, false);
    return () => {
      cancelAnimationFrame(focusRafId);
      window.removeEventListener("keydown", onKeyDown, false);
      const prev = previouslyFocusedRef.current;
      previouslyFocusedRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [chartFullscreenState, setChartFullscreen]);

  const clampedSubTab =
    output.results.length > 0
      ? Math.min(selectedSubTab, output.results.length - 1)
      : 0;
  const activeResult = output.results[clampedSubTab] ?? null;
  activeStmtIndexRef.current = activeResult?.statementIndex ?? null;
  const activeRender = activeResult?.render;
  const hasVisualChart = isVisualRenderSpec(activeRender);
  const activeViewMode: OutputViewMode = hasVisualChart
    ? (viewModeByStmt[activeResult!.statementIndex] ?? "chart")
    : "table";

  // Close chart fullscreen if switching to a non-chart sub-tab.
  useEffect(() => {
    if (!hasVisualChart && chartFullscreenState) {
      setChartFullscreen(false);
    }
  }, [hasVisualChart, chartFullscreenState, setChartFullscreen]);

  const setActiveViewMode = useCallback(
    (mode: OutputViewMode) => {
      if (!activeResult) {
        return;
      }
      if (mode === "table") {
        snapshotActiveChartViewState();
      }
      setViewModeByStmt((prev) => ({
        ...prev,
        [activeResult.statementIndex]: mode,
      }));
    },
    [activeResult, snapshotActiveChartViewState],
  );

  const activeChartHandle = () =>
    chartFullscreenState ? fullscreenChartRef.current : inlineChartRef.current;

  // Only suppress DS0004 for `let`-only / bindings cells (empty cells still surface DS0004).
  const suppressDs0004 = output.bindingsCount > 0;
  const runErrorAndWarningDiags = suppressDs0004
    ? output.diagnostics.filter((d) => d.code !== "DS0004")
    : output.diagnostics;
  const activeResultDiags = activeResult
    ? suppressDs0004
      ? activeResult.diagnostics.filter((d) => d.code !== "DS0004")
      : activeResult.diagnostics
    : [];
  const activeExporting =
    activeResult && isStatementExporting
      ? isStatementExporting(activeResult.statementIndex)
      : false;
  const activeExportError =
    activeResult && getStatementExportError
      ? getStatementExportError(activeResult.statementIndex)
      : null;
  const activeExportFeedback =
    activeResult && getStatementExportFeedback
      ? getStatementExportFeedback(activeResult.statementIndex)
      : null;
  const canExportData = Boolean(
    activeResult &&
      onExportResult &&
      exportFormats &&
      exportFormats.length > 0 &&
      output.exportSnapshot,
  );

  const isLetOnlyValidated =
    output.status === "done" &&
    output.ok &&
    output.results.length === 0 &&
    output.bindingsCount > 0 &&
    runErrorAndWarningDiags.filter((d) => d.severity === "error").length === 0;

  // Nothing to render yet while waiting for first event? Show a quiet running bar.
  if (
    output.status === "running" &&
    output.results.length === 0 &&
    runErrorAndWarningDiags.length === 0 &&
    !output.transportError
  ) {
    return (
      <div
        data-testid="cell-output-running"
        className={cn(
          "border-t border-border-subtle px-3 py-2 font-mono text-[12px] leading-4 text-text-tertiary",
          className,
        )}
      >
        Running query…
      </div>
    );
  }

  // Cancelled before producing any results: show a subtle cancelled notice.
  if (
    output.status === "cancelled" &&
    output.results.length === 0 &&
    runErrorAndWarningDiags.length === 0
  ) {
    return (
      <div
        data-testid="cell-output-cancelled"
        className={cn(
          "border-t border-border-subtle px-3 py-2 font-mono text-[12px] leading-4 text-text-tertiary",
          className,
        )}
      >
        Query cancelled
      </div>
    );
  }

  const renderChartActions = (isFullscreenHeader: boolean) => (
    <>
      {activeViewMode === "chart" && chartCaps.isZoomed && (
        <Tooltip content="Reset zoom" side={isFullscreenHeader ? "bottom" : "top"}>
          <IconButton
            aria-label="Reset chart zoom"
            data-testid="chart-reset-zoom"
            onClick={() => activeChartHandle()?.resetZoom()}
          >
            <Icon icon={RotateCcw} size={16} />
          </IconButton>
        </Tooltip>
      )}

      {activeViewMode === "chart" && chartCaps.canExportImage && (
        <Menu>
          <Tooltip
            content="Export chart (PNG / SVG)"
            side={isFullscreenHeader ? "bottom" : "top"}
          >
            <MenuTrigger asChild>
              <IconButton
                aria-label="Export chart"
                data-testid="chart-export-button"
              >
                <Icon icon={Download} size={16} />
              </IconButton>
            </MenuTrigger>
          </Tooltip>
          <MenuContent align="end">
            <MenuItem
              data-testid="chart-export-png"
              icon={<Icon icon={Image} size={16} />}
              onSelect={() => activeChartHandle()?.exportPng()}
            >
              Download PNG
            </MenuItem>
            <MenuItem
              data-testid="chart-export-svg"
              icon={<Icon icon={Download} size={16} />}
              onSelect={() => activeChartHandle()?.exportSvg()}
            >
              Download SVG
            </MenuItem>
          </MenuContent>
        </Menu>
      )}

      {!isFullscreenHeader && (
        <Tooltip content="Expand fullscreen" side="top">
          <IconButton
            aria-label="Expand fullscreen"
            data-testid="chart-expand-fullscreen"
            onClick={() => setChartFullscreen(true)}
          >
            <Icon icon={Maximize2} size={16} />
          </IconButton>
        </Tooltip>
      )}

      <SegmentedControl
        aria-label="Output view"
        data-testid="result-view-toggle"
        value={activeViewMode}
        onValueChange={setActiveViewMode}
        options={[
          {
            value: "chart",
            label: "Chart",
            icon: <Icon icon={ChartLine} size={12} />,
            "data-testid": "view-toggle-chart",
          },
          {
            value: "table",
            label: "Table",
            icon: <Icon icon={Table} size={12} />,
            "data-testid": "view-toggle-table",
          },
        ]}
      />
    </>
  );

  const renderExportErrorFooter = (closeFullscreen?: () => void) => {
    if (!activeResult || !activeExportError) {
      return null;
    }
    const handleExportJump = onJumpToSpan
      ? (span: CellUtf16Span) => {
          closeFullscreen?.();
          onJumpToSpan(span);
        }
      : undefined;
    return (
      <div
        data-testid="export-error-footer"
        role="alert"
        className="shrink-0 px-3 py-2 space-y-2 border-t border-border-subtle"
      >
        <div className="flex items-center gap-2">
          <Icon icon={CircleAlert} size={12} className="shrink-0 text-error" />
          <span className="font-sans text-[12px] font-medium leading-4 text-error">
            Export failed ({formatExportOptionLabel(activeExportError.format).label})
          </span>
          <span className="flex-1" />
          {onDismissExportError && (
            <Tooltip content="Dismiss export error" side="top">
              <IconButton
                aria-label="Dismiss export error"
                data-testid="dismiss-export-error"
                onClick={() =>
                  onDismissExportError(activeResult.statementIndex)
                }
              >
                <Icon icon={X} size={12} />
              </IconButton>
            </Tooltip>
          )}
        </div>
        {activeExportError.diagnostics.length > 0 ? (
          activeExportError.diagnostics.map((diag, idx) => {
            const diagCellIndex =
              diag.primary !== null
                ? diag.primary.span.cellIndex
                : activeExportError.cellIndex;
            const snippetCellText =
              diag.primary !== null
                ? (output.exportSnapshot?.cells[diagCellIndex]?.text ??
                  activeExportError.cellTextSnapshot)
                : activeExportError.cellTextSnapshot;
            return (
              <DiagnosticCard
                key={`export-${diag.code}-${diag.primary?.span.start ?? idx}-${idx}`}
                diagnostic={diag}
                cellText={snippetCellText}
                cellIndex={diagCellIndex}
                isNotebook={isNotebook}
                canApplyFix={false}
                canJump={canJumpFromRun}
                disabledJumpHint="Re-run cell to update diagnostic locations"
                onJumpToSpan={handleExportJump}
              />
            );
          })
        ) : (
          activeExportError.message && (
            <p
              data-testid="export-error-message"
              className="font-sans text-[12px] leading-4 text-text-secondary"
            >
              {activeExportError.message}
            </p>
          )
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="cell-results-view"
      className={cn(
        "border-t border-border-subtle min-w-0",
        fillHeight && "flex-1 min-h-0 flex flex-col",
        className,
      )}
    >
      {/* Protocol / transport error */}
      {output.transportError && (
        <div
          data-testid="cell-run-error"
          className="flex items-center gap-2 px-3 py-2 text-[12px] leading-4 text-error bg-error-fill border-b border-border-subtle"
        >
          <Icon icon={CircleAlert} size={12} className="shrink-0" />
          <span className="font-sans">{output.transportError}</span>
        </div>
      )}

      {/* `let`-only validation line (`DS0004` suppressed, DESIGN.md §6, D-065) */}
      {isLetOnlyValidated && (
        <div
          data-testid="bindings-validated-line"
          className="h-8 flex items-center gap-2 px-3 font-mono text-[12px] leading-4 tabular-nums text-text-tertiary"
        >
          <Icon icon={Check} size={12} className="text-success shrink-0" />
          <span>
            validated · {output.bindingsCount}{" "}
            {output.bindingsCount === 1 ? "binding" : "bindings"}
            {output.durationMs !== null
              ? ` · ${formatDurationMs(output.durationMs)}`
              : ""}
          </span>
        </div>
      )}

      {/* Multi-statement result sub-tabs (D-065) */}
      {output.results.length > 1 && (
        <div
          role="tablist"
          aria-label="Query results"
          data-testid="result-subtabs"
          className="h-8 shrink-0 flex items-stretch gap-0 px-2 bg-surface-sunken border-b border-border-subtle overflow-x-auto"
        >
          {output.results.map((res, idx) => {
            const isSelected = idx === clampedSubTab;
            const label = getSubTabTitle(res, idx);
            const hasError = res.diagnostics.some((d) => d.severity === "error");
            return (
              <button
                key={res.statementIndex}
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-testid="result-subtab"
                data-statement-index={res.statementIndex}
                data-has-error={hasError ? "true" : undefined}
                onClick={() => {
                  snapshotActiveChartViewState();
                  setSelectedSubTab(idx);
                  onActiveSubTabChangeRef.current?.(idx);
                }}
                className={cn(
                  "relative px-2 flex items-center gap-1.5 font-sans text-[12px] leading-4 whitespace-nowrap transition-colors duration-100 cursor-pointer active:bg-fill-selected",
                  isSelected
                    ? "text-text-primary font-medium"
                    : "text-text-tertiary hover:text-text-secondary hover:bg-fill-hover",
                )}
              >
                {hasError && (
                  <Icon
                    icon={CircleAlert}
                    size={12}
                    className="shrink-0 text-error"
                  />
                )}
                <span>{label}</span>
                <span className="font-mono text-[11px] tabular-nums text-text-tertiary">
                  {res.rows.toLocaleString("en-US")}
                </span>
                {isSelected && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-1 bottom-0 h-[2px] bg-accent"
                  />
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Per-result status bar (always shown for multi-statement sub-tabs; opt-in for single-result views) */}
      {activeResult && (output.results.length > 1 || showSingleResultStatus) && (
        <div
          data-testid={
            output.results.length > 1
              ? "result-subtab-status"
              : "result-single-status"
          }
          className="h-7 shrink-0 flex items-center gap-2 px-3 bg-surface-raised border-b border-border-subtle font-mono text-[12px] leading-4 tabular-nums text-text-tertiary"
        >
          <span className="text-text-secondary">
            {formatRowCount(activeResult.rows)}
          </span>
          {activeResult.durationMs !== null && (
            <>
              <span>·</span>
              <span>{formatDurationMs(activeResult.durationMs)}</span>
            </>
          )}
          <span>·</span>
          <span data-testid="result-source-count">
            {formatSourceCount(activeResult.sourceCount)}
          </span>
        </div>
      )}

      {/* Chart/Table output bar for visual `| render` queries (M4-03, DESIGN.md §6) */}
      {activeResult && hasVisualChart && activeRender && (
        <div
          data-testid="result-view-bar"
          className="h-8 shrink-0 flex items-center gap-2 pl-3 pr-2 border-b border-border-subtle bg-surface-raised"
        >
          <span
            data-testid="chart-render-kind"
            className="font-mono text-[11px] leading-4 text-text-tertiary select-none"
          >
            {activeRender.kind}
          </span>
          {activeViewMode === "chart" && activeResult.truncated && (
            <span
              data-testid="chart-truncation-notice"
              className="inline-flex items-center gap-1.5 font-mono text-[11px] leading-4 tabular-nums text-text-secondary"
            >
              <span className="text-text-tertiary">·</span>
              <span>{formatTruncationLabel(output.rowLimit)}</span>
              <span className="text-info">truncated</span>
            </span>
          )}
          {activeViewMode === "chart" && activeExportFeedback && (
            <span
              data-testid="chart-export-feedback"
              className="font-sans text-[12px] text-success"
            >
              {activeExportFeedback}
            </span>
          )}
          <span className="flex-1" />
          {activeViewMode === "chart" &&
            activeResult.truncated &&
            canExportData &&
            exportFormats &&
            onExportResult && (
              <ExportResultMenu
                formats={exportFormats}
                truncated
                isStale={isStale}
                exporting={activeExporting}
                disabled={!activeResult.done && output.status === "running"}
                onSelectFormat={(fmt) =>
                  onExportResult(activeResult.statementIndex, fmt)
                }
              />
            )}
          {renderChartActions(false)}
        </div>
      )}

      {/* Inline title header for single-statement `| render table with (title = ...)` (LANGUAGE.md §6.1) */}
      {activeResult &&
        activeRender?.kind === "table" &&
        activeRender.title &&
        activeRender.title.trim().length > 0 &&
        output.results.length === 1 && (
          <div
            data-testid="table-render-title"
            className="h-8 shrink-0 flex items-center gap-2 px-3 bg-surface-raised border-b border-border-subtle"
          >
            <span
              className="font-sans text-[13px] font-semibold leading-5 text-text-primary truncate"
              title={activeRender.title}
            >
              {activeRender.title}
            </span>
          </div>
        )}

      {/* Active result body: Chart view OR Virtualized Arrow grid */}
      {activeResult && hasVisualChart && activeRender && chartFullscreenState ? (
        <div className="px-3 py-6 text-center font-sans text-[12px] leading-4 text-text-tertiary bg-surface-raised">
          Viewing results in fullscreen…
        </div>
      ) : activeResult &&
        hasVisualChart &&
        activeRender &&
        activeViewMode === "chart" ? (
        <ChartResultsView
          key={`${output.runId}:${activeResult.statementIndex}:inline`}
          ref={inlineChartRef}
          spec={activeRender}
          store={activeResult.store}
          theme={theme}
          streaming={!activeResult.done && output.status === "running"}
          fillHeight={fillHeight}
          initialViewState={
            savedChartViewStateByStmtRef.current[activeResult.statementIndex]
          }
          onExportFile={onExportChartFile}
          onSwitchToTable={() => setActiveViewMode("table")}
          onCapabilitiesChange={setChartCaps}
        />
      ) : (
        activeResult && (
          <ArrowResultsGrid
            store={activeResult.store}
            resultKey={`${output.runId}:${activeResult.statementIndex}`}
            streaming={!activeResult.done && output.status === "running"}
            truncated={activeResult.truncated}
            rowLimit={output.rowLimit}
            workspaceRowLimit={workspaceRowLimit}
            title={getSubTabTitle(activeResult, clampedSubTab)}
            fillHeight={fillHeight}
            hideFullscreenButton={hasVisualChart}
            onSortInQuery={
              onSortInQuery
                ? (colName, dir) =>
                    onSortInQuery(activeResult.statementIndex, colName, dir)
                : undefined
            }
            onVisualize={
              !hasVisualChart && onVisualize
                ? (kind) => onVisualize(activeResult.statementIndex, kind)
                : undefined
            }
            onInspectColumn={
              onInspectColumn
                ? (colName, colIndex) =>
                    onInspectColumn(
                      colName,
                      activeResult.statementIndex,
                      colIndex,
                    )
                : undefined
            }
            onChangeRowLimit={onChangeRowLimit}
            exportFormats={canExportData ? exportFormats : undefined}
            exporting={activeExporting}
            exportFeedback={activeExportFeedback}
            isStale={isStale}
            onExport={
              canExportData && onExportResult
                ? (fmt) => onExportResult(activeResult.statementIndex, fmt)
                : undefined
            }
            exportErrorFooter={(closeFullscreen) =>
              renderExportErrorFooter(closeFullscreen)
            }
            onFullscreenChange={handleGridFullscreenChange}
          />
        )
      )}

      {/* Unified Chart / Table fullscreen overlay (M4-03) */}
      {chartFullscreenState && activeResult && hasVisualChart && activeRender && (
        <div
          ref={fullscreenDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={
            activeRender.title
              ? `${activeRender.title} — Fullscreen chart`
              : `Fullscreen ${activeRender.kind}`
          }
          data-testid="chart-fullscreen-overlay"
          className="fixed inset-0 z-50 flex flex-col bg-surface-base text-text-primary"
        >
          <div className="h-10 shrink-0 flex items-center gap-2 pl-4 pr-2 bg-surface-sunken border-b border-border-subtle">
            <span className="font-sans text-[13px] font-semibold leading-5 text-text-primary truncate">
              {activeRender.title?.trim() ||
                getSubTabTitle(activeResult, clampedSubTab)}
            </span>
            <span className="font-mono text-[12px] leading-4 text-text-tertiary tabular-nums">
              {activeRender.kind} · {formatRowCount(activeResult.rows)}
            </span>
            {activeViewMode === "chart" && activeResult.truncated && (
              <span
                data-testid="chart-fullscreen-truncation-notice"
                className="inline-flex items-center gap-1.5 font-mono text-[11px] leading-4 tabular-nums text-text-secondary"
              >
                <span className="text-text-tertiary">·</span>
                <span>{formatTruncationLabel(output.rowLimit)}</span>
                <span className="text-info">truncated</span>
              </span>
            )}
            {activeViewMode === "chart" && activeExportFeedback && (
              <span className="font-sans text-[12px] text-success">
                {activeExportFeedback}
              </span>
            )}
            <span className="flex-1" />
            {activeViewMode === "chart" &&
              activeResult.truncated &&
              canExportData &&
              exportFormats &&
              onExportResult && (
                <ExportResultMenu
                  formats={exportFormats}
                  truncated
                  isStale={isStale}
                  exporting={activeExporting}
                  disabled={!activeResult.done && output.status === "running"}
                  tooltipSide="bottom"
                  onSelectFormat={(fmt) =>
                    onExportResult(activeResult.statementIndex, fmt)
                  }
                />
              )}
            {renderChartActions(true)}
            <Tooltip
              content="Exit fullscreen"
              shortcut="Esc"
              side="bottom"
              align="end"
            >
              <IconButton
                ref={fullscreenCloseBtnRef}
                aria-label="Close fullscreen chart"
                data-testid="chart-close-fullscreen"
                onClick={() => setChartFullscreen(false)}
              >
                <Icon icon={X} size={16} />
              </IconButton>
            </Tooltip>
          </div>
          {activeViewMode === "chart" ? (
            <ChartResultsView
              key={`${output.runId}:${activeResult.statementIndex}:fullscreen`}
              ref={fullscreenChartRef}
              spec={activeRender}
              store={activeResult.store}
              theme={theme}
              streaming={!activeResult.done && output.status === "running"}
              fullscreen
              initialViewState={
                savedChartViewStateByStmtRef.current[activeResult.statementIndex]
              }
              onExportFile={onExportChartFile}
              onSwitchToTable={() => setActiveViewMode("table")}
              onCapabilitiesChange={setChartCaps}
            />
          ) : (
            <ArrowResultsGrid
              store={activeResult.store}
              resultKey={`${output.runId}:${activeResult.statementIndex}`}
              streaming={!activeResult.done && output.status === "running"}
              truncated={activeResult.truncated}
              rowLimit={output.rowLimit}
              workspaceRowLimit={workspaceRowLimit}
              title={getSubTabTitle(activeResult, clampedSubTab)}
              embeddedFullscreen
              onSortInQuery={
                onSortInQuery
                  ? (colName, dir) =>
                      onSortInQuery(activeResult.statementIndex, colName, dir)
                  : undefined
              }
              onInspectColumn={
                onInspectColumn
                  ? (colName, colIndex) => {
                      setChartFullscreen(false);
                      onInspectColumn(
                        colName,
                        activeResult.statementIndex,
                        colIndex,
                      );
                    }
                  : undefined
              }
              onChangeRowLimit={onChangeRowLimit}
              exportFormats={canExportData ? exportFormats : undefined}
              exporting={activeExporting}
              exportFeedback={activeExportFeedback}
              isStale={isStale}
              onExport={
                canExportData && onExportResult
                  ? (fmt) => onExportResult(activeResult.statementIndex, fmt)
                  : undefined
              }
            />
          )}
          {renderExportErrorFooter(() => setChartFullscreen(false))}
        </div>
      )}

      {/* Export failure diagnostics (`POST /api/export` or mid-stream WS `exportFailed`, M4-14) */}
      {!chartFullscreenState && !gridFullscreenOpen && renderExportErrorFooter()}

      {/* Per-result diagnostics (`DS4060` truncation info or mid-stream runtime errors) */}
      {activeResultDiags.length > 0 && (
        <div
          data-testid="result-diagnostics"
          className="shrink-0 px-3 py-2 space-y-2 border-t border-border-subtle"
        >
          {activeResultDiags.map((diag, idx) => (
            <DiagnosticCard
              key={`${diag.code}-${diag.primary?.span.start ?? idx}-${idx}`}
              diagnostic={diag}
              cellText={output.cellTextSnapshot}
              cellIndex={cellIndex}
              isNotebook={isNotebook}
              canApplyFix={canApplyFix}
              canJump={canJumpFromRun}
              disabledJumpHint="Re-run cell to update diagnostic locations"
              onApplyFix={onApplyFix}
              onJumpToSpan={onJumpToSpan}
            />
          ))}
        </div>
      )}

      {/* Run-level diagnostics (e.g. `DS1085` blocked by upstream `let`, or runtime errors) */}
      {runErrorAndWarningDiags.length > 0 && (
        <div
          data-testid="run-diagnostics"
          className="shrink-0 px-3 py-2 space-y-2 border-t border-border-subtle"
        >
          {runErrorAndWarningDiags.map((diag, idx) => (
            <DiagnosticCard
              key={`${diag.code}-${diag.primary?.span.start ?? idx}-${idx}`}
              diagnostic={diag}
              cellText={output.cellTextSnapshot}
              cellIndex={cellIndex}
              isNotebook={isNotebook}
              canApplyFix={canApplyFix}
              canJump={canJumpFromRun}
              disabledJumpHint="Re-run cell to update diagnostic locations"
              onApplyFix={onApplyFix}
              onJumpToSpan={onJumpToSpan}
            />
          ))}
        </div>
      )}
    </div>
  );
}
