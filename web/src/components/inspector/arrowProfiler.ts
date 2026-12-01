import { DataType, type Field } from "apache-arrow";
import type { SchemaColumn } from "../../runtime/types.ts";
import {
  formatArrowScalar,
  formatDecimalBigInt,
  formatEpochMicrosUtc,
  formatTimespanMicros,
  isDataNullAt,
  isDynamicJsonColumn,
  isNumericColumn,
  readDecimalBigInt,
  readDurationMicrosFromData,
  readTimestampMicrosFromData,
  typeGlyphForColumn,
  type ArrowResultStore,
} from "../results/arrowFormat.ts";

export const MAX_HISTOGRAM_BINS = 13;
export const APPROX_UNIQUE_THRESHOLD = 0.95;
const MAX_STACKED_TOP_VALUES = 4;
const MAX_EXPANDED_TOP_VALUES = 4;

export type ProfilerSortOrder = "default" | "name" | "nullPct" | "distinct";

export type ColumnProfileKind =
  | "numeric"
  | "datetime"
  | "timespan"
  | "categorical";

export interface HistogramBin {
  readonly count: number;
  /** Normalized height in `[0, 1]` relative to the tallest bin. */
  readonly heightRatio: number;
  readonly startLabel: string;
  readonly endLabel: string;
}

export interface ShareSegment {
  readonly label: string;
  /** Full uncollapsed value for tooltips. */
  readonly fullLabel: string;
  readonly count: number;
  /** Share of non-null rows in `[0, 1]`. */
  readonly shareOfNonNull: number;
  /** Share of all rows in `[0, 1]`. */
  readonly shareOfTotal: number;
  readonly isOthers: boolean;
}

export type DistributionSummary =
  | { readonly kind: "empty" }
  | { readonly kind: "all_null" }
  | {
      readonly kind: "single_value";
      /** Formatted display label without the `"all "` prefix (e.g. `EUR` or `42`). */
      readonly displayValue: string;
      /** Full uncollapsed string value for tooltips. */
      readonly fullValue: string;
      /** True for string values so the UI renders `all "EUR"` rather than `all EUR`. */
      readonly quoted: boolean;
    }
  | { readonly kind: "approx_unique" }
  | {
      readonly kind: "histogram";
      readonly bins: readonly HistogramBin[];
    }
  | {
      readonly kind: "stacked_shares";
      readonly segments: readonly ShareSegment[];
    };

export interface NumericProfileStats {
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly p50: number;
  readonly sum: number;
  readonly std: number;
  readonly minDisplay: string;
  readonly maxDisplay: string;
  readonly meanDisplay: string;
  readonly p50Display: string;
  readonly sumDisplay: string;
  readonly stdDisplay: string;
  readonly minFull: string;
  readonly maxFull: string;
  readonly meanFull: string;
  readonly p50Full: string;
  readonly sumFull: string;
  readonly stdFull: string;
  readonly nonFiniteCount: number;
}

export interface TemporalProfileStats {
  readonly minMicros: bigint;
  readonly maxMicros: bigint;
  readonly p50Micros: bigint;
  readonly meanMicros?: bigint;
  readonly spanMicros?: bigint;
  readonly minDisplay: string;
  readonly maxDisplay: string;
  readonly p50Display: string;
  readonly secondaryLabel: "span" | "mean";
  readonly secondaryDisplay: string;
  readonly minFull: string;
  readonly maxFull: string;
  readonly p50Full: string;
  readonly secondaryFull: string;
}

export interface TopValueItem {
  readonly value: string;
  /** Full uncollapsed value for tooltips. */
  readonly fullValue: string;
  readonly count: number;
  /** Percentage of total rows (`0..100`). */
  readonly pctOfTotal: number;
  /** Percentage of non-null rows (`0..100`). */
  readonly pctOfNonNull: number;
}

export interface TopValuesSummary {
  readonly items: readonly TopValueItem[];
  readonly othersDistinctCount: number;
  readonly othersRowCount: number;
  readonly othersPctOfTotal: number;
}

export interface ColumnProfile {
  readonly colIndex: number;
  readonly column: SchemaColumn;
  readonly glyph: string;
  readonly kind: ColumnProfileKind;
  readonly totalCount: number;
  readonly nullCount: number;
  readonly nonNullCount: number;
  /** Null percentage in `[0, 100]`. */
  readonly nullPct: number;
  readonly distinctCount: number;
  readonly distribution: DistributionSummary;
  readonly numericStats?: NumericProfileStats;
  readonly temporalStats?: TemporalProfileStats;
  readonly topValues?: TopValuesSummary;
}

export interface ResultProfile {
  readonly totalRows: number;
  readonly columnCount: number;
  readonly truncated: boolean;
  readonly rowLimit: number;
  /** Header row summary, e.g. `"4,589 rows"` or `"of first 10,000 rows"` (D-066). */
  readonly rowSummaryLabel: string;
  /** Footer summary, e.g. `"Computed over all 4,589 loaded rows"` or `"Computed over first 250 rows (truncated)"`. */
  readonly footerLabel: string;
  readonly columns: readonly ColumnProfile[];
}

export interface ProfileOptions {
  readonly truncated?: boolean;
  readonly rowLimit?: number;
}

/**
 * Formats the profiler header row summary using the run's actual `rowLimit` when truncated
 * (`WEB_UI.md §4.3`, D-066).
 */
export function formatProfileRowSummary(
  totalRows: number,
  truncated: boolean,
  rowLimit: number,
): string {
  if (truncated) {
    return `of first ${rowLimit.toLocaleString("en-US")} rows`;
  }
  return `${totalRows.toLocaleString("en-US")} ${totalRows === 1 ? "row" : "rows"}`;
}

/**
 * Formats the profiler pane footer summary (`DESIGN.md §6`, D-066).
 */
export function formatProfileFooter(
  totalRows: number,
  truncated: boolean,
  rowLimit: number,
): string {
  if (truncated) {
    return `Computed over first ${rowLimit.toLocaleString("en-US")} rows (truncated)`;
  }
  if (totalRows === 0) {
    return "No rows to profile";
  }
  return `Computed over all ${totalRows.toLocaleString("en-US")} loaded ${totalRows === 1 ? "row" : "rows"}`;
}

/**
 * Formats a distinct count for the 52px profiler column (`4,512`, `125K`, `1.5M`).
 */
export function formatCompactCount(n: number): string {
  if (n < 100_000) {
    return n.toLocaleString("en-US");
  }
  if (n < 999_500) {
    return `${Math.round(n / 1_000)}K`;
  }
  return `${(Math.round(n / 100_000) / 10).toFixed(1)}M`;
}

/**
 * Formats a null percentage for the 44px profiler column (`0%`, `<0.1%`, `0.4%`, `11.8%`, `100%`).
 */
export function formatNullPct(
  nullPct: number,
  nullCount: number,
  totalCount: number,
): string {
  if (nullCount === 0 || totalCount === 0) {
    return "0%";
  }
  if (nullCount >= totalCount) {
    return "100%";
  }
  if (nullPct < 0.1) {
    return "<0.1%";
  }
  if (nullPct >= 99.95) {
    return "99.9%";
  }
  return `${nullPct.toFixed(1).replace(/\.0$/, "")}%`;
}

/**
 * Formats a schema column list for the **Copy schema** button (`name: type` per line).
 */
export function formatSchemaAsText(columns: readonly SchemaColumn[]): string {
  return columns
    .map((col) =>
      col.arrowType
        ? `${col.name}: ${col.type} (arrow: ${col.arrowType})`
        : `${col.name}: ${col.type}`,
    )
    .join("\n");
}

function classifyColumnKind(
  col: SchemaColumn,
  arrowField?: Field,
): ColumnProfileKind {
  if (isDynamicJsonColumn(col, arrowField)) {
    return "categorical";
  }
  if (isNumericColumn(col, arrowField)) {
    return "numeric";
  }
  if (col.type === "datetime") {
    return "datetime";
  }
  if (col.type === "timespan") {
    return "timespan";
  }
  const dt = arrowField?.type;
  if (dt) {
    if (DataType.isTimestamp(dt) || DataType.isDate(dt)) {
      return "datetime";
    }
    if (DataType.isDuration(dt)) {
      return "timespan";
    }
  }
  return "categorical";
}

function isIntegerColumn(col: SchemaColumn, arrowField?: Field): boolean {
  if (col.type === "int" || col.type === "long") {
    return true;
  }
  return Boolean(arrowField?.type && DataType.isInt(arrowField.type));
}

function formatStatNumber(value: number, preferInteger: boolean): string {
  if (!Number.isFinite(value)) {
    return Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity";
  }
  const normalized = Object.is(value, -0) ? 0 : value;
  const abs = Math.abs(normalized);

  if (abs >= 1e15) {
    return normalized.toExponential(2);
  }
  if (abs >= 1e12) {
    return `${(normalized / 1e12).toFixed(1)}T`;
  }
  if (abs >= 1e9) {
    return `${(normalized / 1e9).toFixed(1)}B`;
  }
  if (abs >= 1e7) {
    return `${(normalized / 1e6).toFixed(1)}M`;
  }
  if (preferInteger && Number.isInteger(normalized)) {
    return normalized.toLocaleString("en-US");
  }
  if (abs === 0) {
    return "0";
  }
  if (abs < 0.005) {
    return normalized.toExponential(2);
  }
  return normalized.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatExactNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity";
  }
  return Object.is(value, -0)
    ? "0"
    : value.toLocaleString("en-US", {
        maximumFractionDigits: 6,
      });
}

function formatCompactDatetime(micros: bigint, dateOnly: boolean): string {
  const iso = formatEpochMicrosUtc(micros);
  if (dateOnly) {
    const tIdx = iso.indexOf("T");
    return tIdx >= 0 ? iso.slice(0, tIdx) : iso;
  }
  return iso.replace("T", " ").replace(/Z$/, "");
}

function buildHistogram(
  sortedValues: readonly number[],
  min: number,
  max: number,
  binCount: number,
  formatBound: (v: number) => string,
  discreteIntegers = false,
): HistogramBin[] {
  const count = Math.max(1, Math.min(MAX_HISTOGRAM_BINS, binCount));
  const counts = new Array<number>(count).fill(0);
  // Scale by 1/2 so `max - min` cannot overflow to `Infinity` on wide Float64 ranges (`[-1e308, 1e308]`).
  const halfMin = min / 2;
  const halfRange = max / 2 - halfMin;

  for (let i = 0; i < sortedValues.length; i += 1) {
    const v = sortedValues[i]!;
    let idx: number;
    if (discreteIntegers) {
      idx = Math.max(0, Math.min(count - 1, Math.round(v - min)));
    } else if (halfRange <= 0) {
      idx = 0;
    } else {
      const ratio = (v / 2 - halfMin) / halfRange;
      idx = Math.max(0, Math.min(count - 1, Math.floor(ratio * count)));
    }
    counts[idx]! += 1;
  }

  let maxCount = 0;
  for (let i = 0; i < count; i += 1) {
    if (counts[i]! > maxCount) {
      maxCount = counts[i]!;
    }
  }

  if (discreteIntegers) {
    return counts.map((c, i) => {
      const label = formatBound(min + i);
      return {
        count: c,
        heightRatio: maxCount > 0 ? c / maxCount : 0,
        startLabel: label,
        endLabel: label,
      };
    });
  }

  // Use convex interpolation `(min / count) * (count - i) + (max / count) * i` so bin
  // boundaries stay strictly inside `[min, max]` and never overflow on extreme finite floats.
  const minPerBin = min / count;
  const maxPerBin = max / count;
  const binBound = (i: number): number =>
    i === 0 ? min : i === count ? max : minPerBin * (count - i) + maxPerBin * i;
  return counts.map((c, i) => ({
    count: c,
    heightRatio: maxCount > 0 ? c / maxCount : 0,
    startLabel: formatBound(binBound(i)),
    endLabel: formatBound(binBound(i + 1)),
  }));
}

function buildTopValuesAndShares(
  freqMap: Map<string, number>,
  totalCount: number,
  nonNullCount: number,
  displayByKey?: ReadonlyMap<string, string>,
): {
  topValues: TopValuesSummary;
  segments: ShareSegment[];
} {
  const entries = Array.from(freqMap.entries()).sort((a, b) => {
    if (b[1] !== a[1]) {
      return b[1] - a[1];
    }
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });

  // If there are <= MAX_EXPANDED_TOP_VALUES + 1 distinct values (e.g. 5), show all 5 directly
  // instead of "4 + 1 other".
  const showCount =
    entries.length <= MAX_EXPANDED_TOP_VALUES + 1
      ? entries.length
      : MAX_EXPANDED_TOP_VALUES;

  const items: TopValueItem[] = entries
    .slice(0, showCount)
    .map(([fullValue, count]) => ({
      value: displayByKey?.get(fullValue) ?? fullValue,
      fullValue,
      count,
      pctOfTotal: totalCount > 0 ? (count / totalCount) * 100 : 0,
      pctOfNonNull: nonNullCount > 0 ? (count / nonNullCount) * 100 : 0,
    }));

  const othersEntries = entries.slice(showCount);
  let othersRowCount = 0;
  for (const [, count] of othersEntries) {
    othersRowCount += count;
  }

  const topValues: TopValuesSummary = {
    items,
    othersDistinctCount: othersEntries.length,
    othersRowCount,
    othersPctOfTotal: totalCount > 0 ? (othersRowCount / totalCount) * 100 : 0,
  };

  // Stacked share bar uses up to 4 top values + 1 "others" segment.
  const barShowCount =
    entries.length <= MAX_STACKED_TOP_VALUES + 1
      ? entries.length
      : MAX_STACKED_TOP_VALUES;
  const segments: ShareSegment[] = entries
    .slice(0, barShowCount)
    .map(([fullLabel, count]) => ({
      label: displayByKey?.get(fullLabel) ?? fullLabel,
      fullLabel,
      count,
      shareOfNonNull: nonNullCount > 0 ? count / nonNullCount : 0,
      shareOfTotal: totalCount > 0 ? count / totalCount : 0,
      isOthers: false,
    }));

  const barOthers = entries.slice(barShowCount);
  if (barOthers.length > 0) {
    let barOthersCount = 0;
    for (const [, count] of barOthers) {
      barOthersCount += count;
    }
    const othersLabel = `${barOthers.length.toLocaleString("en-US")} others`;
    segments.push({
      label: othersLabel,
      fullLabel: othersLabel,
      count: barOthersCount,
      shareOfNonNull: nonNullCount > 0 ? barOthersCount / nonNullCount : 0,
      shareOfTotal: totalCount > 0 ? barOthersCount / totalCount : 0,
      isOthers: true,
    });
  }

  return { topValues, segments };
}

function profileNumericColumn(
  store: ArrowResultStore,
  colIndex: number,
  col: SchemaColumn,
  arrowField: Field | undefined,
  glyph: string,
): ColumnProfile {
  const totalCount = store.totalRows;
  let nullCount = 0;
  let nonFiniteCount = 0;
  const valueCounts = new Map<string, number>();
  const finiteValues: number[] = [];
  let singleDisplay = "";
  let rawSum = 0;
  let minBigInt: bigint | null = null;
  let maxBigInt: bigint | null = null;
  let minDecimal: { unscaled: bigint; text: string } | null = null;
  let maxDecimal: { unscaled: bigint; text: string } | null = null;
  let allWholeNumbers = true;

  for (const chunk of store.chunks) {
    const colData = chunk.batch.data.children[colIndex];
    const vec = chunk.batch.getChildAt(colIndex);
    if (!colData || !vec) {
      nullCount += chunk.numRows;
      continue;
    }
    const isDecimal = DataType.isDecimal(colData.type);
    const decimalScale = isDecimal ? colData.type.scale : 0;
    const decimalMod =
      isDecimal && decimalScale > 0 ? 10n ** BigInt(decimalScale) : 1n;

    for (let r = 0; r < chunk.numRows; r += 1) {
      if (isDataNullAt(colData, r)) {
        nullCount += 1;
        continue;
      }
      const raw = vec.get(r);
      if (raw === null || raw === undefined) {
        nullCount += 1;
        continue;
      }

      let num: number;
      let key: string;
      if (isDecimal) {
        const unscaled = readDecimalBigInt(raw);
        if (unscaled === null) {
          nullCount += 1;
          continue;
        }
        key = formatDecimalBigInt(unscaled, decimalScale);
        num = Number(key);
        if (minDecimal === null || unscaled < minDecimal.unscaled) {
          minDecimal = { unscaled, text: key };
        }
        if (maxDecimal === null || unscaled > maxDecimal.unscaled) {
          maxDecimal = { unscaled, text: key };
        }
        if (decimalScale > 0 && unscaled % decimalMod !== 0n) {
          allWholeNumbers = false;
        }
      } else if (typeof raw === "bigint") {
        key = raw.toString();
        num = Number(raw);
        if (minBigInt === null || raw < minBigInt) {
          minBigInt = raw;
        }
        if (maxBigInt === null || raw > maxBigInt) {
          maxBigInt = raw;
        }
      } else if (typeof raw === "number") {
        num = Object.is(raw, -0) ? 0 : raw;
        key = Number.isNaN(num) ? "NaN" : String(num);
        if (!Number.isInteger(num)) {
          allWholeNumbers = false;
        }
      } else {
        num = Number(raw);
        key = String(raw);
        if (!Number.isInteger(num)) {
          allWholeNumbers = false;
        }
      }

      if (valueCounts.size === 0) {
        singleDisplay = key;
      }
      valueCounts.set(key, (valueCounts.get(key) ?? 0) + 1);

      if (Number.isFinite(num)) {
        finiteValues.push(num);
        rawSum += num;
      } else {
        nonFiniteCount += 1;
      }
    }
  }

  const nonNullCount = totalCount - nullCount;
  const nullPct = totalCount > 0 ? (nullCount / totalCount) * 100 : 0;
  const distinctCount = valueCounts.size;
  const intCol = isIntegerColumn(col, arrowField);

  let numericStats: NumericProfileStats | undefined;
  let topValues: TopValuesSummary | undefined;
  let distribution: DistributionSummary;

  if (totalCount === 0) {
    distribution = { kind: "empty" };
  } else if (nonNullCount === 0) {
    distribution = { kind: "all_null" };
  } else {
    if (finiteValues.length > 0) {
      finiteValues.sort((a, b) => a - b);
      const min = finiteValues[0]!;
      const max = finiteValues[finiteValues.length - 1]!;
      const mid = finiteValues.length >>> 1;
      // Avoid `(a + b) / 2` overflow on extreme finite floats like `[1e308, 1e308]`.
      const p50 =
        finiteValues.length % 2 === 1
          ? finiteValues[mid]!
          : finiteValues[mid - 1]! / 2 + finiteValues[mid]! / 2;

      // Scale by `maxAbs` before running Welford so `delta` and `delta * delta2` never overflow
      // on extreme finite floats like `[-1e308, 1e308]` or `[1e200, 2e200]`.
      const maxAbs = Math.max(Math.abs(min), Math.abs(max));
      let mean = 0;
      let std = 0;
      let sum = rawSum;
      if (maxAbs > 0) {
        let scaledMean = 0;
        let scaledM2 = 0;
        let scaledSum = 0;
        for (let i = 0; i < finiteValues.length; i += 1) {
          const u = finiteValues[i]! / maxAbs;
          scaledSum += u;
          const delta = u - scaledMean;
          scaledMean += delta / (i + 1);
          const delta2 = u - scaledMean;
          scaledM2 += delta * delta2;
        }
        mean = scaledMean * maxAbs;
        std = Math.sqrt(Math.max(0, scaledM2 / finiteValues.length)) * maxAbs;
        if (!Number.isFinite(rawSum)) {
          sum = scaledSum * maxAbs;
        }
      }

      const minExact =
        minDecimal !== null
          ? minDecimal.text
          : minBigInt !== null &&
              (minBigInt > BigInt(Number.MAX_SAFE_INTEGER) ||
                minBigInt < BigInt(Number.MIN_SAFE_INTEGER))
            ? minBigInt.toString()
            : formatExactNumber(min);
      const maxExact =
        maxDecimal !== null
          ? maxDecimal.text
          : maxBigInt !== null &&
              (maxBigInt > BigInt(Number.MAX_SAFE_INTEGER) ||
                maxBigInt < BigInt(Number.MIN_SAFE_INTEGER))
            ? maxBigInt.toString()
            : formatExactNumber(max);

      numericStats = {
        min,
        max,
        mean,
        p50,
        sum,
        std,
        minDisplay: formatStatNumber(min, intCol),
        maxDisplay: formatStatNumber(max, intCol),
        meanDisplay: formatStatNumber(mean, false),
        p50Display: formatStatNumber(p50, intCol && Number.isInteger(p50)),
        sumDisplay: formatStatNumber(sum, intCol),
        stdDisplay: formatStatNumber(std, false),
        minFull: minExact,
        maxFull: maxExact,
        meanFull: formatExactNumber(mean),
        p50Full: formatExactNumber(p50),
        sumFull: formatExactNumber(sum),
        stdFull: formatExactNumber(std),
        nonFiniteCount,
      };
    }

    if (distinctCount === 1) {
      distribution = {
        kind: "single_value",
        displayValue: singleDisplay,
        fullValue: singleDisplay,
        quoted: false,
      };
      // If the sole value is non-finite (`all NaN` / `all Infinity`), populate `topValues` so
      // expanding the row still shows a clean summary instead of rendering blank.
      if (!numericStats) {
        topValues = buildTopValuesAndShares(
          valueCounts,
          totalCount,
          nonNullCount,
        ).topValues;
      }
    } else if (numericStats && numericStats.max > numericStats.min) {
      const span = numericStats.max - numericStats.min;
      const discreteIntegers =
        allWholeNumbers &&
        Number.isSafeInteger(numericStats.min) &&
        Number.isSafeInteger(numericStats.max) &&
        Number.isFinite(span) &&
        span >= 0 &&
        span + 1 <= MAX_HISTOGRAM_BINS;
      const desiredBins = discreteIntegers
        ? Math.round(span) + 1
        : MAX_HISTOGRAM_BINS;
      const bins = buildHistogram(
        finiteValues,
        numericStats.min,
        numericStats.max,
        desiredBins,
        (v) => formatStatNumber(v, intCol && allWholeNumbers),
        discreteIntegers,
      );
      distribution = { kind: "histogram", bins };
    } else {
      // `distinctCount >= 2` with zero finite range (e.g. `[1.5, NaN]`, `[NaN, Infinity]`, or
      // high-precision `BigInt`/`Decimal` values rounding to the same Float64): never mislabel
      // as `single_value`; fall back to exact frequency shares.
      const built = buildTopValuesAndShares(
        valueCounts,
        totalCount,
        nonNullCount,
      );
      topValues = built.topValues;
      distribution = { kind: "stacked_shares", segments: built.segments };
    }
  }

  return {
    colIndex,
    column: col,
    glyph,
    kind: "numeric",
    totalCount,
    nullCount,
    nonNullCount,
    nullPct,
    distinctCount,
    distribution,
    numericStats,
    topValues,
  };
}

function profileTemporalColumn(
  store: ArrowResultStore,
  colIndex: number,
  col: SchemaColumn,
  kind: "datetime" | "timespan",
  glyph: string,
): ColumnProfile {
  const totalCount = store.totalRows;
  let nullCount = 0;
  const distinctMicros = new Set<bigint>();
  const microsValues: bigint[] = [];
  let allMidnightUtc = kind === "datetime";
  const MICRO_PER_DAY = 86_400_000_000n;

  for (const chunk of store.chunks) {
    const colData = chunk.batch.data.children[colIndex];
    const vec = chunk.batch.getChildAt(colIndex);
    if (!colData || !vec) {
      nullCount += chunk.numRows;
      continue;
    }
    const isTimestamp = DataType.isTimestamp(colData.type);

    for (let r = 0; r < chunk.numRows; r += 1) {
      if (isDataNullAt(colData, r)) {
        nullCount += 1;
        continue;
      }
      let micros: bigint | null = null;
      if (kind === "datetime" && isTimestamp) {
        micros = readTimestampMicrosFromData(colData, r);
      }
      if (micros === null) {
        const raw = vec.get(r);
        if (raw === null || raw === undefined) {
          nullCount += 1;
          continue;
        }
        if (kind === "timespan") {
          micros = readDurationMicrosFromData(colData, raw);
        } else if (typeof raw === "bigint") {
          micros = raw;
        } else if (typeof raw === "number") {
          // Arrow Date32 / Date64 or millisecond timestamps returned as JS numbers.
          if (!Number.isFinite(raw)) {
            nullCount += 1;
            continue;
          }
          micros = BigInt(Math.round(raw)) * 1_000n;
        } else if (raw instanceof Date) {
          const ms = raw.getTime();
          if (!Number.isFinite(ms)) {
            nullCount += 1;
            continue;
          }
          micros = BigInt(ms) * 1_000n;
        }
      }
      if (micros === null) {
        nullCount += 1;
        continue;
      }

      distinctMicros.add(micros);
      microsValues.push(micros);
      if (allMidnightUtc) {
        const rem = ((micros % MICRO_PER_DAY) + MICRO_PER_DAY) % MICRO_PER_DAY;
        if (rem !== 0n) {
          allMidnightUtc = false;
        }
      }
    }
  }

  const nonNullCount = totalCount - nullCount;
  const nullPct = totalCount > 0 ? (nullCount / totalCount) * 100 : 0;
  const distinctCount = distinctMicros.size;

  let temporalStats: TemporalProfileStats | undefined;
  let distribution: DistributionSummary;

  if (totalCount === 0) {
    distribution = { kind: "empty" };
  } else if (nonNullCount === 0) {
    distribution = { kind: "all_null" };
  } else {
    microsValues.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const minMicros = microsValues[0]!;
    const maxMicros = microsValues[microsValues.length - 1]!;
    const mid = microsValues.length >>> 1;
    const p50Micros =
      microsValues.length % 2 === 1
        ? microsValues[mid]!
        : (microsValues[mid - 1]! + microsValues[mid]!) / 2n;

    if (kind === "datetime") {
      const spanMicros = maxMicros - minMicros;
      temporalStats = {
        minMicros,
        maxMicros,
        p50Micros,
        spanMicros,
        minDisplay: formatCompactDatetime(minMicros, allMidnightUtc),
        maxDisplay: formatCompactDatetime(maxMicros, allMidnightUtc),
        p50Display: formatCompactDatetime(p50Micros, allMidnightUtc),
        secondaryLabel: "span",
        secondaryDisplay: formatTimespanMicros(spanMicros),
        minFull: formatEpochMicrosUtc(minMicros),
        maxFull: formatEpochMicrosUtc(maxMicros),
        p50Full: formatEpochMicrosUtc(p50Micros),
        secondaryFull: formatTimespanMicros(spanMicros),
      };
    } else {
      let sumMicros = 0n;
      for (const m of microsValues) {
        sumMicros += m;
      }
      const meanMicros = sumMicros / BigInt(microsValues.length);
      temporalStats = {
        minMicros,
        maxMicros,
        p50Micros,
        meanMicros,
        minDisplay: formatTimespanMicros(minMicros),
        maxDisplay: formatTimespanMicros(maxMicros),
        p50Display: formatTimespanMicros(p50Micros),
        secondaryLabel: "mean",
        secondaryDisplay: formatTimespanMicros(meanMicros),
        minFull: formatTimespanMicros(minMicros),
        maxFull: formatTimespanMicros(maxMicros),
        p50Full: formatTimespanMicros(p50Micros),
        secondaryFull: formatTimespanMicros(meanMicros),
      };
    }

    if (distinctCount === 1) {
      distribution = {
        kind: "single_value",
        displayValue: temporalStats.minDisplay,
        fullValue: temporalStats.minFull,
        quoted: false,
      };
    } else {
      // Shift relative to `minMicros` so even distant historical/future timestamps stay well within
      // IEEE-754 double precision for histogram binning.
      const offsets = microsValues.map((m) => Number(m - minMicros));
      const maxOffset = Number(maxMicros - minMicros);
      const desiredBins = Math.min(MAX_HISTOGRAM_BINS, distinctCount);
      const bins = buildHistogram(
        offsets,
        0,
        maxOffset,
        desiredBins,
        (offset) => {
          const m = minMicros + BigInt(Math.round(offset));
          return kind === "datetime"
            ? formatCompactDatetime(m, allMidnightUtc)
            : formatTimespanMicros(m);
        },
      );
      distribution = { kind: "histogram", bins };
    }
  }

  return {
    colIndex,
    column: col,
    glyph,
    kind,
    totalCount,
    nullCount,
    nonNullCount,
    nullPct,
    distinctCount,
    distribution,
    temporalStats,
  };
}

function profileCategoricalColumn(
  store: ArrowResultStore,
  colIndex: number,
  col: SchemaColumn,
  arrowField: Field | undefined,
  glyph: string,
): ColumnProfile {
  const totalCount = store.totalRows;
  let nullCount = 0;
  // Key by uncollapsed `fullText` so >80-char `dynamic`/`arrow.json` values sharing a prefix are
  // never falsely merged into one distinct value (H3).
  const freqMap = new Map<string, number>();
  const displayByKey = new Map<string, string>();

  for (const chunk of store.chunks) {
    const colData = chunk.batch.data.children[colIndex];
    const vec = chunk.batch.getChildAt(colIndex);
    if (!colData || !vec) {
      nullCount += chunk.numRows;
      continue;
    }

    for (let r = 0; r < chunk.numRows; r += 1) {
      if (isDataNullAt(colData, r)) {
        nullCount += 1;
        continue;
      }
      const raw = vec.get(r);
      if (raw === null || raw === undefined) {
        nullCount += 1;
        continue;
      }
      const formatted = formatArrowScalar(raw, col, arrowField);
      if (formatted.isNull) {
        nullCount += 1;
        continue;
      }
      const key = formatted.fullText;
      if (!displayByKey.has(key)) {
        displayByKey.set(key, formatted.display);
      }
      freqMap.set(key, (freqMap.get(key) ?? 0) + 1);
    }
  }

  const nonNullCount = totalCount - nullCount;
  const nullPct = totalCount > 0 ? (nullCount / totalCount) * 100 : 0;
  const distinctCount = freqMap.size;
  const isBool =
    col.type === "bool" ||
    Boolean(arrowField?.type && DataType.isBool(arrowField.type));
  const isStringLike =
    col.type === "string" ||
    Boolean(
      arrowField?.type &&
        (DataType.isUtf8(arrowField.type) ||
          DataType.isLargeUtf8(arrowField.type)),
    );

  let distribution: DistributionSummary;
  let topValues: TopValuesSummary | undefined;

  if (totalCount === 0) {
    distribution = { kind: "empty" };
  } else if (nonNullCount === 0) {
    distribution = { kind: "all_null" };
  } else {
    const built = buildTopValuesAndShares(
      freqMap,
      totalCount,
      nonNullCount,
      displayByKey,
    );
    topValues = built.topValues;

    if (distinctCount === 1) {
      const onlyItem = built.topValues.items[0]!;
      distribution = {
        kind: "single_value",
        displayValue: onlyItem.value,
        fullValue: onlyItem.fullValue,
        quoted: isStringLike,
      };
    } else if (
      !isBool &&
      distinctCount >= 2 &&
      distinctCount / nonNullCount >= APPROX_UNIQUE_THRESHOLD
    ) {
      distribution = { kind: "approx_unique" };
    } else {
      distribution = { kind: "stacked_shares", segments: built.segments };
    }
  }

  return {
    colIndex,
    column: col,
    glyph,
    kind: "categorical",
    totalCount,
    nullCount,
    nonNullCount,
    nullPct,
    distinctCount,
    distribution,
    topValues,
  };
}

/**
 * Profiles every column in a loaded `ArrowResultStore` entirely client-side (zero server
 * round-trips; works identically across `ds ui`, WASM, and desktop, `WEB_UI.md §4.3`).
 */
export function profileArrowStore(
  store: ArrowResultStore,
  options: ProfileOptions = {},
): ResultProfile {
  const truncated = options.truncated ?? false;
  const rowLimit = options.rowLimit ?? store.totalRows;

  const columns: ColumnProfile[] = store.columns.map((col, colIndex) => {
    const arrowField = store.arrowFields[colIndex];
    const glyph = typeGlyphForColumn(col, arrowField);
    const kind = classifyColumnKind(col, arrowField);

    if (kind === "numeric") {
      return profileNumericColumn(store, colIndex, col, arrowField, glyph);
    }
    if (kind === "datetime" || kind === "timespan") {
      return profileTemporalColumn(store, colIndex, col, kind, glyph);
    }
    return profileCategoricalColumn(store, colIndex, col, arrowField, glyph);
  });

  return {
    totalRows: store.totalRows,
    columnCount: store.columns.length,
    truncated,
    rowLimit,
    rowSummaryLabel: formatProfileRowSummary(
      store.totalRows,
      truncated,
      rowLimit,
    ),
    footerLabel: formatProfileFooter(store.totalRows, truncated, rowLimit),
    columns,
  };
}

/**
 * Filters and sorts profiled columns deterministically (`WEB_UI.md §4.3`).
 */
export function filterAndSortColumnProfiles(
  columns: readonly ColumnProfile[],
  query: string,
  sortOrder: ProfilerSortOrder,
): ColumnProfile[] {
  const trimmed = query.trim().toLowerCase();
  const filtered =
    trimmed.length === 0
      ? [...columns]
      : columns.filter(
          (col) =>
            col.column.name.toLowerCase().includes(trimmed) ||
            col.column.type.toLowerCase().includes(trimmed),
        );

  switch (sortOrder) {
    case "default":
      return filtered.sort((a, b) => a.colIndex - b.colIndex);
    case "name":
      return filtered.sort((a, b) => {
        const cmp = a.column.name
          .toLowerCase()
          .localeCompare(b.column.name.toLowerCase());
        return cmp !== 0 ? cmp : a.colIndex - b.colIndex;
      });
    case "nullPct":
      return filtered.sort((a, b) => {
        if (b.nullPct !== a.nullPct) {
          return b.nullPct - a.nullPct;
        }
        return a.colIndex - b.colIndex;
      });
    case "distinct":
      return filtered.sort((a, b) => {
        if (b.distinctCount !== a.distinctCount) {
          return b.distinctCount - a.distinctCount;
        }
        return a.colIndex - b.colIndex;
      });
  }
}
