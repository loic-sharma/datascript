import { AlertCircle } from "lucide-react";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RenderSpec } from "../../runtime/types.ts";
import { cn } from "../ui/cn.ts";
import { Banner, Button } from "../ui/index.ts";
import type { ArrowResultStore } from "./arrowFormat.ts";
import {
  buildChartFromRenderSpec,
  type ChartBuildResult,
} from "./chartOptions.ts";
import {
  detectDocumentTheme,
  readChartThemePalette,
  type ChartResolvedTheme,
  type ChartThemePalette,
} from "./chartTheme.ts";
import {
  echarts,
  type DataScriptChartOption,
  type EChartsInstance,
} from "./echartsSetup.ts";
import { KpiCardView } from "./KpiCardView.tsx";

export interface ChartExportCapabilities {
  readonly canExportImage: boolean;
  readonly supportsZoom: boolean;
  readonly isZoomed: boolean;
  readonly isDegraded: boolean;
}

export interface ChartViewState {
  readonly dataZoom?: ReadonlyArray<{ start?: number; end?: number }>;
  readonly legendSelected?: Readonly<Record<string, boolean>>;
}

export interface ChartExportFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly base64: string;
}

export interface ChartResultsHandle {
  /** Exports the chart as a 2x PNG via the Canvas renderer and triggers browser download. */
  exportPng(): boolean;
  /** Re-renders the chart off-screen with `SVGRenderer` and downloads an `.svg` file. */
  exportSvg(): boolean;
  /** Resets interactive inside `dataZoom` back to 0%..100%. */
  resetZoom(): void;
  /** Snapshots the live ECharts zoom window and legend selections (for fullscreen / view toggles). */
  getViewState(): ChartViewState | null;
}

export interface ChartResultsViewProps {
  readonly spec: RenderSpec;
  readonly store: ArrowResultStore;
  /** Optional theme override; defaults to live `<html data-theme>` observation. */
  readonly theme?: ChartResolvedTheme;
  /** True while batches are still streaming from the engine. */
  readonly streaming?: boolean;
  /** True when rendered inside a fullscreen dialog (expands to fill vertical space). */
  readonly fullscreen?: boolean;
  /** True when rendered inside a standalone full-height panel (expands to fill parent flex height). */
  readonly fillHeight?: boolean;
  /** Inline chart height in pixels (default `320`, ignored when `fullscreen` or `fillHeight` is true). */
  readonly height?: number;
  /** Optional zoom/legend state restored when mounting (e.g. moving between inline and fullscreen). */
  readonly initialViewState?: ChartViewState | null;
  /** Optional custom export handler (e.g. VS Code webview `postMessage` save dialog). */
  readonly onExportFile?: (file: ChartExportFile) => void;
  readonly onSwitchToTable?: () => void;
  readonly onCapabilitiesChange?: (caps: ChartExportCapabilities) => void;
  readonly className?: string;
}

function readLiveViewState(instance: EChartsInstance): ChartViewState {
  const liveOpt = instance.getOption() as {
    dataZoom?: Array<{ start?: number; end?: number }>;
    legend?: Array<{ selected?: Record<string, boolean> }>;
  };
  const dataZoom = liveOpt.dataZoom?.map((z) => ({
    ...(typeof z.start === "number" ? { start: z.start } : {}),
    ...(typeof z.end === "number" ? { end: z.end } : {}),
  }));
  const legendSelected = liveOpt.legend?.[0]?.selected
    ? { ...liveOpt.legend[0]!.selected }
    : undefined;
  return {
    ...(dataZoom && dataZoom.length > 0 ? { dataZoom } : {}),
    ...(legendSelected ? { legendSelected } : {}),
  };
}

function applyViewStateToOption(
  option: DataScriptChartOption,
  viewState: ChartViewState | null | undefined,
): DataScriptChartOption {
  if (!viewState) {
    return option;
  }
  const mergedZoom =
    Array.isArray(option.dataZoom) &&
    Array.isArray(viewState.dataZoom) &&
    viewState.dataZoom.length > 0
      ? option.dataZoom.map((dz, idx) => ({
          ...dz,
          ...(typeof viewState.dataZoom![idx]?.start === "number"
            ? { start: viewState.dataZoom![idx]!.start }
            : {}),
          ...(typeof viewState.dataZoom![idx]?.end === "number"
            ? { end: viewState.dataZoom![idx]!.end }
            : {}),
        }))
      : option.dataZoom;

  const mergedLegend =
    viewState.legendSelected &&
    option.legend &&
    !Array.isArray(option.legend)
      ? { ...option.legend, selected: { ...viewState.legendSelected } }
      : option.legend;

  return {
    ...option,
    dataZoom: mergedZoom,
    legend: mergedLegend,
  };
}

function isViewStateZoomed(
  viewState: ChartViewState | null | undefined,
): boolean {
  return (
    viewState?.dataZoom?.some(
      (z) =>
        (typeof z.start === "number" && z.start > 0.01) ||
        (typeof z.end === "number" && z.end < 99.99),
    ) ?? false
  );
}

/** Builds a clean kebab-case export filename for PNG/SVG downloads. */
export function buildChartExportFilename(
  spec: RenderSpec,
  ext: "png" | "svg",
): string {
  const raw = spec.title?.trim() || spec.kind;
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${slug || spec.kind}.${ext}`;
}

/**
 * Re-renders a `DataScriptChartOption` off-screen using Apache ECharts' `SVGRenderer` and returns
 * the standalone XML `<svg>…</svg>` string (D-063, M4-03).
 */
export function renderChartOptionToSvgString(
  option: DataScriptChartOption,
  palette: ChartThemePalette,
  width: number,
  height: number,
): string | null {
  if (typeof document === "undefined") {
    return null;
  }
  const safeWidth = Math.max(320, Math.round(width));
  const safeHeight = Math.max(200, Math.round(height));

  const offscreen = document.createElement("div");
  offscreen.style.position = "fixed";
  offscreen.style.left = "-10000px";
  offscreen.style.top = "0";
  offscreen.style.width = `${safeWidth}px`;
  offscreen.style.height = `${safeHeight}px`;
  offscreen.style.pointerEvents = "none";
  offscreen.style.visibility = "hidden";
  document.body.appendChild(offscreen);

  let svgInstance: EChartsInstance | null = null;
  try {
    svgInstance = echarts.init(offscreen, undefined, {
      renderer: "svg",
      width: safeWidth,
      height: safeHeight,
    });
    svgInstance.setOption(
      {
        ...option,
        animation: false,
        backgroundColor: palette.surfaceRaised,
      },
      true,
    );
    return svgInstance.renderToSVGString();
  } finally {
    svgInstance?.dispose();
    offscreen.remove();
  }
}

function triggerBlobDownload(blob: Blob, filename: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") {
    return false;
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
    return true;
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) {
    return null;
  }
  const header = dataUrl.slice(0, commaIdx);
  const base64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = /^data:([^;]+);base64$/.exec(header);
  if (!mimeMatch) {
    return null;
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeMatch[1]! });
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Decoupled Apache ECharts + KPI Card renderer for `RenderSpec` (D-063, M4-03).
 * Exported from `web/src/components/results/` for direct reuse in VS Code's M3-06 results panel.
 */
export const ChartResultsView = forwardRef<
  ChartResultsHandle,
  ChartResultsViewProps
>(function ChartResultsView(
  {
    spec,
    store,
    theme,
    streaming = false,
    fullscreen = false,
    fillHeight = false,
    height = 320,
    initialViewState,
    onExportFile,
    onSwitchToTable,
    onCapabilitiesChange,
    className,
  },
  ref,
) {
  const [observedTheme, setObservedTheme] = useState<ChartResolvedTheme>(() =>
    theme ?? detectDocumentTheme(),
  );
  const [isZoomed, setIsZoomed] = useState(false);

  // Observe `<html data-theme>` changes when no explicit `theme` prop is passed.
  useEffect(() => {
    if (theme) {
      setObservedTheme(theme);
      return;
    }
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
      return;
    }
    const sync = () => setObservedTheme(detectDocumentTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, [theme]);

  const activeTheme = theme ?? observedTheme;
  const palette = useMemo(
    () => readChartThemePalette(activeTheme),
    [activeTheme],
  );

  // Defer building and rendering the chart until streaming completes so multi-batch runs
  // never trigger repeated full-dataset option rebuilds or mid-stream ECharts redraws.
  const plan: ChartBuildResult | null = useMemo(
    () =>
      streaming
        ? null
        : buildChartFromRenderSpec(spec, store, palette, {
            wheelZoom: fullscreen ? "always" : "ctrl",
          }),
    [streaming, spec, store, palette, fullscreen],
  );

  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartInstanceRef = useRef<EChartsInstance | null>(null);
  const latestPlanRef = useRef<ChartBuildResult | null>(plan);
  latestPlanRef.current = plan;
  const latestPaletteRef = useRef<ChartThemePalette>(palette);
  latestPaletteRef.current = palette;
  const latestSpecRef = useRef<RenderSpec>(spec);
  latestSpecRef.current = spec;
  const onExportFileRef = useRef(onExportFile);
  onExportFileRef.current = onExportFile;
  const initialViewStateRef = useRef<ChartViewState | null | undefined>(
    initialViewState,
  );
  initialViewStateRef.current = initialViewState;
  const lastRenderedDataRef = useRef<{
    spec: RenderSpec;
    store: ArrowResultStore;
  } | null>(null);

  const isECharts = plan?.kind === "echarts";
  const supportsZoom = plan?.kind === "echarts" && plan.supportsZoom;

  // Report toolbar capabilities (PNG/SVG export, zoom state, degraded state) to parent.
  const onCapabilitiesChangeRef = useRef(onCapabilitiesChange);
  onCapabilitiesChangeRef.current = onCapabilitiesChange;
  useEffect(() => {
    onCapabilitiesChangeRef.current?.({
      canExportImage: isECharts,
      supportsZoom,
      isZoomed: supportsZoom && isZoomed,
      isDegraded: plan?.kind === "degraded",
    });
  }, [isECharts, supportsZoom, isZoomed, plan?.kind]);

  // Mount & update the Canvas ECharts instance.
  useEffect(() => {
    if (!plan || plan.kind !== "echarts") {
      if (chartInstanceRef.current) {
        chartInstanceRef.current.dispose();
        chartInstanceRef.current = null;
      }
      lastRenderedDataRef.current = null;
      setIsZoomed(false);
      return;
    }

    const host = chartHostRef.current;
    if (!host) {
      return;
    }

    const sameData =
      lastRenderedDataRef.current !== null &&
      lastRenderedDataRef.current.spec === spec &&
      lastRenderedDataRef.current.store === store;

    let instance = chartInstanceRef.current;
    let preservedState: ChartViewState | null = null;
    if (instance && !instance.isDisposed() && sameData) {
      preservedState = readLiveViewState(instance);
    } else if (
      (!instance || instance.isDisposed()) &&
      (lastRenderedDataRef.current === null || sameData) &&
      initialViewStateRef.current
    ) {
      // Keeps `initialViewState` intact across React StrictMode mount -> dispose -> remount cycles.
      preservedState = initialViewStateRef.current;
    }

    if (!instance || instance.isDisposed()) {
      instance = echarts.init(host, undefined, { renderer: "canvas" });
      chartInstanceRef.current = instance;
    }

    const optionToRender = applyViewStateToOption(plan.option, preservedState);
    instance.setOption(optionToRender, true);
    instance.resize();
    lastRenderedDataRef.current = { spec, store };
    setIsZoomed(isViewStateZoomed(preservedState));

    const handleDataZoom = () => {
      if (!instance || instance.isDisposed()) {
        return;
      }
      setIsZoomed(isViewStateZoomed(readLiveViewState(instance)));
    };

    instance.off("datazoom");
    instance.on("datazoom", handleDataZoom);

    // Re-render once custom fonts finish loading so Canvas text uses Inter / JetBrains Mono.
    let fontCancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!fontCancelled && instance && !instance.isDisposed()) {
          instance.resize();
        }
      });
    }

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (instance && !instance.isDisposed()) {
          instance.resize();
        }
      });
      resizeObserver.observe(host);
    }

    return () => {
      fontCancelled = true;
      if (instance && !instance.isDisposed()) {
        instance.off("datazoom", handleDataZoom);
      }
      resizeObserver?.disconnect();
    };
  }, [plan, spec, store, fullscreen, height]);

  // Dispose ECharts instance cleanly on unmount.
  useEffect(() => {
    return () => {
      if (chartInstanceRef.current && !chartInstanceRef.current.isDisposed()) {
        chartInstanceRef.current.dispose();
      }
      chartInstanceRef.current = null;
    };
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      exportPng(): boolean {
        const instance = chartInstanceRef.current;
        if (
          !instance ||
          instance.isDisposed() ||
          latestPlanRef.current?.kind !== "echarts"
        ) {
          return false;
        }
        const dataUrl = instance.getDataURL({
          type: "png",
          pixelRatio: 2,
          backgroundColor: latestPaletteRef.current.surfaceRaised,
        });
        const filename = buildChartExportFilename(latestSpecRef.current, "png");
        if (onExportFileRef.current) {
          const commaIdx = dataUrl.indexOf(",");
          if (commaIdx < 0) {
            return false;
          }
          onExportFileRef.current({
            filename,
            mimeType: "image/png",
            base64: dataUrl.slice(commaIdx + 1),
          });
          return true;
        }
        const blob = dataUrlToBlob(dataUrl);
        if (!blob) {
          return false;
        }
        return triggerBlobDownload(blob, filename);
      },

      exportSvg(): boolean {
        const currentPlan = latestPlanRef.current;
        if (!currentPlan || currentPlan.kind !== "echarts") {
          return false;
        }
        const rect = chartHostRef.current?.getBoundingClientRect();
        const w = rect && rect.width > 0 ? rect.width : 880;
        const h = rect && rect.height > 0 ? rect.height : 360;

        // Preserve interactive zoom window and legend selections from the live canvas instance.
        const liveInstance = chartInstanceRef.current;
        const optionToExport =
          liveInstance && !liveInstance.isDisposed()
            ? applyViewStateToOption(
                currentPlan.option,
                readLiveViewState(liveInstance),
              )
            : currentPlan.option;

        const svgStr = renderChartOptionToSvgString(
          optionToExport,
          latestPaletteRef.current,
          w,
          h,
        );
        if (!svgStr) {
          return false;
        }
        const filename = buildChartExportFilename(latestSpecRef.current, "svg");
        if (onExportFileRef.current) {
          onExportFileRef.current({
            filename,
            mimeType: "image/svg+xml",
            base64: utf8ToBase64(svgStr),
          });
          return true;
        }
        const blob = new Blob([svgStr], {
          type: "image/svg+xml;charset=utf-8",
        });
        return triggerBlobDownload(blob, filename);
      },

      resetZoom(): void {
        const instance = chartInstanceRef.current;
        if (!instance || instance.isDisposed()) {
          return;
        }
        const liveOpt = instance.getOption() as {
          dataZoom?: Array<unknown>;
        };
        const zoomCount = liveOpt.dataZoom?.length ?? 0;
        if (zoomCount > 1) {
          instance.dispatchAction({
            type: "dataZoom",
            batch: Array.from({ length: zoomCount }, (_, dataZoomIndex) => ({
              dataZoomIndex,
              start: 0,
              end: 100,
            })),
          });
        } else {
          instance.dispatchAction({
            type: "dataZoom",
            dataZoomIndex: 0,
            start: 0,
            end: 100,
          });
        }
        setIsZoomed(false);
      },

      getViewState(): ChartViewState | null {
        const instance = chartInstanceRef.current;
        if (!instance || instance.isDisposed()) {
          return null;
        }
        return readLiveViewState(instance);
      },
    }),
    [],
  );

  // While batches are streaming, show a quiet loading placeholder instead of rebuilding
  // and redrawing ECharts on every batch or flashing an empty-data degradation banner.
  if (streaming || !plan) {
    return (
      <div
        data-testid="chart-streaming-placeholder"
        className={cn(
          "px-4 py-8 text-center font-mono text-[12px] leading-4 tabular-nums text-text-tertiary bg-surface-raised",
          className,
        )}
      >
        {store.totalRows > 0
          ? `Loading chart data… (${store.totalRows.toLocaleString("en-US")} rows)`
          : "Loading chart data…"}
      </div>
    );
  }

  if (plan.kind === "degraded") {
    return (
      <div
        data-testid="chart-degraded-state"
        data-degrade-reason={plan.reason}
        className={cn("p-3 bg-surface-raised", className)}
      >
        <Banner
          severity="neutral"
          icon={AlertCircle}
          title={plan.title}
          description={plan.description}
          actions={
            onSwitchToTable && (
              <Button
                variant="secondary"
                size="sm"
                data-testid="degraded-switch-to-table"
                onClick={onSwitchToTable}
              >
                View as Table
              </Button>
            )
          }
        />
      </div>
    );
  }

  if (plan.kind === "card") {
    return (
      <KpiCardView
        title={plan.title}
        items={plan.items}
        totalRows={plan.totalRows}
        fullscreen={fullscreen}
        onSwitchToTable={onSwitchToTable}
        className={className}
      />
    );
  }

  if (plan.kind === "table") {
    return null;
  }

  return (
    <div
      data-testid="chart-canvas-container"
      data-render-kind={spec.kind}
      data-chart-theme={activeTheme}
      data-series-count={plan.seriesCount}
      data-point-count={plan.pointCount}
      className={cn(
        "relative w-full min-w-0 bg-surface-raised",
        fullscreen && "flex-1 min-h-0",
        !fullscreen && fillHeight && "flex-1 min-h-[240px]",
        className,
      )}
      style={fullscreen || fillHeight ? undefined : { height: `${height}px` }}
    >
      <div
        ref={chartHostRef}
        role="img"
        aria-label={
          spec.title
            ? `${spec.title} (${spec.kind})`
            : `${spec.kind} chart`
        }
        className="w-full h-full"
      />
    </div>
  );
});
