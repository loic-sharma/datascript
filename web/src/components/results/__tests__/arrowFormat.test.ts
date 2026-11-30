import {
  Bool,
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
  createEmptyArrowStore,
  formatArrowScalar,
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
});
