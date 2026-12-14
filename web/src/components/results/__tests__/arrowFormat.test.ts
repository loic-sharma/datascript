import {
  Bool,
  Decimal,
  DurationMicrosecond,
  Field,
  FixedSizeBinary,
  Float64,
  Int64,
  Null,
  Schema,
  Table,
  TimestampMicrosecond,
  Utf8,
  makeData,
  makeVector,
  tableToIPC,
  vectorFromArray,
} from "apache-arrow";
import { describe, expect, it } from "vitest";
import type { SchemaColumn } from "../../../runtime/types.ts";
import {
  MAX_COLLAPSED_DYNAMIC_CHARS,
  appendArrowIpcBatch,
  buildSortedRowIndices,
  compareArrowValues,
  createEmptyArrowStore,
  decimalWordsToBigInt,
  formatArrowScalar,
  formatDecimalBigInt,
  formatDynamicJsonValue,
  formatEpochMicrosUtc,
  formatRowAsTsv,
  formatSortedTruncatedLabel,
  formatStoreCell,
  formatTableAsTsv,
  formatTimespanMicros,
  formatTruncationLabel,
  formatUuidBytes,
  typeGlyphForColumn,
} from "../arrowFormat.ts";

describe("arrowFormat — type glyphs & dynamic truncation labels", () => {
  it("maps DataScript types and arrow.json extension to monochrome glyphs", () => {
    expect(typeGlyphForColumn({ name: "a", type: "string" })).toBe("T");
    expect(typeGlyphForColumn({ name: "b", type: "long" })).toBe("#");
    expect(typeGlyphForColumn({ name: "c", type: "real" })).toBe("#");
    expect(typeGlyphForColumn({ name: "d", type: "decimal" })).toBe("#");
    expect(typeGlyphForColumn({ name: "e", type: "datetime" })).toBe("dt");
    expect(typeGlyphForColumn({ name: "f", type: "timespan" })).toBe("ts");
    expect(typeGlyphForColumn({ name: "g", type: "bool" })).toBe("b");
    expect(typeGlyphForColumn({ name: "h", type: "guid" })).toBe("id");
    expect(typeGlyphForColumn({ name: "i", type: "dynamic" })).toBe("{}");

    const jsonField = new Field(
      "payload",
      new Utf8(),
      true,
      new Map([["ARROW:extension:name", "arrow.json"]]),
    );
    expect(
      typeGlyphForColumn({ name: "payload", type: "Utf8" }, jsonField),
    ).toBe("{}");
  });

  it("formats truncation and client-sort labels using the run's actual rowLimit", () => {
    expect(formatTruncationLabel(10_000)).toBe("Showing first 10,000 rows");
    expect(formatSortedTruncatedLabel(10_000)).toBe("sorted first 10,000 rows");
    expect(formatTruncationLabel(25)).toBe("Showing first 25 rows");
    expect(formatSortedTruncatedLabel(25)).toBe("sorted first 25 rows");
    expect(formatTruncationLabel(250_000)).toBe("Showing first 250,000 rows");
    expect(formatSortedTruncatedLabel(250_000)).toBe("sorted first 250,000 rows");
  });
});

describe("arrowFormat — scalar formatting", () => {
  it("formats UTC epoch microseconds with lossless sub-second precision and pre-1970 dates", () => {
    // 2024-01-05T10:00:00Z
    expect(formatEpochMicrosUtc(1_704_448_800_000_000n)).toBe(
      "2024-01-05T10:00:00Z",
    );
    // 2024-01-05T10:00:00.123456Z
    expect(formatEpochMicrosUtc(1_704_448_800_123_456n)).toBe(
      "2024-01-05T10:00:00.123456Z",
    );
    // Trailing zeros stripped
    expect(formatEpochMicrosUtc(1_704_448_800_500_000n)).toBe(
      "2024-01-05T10:00:00.5Z",
    );
    // Pre-1970: 1969-12-31T23:59:59.5Z
    expect(formatEpochMicrosUtc(-500_000n)).toBe("1969-12-31T23:59:59.5Z");
  });

  it("formats timespans as [-][d.]hh:mm:ss[.ffffff]", () => {
    expect(formatTimespanMicros(0n)).toBe("00:00:00");
    expect(formatTimespanMicros(90_061_123_456n)).toBe("1.01:01:01.123456");
    expect(formatTimespanMicros(-3_600_500_000n)).toBe("-01:00:00.5");
  });

  it("formats UUID 16-byte buffers", () => {
    const bytes = Uint8Array.from([
      0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0x11, 0x22, 0x33, 0x44,
      0x55, 0x66, 0x77, 0x88,
    ]);
    expect(formatUuidBytes(bytes)).toBe("12345678-9abc-def0-1122-334455667788");
  });

  it("renders dynamic / arrow.json values as JSON text, collapsing when long (M2-03 carry-over)", () => {
    const shortJson = '{"region":"EMEA","ok":true}';
    const shortCell = formatDynamicJsonValue(shortJson);
    expect(shortCell).toEqual({
      isNull: false,
      display: shortJson,
      fullText: shortJson,
      collapsed: false,
    });

    const longJson = JSON.stringify({
      customer: "Acme Corporation International",
      tags: ["enterprise", "emea", "priority", "renewal-2026"],
      score: 99.5,
    });
    expect(longJson.length).toBeGreaterThan(MAX_COLLAPSED_DYNAMIC_CHARS);
    const longCell = formatArrowScalar(longJson, {
      name: "meta",
      type: "dynamic",
    });
    expect(longCell.isNull).toBe(false);
    expect(longCell.collapsed).toBe(true);
    expect(longCell.display.length).toBe(MAX_COLLAPSED_DYNAMIC_CHARS);
    expect(longCell.display.endsWith("…")).toBe(true);
    expect(longCell.fullText).toBe(longJson);
  });
});

describe("arrowFormat — IPC batch store, sorting, and TSV export", () => {
  it("decodes multi-batch Arrow IPC streams, detects nulls, sorts with nulls last, and formats TSV", () => {
    const columns: SchemaColumn[] = [
      { name: "id", type: "long" },
      { name: "amount", type: "real" },
      { name: "active", type: "bool" },
      { name: "ts", type: "datetime" },
      { name: "dur", type: "timespan" },
      { name: "meta", type: "Utf8", arrowType: "Utf8 (extension type `arrow.json`)" },
      { name: "guid", type: "guid" },
    ];

    const schema = new Schema([
      new Field("id", new Int64(), true),
      new Field("amount", new Float64(), true),
      new Field("active", new Bool(), true),
      new Field("ts", new TimestampMicrosecond("UTC"), true),
      new Field("dur", new DurationMicrosecond(), true),
      new Field(
        "meta",
        new Utf8(),
        true,
        new Map([["ARROW:extension:name", "arrow.json"]]),
      ),
      new Field(
        "guid",
        new FixedSizeBinary(16),
        true,
        new Map([["ARROW:extension:name", "arrow.uuid"]]),
      ),
    ]);

    const makeBatchIpc = (
      ids: bigint[],
      amounts: (number | null)[],
      actives: boolean[],
      timestamps: bigint[],
      durations: bigint[],
      metas: (string | null)[],
    ) => {
      const guidBytes = new Uint8Array(ids.length * 16);
      guidBytes.fill(0xab);
      const tbl = new Table(schema, {
        id: makeVector(
          makeData({ type: new Int64(), data: new BigInt64Array(ids) }),
        ),
        amount: vectorFromArray(amounts, new Float64()),
        active: vectorFromArray(actives, new Bool()),
        ts: makeVector(
          makeData({
            type: new TimestampMicrosecond("UTC"),
            data: new BigInt64Array(timestamps),
          }),
        ),
        dur: makeVector(
          makeData({
            type: new DurationMicrosecond(),
            data: new BigInt64Array(durations),
          }),
        ),
        meta: vectorFromArray(metas, new Utf8()),
        guid: makeVector(
          makeData({ type: new FixedSizeBinary(16), data: guidBytes }),
        ),
      });
      return tableToIPC(tbl, "stream");
    };

    const batch1 = makeBatchIpc(
      [9007199254740993n, 2n],
      [120.5, null],
      [true, false],
      [1_704_448_800_123_456n, 1_704_448_800_000_000n],
      [90_061_000_000n, 500_000n],
      ['{"k":1}', null],
    );
    const batch2 = makeBatchIpc(
      [10n],
      [42.25],
      [true],
      [1_704_448_801_000_000n],
      [0n],
      [
        '{"longKey":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}',
      ],
    );

    let store = createEmptyArrowStore(columns);
    store = appendArrowIpcBatch(store, batch1);
    store = appendArrowIpcBatch(store, batch2);

    expect(store.totalRows).toBe(3);
    expect(store.hasNullByCol).toEqual([
      false,
      true,
      false,
      false,
      false,
      true,
      false,
    ]);

    // Exact Int64 BigInt precision preserved (> MAX_SAFE_INTEGER)
    expect(formatStoreCell(store, 0, 0).display).toBe("9007199254740993");
    // NULL formatting
    expect(formatStoreCell(store, 1, 1)).toEqual({
      isNull: true,
      display: "NULL",
      fullText: "",
    });
    // Microsecond UTC datetime
    expect(formatStoreCell(store, 0, 3).display).toBe(
      "2024-01-05T10:00:00.123456Z",
    );
    // Timespan
    expect(formatStoreCell(store, 0, 4).display).toBe("1.01:01:01");
    // Long arrow.json value collapsed in display, full in fullText
    const meta2 = formatStoreCell(store, 2, 5);
    expect(meta2.collapsed).toBe(true);
    expect(meta2.fullText).toContain("longKey");
    // UUID formatting
    expect(formatStoreCell(store, 0, 6).display).toBe(
      "abababab-abab-abab-abab-abababababab",
    );

    // Client-side sort by `amount` asc -> [42.25 (row 2), 120.5 (row 0), null (row 1)]
    expect(buildSortedRowIndices(store, 1, "asc")).toEqual([2, 0, 1]);
    // Client-side sort by `amount` desc -> [120.5 (row 0), 42.25 (row 2), null (row 1)] (nulls still last!)
    expect(buildSortedRowIndices(store, 1, "desc")).toEqual([0, 2, 1]);

    // TSV export
    expect(formatRowAsTsv(store, 1).split("\t")[1]).toBe("");
    const tsv = formatTableAsTsv(store, [2, 0, 1]);
    expect(tsv.split("\n")).toHaveLength(4);
    expect(tsv.split("\n")[0]).toBe("id\tamount\tactive\tts\tdur\tmeta\tguid");
  });

  it("handles sliced TimestampMicrosecond batches and Arrow Null columns accurately", () => {
    const columns: SchemaColumn[] = [
      { name: "ts", type: "datetime" },
      { name: "empty", type: "null" },
    ];
    const schema = new Schema([
      new Field("ts", new TimestampMicrosecond("UTC"), true),
      new Field("empty", new Null(), true),
    ]);
    const fullTable = new Table(schema, {
      ts: makeVector(
        makeData({
          type: new TimestampMicrosecond("UTC"),
          data: new BigInt64Array([
            1_704_448_800_000_001n,
            1_704_448_800_000_002n,
            1_704_448_800_000_003n,
            1_704_448_800_000_004n,
          ]),
        }),
      ),
      empty: makeVector(makeData({ type: new Null(), length: 4 })),
    });
    // Slice rows [1, 3) to exercise non-zero Arrow Data offset.
    const slicedIpc = tableToIPC(fullTable.slice(1, 3), "stream");

    let store = createEmptyArrowStore(columns);
    store = appendArrowIpcBatch(store, slicedIpc);

    expect(store.totalRows).toBe(2);
    expect(store.hasNullByCol).toEqual([false, true]);
    expect(formatStoreCell(store, 0, 0).display).toBe(
      "2024-01-05T10:00:00.000002Z",
    );
    expect(formatStoreCell(store, 1, 0).display).toBe(
      "2024-01-05T10:00:00.000003Z",
    );
    expect(formatStoreCell(store, 0, 1)).toEqual({
      isNull: true,
      display: "NULL",
      fullText: "",
    });
  });

  it("formats and numerically sorts Decimal128 values with scale, negatives, zero, and scale 0", () => {
    expect(formatDecimalBigInt(1_500_000_000_000_000_000n, 18)).toBe("1.5");
    expect(formatDecimalBigInt(-1_500_000_000_000_000_000n, 18)).toBe("-1.5");
    expect(formatDecimalBigInt(-5n, 2)).toBe("-0.05");
    expect(formatDecimalBigInt(0n, 18)).toBe("0");
    expect(formatDecimalBigInt(42n, 0)).toBe("42");
    expect(formatDecimalBigInt(-42n, 0)).toBe("-42");

    function writeI128(arr: Uint32Array, index: number, value: bigint): void {
      const mask = 0xffffffffn;
      let u = value < 0n ? (1n << 128n) + value : value;
      for (let w = 0; w < 4; w += 1) {
        arr[index * 4 + w] = Number(u & mask);
        u >>= 32n;
      }
    }

    const scale18Type = new Decimal(18, 38, 128);
    const scale0Type = new Decimal(0, 38, 128);
    const vals18 = new Uint32Array(5 * 4);
    writeI128(vals18, 0, 10_000_000_000_000_000_000n); // 10
    writeI128(vals18, 1, 1_500_000_000_000_000_000n); // 1.5
    writeI128(vals18, 2, -2_250_000_000_000_000_000n); // -2.25
    writeI128(vals18, 3, 0n); // 0
    writeI128(vals18, 4, 0n); // null via nullBitmap

    const vals0 = new Uint32Array(5 * 4);
    writeI128(vals0, 0, 100n);
    writeI128(vals0, 1, -7n);
    writeI128(vals0, 2, 0n);
    writeI128(vals0, 3, 25n);
    writeI128(vals0, 4, 9n);

    // Confirm low-level two's complement word decoding directly too.
    expect(decimalWordsToBigInt(vals18.subarray(8, 12))).toBe(
      -2_250_000_000_000_000_000n,
    );

    const schema = new Schema([
      new Field("dec", scale18Type, true),
      new Field("whole", scale0Type, true),
    ]);
    // Validity bitmap: rows 0..3 valid (bits 0..3 = 1), row 4 null (bit 4 = 0) -> 0b01111 = 0x0f
    const decData = makeData({
      type: scale18Type,
      length: 5,
      nullCount: 1,
      nullBitmap: Uint8Array.from([0x0f]),
      data: vals18,
    });
    const wholeData = makeData({
      type: scale0Type,
      length: 5,
      nullCount: 0,
      data: vals0,
    });
    const tbl = new Table(schema, {
      dec: makeVector(decData),
      whole: makeVector(wholeData),
    });

    const columns: SchemaColumn[] = [
      { name: "dec", type: "real" },
      { name: "whole", type: "decimal" },
    ];
    let store = createEmptyArrowStore(columns);
    store = appendArrowIpcBatch(store, tableToIPC(tbl, "stream"));

    expect(formatStoreCell(store, 0, 0).display).toBe("10");
    expect(formatStoreCell(store, 1, 0).display).toBe("1.5");
    expect(formatStoreCell(store, 2, 0).display).toBe("-2.25");
    expect(formatStoreCell(store, 3, 0).display).toBe("0");
    expect(formatStoreCell(store, 4, 0)).toEqual({
      isNull: true,
      display: "NULL",
      fullText: "",
    });
    expect(formatStoreCell(store, 0, 1).display).toBe("100");
    expect(formatStoreCell(store, 1, 1).display).toBe("-7");

    // TSV export uses scaled formatting as well.
    expect(formatRowAsTsv(store, 1)).toBe("1.5\t-7");
    expect(formatRowAsTsv(store, 2)).toBe("-2.25\t0");

    // Numeric sort order (NOT lexicographical text order where "10" < "1.5"!):
    // asc -> [-2.25 (row 2), 0 (row 3), 1.5 (row 1), 10 (row 0), null (row 4)]
    expect(buildSortedRowIndices(store, 0, "asc")).toEqual([2, 3, 1, 0, 4]);
    // desc -> [10 (row 0), 1.5 (row 1), 0 (row 3), -2.25 (row 2), null (row 4)]
    expect(buildSortedRowIndices(store, 0, "desc")).toEqual([0, 1, 3, 2, 4]);
  });

  it("formats, sorts, and TSV-escapes NaN, ±Infinity, -0, embedded tabs/newlines, and <script> payloads", () => {
    // Scalar formatting for IEEE-754 special floats
    expect(formatArrowScalar(Number.NaN, { name: "x", type: "real" })).toEqual({
      isNull: false,
      display: "NaN",
      fullText: "NaN",
    });
    expect(formatArrowScalar(Number.POSITIVE_INFINITY, { name: "x", type: "real" })).toEqual({
      isNull: false,
      display: "Infinity",
      fullText: "Infinity",
    });
    expect(formatArrowScalar(Number.NEGATIVE_INFINITY, { name: "x", type: "real" })).toEqual({
      isNull: false,
      display: "-Infinity",
      fullText: "-Infinity",
    });
    expect(formatArrowScalar(-0, { name: "x", type: "real" })).toEqual({
      isNull: false,
      display: "0",
      fullText: "0",
    });

    // compareArrowValues puts NaN after finite/infinite numbers in both directions, and null last.
    expect(compareArrowValues(Number.NaN, Number.NaN, "asc")).toBe(0);
    expect(compareArrowValues(Number.NaN, Number.POSITIVE_INFINITY, "asc")).toBe(1);
    expect(compareArrowValues(Number.NaN, Number.NEGATIVE_INFINITY, "desc")).toBe(1);
    expect(compareArrowValues(Number.NaN, null, "asc")).toBe(-1);
    expect(compareArrowValues(null, Number.NaN, "desc")).toBe(1);

    const columns: SchemaColumn[] = [
      { name: "num", type: "real" },
      { name: "txt\twith\nbreak", type: "string" },
    ];
    const schema = new Schema([
      new Field("num", new Float64(), true),
      new Field("txt\twith\nbreak", new Utf8(), true),
    ]);

    const tbl = new Table(schema, {
      num: vectorFromArray(
        [
          Number.NaN, // row 0
          Number.POSITIVE_INFINITY, // row 1
          -0, // row 2
          null, // row 3
          Number.NEGATIVE_INFINITY, // row 4
          2.5, // row 5
        ],
        new Float64(),
      ),
      "txt\twith\nbreak": vectorFromArray(
        [
          "a\tb\nc", // row 0: embedded tab + LF
          "line1\r\nline2", // row 1: CRLF
          "<script>alert('xss')</script>", // row 2: raw HTML/script string
          null, // row 3
          "plain", // row 4
          "x\t\ty\nz", // row 5: multiple tabs + LF
        ],
        new Utf8(),
      ),
    });

    let store = createEmptyArrowStore(columns);
    store = appendArrowIpcBatch(store, tableToIPC(tbl, "stream"));

    expect(formatStoreCell(store, 0, 0).display).toBe("NaN");
    expect(formatStoreCell(store, 1, 0).display).toBe("Infinity");
    expect(formatStoreCell(store, 2, 0).display).toBe("0");
    expect(formatStoreCell(store, 4, 0).display).toBe("-Infinity");
    expect(formatStoreCell(store, 2, 1)).toEqual({
      isNull: false,
      display: "<script>alert('xss')</script>",
      fullText: "<script>alert('xss')</script>",
    });

    // Asc: -Infinity (4), -0 (2), 2.5 (5), +Infinity (1), NaN (0), null (3)
    expect(buildSortedRowIndices(store, 0, "asc")).toEqual([4, 2, 5, 1, 0, 3]);
    // Desc: +Infinity (1), 2.5 (5), -0 (2), -Infinity (4), NaN (0), null (3)
    expect(buildSortedRowIndices(store, 0, "desc")).toEqual([1, 5, 2, 4, 0, 3]);

    // TSV escaping turns embedded \t, \n, and \r\n into spaces in both headers and cell values.
    expect(formatRowAsTsv(store, 0)).toBe("NaN\ta b c");
    expect(formatRowAsTsv(store, 1)).toBe("Infinity\tline1 line2");
    expect(formatRowAsTsv(store, 2)).toBe("0\t<script>alert('xss')</script>");
    expect(formatRowAsTsv(store, 3)).toBe("\t");
    expect(formatRowAsTsv(store, 5)).toBe("2.5\tx  y z");

    const tsv = formatTableAsTsv(store, [4, 2, 0]);
    expect(tsv).toBe(
      [
        "num\ttxt with break",
        "-Infinity\tplain",
        "0\t<script>alert('xss')</script>",
        "NaN\ta b c",
      ].join("\n"),
    );
  });
});
