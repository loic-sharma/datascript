import {
  DataType,
  TimeUnit,
  tableFromIPC,
  type Data,
  type Field,
  type RecordBatch,
  type Table,
} from "apache-arrow";
import type { SchemaColumn } from "../../runtime/types.ts";
import type { SortDirection } from "./sortInQuery.ts";

/**
 * Maximum display length for `dynamic` / `arrow.json` values before collapsing with an ellipsis
 * (carried over from M2-03). The full JSON text remains available on tooltip / click-to-copy.
 */
export const MAX_COLLAPSED_DYNAMIC_CHARS = 80;

export interface DecodedBatchChunk {
  readonly batch: RecordBatch;
  readonly rowOffset: number;
  readonly numRows: number;
}

export interface ArrowResultStore {
  readonly columns: readonly SchemaColumn[];
  readonly chunks: readonly DecodedBatchChunk[];
  readonly totalRows: number;
  /** Per-column flag indicating whether at least one `null` exists across loaded batches. */
  readonly hasNullByCol: readonly boolean[];
  /** Arrow schema fields captured from the first non-empty batch (if any). */
  readonly arrowFields: readonly (Field | undefined)[];
}

export interface FormattedArrowCell {
  readonly isNull: boolean;
  /** Text rendered inside the grid cell (may be collapsed for long `dynamic` JSON values). */
  readonly display: string;
  /** Full uncollapsed text copied to the clipboard and shown in tooltips. */
  readonly fullText: string;
  /** True when `display` was collapsed from a longer `dynamic` / JSON value. */
  readonly collapsed?: boolean;
}

export function createEmptyArrowStore(
  columns: readonly SchemaColumn[],
): ArrowResultStore {
  return {
    columns,
    chunks: [],
    totalRows: 0,
    hasNullByCol: columns.map(() => false),
    arrowFields: columns.map(() => undefined),
  };
}

/**
 * Decodes an Arrow IPC Stream `Uint8Array` (from a WS binary `batch` frame) into an
 * `apache-arrow` `Table`.
 */
export function decodeArrowIpcBatch(payload: Uint8Array): Table {
  return tableFromIPC(payload);
}

/**
 * Appends decoded Arrow IPC batches into an immutable `ArrowResultStore`, updating per-column
 * null indicators and total row count without copying row buffers.
 */
export function appendArrowIpcBatch(
  prev: ArrowResultStore,
  payload: Uint8Array,
): ArrowResultStore {
  const table = decodeArrowIpcBatch(payload);
  if (table.batches.length === 0) {
    return prev;
  }

  const nextChunks = [...prev.chunks];
  const nextHasNull = [...prev.hasNullByCol];
  const nextFields = [...prev.arrowFields];
  let totalRows = prev.totalRows;

  // Populate Arrow fields from the first decoded batch so formatting sees exact Arrow types
  // and `ARROW:extension:name` metadata (`arrow.json`, `arrow.uuid`).
  const schemaFields = table.schema.fields;
  for (let c = 0; c < prev.columns.length; c += 1) {
    if (!nextFields[c] && schemaFields[c]) {
      nextFields[c] = schemaFields[c];
    }
  }

  for (const batch of table.batches) {
    if (batch.numRows === 0) {
      continue;
    }
    nextChunks.push({
      batch,
      rowOffset: totalRows,
      numRows: batch.numRows,
    });
    totalRows += batch.numRows;

    for (let c = 0; c < prev.columns.length; c += 1) {
      if (!nextHasNull[c]) {
        const colData = batch.data.children[c];
        if (colData && colData.nullCount > 0) {
          nextHasNull[c] = true;
        }
      }
    }
  }

  return {
    columns: prev.columns,
    chunks: nextChunks,
    totalRows,
    hasNullByCol: nextHasNull,
    arrowFields: nextFields,
  };
}

/**
 * Binary-searches the chunk containing logical row `rowIndex`, returning `{ chunk, localRow }`.
 */
export function locateRow(
  store: ArrowResultStore,
  rowIndex: number,
): { chunk: DecodedBatchChunk; localRow: number } | null {
  const { chunks } = store;
  let lo = 0;
  let hi = chunks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const chunk = chunks[mid]!;
    if (rowIndex < chunk.rowOffset) {
      hi = mid - 1;
    } else if (rowIndex >= chunk.rowOffset + chunk.numRows) {
      lo = mid + 1;
    } else {
      return { chunk, localRow: rowIndex - chunk.rowOffset };
    }
  }
  return null;
}

/**
 * Returns `true` when the column holds `dynamic` / JSON values (`col.type === "dynamic"` or
 * Arrow `arrow.json` extension metadata from M2-33 / M2-03).
 */
export function isDynamicJsonColumn(
  col: SchemaColumn,
  arrowField?: Field,
): boolean {
  if (col.type === "dynamic") {
    return true;
  }
  const ext = arrowField?.metadata?.get("ARROW:extension:name");
  if (ext === "arrow.json") {
    return true;
  }
  if (col.arrowType && col.arrowType.includes("arrow.json")) {
    return true;
  }
  return false;
}

/**
 * Maps a DataScript / Arrow column type to its monochrome type glyph (`DESIGN.md §5`,
 * `WEB_UI.md §4.2`): `T`, `#`, `dt`, `ts`, `b`, `id`, `{}`.
 */
export function typeGlyphForColumn(
  col: SchemaColumn,
  arrowField?: Field,
): string {
  if (isDynamicJsonColumn(col, arrowField)) {
    return "{}";
  }
  switch (col.type) {
    case "string":
      return "T";
    case "int":
    case "long":
    case "real":
    case "decimal":
      return "#";
    case "datetime":
      return "dt";
    case "timespan":
      return "ts";
    case "bool":
      return "b";
    case "guid":
      return "id";
    case "dynamic":
      return "{}";
    default: {
      const dt = arrowField?.type;
      if (dt) {
        if (DataType.isInt(dt) || DataType.isFloat(dt) || DataType.isDecimal(dt)) {
          return "#";
        }
        if (DataType.isTimestamp(dt) || DataType.isDate(dt)) {
          return "dt";
        }
        if (DataType.isDuration(dt) || DataType.isInterval(dt)) {
          return "ts";
        }
        if (DataType.isBool(dt)) {
          return "b";
        }
        if (DataType.isUtf8(dt) || DataType.isLargeUtf8(dt)) {
          return "T";
        }
        if (
          DataType.isStruct(dt) ||
          DataType.isList(dt) ||
          DataType.isMap(dt)
        ) {
          return "{}";
        }
      }
      const arrowName = col.arrowType ?? col.type;
      if (/^(?:Struct|List|LargeList|FixedSizeList|Map)\b/i.test(arrowName)) {
        return "{}";
      }
      if (/^(?:Int|UInt|Float|Decimal)\d*/i.test(arrowName)) {
        return "#";
      }
      if (/^(?:Timestamp|Date)/i.test(arrowName)) {
        return "dt";
      }
      if (/^(?:Duration|Interval)/i.test(arrowName)) {
        return "ts";
      }
      if (/^Boolean\b/i.test(arrowName)) {
        return "b";
      }
      return "T";
    }
  }
}

/**
 * Right-align numeric columns in grids (`DESIGN.md §3`).
 */
export function isNumericColumn(
  col: SchemaColumn,
  arrowField?: Field,
): boolean {
  if (
    col.type === "int" ||
    col.type === "long" ||
    col.type === "real" ||
    col.type === "decimal"
  ) {
    return true;
  }
  const dt = arrowField?.type;
  return Boolean(
    dt &&
      (DataType.isInt(dt) || DataType.isFloat(dt) || DataType.isDecimal(dt)),
  );
}

/** Formats epoch microseconds (`BigInt`) as ISO 8601 UTC (`YYYY-MM-DDTHH:mm:ss[.ffffff]Z`). */
export function formatEpochMicrosUtc(micros: bigint): string {
  const MICRO_PER_SEC = 1_000_000n;
  const MICRO_PER_MS = 1_000n;

  // Floor division so pre-1970 timestamps carry a non-negative sub-second fraction.
  let secs = micros / MICRO_PER_SEC;
  let remMicros = micros % MICRO_PER_SEC;
  if (remMicros < 0n) {
    remMicros += MICRO_PER_SEC;
    secs -= 1n;
  }

  const msWhole = secs * 1000n + remMicros / MICRO_PER_MS;
  const date = new Date(Number(msWhole));
  if (Number.isNaN(date.getTime())) {
    return String(micros);
  }

  const year = date.getUTCFullYear();
  const yearStr =
    year < 0
      ? `-${String(-year).padStart(4, "0")}`
      : String(year).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");

  if (remMicros === 0n) {
    return `${yearStr}-${month}-${day}T${hh}:${mm}:${ss}Z`;
  }
  const frac = String(remMicros).padStart(6, "0").replace(/0+$/, "");
  return `${yearStr}-${month}-${day}T${hh}:${mm}:${ss}.${frac}Z`;
}

/**
 * Formats a DataScript `timespan` (microseconds `BigInt`) as `[-][d.]hh:mm:ss[.ffffff]`,
 * matching `datascript_engine::table` (TESTING.md).
 */
export function formatTimespanMicros(micros: bigint): string {
  const negative = micros < 0n;
  const abs = negative ? -micros : micros;

  const MICRO_PER_SEC = 1_000_000n;
  const totalSecs = abs / MICRO_PER_SEC;
  const remMicros = abs % MICRO_PER_SEC;

  const days = totalSecs / 86_400n;
  const remAfterDays = totalSecs % 86_400n;
  const hours = remAfterDays / 3_600n;
  const mins = (remAfterDays % 3_600n) / 60n;
  const secs = remAfterDays % 60n;

  const sign = negative ? "-" : "";
  const dayPrefix = days > 0n ? `${days}.` : "";
  const hh = String(hours).padStart(2, "0");
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");

  if (remMicros === 0n) {
    return `${sign}${dayPrefix}${hh}:${mm}:${ss}`;
  }
  const frac = String(remMicros).padStart(6, "0").replace(/0+$/, "");
  return `${sign}${dayPrefix}${hh}:${mm}:${ss}.${frac}`;
}

/**
 * Converts little-endian two's-complement 32-bit words (from Arrow `Decimal128` / `Decimal256`
 * `DecimalBigNum` `Uint32Array`) into an exact signed `bigint`.
 */
export function decimalWordsToBigInt(words: Uint32Array): bigint {
  if (words.length === 0) {
    return 0n;
  }
  let value = 0n;
  for (let i = words.length - 1; i >= 0; i -= 1) {
    value = (value << 32n) | BigInt(words[i]! >>> 0);
  }
  const high = words[words.length - 1]! >>> 0;
  if ((high & 0x80000000) !== 0) {
    const bitWidth = BigInt(words.length * 32);
    value -= 1n << bitWidth;
  }
  return value;
}

/**
 * Formats an unscaled Arrow Decimal `bigint` with the given `scale`, preserving sign and
 * stripping trailing fractional zeros (e.g. `(1500000000000000000n, 18) -> "1.5"`).
 */
export function formatDecimalBigInt(unscaled: bigint, scale: number): string {
  if (unscaled === 0n) {
    return "0";
  }
  const negative = unscaled < 0n;
  const absStr = (negative ? -unscaled : unscaled).toString();
  const sign = negative ? "-" : "";

  if (scale <= 0) {
    return `${sign}${absStr}${"0".repeat(-scale)}`;
  }

  const padded = absStr.padStart(scale + 1, "0");
  const splitAt = padded.length - scale;
  const intPart = padded.slice(0, splitAt);
  const fracPart = padded.slice(splitAt).replace(/0+$/, "");
  if (fracPart.length === 0) {
    return `${sign}${intPart}`;
  }
  return `${sign}${intPart}.${fracPart}`;
}

export function readDecimalBigInt(value: unknown): bigint | null {
  if (value instanceof Uint32Array) {
    return decimalWordsToBigInt(value);
  }
  if (typeof value === "bigint") {
    return value;
  }
  return null;
}

/** Formats a 16-byte UUID (`Uint8Array`) as lowercase hyphenated `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`. */
export function formatUuidBytes(bytes: Uint8Array): string {
  if (bytes.length !== 16) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Formats a `dynamic` / `arrow.json` value as JSON text, collapsing long values with an ellipsis. */
export function formatDynamicJsonValue(
  raw: unknown,
  maxChars: number = MAX_COLLAPSED_DYNAMIC_CHARS,
): FormattedArrowCell {
  const text =
    typeof raw === "string"
      ? raw
      : (() => {
          try {
            return JSON.stringify(raw);
          } catch {
            return String(raw);
          }
        })();

  // Collapse embedded newlines into single-line JSON preview in the grid cell.
  const singleLine = text.replace(/\s*\r?\n\s*/g, " ");
  if (singleLine.length > maxChars) {
    return {
      isNull: false,
      display: `${singleLine.slice(0, maxChars - 1)}…`,
      fullText: text,
      collapsed: true,
    };
  }
  return {
    isNull: false,
    display: singleLine,
    fullText: text,
    collapsed: false,
  };
}

export function readTimestampMicrosFromData(
  colData: Data,
  localRow: number,
): bigint | null {
  const dt = colData.type;
  if (!DataType.isTimestamp(dt)) {
    return null;
  }
  const values = colData.values as BigInt64Array | Int32Array | Float64Array | undefined;
  if (!values) {
    return null;
  }
  // In apache-arrow JS, `Data.slice()` already subarrays `colData.values`, so `localRow` is
  // relative to `values[0]` (do NOT add `colData.offset` again).
  const raw = values[localRow];
  if (typeof raw !== "bigint") {
    return null;
  }
  switch (dt.unit) {
    case TimeUnit.SECOND:
      return raw * 1_000_000n;
    case TimeUnit.MILLISECOND:
      return raw * 1_000n;
    case TimeUnit.MICROSECOND:
      return raw;
    case TimeUnit.NANOSECOND:
      return raw / 1_000n;
    default:
      return raw;
  }
}

export function readDurationMicrosFromData(
  colData: Data,
  fallbackValue: unknown,
): bigint | null {
  const dt = colData.type;
  const raw =
    typeof fallbackValue === "bigint"
      ? fallbackValue
      : typeof fallbackValue === "number"
        ? BigInt(Math.trunc(fallbackValue))
        : null;
  if (raw === null) {
    return null;
  }
  if (!DataType.isDuration(dt)) {
    return raw;
  }
  switch (dt.unit) {
    case TimeUnit.SECOND:
      return raw * 1_000_000n;
    case TimeUnit.MILLISECOND:
      return raw * 1_000n;
    case TimeUnit.MICROSECOND:
      return raw;
    case TimeUnit.NANOSECOND:
      return raw / 1_000n;
    default:
      return raw;
  }
}

export function isDataNullAt(colData: Data, localRow: number): boolean {
  if (DataType.isNull(colData.type)) {
    return true;
  }
  if (colData.nullCount === 0) {
    return false;
  }
  if (colData.length > 0 && colData.nullCount >= colData.length) {
    return true;
  }
  const bitmap = colData.nullBitmap;
  if (!bitmap || bitmap.length === 0) {
    return false;
  }
  const idx = colData.offset + localRow;
  return ((bitmap[idx >> 3]! >> (idx & 7)) & 1) === 0;
}

/**
 * Extracts a comparable raw value for sorting (preserving `bigint` precision for `long`,
 * `datetime`, and `timespan` columns).
 */
export function getSortableCellValue(
  store: ArrowResultStore,
  rowIndex: number,
  colIndex: number,
): unknown {
  const loc = locateRow(store, rowIndex);
  if (!loc) {
    return null;
  }
  const colData = loc.chunk.batch.data.children[colIndex];
  if (!colData || isDataNullAt(colData, loc.localRow)) {
    return null;
  }
  const col = store.columns[colIndex];
  if (col?.type === "datetime" || DataType.isTimestamp(colData.type)) {
    const micros = readTimestampMicrosFromData(colData, loc.localRow);
    if (micros !== null) {
      return micros;
    }
  }
  const vec = loc.chunk.batch.getChildAt(colIndex);
  if (!vec) {
    return null;
  }
  const val = vec.get(loc.localRow);
  if (val === null || val === undefined) {
    return null;
  }
  if (col?.type === "timespan" || DataType.isDuration(colData.type)) {
    return readDurationMicrosFromData(colData, val);
  }
  if (DataType.isDecimal(colData.type)) {
    const unscaled = readDecimalBigInt(val);
    if (unscaled !== null) {
      return unscaled;
    }
  }
  return val;
}

/**
 * Formats one cell `(rowIndex, colIndex)` from an `ArrowResultStore` into display + clipboard text.
 */
export function formatStoreCell(
  store: ArrowResultStore,
  rowIndex: number,
  colIndex: number,
): FormattedArrowCell {
  const loc = locateRow(store, rowIndex);
  if (!loc) {
    return { isNull: true, display: "NULL", fullText: "" };
  }
  const colData = loc.chunk.batch.data.children[colIndex];
  if (!colData || isDataNullAt(colData, loc.localRow)) {
    return { isNull: true, display: "NULL", fullText: "" };
  }
  const col = store.columns[colIndex] ?? { name: "", type: "string" };
  const arrowField = store.arrowFields[colIndex];

  if (col.type === "datetime" || DataType.isTimestamp(colData.type)) {
    const micros = readTimestampMicrosFromData(colData, loc.localRow);
    if (micros !== null) {
      const formatted = formatEpochMicrosUtc(micros);
      return { isNull: false, display: formatted, fullText: formatted };
    }
  }

  const vec = loc.chunk.batch.getChildAt(colIndex);
  if (!vec) {
    return { isNull: true, display: "NULL", fullText: "" };
  }
  const value = vec.get(loc.localRow);
  if (value === null || value === undefined) {
    return { isNull: true, display: "NULL", fullText: "" };
  }

  if (col.type === "timespan" || DataType.isDuration(colData.type)) {
    const micros = readDurationMicrosFromData(colData, value);
    if (micros !== null) {
      const formatted = formatTimespanMicros(micros);
      return { isNull: false, display: formatted, fullText: formatted };
    }
  }

  if (DataType.isDecimal(colData.type)) {
    const unscaled = readDecimalBigInt(value);
    if (unscaled !== null) {
      const formatted = formatDecimalBigInt(unscaled, colData.type.scale);
      return { isNull: false, display: formatted, fullText: formatted };
    }
  }

  return formatArrowScalar(value, col, arrowField);
}

/**
 * Formats an already-extracted Arrow JS value according to its DataScript column type.
 */
export function formatArrowScalar(
  value: unknown,
  col: SchemaColumn,
  arrowField?: Field,
): FormattedArrowCell {
  if (value === null || value === undefined) {
    return { isNull: true, display: "NULL", fullText: "" };
  }

  if (isDynamicJsonColumn(col, arrowField)) {
    return formatDynamicJsonValue(value);
  }

  if (col.type === "bool" || typeof value === "boolean") {
    const text = value ? "true" : "false";
    return { isNull: false, display: text, fullText: text };
  }

  if (col.type === "guid" && value instanceof Uint8Array) {
    const text = formatUuidBytes(value);
    return { isNull: false, display: text, fullText: text };
  }

  if (col.type === "datetime") {
    if (typeof value === "bigint") {
      const text = formatEpochMicrosUtc(value);
      return { isNull: false, display: text, fullText: text };
    }
    if (typeof value === "number") {
      const text = formatEpochMicrosUtc(BigInt(Math.round(value * 1000)));
      return { isNull: false, display: text, fullText: text };
    }
    if (value instanceof Date) {
      const text = value.toISOString().replace(/\.000Z$/, "Z");
      return { isNull: false, display: text, fullText: text };
    }
  }

  if (col.type === "timespan" && typeof value === "bigint") {
    const text = formatTimespanMicros(value);
    return { isNull: false, display: text, fullText: text };
  }

  if (arrowField && DataType.isDecimal(arrowField.type)) {
    const unscaled = readDecimalBigInt(value);
    if (unscaled !== null) {
      const formatted = formatDecimalBigInt(unscaled, arrowField.type.scale);
      return { isNull: false, display: formatted, fullText: formatted };
    }
  }

  if (typeof value === "bigint") {
    const text = value.toString();
    return { isNull: false, display: text, fullText: text };
  }

  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return { isNull: false, display: "NaN", fullText: "NaN" };
    }
    if (!Number.isFinite(value)) {
      const text = value > 0 ? "Infinity" : "-Infinity";
      return { isNull: false, display: text, fullText: text };
    }
    const text = Object.is(value, -0) ? "0" : String(value);
    return { isNull: false, display: text, fullText: text };
  }

  if (value instanceof Uint8Array) {
    const hex = Array.from(value, (b) => b.toString(16).padStart(2, "0")).join(
      "",
    );
    return { isNull: false, display: `0x${hex}`, fullText: `0x${hex}` };
  }

  if (typeof value === "string") {
    return { isNull: false, display: value, fullText: value };
  }

  // Struct / List / Map / Decimal fallback
  try {
    const text =
      typeof (value as { toString?: () => string }).toString === "function" &&
      (value as { toString: () => string }).toString !== Object.prototype.toString
        ? String(value)
        : JSON.stringify(value);
    return { isNull: false, display: text, fullText: text };
  } catch {
    const text = String(value);
    return { isNull: false, display: text, fullText: text };
  }
}

/**
 * Compares two Arrow cell values for client-side column sorting. `null` values always sort last
 * regardless of direction so real data rises to the top.
 */
export function compareArrowValues(
  a: unknown,
  b: unknown,
  direction: SortDirection,
): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) {
    return 0;
  }
  if (aNull) {
    return 1;
  }
  if (bNull) {
    return -1;
  }

  const mult = direction === "asc" ? 1 : -1;

  if (typeof a === "bigint" && typeof b === "bigint") {
    return a < b ? -1 * mult : a > b ? 1 * mult : 0;
  }
  if (typeof a === "number" && typeof b === "number") {
    const aNan = Number.isNaN(a);
    const bNan = Number.isNaN(b);
    if (aNan && bNan) return 0;
    if (aNan) return 1;
    if (bNan) return -1;
    return a < b ? -1 * mult : a > b ? 1 * mult : 0;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return a === b ? 0 : (a ? 1 : -1) * mult;
  }
  if (typeof a === "string" && typeof b === "string") {
    return (a < b ? -1 : a > b ? 1 : 0) * mult;
  }

  const sa = String(a);
  const sb = String(b);
  return (sa < sb ? -1 : sa > sb ? 1 : 0) * mult;
}

/**
 * Builds a permutation array `[0..totalRows)` sorted by `colIndex` in `direction`, keeping
 * original row order on ties (stable sort).
 */
export function buildSortedRowIndices(
  store: ArrowResultStore,
  colIndex: number,
  direction: SortDirection,
): number[] {
  const n = store.totalRows;
  const values = new Array<unknown>(n);
  const indices = new Array<number>(n);
  for (let i = 0; i < n; i += 1) {
    indices[i] = i;
    values[i] = getSortableCellValue(store, i, colIndex);
  }
  indices.sort((ia, ib) => {
    const cmp = compareArrowValues(values[ia], values[ib], direction);
    return cmp !== 0 ? cmp : ia - ib;
  });
  return indices;
}

/**
 * Formats the dynamic truncation label using the run's actual `rowLimit` (D-066, M4-09).
 */
export function formatTruncationLabel(rowLimit: number): string {
  return `Showing first ${rowLimit.toLocaleString("en-US")} rows`;
}

/**
 * Formats the client-side sort label when a truncated result is sorted in memory (D-066, M4-09).
 */
export function formatSortedTruncatedLabel(rowLimit: number): string {
  return `sorted first ${rowLimit.toLocaleString("en-US")} rows`;
}

/**
 * Formats the per-result status line metadata (`rows · duration · N sources`, WEB_UI.md §3).
 */
export function formatRowCount(rows: number): string {
  return `${rows.toLocaleString("en-US")} ${rows === 1 ? "row" : "rows"}`;
}

export function formatSourceCount(sourceCount: number): string {
  return `${sourceCount.toLocaleString("en-US")} ${sourceCount === 1 ? "source" : "sources"}`;
}

export function formatDurationMs(durationMs: number): string {
  if (durationMs < 1_000) {
    return `${Math.max(0, Math.round(durationMs))}ms`;
  }
  return `${(durationMs / 1_000).toFixed(2)}s`;
}

/** Escapes a cell value for TSV clipboard copying. */
function escapeTsvCell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\t/g, " ");
}

/** Formats a single logical row as tab-separated values for click-to-copy row. */
export function formatRowAsTsv(
  store: ArrowResultStore,
  rowIndex: number,
): string {
  const parts: string[] = [];
  for (let c = 0; c < store.columns.length; c += 1) {
    const cell = formatStoreCell(store, rowIndex, c);
    parts.push(cell.isNull ? "" : escapeTsvCell(cell.fullText));
  }
  return parts.join("\t");
}

/** Formats the entire loaded table (respecting current row order) as TSV with header row. */
export function formatTableAsTsv(
  store: ArrowResultStore,
  rowOrder: readonly number[] | null,
): string {
  const lines: string[] = [
    store.columns.map((c) => escapeTsvCell(c.name)).join("\t"),
  ];
  const count = rowOrder ? rowOrder.length : store.totalRows;
  for (let i = 0; i < count; i += 1) {
    const rowIndex = rowOrder ? rowOrder[i]! : i;
    lines.push(formatRowAsTsv(store, rowIndex));
  }
  return lines.join("\n");
}
