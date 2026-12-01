import { DataType } from "apache-arrow";
import type {
  BarSeriesOption,
  LineSeriesOption,
  PieSeriesOption,
  ScatterSeriesOption,
} from "echarts/charts";
import type { RenderSpec, SchemaColumn } from "../../runtime/types.ts";
import {
  formatDecimalBigInt,
  formatEpochMicrosUtc,
  formatStoreCell,
  getSortableCellValue,
  isNumericColumn,
  typeGlyphForColumn,
  type ArrowResultStore,
} from "./arrowFormat.ts";
import type { ChartThemePalette } from "./chartTheme.ts";
import type { DataScriptChartOption } from "./echartsSetup.ts";

/**
 * Hard ceiling on distinct plotted series (M4-03). Counting short-circuits during row scanning so
 * high-cardinality inputs (e.g. 10,000 series) degrade immediately without hanging the tab.
 */
export const MAX_CHART_SERIES = 500;

/** Hard ceiling on slices in a `piechart`. */
export const MAX_PIE_SLICES = 500;

/**
 * Hard ceiling on distinct categories in a `barchart` or `columnchart`. Short-circuits during row
 * scanning so high-cardinality category inputs degrade immediately instead of freezing the tab.
 */
export const MAX_CHART_CATEGORIES = 500;

/**
 * Hard ceiling on dense matrix cells (`series × distinct x` in stacked `areachart`, or
 * `series × categories` in `barchart`/`columnchart`) so wide × deep inputs degrade immediately
 * instead of allocating millions of tuples.
 */
export const MAX_CHART_MATRIX_POINTS = 100_000;

export type ChartDegradeReason =
  | "empty"
  | "too-many-series"
  | "too-many-categories"
  | "too-many-slices"
  | "too-many-points"
  | "all-null"
  | "unplottable-column"
  | "missing-column"
  | "unsupported-kind"
  | "invalid-pie-values";

export interface ChartBuildOptions {
  /**
   * Controls mouse-wheel zoom on ECharts `dataZoom` inside components:
   * - `"ctrl"` (default): requires Ctrl / trackpad pinch so plain wheel scrolling in notebooks is
   *   never hijacked by inline charts.
   * - `"always"`: bare mouse wheel zooms directly (used inside fullscreen chart overlays).
   */
  readonly wheelZoom?: "ctrl" | "always";
}

export interface KpiCardItem {
  readonly columnName: string;
  readonly columnType: string;
  readonly typeGlyph: string;
  readonly isNumeric: boolean;
  readonly isNull: boolean;
  readonly display: string;
  readonly fullText: string;
}

export type ChartBuildResult =
  | {
      readonly kind: "table";
      readonly title?: string;
    }
  | {
      readonly kind: "card";
      readonly title?: string;
      readonly items: readonly KpiCardItem[];
      readonly totalRows: number;
    }
  | {
      readonly kind: "echarts";
      readonly option: DataScriptChartOption;
      readonly seriesCount: number;
      readonly pointCount: number;
      readonly supportsZoom: boolean;
    }
  | {
      readonly kind: "degraded";
      readonly reason: ChartDegradeReason;
      readonly title: string;
      readonly description: string;
    };

/**
 * Returns `true` when `spec` asks for a chart or KPI card rather than a plain `table`.
 */
export function isVisualRenderSpec(spec?: RenderSpec): spec is RenderSpec {
  return Boolean(spec && spec.kind !== "table");
}

function findColumnIndex(
  columns: readonly SchemaColumn[],
  name: string | undefined,
): number {
  if (!name) {
    return -1;
  }
  return columns.findIndex((c) => c.name === name);
}

function isDatetimeColumn(
  store: ArrowResultStore,
  colIndex: number,
): boolean {
  const col = store.columns[colIndex];
  if (col?.type === "datetime") {
    return true;
  }
  const dt = store.arrowFields[colIndex]?.type;
  return Boolean(dt && (DataType.isTimestamp(dt) || DataType.isDate(dt)));
}

/**
 * Extracts a finite JS `number` for numeric Arrow cells (`int`, `long`, `real`, `decimal`).
 * Returns `null` for SQL `NULL`, `NaN`, or `±Infinity`.
 */
export function extractChartNumber(
  store: ArrowResultStore,
  rowIndex: number,
  colIndex: number,
): number | null {
  const raw = getSortableCellValue(store, rowIndex, colIndex);
  if (raw === null || raw === undefined) {
    return null;
  }

  // Handle Arrow Decimal (getSortableCellValue returns unscaled bigint) using cached schema field.
  const arrowType = store.arrowFields[colIndex]?.type;
  if (arrowType && DataType.isDecimal(arrowType) && typeof raw === "bigint") {
    const num = Number(formatDecimalBigInt(raw, arrowType.scale));
    return Number.isFinite(num) ? (Object.is(num, -0) ? 0 : num) : null;
  }

  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return null;
    }
    return Object.is(raw, -0) ? 0 : raw;
  }
  if (typeof raw === "bigint") {
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

/**
 * Extracts epoch milliseconds for `datetime` columns (`getSortableCellValue` returns exact UTC
 * epoch microseconds as `bigint`).
 */
export function extractChartTimestampMs(
  store: ArrowResultStore,
  rowIndex: number,
  colIndex: number,
): number | null {
  const raw = getSortableCellValue(store, rowIndex, colIndex);
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === "bigint") {
    const ms = Number(raw) / 1_000;
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

interface LabelWithKey {
  /** Collision-free internal Map key distinguishing SQL `NULL` from literal `"NULL"`. */
  readonly key: string;
  /** Human-readable display text. */
  readonly label: string;
  /** Whether the underlying cell is SQL `NULL`. */
  readonly isNull: boolean;
}

function extractCategoryWithKey(
  store: ArrowResultStore,
  rowIndex: number,
  colIndex: number,
): LabelWithKey {
  const formatted = formatStoreCell(store, rowIndex, colIndex);
  if (formatted.isNull) {
    return { key: "\0NULL", label: "NULL", isNull: true };
  }
  // Key on full untruncated text so long values (e.g. `dynamic` JSON > 80 chars) never merge.
  return {
    key: `\0V:${formatted.fullText}`,
    label: formatted.display,
    isNull: false,
  };
}

interface CategoryEntry {
  readonly label: string;
  readonly isNull: boolean;
}

const UTC_ISO_RE =
  /^(-?\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/;

interface ParsedUtcIso {
  readonly year: string;
  readonly month: string;
  readonly day: string;
  readonly hh: string;
  readonly mm: string;
  readonly ss: string;
  readonly frac: string | undefined;
}

/**
 * Shortens UTC ISO 8601 datetime strings for categorical axes and pie slices while preserving
 * row order and keeping distinct values unambiguous (M2-40). Tooltips keep the full ISO values.
 */
function shortenDatetimeCategoryLabels(
  entries: readonly CategoryEntry[],
): string[] {
  const parsedByIndex: Array<ParsedUtcIso | null> = new Array(entries.length);
  const nonNull: ParsedUtcIso[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.isNull) {
      parsedByIndex[i] = null;
      continue;
    }
    const match = UTC_ISO_RE.exec(entry.label);
    if (!match) {
      return entries.map((e) => e.label);
    }
    const parsed: ParsedUtcIso = {
      year: match[1]!,
      month: match[2]!,
      day: match[3]!,
      hh: match[4]!,
      mm: match[5]!,
      ss: match[6]!,
      frac: match[7],
    };
    parsedByIndex[i] = parsed;
    nonNull.push(parsed);
  }

  if (nonNull.length === 0) {
    return entries.map((e) => e.label);
  }

  const allMidnight = nonNull.every(
    (p) => p.hh === "00" && p.mm === "00" && p.ss === "00" && !p.frac,
  );
  if (allMidnight) {
    return entries.map((entry, i) => {
      const p = parsedByIndex[i];
      return p ? `${p.year}-${p.month}-${p.day}` : entry.label;
    });
  }

  const allZeroSec = nonNull.every((p) => p.ss === "00" && !p.frac);
  const first = nonNull[0]!;
  const sameDay =
    nonNull.length > 1 &&
    nonNull.every(
      (p) =>
        p.year === first.year &&
        p.month === first.month &&
        p.day === first.day,
    );
  const sameYear =
    nonNull.length > 1 && nonNull.every((p) => p.year === first.year);

  return entries.map((entry, i) => {
    const p = parsedByIndex[i];
    if (!p) {
      return entry.label;
    }
    const time = allZeroSec
      ? `${p.hh}:${p.mm}`
      : p.frac
        ? `${p.hh}:${p.mm}:${p.ss}.${p.frac}`
        : `${p.hh}:${p.mm}:${p.ss}`;
    if (sameDay) {
      return time;
    }
    if (sameYear) {
      return `${p.month}-${p.day} ${time}`;
    }
    return `${p.year}-${p.month}-${p.day} ${time}`;
  });
}

function buildSeriesGroupWithKey(
  store: ArrowResultStore,
  rowIndex: number,
  seriesColIndices: readonly number[],
): LabelWithKey {
  if (seriesColIndices.length === 0) {
    return { key: "", label: "", isNull: false };
  }
  if (seriesColIndices.length === 1) {
    return extractCategoryWithKey(store, rowIndex, seriesColIndices[0]!);
  }
  const parts = seriesColIndices.map((ci) =>
    extractCategoryWithKey(store, rowIndex, ci),
  );
  return {
    key: parts.map((p) => p.key).join("\u001f"),
    label: parts.map((p) => p.label).join(" · "),
    isNull: false,
  };
}

function formatSeriesDisplayName(
  groupLabel: string,
  yColName: string,
  hasSeriesCols: boolean,
  yCount: number,
): string {
  if (!hasSeriesCols) {
    return yColName;
  }
  if (yCount === 1) {
    return groupLabel;
  }
  return `${groupLabel} · ${yColName}`;
}

/**
 * Ensures distinct series or pie slices never share an identical display `name` (for example
 * SQL `NULL` vs. literal `"NULL"`, or `["A · B", "C"]` vs. `["A", "B · C"]`), because ECharts
 * groups legend items by `name`.
 */
function disambiguateDisplayNames(labels: readonly string[]): string[] {
  const used = new Set<string>();
  return labels.map((base) => {
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    let suffix = 2;
    let candidate = `${base} (${suffix})`;
    while (used.has(candidate)) {
      suffix += 1;
      candidate = `${base} (${suffix})`;
    }
    used.add(candidate);
    return candidate;
  });
}

function formatTooltipNumber(val: number): string {
  if (!Number.isFinite(val)) {
    return String(val);
  }
  const abs = Math.abs(val);
  if (abs === 0) {
    return "0";
  }
  if (Number.isInteger(val) && abs < 1e15) {
    return val.toLocaleString("en-US");
  }
  return val.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function formatUtcTimestampTooltip(ms: number): string {
  if (!Number.isFinite(ms)) {
    return String(ms);
  }
  const micros = BigInt(Math.round(ms * 1_000));
  const iso = formatEpochMicrosUtc(micros);
  return iso.endsWith("T00:00:00Z") ? iso.slice(0, 10) : iso;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatAxisCompactNumber(val: number): string {
  if (!Number.isFinite(val)) {
    return "";
  }
  const abs = Math.abs(val);
  if (abs >= 1_000_000_000) {
    return `${+(val / 1_000_000_000).toFixed(2)}B`;
  }
  if (abs >= 1_000_000) {
    return `${+(val / 1_000_000).toFixed(2)}M`;
  }
  if (abs >= 10_000) {
    return `${+(val / 1_000).toFixed(1)}K`;
  }
  return String(val);
}

function buildTitleOption(
  title: string | undefined,
  palette: ChartThemePalette,
): DataScriptChartOption["title"] {
  if (!title || title.trim().length === 0) {
    return undefined;
  }
  return {
    text: title,
    left: 16,
    top: 12,
    textStyle: {
      color: palette.textPrimary,
      fontFamily: palette.fontSans,
      fontSize: 13,
      fontWeight: 600,
    },
  };
}

function buildLegendOption(
  showLegend: boolean,
  hasTitle: boolean,
  palette: ChartThemePalette,
  bottom?: boolean,
): DataScriptChartOption["legend"] {
  if (!showLegend) {
    return { show: false };
  }
  return {
    show: true,
    type: "scroll",
    left: 16,
    right: 16,
    ...(bottom ? { bottom: 8 } : { top: hasTitle ? 36 : 12 }),
    itemWidth: 12,
    itemHeight: 8,
    itemGap: 14,
    textStyle: {
      color: palette.textSecondary,
      fontFamily: palette.fontSans,
      fontSize: 12,
    },
    pageTextStyle: {
      color: palette.textTertiary,
      fontFamily: palette.fontMono,
      fontSize: 11,
    },
    pageIconColor: palette.textSecondary,
    pageIconInactiveColor: palette.textDisabled,
    pageIconSize: 11,
  };
}

function buildBaseTooltip(palette: ChartThemePalette) {
  return {
    backgroundColor: palette.surfaceOverlay,
    borderColor: palette.borderDefault,
    borderWidth: 1,
    padding: [8, 10] as [number, number],
    confine: true,
    textStyle: {
      color: palette.textPrimary,
      fontFamily: palette.fontMono,
      fontSize: 12,
    },
  };
}

function computeGridTop(
  hasTitle: boolean,
  showLegend: boolean,
  hasTopAxisTitle: boolean,
): number {
  let top = 20;
  if (hasTitle && showLegend) {
    top = 68;
  } else if (hasTitle || showLegend) {
    top = 44;
  }
  // Reserve headroom for horizontal `yAxis.name` (`nameLocation: "end"`) so it never collides
  // with the chart title or legend and never clips at the left edge.
  return hasTopAxisTitle ? top + 20 : top;
}

function computeStacked100Bounds(
  specMin: number | undefined,
  specMax: number | undefined,
  hasNegative: boolean,
  hasPositive: boolean,
): { min: number | undefined; max: number | undefined } {
  const defaultMin = hasNegative ? (hasPositive ? undefined : -100) : 0;
  const defaultMax = hasPositive ? 100 : hasNegative ? 0 : 100;
  return {
    min: specMin ?? defaultMin,
    max: specMax ?? defaultMax,
  };
}

function buildCardResult(
  spec: RenderSpec,
  store: ArrowResultStore,
): ChartBuildResult {
  if (store.totalRows === 0) {
    return {
      kind: "degraded",
      reason: "empty",
      title: "No rows to display.",
      description:
        "This query returned 0 rows. Switch to Table view to inspect the columns.",
    };
  }

  const colNames =
    spec.y && spec.y.length > 0
      ? spec.y
      : store.columns.map((c) => c.name);

  const items: KpiCardItem[] = [];
  for (const colName of colNames) {
    const colIdx = findColumnIndex(store.columns, colName);
    if (colIdx < 0) {
      continue;
    }
    const col = store.columns[colIdx]!;
    const arrowField = store.arrowFields[colIdx];
    const formatted = formatStoreCell(store, 0, colIdx);
    items.push({
      columnName: col.name,
      columnType: col.type,
      typeGlyph: typeGlyphForColumn(col, arrowField),
      isNumeric: isNumericColumn(col, arrowField),
      isNull: formatted.isNull,
      display: formatted.display,
      fullText: formatted.fullText,
    });
  }

  if (items.length === 0) {
    return {
      kind: "degraded",
      reason: "missing-column",
      title: "No columns available for KPI card.",
      description:
        "The chart specification did not match any columns in the query result.",
    };
  }

  return {
    kind: "card",
    title: spec.title,
    items,
    totalRows: store.totalRows,
  };
}

interface ContinuousSeriesBucket {
  readonly label: string;
  readonly yColName: string;
  readonly points: Array<[number, number | null]>;
}

function buildContinuousCartesianChart(
  spec: RenderSpec,
  store: ArrowResultStore,
  palette: ChartThemePalette,
  wheelZoom: "ctrl" | "always",
): ChartBuildResult {
  const xColIndex = findColumnIndex(store.columns, spec.x);
  if (xColIndex < 0) {
    return {
      kind: "degraded",
      reason: "missing-column",
      title: "Cannot draw chart.",
      description: `Missing x-axis column \`${spec.x ?? ""}\` in result schema.`,
    };
  }

  const yNames = spec.y ?? [];
  if (yNames.length === 0) {
    return {
      kind: "degraded",
      reason: "missing-column",
      title: "Cannot draw chart.",
      description: "Chart specification has no y-axis columns.",
    };
  }
  const yColIndices: number[] = [];
  for (const yName of yNames) {
    const idx = findColumnIndex(store.columns, yName);
    if (idx < 0) {
      return {
        kind: "degraded",
        reason: "missing-column",
        title: "Cannot draw chart.",
        description: `Missing y-axis column \`${yName}\` in result schema.`,
      };
    }
    yColIndices.push(idx);
  }

  const seriesNames = spec.series ?? [];
  const seriesColIndices: number[] = [];
  for (const sName of seriesNames) {
    const idx = findColumnIndex(store.columns, sName);
    if (idx < 0) {
      return {
        kind: "degraded",
        reason: "missing-column",
        title: "Cannot draw chart.",
        description: `Missing series column \`${sName}\` in result schema.`,
      };
    }
    seriesColIndices.push(idx);
  }

  if (store.totalRows === 0) {
    return {
      kind: "degraded",
      reason: "empty",
      title: "No rows to chart.",
      description:
        "This query returned 0 rows. Switch to Table view to inspect the schema.",
    };
  }

  const isTimeX =
    spec.kind === "timechart" || isDatetimeColumn(store, xColIndex);
  const hasSeriesCols = seriesColIndices.length > 0;
  const seriesBuckets = new Map<string, ContinuousSeriesBucket>();
  let nonNullPointCount = 0;
  let sawUnplottableX = false;
  let sawUnplottableY = false;

  for (let row = 0; row < store.totalRows; row += 1) {
    const xVal = isTimeX
      ? extractChartTimestampMs(store, row, xColIndex)
      : extractChartNumber(store, row, xColIndex);
    if (xVal === null) {
      const rawX = getSortableCellValue(store, row, xColIndex);
      if (
        rawX !== null &&
        rawX !== undefined &&
        (isTimeX
          ? typeof rawX !== "bigint" &&
            typeof rawX !== "number" &&
            !(rawX instanceof Date)
          : typeof rawX !== "number" && typeof rawX !== "bigint")
      ) {
        sawUnplottableX = true;
      }
      continue;
    }
    const group = buildSeriesGroupWithKey(store, row, seriesColIndices);

    for (let yi = 0; yi < yColIndices.length; yi += 1) {
      const yColIdx = yColIndices[yi]!;
      const yColName = yNames[yi]!;
      const mapKey = `${group.key}\u001e${yi}`;
      const seriesLabel = formatSeriesDisplayName(
        group.label,
        yColName,
        hasSeriesCols,
        yNames.length,
      );

      let bucket = seriesBuckets.get(mapKey);
      if (!bucket) {
        if (seriesBuckets.size >= MAX_CHART_SERIES) {
          return {
            kind: "degraded",
            reason: "too-many-series",
            title: "Too many series to chart.",
            description: `This result exceeds the ${MAX_CHART_SERIES}-series limit. Filter or summarize into fewer groups, or switch to Table view.`,
          };
        }
        bucket = { label: seriesLabel, yColName, points: [] };
        seriesBuckets.set(mapKey, bucket);
      }

      const yVal = extractChartNumber(store, row, yColIdx);
      if (yVal !== null) {
        nonNullPointCount += 1;
      } else {
        const rawY = getSortableCellValue(store, row, yColIdx);
        if (
          rawY !== null &&
          rawY !== undefined &&
          typeof rawY !== "number" &&
          typeof rawY !== "bigint"
        ) {
          sawUnplottableY = true;
        }
      }
      bucket.points.push([xVal, yVal]);
    }
  }

  if (nonNullPointCount === 0) {
    if (sawUnplottableX) {
      return {
        kind: "degraded",
        reason: "unplottable-column",
        title: "Cannot plot x-axis column.",
        description: `Column \`${spec.x ?? ""}\` does not contain ${isTimeX ? "datetime" : "numeric"} values that can be plotted on this chart. Switch to Table view to inspect the raw rows.`,
      };
    }
    if (sawUnplottableY) {
      return {
        kind: "degraded",
        reason: "unplottable-column",
        title: "Cannot plot y-axis column.",
        description:
          "The plotted y-axis columns do not contain numeric values. Switch to Table view to inspect the raw rows.",
      };
    }
    return {
      kind: "degraded",
      reason: "all-null",
      title: "No plottable values.",
      description:
        "Every plotted x or y value is NULL or non-finite. Switch to Table view to inspect the raw rows.",
    };
  }

  const isArea = spec.kind === "areachart";
  const isScatter = spec.kind === "scatterchart";
  const isStacked =
    isArea && (spec.stacking === "stacked" || spec.stacking === "stacked100");
  const isStacked100 = isArea && spec.stacking === "stacked100";

  const buckets = [...seriesBuckets.values()];
  const uniqueSeriesNames = disambiguateDisplayNames(
    buckets.map((b) => b.label),
  );

  // Sort x ascending for time/line/area charts so lines never zig-zag across out-of-order rows.
  if (!isScatter) {
    for (const bucket of buckets) {
      bucket.points.sort((a, b) => a[0] - b[0]);
    }
  }

  let hasNegativeStacked100 = false;
  let hasPositiveStacked100 = false;
  let seriesOptions: Array<LineSeriesOption | ScatterSeriesOption>;

  if (isStacked) {
    // Align all stacked area series onto the sorted union of x values so ECharts stacks cleanly.
    // Guard `series × distinct x` before materializing the dense matrix so high-series × high-x
    // results degrade immediately instead of allocating millions of points.
    const maxDistinctX = Math.floor(
      MAX_CHART_MATRIX_POINTS / Math.max(1, buckets.length),
    );
    const xSet = new Set<number>();
    for (const bucket of buckets) {
      for (const [x] of bucket.points) {
        xSet.add(x);
        if (xSet.size > maxDistinctX) {
          return {
            kind: "degraded",
            reason: "too-many-points",
            title: "Too many stacked points to chart.",
            description: `Aligning ${buckets.length.toLocaleString("en-US")} series across this many x-axis values exceeds the ${MAX_CHART_MATRIX_POINTS.toLocaleString("en-US")}-point limit. Summarize into coarser bins or fewer series, or switch to Table view.`,
          };
        }
      }
    }
    const sortedXs = [...xSet].sort((a, b) => a - b);

    // Map each series onto sortedXs; sum duplicate non-null (series, x) values if any occur.
    // Keep `null` distinct from `0` so tooltips can show `NULL` while ECharts plots 0 for stacking.
    const alignedRaw: Array<Array<number | null>> = buckets.map((bucket) => {
      const byX = new Map<number, number | null>();
      for (const [x, y] of bucket.points) {
        if (y === null) {
          if (!byX.has(x)) {
            byX.set(x, null);
          }
        } else {
          const prev = byX.get(x);
          byX.set(x, prev === null || prev === undefined ? y : prev + y);
        }
      }
      return sortedXs.map((x) => byX.get(x) ?? null);
    });

    const totalsByX = isStacked100
      ? sortedXs.map((_, xi) => {
          let sum = 0;
          for (const row of alignedRaw) {
            const v = row[xi];
            if (v !== null && v !== undefined) {
              sum += Math.abs(v);
              if (v < 0) hasNegativeStacked100 = true;
              if (v > 0) hasPositiveStacked100 = true;
            }
          }
          return sum;
        })
      : null;

    seriesOptions = buckets.map((_bucket, sIdx) => {
      const rawRow = alignedRaw[sIdx]!;
      const data = sortedXs.map((x, xi): [number, number, number | null] => {
        const rawVal = rawRow[xi] ?? null;
        const numericRaw = rawVal ?? 0;
        if (isStacked100) {
          const denom = totalsByX![xi]!;
          const pct = denom > 0 ? (numericRaw / denom) * 100 : 0;
          return [x, pct, rawVal];
        }
        return [x, numericRaw, rawVal];
      });
      return {
        name: uniqueSeriesNames[sIdx]!,
        type: "line",
        stack: "total",
        showSymbol: data.length <= 16,
        symbol: "circle",
        symbolSize: 4,
        lineStyle: { width: 1.75 },
        areaStyle: { opacity: 0.32 },
        emphasis: { focus: "series" },
        encode: { x: 0, y: 1 },
        data,
      } satisfies LineSeriesOption;
    });
  } else if (isScatter) {
    seriesOptions = buckets.map((bucket, sIdx) => {
      const cleanPts = bucket.points.filter(
        (p): p is [number, number] => p[1] !== null,
      );
      return {
        name: uniqueSeriesNames[sIdx]!,
        type: "scatter",
        large: true,
        largeThreshold: 2_000,
        symbolSize: cleanPts.length > 500 ? 5 : 7,
        itemStyle: { opacity: 0.85 },
        emphasis: { focus: "series" },
        data: cleanPts,
      } satisfies ScatterSeriesOption;
    });
  } else {
    seriesOptions = buckets.map((bucket, sIdx) => ({
      name: uniqueSeriesNames[sIdx]!,
      type: "line",
      showSymbol: bucket.points.length <= 20,
      symbol: "circle",
      symbolSize: 4,
      lineStyle: { width: 1.75 },
      ...(bucket.points.length > 2_000 ? { sampling: "lttb" as const } : {}),
      ...(isArea ? { areaStyle: { opacity: 0.2 } } : {}),
      emphasis: { focus: "series" },
      data: bucket.points,
    }));
  }

  const hasTitle = Boolean(spec.title && spec.title.trim().length > 0);
  const showLegend = spec.legend !== "hidden";
  const hasYTitle = Boolean(spec.ytitle && spec.ytitle.trim().length > 0);
  const hasXTitle = Boolean(spec.xtitle && spec.xtitle.trim().length > 0);
  const gridTop = computeGridTop(hasTitle, showLegend, hasYTitle);
  const yBounds = isStacked100
    ? computeStacked100Bounds(
        spec.ymin,
        spec.ymax,
        hasNegativeStacked100,
        hasPositiveStacked100,
      )
    : { min: spec.ymin, max: spec.ymax };

  const option: DataScriptChartOption = {
    animation: false,
    useUTC: true,
    backgroundColor: "transparent",
    color: [...palette.vizColors],
    title: buildTitleOption(spec.title, palette),
    legend: buildLegendOption(showLegend, hasTitle, palette),
    tooltip: {
      ...buildBaseTooltip(palette),
      trigger: isScatter ? "item" : "axis",
      axisPointer: isScatter
        ? {
            type: "cross",
            lineStyle: { color: palette.borderStrong, width: 1 },
            crossStyle: { color: palette.borderStrong, width: 1 },
          }
        : {
            type: "line",
            lineStyle: { color: palette.borderStrong, width: 1 },
          },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const first = list[0] as
          | {
              seriesName?: string;
              seriesIndex?: number;
              value?: unknown;
              marker?: string;
              axisValue?: number;
            }
          | undefined;
        if (!first) {
          return "";
        }
        if (isScatter) {
          const tuple = Array.isArray(first.value) ? first.value : [];
          const xVal = tuple[0];
          const yVal = tuple[1];
          const xLabel =
            typeof xVal === "number"
              ? isTimeX
                ? formatUtcTimestampTooltip(xVal)
                : formatTooltipNumber(xVal)
              : String(xVal ?? "");
          const yLabel =
            typeof yVal === "number"
              ? formatTooltipNumber(yVal)
              : String(yVal ?? "");
          const bucketYName =
            typeof first.seriesIndex === "number"
              ? buckets[first.seriesIndex]?.yColName
              : undefined;
          const xHeading = escapeHtml(spec.xtitle || spec.x || "x");
          const yHeading = escapeHtml(
            spec.ytitle || bucketYName || yNames[0] || "y",
          );
          return [
            `<div style="font-weight:600;margin-bottom:4px">${first.marker ?? ""}${escapeHtml(first.seriesName ?? "")}</div>`,
            `<div>${xHeading}: ${escapeHtml(xLabel)}</div>`,
            `<div>${yHeading}: ${escapeHtml(yLabel)}</div>`,
          ].join("");
        }

        const rawAxis =
          typeof first.axisValue === "number"
            ? first.axisValue
            : Array.isArray(first.value) && typeof first.value[0] === "number"
              ? first.value[0]
              : null;
        const header =
          rawAxis !== null
            ? isTimeX
              ? formatUtcTimestampTooltip(rawAxis)
              : formatTooltipNumber(rawAxis)
            : "";

        const rows = list.map((item) => {
          const entry = item as {
            seriesName?: string;
            value?: unknown;
            marker?: string;
          };
          const tuple = Array.isArray(entry.value) ? entry.value : [];
          const yVal = tuple[1];
          const rawVal = tuple[2];
          let formattedVal: string;
          if (isStacked) {
            if (rawVal === null || rawVal === undefined) {
              formattedVal = "NULL";
            } else if (isStacked100 && typeof yVal === "number") {
              const pctStr = `${yVal.toFixed(1)}%`;
              formattedVal =
                typeof rawVal === "number"
                  ? `${pctStr} (${formatTooltipNumber(rawVal)})`
                  : pctStr;
            } else if (typeof rawVal === "number") {
              formattedVal = formatTooltipNumber(rawVal);
            } else {
              formattedVal = String(rawVal);
            }
          } else if (yVal === null || yVal === undefined) {
            formattedVal = "NULL";
          } else if (typeof yVal === "number") {
            formattedVal = formatTooltipNumber(yVal);
          } else {
            formattedVal = String(yVal);
          }
          return `<div style="display:flex;justify-content:space-between;gap:12px"><span>${entry.marker ?? ""}${escapeHtml(entry.seriesName ?? "")}</span><span style="font-weight:600">${escapeHtml(formattedVal)}</span></div>`;
        });
        return `<div style="margin-bottom:4px;color:${palette.textSecondary}">${escapeHtml(header)}</div>${rows.join("")}`;
      },
    },
    grid: {
      top: gridTop,
      left: 16,
      right: 20,
      bottom: hasXTitle ? 38 : 16,
      containLabel: true,
    },
    xAxis: {
      type: isTimeX ? "time" : "value",
      scale: !isTimeX,
      name: spec.xtitle,
      nameLocation: "middle",
      nameGap: 26,
      nameTextStyle: {
        color: palette.textSecondary,
        fontFamily: palette.fontSans,
        fontSize: 11,
      },
      axisLine: { lineStyle: { color: palette.borderStrong } },
      axisTick: { lineStyle: { color: palette.borderDefault } },
      axisLabel: {
        color: palette.textTertiary,
        fontFamily: palette.fontMono,
        fontSize: 11,
        hideOverlap: true,
      },
      splitLine: {
        show: isScatter,
        lineStyle: { color: palette.borderSubtle },
      },
    },
    yAxis: {
      type: "value",
      scale:
        isScatter && spec.ymin === undefined && spec.ymax === undefined,
      min: yBounds.min,
      max: yBounds.max,
      name: spec.ytitle,
      nameLocation: "end",
      nameGap: 10,
      nameTextStyle: {
        color: palette.textSecondary,
        fontFamily: palette.fontSans,
        fontSize: 11,
        align: "left",
      },
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: palette.textTertiary,
        fontFamily: palette.fontMono,
        fontSize: 11,
        formatter: isStacked100
          ? "{value}%"
          : (v: number) => formatAxisCompactNumber(v),
      },
      splitLine: { lineStyle: { color: palette.borderSubtle } },
    },
    dataZoom: isScatter
      ? [
          {
            type: "inside",
            xAxisIndex: 0,
            zoomOnMouseWheel: wheelZoom === "always" ? true : "ctrl",
            moveOnMouseWheel: false,
          },
          {
            type: "inside",
            yAxisIndex: 0,
            zoomOnMouseWheel: wheelZoom === "always" ? true : "ctrl",
            moveOnMouseWheel: false,
          },
        ]
      : [
          {
            type: "inside",
            xAxisIndex: 0,
            zoomOnMouseWheel: wheelZoom === "always" ? true : "ctrl",
            moveOnMouseWheel: false,
          },
        ],
    series: seriesOptions,
  };

  return {
    kind: "echarts",
    option,
    seriesCount: buckets.length,
    pointCount: nonNullPointCount,
    supportsZoom: true,
  };
}

interface CategorySeriesBucket {
  readonly label: string;
  readonly byCat: Map<number, number | null>;
}

function buildCategoryBarChart(
  spec: RenderSpec,
  store: ArrowResultStore,
  palette: ChartThemePalette,
  wheelZoom: "ctrl" | "always",
): ChartBuildResult {
  const isHorizontal = spec.kind === "barchart";
  const xColIndex = findColumnIndex(store.columns, spec.x);
  if (xColIndex < 0) {
    return {
      kind: "degraded",
      reason: "missing-column",
      title: "Cannot draw chart.",
      description: `Missing category column \`${spec.x ?? ""}\` in result schema.`,
    };
  }

  const yNames = spec.y ?? [];
  if (yNames.length === 0) {
    return {
      kind: "degraded",
      reason: "missing-column",
      title: "Cannot draw chart.",
      description: "Chart specification has no y-axis columns.",
    };
  }
  const yColIndices: number[] = [];
  for (const yName of yNames) {
    const idx = findColumnIndex(store.columns, yName);
    if (idx < 0) {
      return {
        kind: "degraded",
        reason: "missing-column",
        title: "Cannot draw chart.",
        description: `Missing value column \`${yName}\` in result schema.`,
      };
    }
    yColIndices.push(idx);
  }

  const seriesNames = spec.series ?? [];
  const seriesColIndices: number[] = [];
  for (const sName of seriesNames) {
    const idx = findColumnIndex(store.columns, sName);
    if (idx < 0) {
      return {
        kind: "degraded",
        reason: "missing-column",
        title: "Cannot draw chart.",
        description: `Missing series column \`${sName}\` in result schema.`,
      };
    }
    seriesColIndices.push(idx);
  }

  if (store.totalRows === 0) {
    return {
      kind: "degraded",
      reason: "empty",
      title: "No rows to chart.",
      description:
        "This query returned 0 rows. Switch to Table view to inspect the schema.",
    };
  }

  const hasSeriesCols = seriesColIndices.length > 0;
  if (!hasSeriesCols && yNames.length > MAX_CHART_SERIES) {
    return {
      kind: "degraded",
      reason: "too-many-series",
      title: "Too many series to chart.",
      description: `This result exceeds the ${MAX_CHART_SERIES}-series limit. Select fewer columns or switch to Table view.`,
    };
  }

  const isDatetimeX = isDatetimeColumn(store, xColIndex);
  const categoryEntries: CategoryEntry[] = [];
  const categoryIndex = new Map<string, number>();
  const seriesBuckets = new Map<string, CategorySeriesBucket>();
  let nonNullPointCount = 0;
  let sawUnplottableY = false;

  for (let row = 0; row < store.totalRows; row += 1) {
    const cat = extractCategoryWithKey(store, row, xColIndex);
    let catIdx = categoryIndex.get(cat.key);
    const isNewCategory = catIdx === undefined;
    const group = buildSeriesGroupWithKey(store, row, seriesColIndices);

    // Check series ceiling before category ceiling so high-cardinality series queries
    // report `too-many-series` even when each row also has a distinct category.
    const rowBuckets: CategorySeriesBucket[] = new Array(yColIndices.length);
    for (let yi = 0; yi < yColIndices.length; yi += 1) {
      const yColName = yNames[yi]!;
      const mapKey = `${group.key}\u001e${yi}`;
      let bucket = seriesBuckets.get(mapKey);
      if (!bucket) {
        if (seriesBuckets.size >= MAX_CHART_SERIES) {
          return {
            kind: "degraded",
            reason: "too-many-series",
            title: "Too many series to chart.",
            description: `This result exceeds the ${MAX_CHART_SERIES}-series limit. Filter or summarize into fewer groups, or switch to Table view.`,
          };
        }
        const seriesLabel = formatSeriesDisplayName(
          group.label,
          yColName,
          hasSeriesCols,
          yNames.length,
        );
        bucket = { label: seriesLabel, byCat: new Map<number, number | null>() };
        seriesBuckets.set(mapKey, bucket);
      }
      rowBuckets[yi] = bucket;
    }

    if (isNewCategory) {
      if (categoryEntries.length >= MAX_CHART_CATEGORIES) {
        return {
          kind: "degraded",
          reason: "too-many-categories",
          title: "Too many categories to chart.",
          description: `This result exceeds the ${MAX_CHART_CATEGORIES}-category limit. Filter, summarize, or take fewer categories, or switch to Table view.`,
        };
      }
      catIdx = categoryEntries.length;
      categoryIndex.set(cat.key, catIdx);
      categoryEntries.push({ label: cat.label, isNull: cat.isNull });
    }

    if (seriesBuckets.size * categoryEntries.length > MAX_CHART_MATRIX_POINTS) {
      return {
        kind: "degraded",
        reason: "too-many-points",
        title: "Too many bars to chart.",
        description: `Plotting ${seriesBuckets.size.toLocaleString("en-US")} series across ${categoryEntries.length.toLocaleString("en-US")} categories exceeds the ${MAX_CHART_MATRIX_POINTS.toLocaleString("en-US")}-bar limit. Filter or summarize further, or switch to Table view.`,
      };
    }

    for (let yi = 0; yi < yColIndices.length; yi += 1) {
      const yColIdx = yColIndices[yi]!;
      const bucket = rowBuckets[yi]!;
      const val = extractChartNumber(store, row, yColIdx);
      if (val === null) {
        const rawY = getSortableCellValue(store, row, yColIdx);
        if (
          rawY !== null &&
          rawY !== undefined &&
          typeof rawY !== "number" &&
          typeof rawY !== "bigint"
        ) {
          sawUnplottableY = true;
        }
        // Never overwrite an existing numeric value with `null`.
        if (!bucket.byCat.has(catIdx!)) {
          bucket.byCat.set(catIdx!, null);
        }
      } else {
        // Sum duplicate non-null (series, category) rows consistently whether or not `series` is set.
        const prev = bucket.byCat.get(catIdx!);
        bucket.byCat.set(
          catIdx!,
          prev === null || prev === undefined ? val : prev + val,
        );
      }
    }
  }

  const categoryTooltips = categoryEntries.map((c) => c.label);
  const categories = isDatetimeX
    ? shortenDatetimeCategoryLabels(categoryEntries)
    : categoryTooltips;

  const bucketList = [...seriesBuckets.values()];
  const uniqueSeriesNames = disambiguateDisplayNames(
    bucketList.map((b) => b.label),
  );
  const seriesEntries = bucketList.map((bucket, idx) => {
    const values = categories.map((_, catIdx) => {
      const v = bucket.byCat.get(catIdx) ?? null;
      if (v !== null) {
        nonNullPointCount += 1;
      }
      return v;
    });
    return { name: uniqueSeriesNames[idx]!, values };
  });

  if (nonNullPointCount === 0) {
    if (sawUnplottableY) {
      return {
        kind: "degraded",
        reason: "unplottable-column",
        title: "Cannot plot value column.",
        description:
          "The plotted value columns do not contain numeric values. Switch to Table view to inspect the raw rows.",
      };
    }
    return {
      kind: "degraded",
      reason: "all-null",
      title: "No plottable values.",
      description:
        "Every plotted value is NULL or non-finite. Switch to Table view to inspect the raw rows.",
    };
  }

  const isStacked =
    spec.stacking === "stacked" || spec.stacking === "stacked100";
  const isStacked100 = spec.stacking === "stacked100";

  let hasNegativeStacked100 = false;
  let hasPositiveStacked100 = false;

  const totalsByCat = isStacked100
    ? categories.map((_, ci) => {
        let sum = 0;
        for (const s of seriesEntries) {
          const v = s.values[ci];
          if (v !== null && v !== undefined) {
            sum += Math.abs(v);
            if (v < 0) hasNegativeStacked100 = true;
            if (v > 0) hasPositiveStacked100 = true;
          }
        }
        return sum;
      })
    : null;

  const rawBySeriesAndCat = isStacked100
    ? seriesEntries.map((s) => s.values)
    : null;

  const positiveRadius = isHorizontal ? [0, 2, 2, 0] : [2, 2, 0, 0];
  const negativeRadius = isHorizontal ? [2, 0, 0, 2] : [0, 0, 2, 2];

  const barSeries: BarSeriesOption[] = seriesEntries.map((entry) => ({
    name: entry.name,
    type: "bar",
    stack: isStacked ? "total" : undefined,
    barMaxWidth: 44,
    itemStyle: {
      borderRadius: isStacked ? 0 : positiveRadius,
    },
    emphasis: { focus: "series" },
    data: entry.values.map((v, ci) => {
      if (v === null) {
        return null;
      }
      const plotted = isStacked100
        ? totalsByCat![ci]! > 0
          ? (v / totalsByCat![ci]!) * 100
          : 0
        : v;
      if (!isStacked && plotted < 0) {
        return {
          value: plotted,
          itemStyle: { borderRadius: negativeRadius },
        };
      }
      return plotted;
    }),
  }));

  const hasTitle = Boolean(spec.title && spec.title.trim().length > 0);
  const showLegend = spec.legend !== "hidden";
  const leftAxisTitle = isHorizontal ? spec.xtitle : spec.ytitle;
  const bottomAxisTitle = isHorizontal ? spec.ytitle : spec.xtitle;
  const hasLeftAxisTitle = Boolean(
    leftAxisTitle && leftAxisTitle.trim().length > 0,
  );
  const hasBottomAxisTitle = Boolean(
    bottomAxisTitle && bottomAxisTitle.trim().length > 0,
  );
  const gridTop = computeGridTop(hasTitle, showLegend, hasLeftAxisTitle);
  const valueBounds = isStacked100
    ? computeStacked100Bounds(
        spec.ymin,
        spec.ymax,
        hasNegativeStacked100,
        hasPositiveStacked100,
      )
    : { min: spec.ymin, max: spec.ymax };

  const categoryAxis = {
    type: "category" as const,
    data: categories,
    inverse: isHorizontal,
    name: spec.xtitle,
    // With `inverse: true` on horizontal barchart, `"start"` sits cleanly at the top of the axis.
    nameLocation: isHorizontal ? ("start" as const) : ("middle" as const),
    nameGap: isHorizontal ? 10 : 26,
    nameTextStyle: {
      color: palette.textSecondary,
      fontFamily: palette.fontSans,
      fontSize: 11,
      ...(isHorizontal ? { align: "right" as const } : {}),
    },
    axisLine: { lineStyle: { color: palette.borderStrong } },
    axisTick: { show: false },
    axisLabel: {
      color: palette.textTertiary,
      fontFamily: isDatetimeX ? palette.fontMono : palette.fontSans,
      fontSize: 11,
      width: isHorizontal || isDatetimeX ? 120 : 96,
      overflow: "truncate" as const,
    },
  };

  const valueAxis = {
    type: "value" as const,
    min: valueBounds.min,
    max: valueBounds.max,
    name: spec.ytitle,
    nameLocation: isHorizontal ? ("middle" as const) : ("end" as const),
    nameGap: isHorizontal ? 26 : 10,
    nameTextStyle: {
      color: palette.textSecondary,
      fontFamily: palette.fontSans,
      fontSize: 11,
      ...(!isHorizontal ? { align: "left" as const } : {}),
    },
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: {
      color: palette.textTertiary,
      fontFamily: palette.fontMono,
      fontSize: 11,
      formatter: isStacked100
        ? "{value}%"
        : (v: number) => formatAxisCompactNumber(v),
    },
    splitLine: { lineStyle: { color: palette.borderSubtle } },
  };

  const option: DataScriptChartOption = {
    animation: false,
    useUTC: true,
    backgroundColor: "transparent",
    color: [...palette.vizColors],
    title: buildTitleOption(spec.title, palette),
    legend: buildLegendOption(showLegend, hasTitle, palette),
    tooltip: {
      ...buildBaseTooltip(palette),
      trigger: "axis",
      axisPointer: {
        type: "shadow",
        shadowStyle: { color: palette.accentFill },
      },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const first = list[0] as
          | { axisValueLabel?: string; dataIndex?: number }
          | undefined;
        if (!first) {
          return "";
        }
        const catIdx = first.dataIndex ?? -1;
        const header =
          (isDatetimeX && catIdx >= 0 && catIdx < categoryTooltips.length
            ? categoryTooltips[catIdx]
            : undefined) ??
          first.axisValueLabel ??
          "";
        const rows = list.map((item) => {
          const entry = item as {
            seriesName?: string;
            seriesIndex?: number;
            value?: unknown;
            marker?: string;
          };
          const rawEntryVal =
            typeof entry.value === "object" &&
            entry.value !== null &&
            "value" in entry.value
              ? (entry.value as { value?: unknown }).value
              : entry.value;
          let formattedVal: string;
          if (rawEntryVal === null || rawEntryVal === undefined) {
            formattedVal = "NULL";
          } else if (isStacked100 && typeof rawEntryVal === "number") {
            const rawVal =
              entry.seriesIndex !== undefined && catIdx >= 0
                ? rawBySeriesAndCat?.[entry.seriesIndex]?.[catIdx]
                : null;
            const pctStr = `${rawEntryVal.toFixed(1)}%`;
            formattedVal =
              typeof rawVal === "number"
                ? `${pctStr} (${formatTooltipNumber(rawVal)})`
                : pctStr;
          } else if (typeof rawEntryVal === "number") {
            formattedVal = formatTooltipNumber(rawEntryVal);
          } else {
            formattedVal = String(rawEntryVal);
          }
          return `<div style="display:flex;justify-content:space-between;gap:12px"><span>${entry.marker ?? ""}${escapeHtml(entry.seriesName ?? "")}</span><span style="font-weight:600">${escapeHtml(formattedVal)}</span></div>`;
        });
        return `<div style="margin-bottom:4px;color:${palette.textSecondary}">${escapeHtml(header)}</div>${rows.join("")}`;
      },
    },
    grid: {
      top: gridTop,
      left: 16,
      right: 20,
      bottom: hasBottomAxisTitle ? 38 : 16,
      containLabel: true,
    },
    xAxis: isHorizontal ? valueAxis : categoryAxis,
    yAxis: isHorizontal ? categoryAxis : valueAxis,
    dataZoom: [
      {
        type: "inside",
        ...(isHorizontal ? { yAxisIndex: 0 } : { xAxisIndex: 0 }),
        zoomOnMouseWheel: wheelZoom === "always" ? true : "ctrl",
        moveOnMouseWheel: false,
      },
    ],
    series: barSeries,
  };

  return {
    kind: "echarts",
    option,
    seriesCount: seriesEntries.length,
    pointCount: nonNullPointCount,
    supportsZoom: true,
  };
}

function buildPieChart(
  spec: RenderSpec,
  store: ArrowResultStore,
  palette: ChartThemePalette,
): ChartBuildResult {
  const xColIndex = findColumnIndex(store.columns, spec.x);
  const yColName = spec.y?.[0];
  const yColIndex = findColumnIndex(store.columns, yColName);

  if (xColIndex < 0 || yColIndex < 0) {
    return {
      kind: "degraded",
      reason: "missing-column",
      title: "Cannot draw pie chart.",
      description: `Missing slice label or value column in result schema.`,
    };
  }

  if (store.totalRows === 0) {
    return {
      kind: "degraded",
      reason: "empty",
      title: "No rows to chart.",
      description:
        "This query returned 0 rows. Switch to Table view to inspect the schema.",
    };
  }

  const isDatetimeX = isDatetimeColumn(store, xColIndex);
  const slices: Array<{ name: string; isNull: boolean; value: number }> = [];
  const sliceIndex = new Map<string, number>();
  let positiveTotal = 0;
  let sawUnplottableY = false;

  for (let row = 0; row < store.totalRows; row += 1) {
    const val = extractChartNumber(store, row, yColIndex);
    if (val === null) {
      const rawY = getSortableCellValue(store, row, yColIndex);
      if (
        rawY !== null &&
        rawY !== undefined &&
        typeof rawY !== "number" &&
        typeof rawY !== "bigint"
      ) {
        sawUnplottableY = true;
      }
      continue;
    }
    if (val < 0) {
      return {
        kind: "degraded",
        reason: "invalid-pie-values",
        title: "Pie chart cannot plot negative values.",
        description:
          "At least one row has a negative value. Switch to Table view or render as a bar or column chart.",
      };
    }
    const cat = extractCategoryWithKey(store, row, xColIndex);
    const existingIdx = sliceIndex.get(cat.key);
    if (existingIdx !== undefined) {
      // Sum duplicate category labels into a single slice (consistent with barchart/columnchart).
      slices[existingIdx]!.value += val;
    } else {
      if (slices.length >= MAX_PIE_SLICES) {
        return {
          kind: "degraded",
          reason: "too-many-slices",
          title: "Too many slices to chart.",
          description: `This result exceeds the ${MAX_PIE_SLICES}-slice limit for pie charts. Group into fewer categories or switch to Table view.`,
        };
      }
      sliceIndex.set(cat.key, slices.length);
      slices.push({
        name: cat.label,
        isNull: cat.isNull,
        value: val,
      });
    }
    positiveTotal += val;
  }

  if (slices.length === 0 || positiveTotal === 0) {
    if (slices.length === 0 && sawUnplottableY) {
      return {
        kind: "degraded",
        reason: "unplottable-column",
        title: "Cannot plot value column.",
        description:
          "The pie value column does not contain numeric values. Switch to Table view to inspect the raw rows.",
      };
    }
    return {
      kind: "degraded",
      reason: "all-null",
      title: "No plottable slices.",
      description:
        "All slice values are NULL or zero. Switch to Table view to inspect the rows.",
    };
  }

  const sliceTooltipNames = isDatetimeX ? slices.map((s) => s.name) : null;
  const rawDisplayNames = isDatetimeX
    ? shortenDatetimeCategoryLabels(
        slices.map((s) => ({ label: s.name, isNull: s.isNull })),
      )
    : slices.map((s) => s.name);
  const uniqueSliceNames = disambiguateDisplayNames(rawDisplayNames);
  const tooltipNameBySliceName = sliceTooltipNames
    ? new Map(
        uniqueSliceNames.map((displayName, idx) => [
          displayName,
          sliceTooltipNames[idx]!,
        ]),
      )
    : null;
  const namedSlices = slices.map((slice, idx) => ({
    name: uniqueSliceNames[idx]!,
    value: slice.value,
  }));

  const hasTitle = Boolean(spec.title && spec.title.trim().length > 0);
  const showLegend = spec.legend !== "hidden";
  const pieSeries: PieSeriesOption = {
    name: spec.ytitle || yColName || "Value",
    type: "pie",
    radius: ["0%", "64%"],
    center: [
      "50%",
      hasTitle ? (showLegend ? "52%" : "55%") : showLegend ? "46%" : "50%",
    ],
    avoidLabelOverlap: true,
    itemStyle: {
      borderColor: palette.surfaceRaised,
      borderWidth: 1.5,
    },
    label: {
      show: namedSlices.length <= 12,
      color: palette.textSecondary,
      fontFamily: palette.fontSans,
      fontSize: 12,
      width: 140,
      overflow: "truncate",
      formatter: "{b}: {d}%",
    },
    labelLine: {
      show: namedSlices.length <= 12,
      lineStyle: { color: palette.borderStrong },
    },
    emphasis: {
      itemStyle: {
        borderColor: palette.textPrimary,
        borderWidth: 1.5,
      },
    },
    data: namedSlices,
  };

  const option: DataScriptChartOption = {
    animation: false,
    useUTC: true,
    backgroundColor: "transparent",
    color: [...palette.vizColors],
    title: buildTitleOption(spec.title, palette),
    legend: buildLegendOption(showLegend, hasTitle, palette, true),
    tooltip: {
      ...buildBaseTooltip(palette),
      trigger: "item",
      formatter: (param: unknown) => {
        const entry = param as {
          name?: string;
          dataIndex?: number;
          value?: number;
          percent?: number;
          marker?: string;
        };
        const tooltipCategory =
          (sliceTooltipNames &&
          typeof entry.dataIndex === "number" &&
          entry.dataIndex >= 0 &&
          entry.dataIndex < sliceTooltipNames.length
            ? sliceTooltipNames[entry.dataIndex]
            : undefined) ??
          (tooltipNameBySliceName && entry.name !== undefined
            ? tooltipNameBySliceName.get(entry.name)
            : undefined) ??
          entry.name ??
          "";
        const categoryLabel = spec.xtitle
          ? `${escapeHtml(spec.xtitle)}: ${escapeHtml(tooltipCategory)}`
          : escapeHtml(tooltipCategory);
        const valueLabel = spec.ytitle
          ? `${escapeHtml(spec.ytitle)}: `
          : "";
        const num =
          typeof entry.value === "number"
            ? formatTooltipNumber(entry.value)
            : String(entry.value ?? "");
        const pct =
          typeof entry.percent === "number" ? ` (${entry.percent}%)` : "";
        return [
          `<div style="margin-bottom:4px;color:${palette.textSecondary}">${entry.marker ?? ""}${categoryLabel}</div>`,
          `<div style="font-weight:600">${valueLabel}${escapeHtml(num)}${escapeHtml(pct)}</div>`,
        ].join("");
      },
    },
    series: [pieSeries],
  };

  return {
    kind: "echarts",
    option,
    seriesCount: 1,
    pointCount: slices.length,
    supportsZoom: false,
  };
}

/**
 * Pure mapping from a compiler-resolved `RenderSpec` + `ArrowResultStore` + theme palette into
 * either an Apache ECharts option, a KPI `card` payload, a `table` pass-through, or a graceful
 * degradation notice (M4-03, LANGUAGE.md §6, D-047, D-063).
 */
export function buildChartFromRenderSpec(
  spec: RenderSpec,
  store: ArrowResultStore,
  palette: ChartThemePalette,
  options?: ChartBuildOptions,
): ChartBuildResult {
  const wheelZoom = options?.wheelZoom ?? "ctrl";
  switch (spec.kind) {
    case "table":
      return { kind: "table", title: spec.title };
    case "card":
      return buildCardResult(spec, store);
    case "timechart":
    case "linechart":
    case "areachart":
    case "scatterchart":
      return buildContinuousCartesianChart(spec, store, palette, wheelZoom);
    case "columnchart":
    case "barchart":
      return buildCategoryBarChart(spec, store, palette, wheelZoom);
    case "piechart":
      return buildPieChart(spec, store, palette);
    default: {
      // Forward-compatibility guard: `RenderSpec` is `#[non_exhaustive]` (ARCHITECTURE.md).
      const unknownKind: string = spec.kind;
      return {
        kind: "degraded",
        reason: "unsupported-kind",
        title: `Unsupported render kind \`${unknownKind}\`.`,
        description:
          "This version of the UI does not know how to draw that chart kind. Switch to Table view to inspect the data.",
      };
    }
  }
}
