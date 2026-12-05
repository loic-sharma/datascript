import { Check, CircleAlert, Loader2, Square, XCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CellResultsView,
  formatDurationMs,
  type CellRunOutput,
  type ChartExportFile,
  type ChartResolvedTheme,
} from "../components/results/index.ts";
import { Button, Icon, TooltipProvider } from "../components/ui/index.ts";
import type { CellUtf16Span } from "../runtime/types.ts";
import {
  arrowRunResultToCellRunOutput,
  createCancelledOutput,
  createRefusedOutput,
  createRunningOutput,
} from "./convert.ts";
import type {
  HostToWebviewMessage,
  VsCodeApi,
  WebviewRenderSummary,
} from "./protocol.ts";

const DEFAULT_ROW_LIMIT = 10_000;

export interface PanelViewState {
  readonly runId: string;
  readonly title: string;
  readonly output: CellRunOutput | null;
  readonly rowLimit: number;
}

function detectVsCodeTheme(): ChartResolvedTheme {
  if (typeof document === "undefined") {
    return "dark";
  }
  const body = document.body;
  if (
    body.classList.contains("vscode-light") ||
    body.classList.contains("vscode-high-contrast-light")
  ) {
    return "light";
  }
  return "dark";
}

function collectRenderSummary(
  root: HTMLElement,
  state: PanelViewState,
  activeSubTab: number,
): WebviewRenderSummary {
  const output = state.output;
  if (!output) {
    return {
      runId: state.runId,
      status: "idle",
      resultCount: 0,
      subTabTitles: [],
      activeView: "none",
      decodedRows: 0,
      gridColumnNames: [],
      hasChartCanvas: false,
      truncated: false,
      diagnosticCodes: [],
      transportError: null,
    };
  }

  const clampedTab =
    output.results.length > 0
      ? Math.min(activeSubTab, output.results.length - 1)
      : 0;
  const activeResult = output.results[clampedTab] ?? null;

  const subTabTitles = Array.from(
    root.querySelectorAll<HTMLElement>(
      '[data-testid="result-subtab"] > span:first-of-type',
    ),
  ).map((el) => el.textContent?.trim() ?? "");

  const chartCanvasContainer = root.querySelector<HTMLElement>(
    '[data-testid="chart-canvas-container"]',
  );
  const hasChartCanvas = Boolean(chartCanvasContainer?.querySelector("canvas"));
  const hasKpiCard = Boolean(
    root.querySelector('[data-testid="kpi-card-view"]'),
  );
  const hasGrid = Boolean(
    root.querySelector('[data-testid="arrow-results-grid"]'),
  );

  let activeView: WebviewRenderSummary["activeView"] = "none";
  if (chartCanvasContainer) {
    activeView = "chart";
  } else if (hasKpiCard) {
    activeView = "card";
  } else if (hasGrid) {
    activeView = "grid";
  }

  const truncationEl =
    root.querySelector<HTMLElement>('[data-testid="truncation-notice"]') ??
    root.querySelector<HTMLElement>('[data-testid="chart-truncation-notice"]');

  const singleStatusEl = root.querySelector<HTMLElement>(
    '[data-testid="result-single-status"]',
  );

  const diagnosticCodes = Array.from(
    root.querySelectorAll<HTMLElement>('[data-testid="diagnostic-card"]'),
  )
    .map((el) => el.dataset.diagnosticCode ?? "")
    .filter((code) => code.length > 0);

  return {
    runId: state.runId,
    status: output.status,
    resultCount: output.results.length,
    subTabTitles,
    activeView,
    decodedRows: activeResult?.store.totalRows ?? 0,
    gridColumnNames: activeResult
      ? activeResult.store.columns.map((c) => c.name)
      : [],
    hasChartCanvas,
    ...(activeResult?.render ? { renderKind: activeResult.render.kind } : {}),
    truncated: activeResult?.truncated ?? false,
    ...(truncationEl?.textContent
      ? { truncationText: truncationEl.textContent.trim() }
      : {}),
    ...(singleStatusEl?.textContent
      ? { singleResultStatusText: singleStatusEl.textContent.trim() }
      : {}),
    diagnosticCodes,
    transportError: output.transportError,
  };
}

export interface ResultsWebviewAppProps {
  readonly vscodeApi?: VsCodeApi;
  readonly initialState?: PanelViewState;
}

/**
 * Standalone VS Code results webview root (M3-06), reusing `CellResultsView`, `ArrowResultsGrid`,
 * `ChartResultsView`, and `DiagnosticCard` directly from `web/src/components/`.
 */
export function ResultsWebviewApp({
  vscodeApi,
  initialState,
}: ResultsWebviewAppProps) {
  const [theme, setTheme] = useState<ChartResolvedTheme>(() =>
    detectVsCodeTheme(),
  );
  const [state, setState] = useState<PanelViewState>(
    () =>
      initialState ?? {
        runId: "",
        title: "DataScript Results",
        output: null,
        rowLimit: DEFAULT_ROW_LIMIT,
      },
  );
  const [activeSubTab, setActiveSubTab] = useState(0);
  const [reportRender, setReportRender] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const hasConfiguredRowLimitRef = useRef(initialState !== undefined);

  // Keep `<html data-theme>` and chart palettes synced with VS Code's active theme class.
  useEffect(() => {
    const sync = () => {
      const next = detectVsCodeTheme();
      document.documentElement.dataset.theme = next;
      setTheme(next);
    };
    sync();
    if (typeof MutationObserver === "undefined") {
      return;
    }
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);

  // Listen for host messages and signal readiness once mounted.
  useEffect(() => {
    const onMessage = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || !("type" in msg)) {
        return;
      }
      switch (msg.type) {
        case "runStarted":
          hasConfiguredRowLimitRef.current = true;
          setActiveSubTab(0);
          setState({
            runId: msg.runId,
            title: msg.title,
            rowLimit: msg.rowLimit,
            output: createRunningOutput(
              msg.runId,
              msg.statement,
              msg.documentText,
              msg.rowLimit,
            ),
          });
          break;
        case "runCompleted":
          setActiveSubTab(0);
          setState((prev) => ({
            runId: msg.runId,
            title: msg.title,
            rowLimit: hasConfiguredRowLimitRef.current
              ? prev.rowLimit
              : (msg.result.rowLimit ?? prev.rowLimit),
            output: arrowRunResultToCellRunOutput(
              msg.runId,
              msg.statement,
              msg.documentText,
              msg.result,
              prev.rowLimit,
            ),
          }));
          break;
        case "runCancelled":
          setState((prev) => ({
            runId: msg.runId,
            title: msg.title,
            rowLimit: prev.rowLimit,
            output: createCancelledOutput(
              msg.runId,
              msg.statement,
              msg.durationMs,
              prev.rowLimit,
            ),
          }));
          break;
        case "runRefused":
          setState((prev) => ({
            runId: msg.runId,
            title: msg.title,
            rowLimit: prev.rowLimit,
            output: createRefusedOutput(
              msg.runId,
              msg.statement,
              msg.message,
              prev.rowLimit,
            ),
          }));
          break;
        case "rowLimitChanged":
          hasConfiguredRowLimitRef.current = true;
          setState((prev) => ({ ...prev, rowLimit: msg.rowLimit }));
          break;
        case "setReportRender":
          setReportRender(msg.enabled);
          break;
      }
    };

    window.addEventListener("message", onMessage);
    vscodeApi?.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, [vscodeApi]);

  // Report rendered DOM summary back to the extension host after React commits, only when opted in
  // by the E2E test harness (`setReportRender`). Use `setTimeout(..., 0)` rather than
  // `requestAnimationFrame` so occluded or headless Electron/xvfb windows never throttle it.
  useEffect(() => {
    if (!vscodeApi || !reportRender || !state.runId) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (!rootRef.current) {
        return;
      }
      const summary = collectRenderSummary(
        rootRef.current,
        state,
        activeSubTab,
      );
      vscodeApi.postMessage({ type: "rendered", summary });
    }, 0);
    return () => {
      window.clearTimeout(timer);
    };
  }, [vscodeApi, reportRender, state, activeSubTab]);

  const handleCancel = useCallback(() => {
    if (state.runId) {
      vscodeApi?.postMessage({ type: "cancel", runId: state.runId });
    }
  }, [vscodeApi, state.runId]);

  const handleChangeRowLimit = useCallback(
    (nextLimit: number) => {
      hasConfiguredRowLimitRef.current = true;
      setState((prev) => ({ ...prev, rowLimit: nextLimit }));
      vscodeApi?.postMessage({ type: "changeRowLimit", rowLimit: nextLimit });
    },
    [vscodeApi],
  );

  const handleExportChartFile = useCallback(
    (file: ChartExportFile) => {
      vscodeApi?.postMessage({
        type: "exportFile",
        filename: file.filename,
        mimeType: file.mimeType,
        base64: file.base64,
      });
    },
    [vscodeApi],
  );

  const handleJumpToSpan = useCallback(
    (span: CellUtf16Span) => {
      vscodeApi?.postMessage({
        type: "jumpToSpan",
        line: span.line,
        column: span.column,
        endLine: span.endLine,
        endColumn: span.endColumn,
      });
    },
    [vscodeApi],
  );

  const output = state.output;
  const isRunning = output?.status === "running";

  return (
    <TooltipProvider>
      <div
        ref={rootRef}
        data-testid="vscode-results-root"
        className="h-screen w-screen flex flex-col bg-surface-base text-text-primary overflow-hidden"
      >
        {/* Compact panel header */}
        <header
          data-testid="vscode-results-header"
          className="h-9 shrink-0 flex items-center gap-2 px-3 bg-surface-sunken border-b border-border-subtle"
        >
          <span
            data-testid="vscode-results-title"
            className="font-sans text-[13px] font-medium leading-5 text-text-primary truncate"
            title={state.title}
          >
            {state.title}
          </span>

          {output && (
            <span
              data-testid="vscode-results-status"
              className="inline-flex items-center gap-1.5 font-mono text-[12px] leading-4 tabular-nums text-text-tertiary shrink-0"
            >
              {isRunning && (
                <>
                  <Icon
                    icon={Loader2}
                    size={12}
                    className="text-accent ds-spin"
                  />
                  <span>Running…</span>
                </>
              )}
              {output.status === "done" && (
                <>
                  <Icon icon={Check} size={12} className="text-success" />
                  <span>
                    {output.durationMs !== null
                      ? formatDurationMs(output.durationMs)
                      : "Done"}
                  </span>
                </>
              )}
              {output.status === "error" && (
                <>
                  <Icon icon={CircleAlert} size={12} className="text-error" />
                  <span className="text-error">Failed</span>
                </>
              )}
              {output.status === "cancelled" && (
                <>
                  <Icon icon={XCircle} size={12} className="text-text-tertiary" />
                  <span>
                    Cancelled
                    {output.durationMs !== null
                      ? ` · ${formatDurationMs(output.durationMs)}`
                      : ""}
                  </span>
                </>
              )}
            </span>
          )}

          <span className="flex-1" />

          {isRunning && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="webview-cancel-button"
              leadingIcon={<Icon icon={Square} size={12} />}
              onClick={handleCancel}
            >
              Cancel
            </Button>
          )}
        </header>

        {/* Results body */}
        <main className="flex-1 min-h-0 flex flex-col overflow-auto">
          {output ? (
            <CellResultsView
              output={output}
              cellIndex={0}
              isNotebook={false}
              theme={theme}
              workspaceRowLimit={state.rowLimit}
              showSingleResultStatus
              fillHeight
              focusFailingSubTab
              onActiveSubTabChange={setActiveSubTab}
              onChangeRowLimit={handleChangeRowLimit}
              onExportChartFile={handleExportChartFile}
              onJumpToSpan={handleJumpToSpan}
              className="border-t-0"
            />
          ) : (
            <div
              data-testid="vscode-results-empty"
              className="flex-1 flex items-center justify-center px-6 text-center font-sans text-[13px] text-text-tertiary"
            >
              Run a DataScript query to view results here.
            </div>
          )}
        </main>
      </div>
    </TooltipProvider>
  );
}
