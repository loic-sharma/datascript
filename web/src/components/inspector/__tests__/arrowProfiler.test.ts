import {
  Bool,
  DateDay,
  Decimal,
  DurationMicrosecond,
  Field,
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
  appendArrowIpcBatch,
  createEmptyArrowStore,
  typeGlyphForColumn,
  type ArrowResultStore,
} from "../../results/arrowFormat.ts";
import {
  MAX_HISTOGRAM_BINS,
  filterAndSortColumnProfiles,
  formatCompactCount,
  formatNullPct,
  formatProfileFooter,
  formatProfileRowSummary,
  formatSchemaAsText,
  profileArrowStore,
} from "../arrowProfiler.ts";

function storeFromTable(
  columns: readonly SchemaColumn[],
  tables: readonly Table[],
): ArrowResultStore {
  let store = createEmptyArrowStore(columns);
  for (const t of tables) {
    store = appendArrowIpcBatch(store, tableToIPC(t, "stream"));
  }
  return store;
}

describe("arrowProfiler — dynamic truncation labelling (D-066)", () => {
  it("labels truncated profiles using the run's actual rowLimit (default and non-default)", () => {
    expect(formatProfileRowSummary(10_000, true, 10_000)).toBe(
      "of first 10,000 rows",
    );
    expect(formatProfileFooter(10_000, true, 10_000)).toBe(
      "Computed over first 10,000 rows (truncated)",
    );

    expect(formatProfileRowSummary(250, true, 250)).toBe("of first 250 rows");
    expect(formatProfileFooter(250, true, 250)).toBe(
      "Computed over first 250 rows (truncated)",
    );

    expect(formatProfileRowSummary(50_000, true, 50_000)).toBe(
      "of first 50,000 rows",
    );
    expect(formatProfileFooter(50_000, true, 50_000)).toBe(
      "Computed over first 50,000 rows (truncated)",
    );
  });

  it("labels non-truncated profiles with exact loaded row count", () => {
    expect(formatProfileRowSummary(0, false, 10_000)).toBe("0 rows");
    expect(formatProfileFooter(0, false, 10_000)).toBe("No rows to profile");
    expect(formatProfileRowSummary(1, false, 10_000)).toBe("1 row");
    expect(formatProfileFooter(1, false, 10_000)).toBe(
      "Computed over all 1 loaded row",
    );
    expect(formatProfileRowSummary(4_589, false, 10_000)).toBe("4,589 rows");
    expect(formatProfileFooter(4_589, false, 10_000)).toBe(
      "Computed over all 4,589 loaded rows",
    );
  });

  it("propagates rowLimit and truncated into ResultProfile metadata", () => {
    const cols: SchemaColumn[] = [{ name: "n", type: "long" }];
    const table = new Table({
      n: vectorFromArray([1n, 2n, 3n], new Int64()),
    });
    const store = storeFromTable(cols, [table]);

    const defTrunc = profileArrowStore(store, {
      truncated: true,
      rowLimit: 10_000,
    });
    expect(defTrunc.truncated).toBe(true);
    expect(defTrunc.rowLimit).toBe(10_000);
    expect(defTrunc.rowSummaryLabel).toBe("of first 10,000 rows");
    expect(defTrunc.footerLabel).toBe(
      "Computed over first 10,000 rows (truncated)",
    );

    const customTrunc = profileArrowStore(store, {
      truncated: true,
      rowLimit: 50,
    });
    expect(customTrunc.rowLimit).toBe(50);
    expect(customTrunc.rowSummaryLabel).toBe("of first 50 rows");
    expect(customTrunc.footerLabel).toBe(
      "Computed over first 50 rows (truncated)",
    );
  });
});

describe("arrowProfiler — numeric, temporal, categorical & edge-case columns", () => {
  it("computes multi-batch numeric statistics, histograms, and null percentages", () => {
    const cols: SchemaColumn[] = [
      { name: "amount", type: "real" },
      { name: "count", type: "long" },
    ];
    // Split across two batches to ensure multi-batch aggregation works.
    const b1 = new Table({
      amount: vectorFromArray([10, 20, null, 40, 50], new Float64()),
      count: vectorFromArray([1n, 2n, 3n, 4n, 5n], new Int64()),
    });
    const b2 = new Table({
      amount: vectorFromArray([60, 70, 80, 90, 100], new Float64()),
      count: vectorFromArray([1n, 2n, 3n, 4n, 5n], new Int64()),
    });
    const store = storeFromTable(cols, [b1, b2]);
    const profile = profileArrowStore(store);

    expect(profile.totalRows).toBe(10);
    expect(profile.columnCount).toBe(2);

    const amount = profile.columns[0]!;
    expect(amount.glyph).toBe("#");
    expect(amount.kind).toBe("numeric");
    expect(amount.nullCount).toBe(1);
    expect(amount.nonNullCount).toBe(9);
    expect(amount.nullPct).toBeCloseTo(10, 5);
    expect(amount.distinctCount).toBe(9);
    expect(amount.numericStats?.min).toBe(10);
    expect(amount.numericStats?.max).toBe(100);
    expect(amount.numericStats?.sum).toBe(520);
    expect(amount.numericStats?.mean).toBeCloseTo(520 / 9, 5);
    expect(amount.numericStats?.p50).toBe(60);
    expect(amount.numericStats?.std).toBeGreaterThan(28);
    expect(amount.distribution.kind).toBe("histogram");
    if (amount.distribution.kind === "histogram") {
      expect(amount.distribution.bins.length).toBeLessThanOrEqual(
        MAX_HISTOGRAM_BINS,
      );
      const binSum = amount.distribution.bins.reduce(
        (acc, bin) => acc + bin.count,
        0,
      );
      expect(binSum).toBe(9);
    }

    // Small integer range 1..5 uses 5 exact discrete bins with exact integer bounds (L3).
    const count = profile.columns[1]!;
    expect(count.distinctCount).toBe(5);
    expect(count.nullCount).toBe(0);
    expect(count.numericStats?.p50).toBe(3);
    expect(count.distribution.kind).toBe("histogram");
    if (count.distribution.kind === "histogram") {
      expect(count.distribution.bins).toHaveLength(5);
      expect(count.distribution.bins.every((b) => b.count === 2)).toBe(true);
      expect(count.distribution.bins.map((b) => b.startLabel)).toEqual([
        "1",
        "2",
        "3",
        "4",
        "5",
      ]);
      expect(count.distribution.bins.map((b) => b.endLabel)).toEqual([
        "1",
        "2",
        "3",
        "4",
        "5",
      ]);
    }
  });

  it("handles NaN/Infinity, all-non-finite numeric columns, large BigInts, and negative Decimal128 cleanly (H1)", () => {
    const cols: SchemaColumn[] = [
      { name: "ratio", type: "real" },
      { name: "all_non_finite", type: "real" },
      { name: "sole_nan", type: "real" },
      { name: "big_ids", type: "long" },
      { name: "price", type: "decimal" },
    ];
    // Decimal(10, 2): -1250 -> -12.5, 2500 -> 25
    const decType = new Decimal(2, 10);
    const decValues = new Uint32Array(2 * 4);
    // Two's complement -1250 across 4 little-endian u32 words
    decValues[0] = (-1250) >>> 0;
    decValues[1] = 0xffffffff;
    decValues[2] = 0xffffffff;
    decValues[3] = 0xffffffff;
    decValues[4] = 2500;
    const decData = makeData({
      type: decType,
      length: 2,
      nullCount: 0,
      data: decValues,
    });
    const table = new Table(
      new Schema([
        new Field("ratio", new Float64(), true),
        new Field("all_non_finite", new Float64(), true),
        new Field("sole_nan", new Float64(), true),
        new Field("big_ids", new Int64(), false),
        new Field("price", decType, false),
      ]),
      {
        ratio: vectorFromArray([1.5, Number.NaN], new Float64()),
        all_non_finite: vectorFromArray(
          [Number.NaN, Number.POSITIVE_INFINITY],
          new Float64(),
        ),
        sole_nan: vectorFromArray([Number.NaN, Number.NaN], new Float64()),
        big_ids: vectorFromArray(
          [9007199254740992n, 9007199254740993n],
          new Int64(),
        ),
        price: makeVector(decData),
      },
    );
    const store = storeFromTable(cols, [table]);
    const profile = profileArrowStore(store);

    // `[1.5, NaN]` has 2 distinct values -> MUST NOT be mislabelled `single_value`.
    const ratio = profile.columns[0]!;
    expect(ratio.nullCount).toBe(0);
    expect(ratio.nonNullCount).toBe(2);
    expect(ratio.distinctCount).toBe(2);
    expect(ratio.distribution.kind).toBe("stacked_shares");
    expect(ratio.numericStats?.nonFiniteCount).toBe(1);
    expect(ratio.numericStats?.min).toBe(1.5);
    expect(ratio.numericStats?.max).toBe(1.5);

    // `[NaN, Infinity]` has no finite stats, but populates `topValues` so expand never renders blank.
    const allNonFinite = profile.columns[1]!;
    expect(allNonFinite.distinctCount).toBe(2);
    expect(allNonFinite.numericStats).toBeUndefined();
    expect(allNonFinite.distribution.kind).toBe("stacked_shares");
    expect(allNonFinite.topValues?.items.map((i) => i.value)).toEqual([
      "Infinity",
      "NaN",
    ]);

    // `[NaN, NaN]` is `single_value` (`all NaN`) and still populates `topValues` for expand detail.
    const soleNan = profile.columns[2]!;
    expect(soleNan.distinctCount).toBe(1);
    expect(soleNan.distribution.kind).toBe("single_value");
    expect(soleNan.topValues?.items[0]?.value).toBe("NaN");

    // Large BigInts beyond 2^53 stay distinct and never collapse to `single_value`.
    const bigIds = profile.columns[3]!;
    expect(bigIds.distinctCount).toBe(2);
    expect(bigIds.distribution.kind).toBe("stacked_shares");
    expect(bigIds.numericStats?.minFull).toBe("9007199254740992");
    expect(bigIds.numericStats?.maxFull).toBe("9007199254740993");

    // Negative Decimal128 (-12.5 and 25)
    const price = profile.columns[4]!;
    expect(price.kind).toBe("numeric");
    expect(price.numericStats?.min).toBe(-12.5);
    expect(price.numericStats?.max).toBe(25);
    expect(price.numericStats?.mean).toBe(6.25);
  });

  it("avoids Float64 overflow in histograms, mean, std, and even-length median (H2)", () => {
    const cols: SchemaColumn[] = [
      { name: "wide", type: "real" },
      { name: "huge", type: "real" },
      { name: "large_spread", type: "real" },
      { name: "unsafe_ints", type: "long" },
      { name: "big_dec", type: "decimal(20, 2)" },
    ];
    const decBuf = new Uint32Array(8);
    const writeI128 = (slot: number, v: bigint) => {
      let x = BigInt.asUintN(128, v);
      for (let w = 0; w < 4; w += 1) {
        decBuf[slot * 4 + w] = Number(x & 0xffff_ffffn);
        x >>= 32n;
      }
    };
    writeI128(0, -12345678901234567891n);
    writeI128(1, 12345678901234567891n);

    const table = new Table({
      wide: vectorFromArray([-1e308, 1e308], new Float64()),
      huge: vectorFromArray([1e308, 1e308], new Float64()),
      large_spread: vectorFromArray([1e200, 2e200], new Float64()),
      unsafe_ints: vectorFromArray(
        [9007199254740992n, 9007199254740994n],
        new Int64(),
      ),
      big_dec: makeVector(
        makeData({
          type: new Decimal(2, 20, 128),
          length: 2,
          data: decBuf,
        }),
      ),
    });
    const profile = profileArrowStore(storeFromTable(cols, [table]));

    const wide = profile.columns[0]!;
    expect(wide.distribution.kind).toBe("histogram");
    if (wide.distribution.kind === "histogram") {
      const total = wide.distribution.bins.reduce((acc, b) => acc + b.count, 0);
      expect(total).toBe(2);
      expect(
        wide.distribution.bins.every(
          (b) =>
            !b.startLabel.includes("NaN") &&
            !b.endLabel.includes("NaN") &&
            !b.startLabel.includes("Infinity") &&
            !b.endLabel.includes("Infinity"),
        ),
      ).toBe(true);
    }
    expect(wide.numericStats?.p50).toBe(0);
    expect(wide.numericStats?.mean).toBe(0);
    expect(wide.numericStats?.std).toBe(1e308);
    expect(wide.numericStats?.sum).toBe(0);
    expect(Number.isFinite(wide.numericStats?.mean ?? Number.NaN)).toBe(true);
    expect(Number.isFinite(wide.numericStats?.std ?? Number.NaN)).toBe(true);

    const huge = profile.columns[1]!;
    expect(huge.numericStats?.p50).toBe(1e308);
    expect(huge.numericStats?.mean).toBe(1e308);
    expect(huge.numericStats?.std).toBe(0);
    expect(Number.isFinite(huge.numericStats?.p50 ?? Number.NaN)).toBe(true);

    const largeSpread = profile.columns[2]!;
    expect(largeSpread.numericStats?.mean).toBe(1.5e200);
    expect(largeSpread.numericStats?.std).toBe(0.5e200);
    expect(Number.isFinite(largeSpread.numericStats?.std ?? Number.NaN)).toBe(
      true,
    );

    // L1: BigInts beyond Number.MAX_SAFE_INTEGER must not use discrete-integer binning.
    const unsafeInts = profile.columns[3]!;
    expect(unsafeInts.distribution.kind).toBe("histogram");
    if (unsafeInts.distribution.kind === "histogram") {
      expect(unsafeInts.distribution.bins).toHaveLength(13);
    }

    // Nit: high-precision Decimal128 minFull/maxFull stay unrounded.
    const bigDec = profile.columns[4]!;
    expect(bigDec.numericStats?.minFull).toBe("-123456789012345678.91");
    expect(bigDec.numericStats?.maxFull).toBe("123456789012345678.91");
  });

  it("keeps >80-char dynamic/arrow.json payloads distinct even when sharing a long prefix (H3)", () => {
    const prefix = `{"service":"analytics-ingestion-pipeline","region":"eu-central-1","payload":"${"x".repeat(40)}`;
    const j1 = `${prefix}_1"}`;
    const j2 = `${prefix}_2"}`;
    const j3 = `${prefix}_3"}`;
    expect(j1.slice(0, 80)).toBe(j2.slice(0, 80));

    const jsonField = new Field(
      "meta",
      new Utf8(),
      true,
      new Map([["ARROW:extension:name", "arrow.json"]]),
    );
    const table = new Table(new Schema([jsonField]), {
      meta: vectorFromArray([j1, j2, j3, j1], new Utf8()),
    });
    const cols: SchemaColumn[] = [{ name: "meta", type: "dynamic" }];
    const profile = profileArrowStore(storeFromTable(cols, [table]));

    const meta = profile.columns[0]!;
    expect(meta.glyph).toBe("{}");
    expect(meta.distinctCount).toBe(3);
    expect(meta.distribution.kind).toBe("stacked_shares");
    expect(meta.topValues?.items[0]?.fullValue).toBe(j1);
    expect(meta.topValues?.items[0]?.value.endsWith("…")).toBe(true);
  });

  it("handles sliced Arrow batches (offset > 0), duplicate column names, empty strings, pre-1970 dates, Date32, and negative timespans", () => {
    // Sliced batch with offset > 0 and nulls in bitmap
    const fullTable = new Table({
      a: vectorFromArray([10n, null, 30n, 40n, null], new Int64()),
      b: vectorFromArray(["", "x", "", null, "y"], new Utf8()),
    });
    const sliced = fullTable.slice(1, 5); // [null, 30, 40, null] and ["x", "", null, "y"]
    const store: ArrowResultStore = {
      columns: [
        { name: "dup", type: "long" },
        { name: "dup", type: "string" },
      ],
      chunks: [{ batch: sliced.batches[0]!, rowOffset: 0, numRows: 4 }],
      totalRows: 4,
      hasNullByCol: [true, true],
      arrowFields: sliced.schema.fields,
    };
    const profile = profileArrowStore(store);
    expect(profile.columns).toHaveLength(2);
    expect(profile.columns[0]!.colIndex).toBe(0);
    expect(profile.columns[0]!.nullCount).toBe(2);
    expect(profile.columns[0]!.distinctCount).toBe(2);
    expect(profile.columns[0]!.numericStats?.min).toBe(30);
    expect(profile.columns[0]!.numericStats?.max).toBe(40);

    expect(profile.columns[1]!.colIndex).toBe(1);
    expect(profile.columns[1]!.nullCount).toBe(1);
    expect(profile.columns[1]!.distinctCount).toBe(3);
    expect(profile.columns[1]!.topValues?.items.some((i) => i.value === "")).toBe(
      true,
    );

    // Pre-1970 & BCE negative-year timestamps, Date32, and negative timespan
    const bce500 = BigInt(Date.UTC(-500, 0, 1)) * 1_000n; // -000500-01-01T00:00:00Z
    const pre1970 = -86_400_000_000n; // 1969-12-31T00:00:00Z
    const epoch = 0n; // 1970-01-01T00:00:00Z
    const temporalTable = new Table(
      new Schema([
        new Field("old_ts", new TimestampMicrosecond("UTC"), false),
        new Field("day", new DateDay(), false),
        new Field("neg_dur", new DurationMicrosecond(), false),
      ]),
      {
        old_ts: makeVector(
          makeData({
            type: new TimestampMicrosecond("UTC"),
            length: 3,
            data: BigInt64Array.from([bce500, pre1970, epoch]),
          }),
        ),
        day: makeVector(
          makeData({
            type: new DateDay(),
            length: 3,
            data: Int32Array.from([0, 1, 2]),
          }),
        ),
        neg_dur: makeVector(
          makeData({
            type: new DurationMicrosecond(),
            length: 3,
            data: BigInt64Array.from([-2_000_000n, 1_000_000n, 4_000_000n]),
          }),
        ),
      },
    );
    const tProfile = profileArrowStore(
      storeFromTable(
        [
          { name: "old_ts", type: "datetime" },
          { name: "day", type: "Date32", arrowType: "Date32" },
          { name: "neg_dur", type: "timespan" },
        ],
        [temporalTable],
      ),
    );
    expect(tProfile.columns[0]!.temporalStats?.minDisplay).toBe("-0500-01-01");
    expect(tProfile.columns[0]!.temporalStats?.p50Display).toBe("1969-12-31");
    expect(tProfile.columns[0]!.temporalStats?.maxDisplay).toBe("1970-01-01");
    expect(tProfile.columns[1]!.glyph).toBe("dt");
    expect(tProfile.columns[1]!.temporalStats?.minDisplay).toBe("1970-01-01");
    expect(tProfile.columns[1]!.temporalStats?.maxDisplay).toBe("1970-01-03");
    expect(tProfile.columns[2]!.temporalStats?.minDisplay).toBe("-00:00:02");
    expect(tProfile.columns[2]!.temporalStats?.secondaryLabel).toBe("mean");
    expect(tProfile.columns[2]!.temporalStats?.secondaryDisplay).toBe("00:00:01");

    // Projection-only Arrow type glyphs without an Arrow Field (Source Schema view, L4)
    expect(
      typeGlyphForColumn({ name: "s", type: "Struct", arrowType: "Struct<a: Int64>" }),
    ).toBe("{}");
    expect(
      typeGlyphForColumn({ name: "l", type: "List", arrowType: "List<Utf8>" }),
    ).toBe("{}");
    expect(
      typeGlyphForColumn({ name: "m", type: "Map", arrowType: "Map<Utf8, Int64>" }),
    ).toBe("{}");
    expect(
      typeGlyphForColumn({ name: "f", type: "Float16", arrowType: "Float16" }),
    ).toBe("#");
  });

  it("profiles datetime and timespan columns with histograms and exact stats", () => {
    const cols: SchemaColumn[] = [
      { name: "ts", type: "datetime" },
      { name: "dur", type: "timespan" },
    ];
    const d1 = 1_704_067_200_000_000n; // 2024-01-01T00:00:00Z
    const d2 = 1_706_745_600_000_000n; // 2024-02-01T00:00:00Z
    const d3 = 1_709_251_200_000_000n; // 2024-03-01T00:00:00Z
    const tsVec = makeVector(
      makeData({
        type: new TimestampMicrosecond("UTC"),
        length: 4,
        data: BigInt64Array.from([d1, d2, d2, d3]),
      }),
    );
    const durVec = makeVector(
      makeData({
        type: new DurationMicrosecond(),
        length: 4,
        data: BigInt64Array.from([
          1_000_000n,
          2_000_000n,
          3_000_000n,
          6_000_000n,
        ]),
      }),
    );
    const table = new Table(
      new Schema([
        new Field("ts", new TimestampMicrosecond("UTC"), true),
        new Field("dur", new DurationMicrosecond(), true),
      ]),
      { ts: tsVec, dur: durVec },
    );
    const store = storeFromTable(cols, [table]);
    const profile = profileArrowStore(store);

    const ts = profile.columns[0]!;
    expect(ts.glyph).toBe("dt");
    expect(ts.kind).toBe("datetime");
    expect(ts.distinctCount).toBe(3);
    expect(ts.distribution.kind).toBe("histogram");
    expect(ts.temporalStats?.minDisplay).toBe("2024-01-01");
    expect(ts.temporalStats?.maxDisplay).toBe("2024-03-01");
    expect(ts.temporalStats?.secondaryLabel).toBe("span");
    expect(ts.temporalStats?.secondaryDisplay).toBe("60.00:00:00");

    const dur = profile.columns[1]!;
    expect(dur.glyph).toBe("ts");
    expect(dur.kind).toBe("timespan");
    expect(dur.distribution.kind).toBe("histogram");
    expect(dur.temporalStats?.minDisplay).toBe("00:00:01");
    expect(dur.temporalStats?.maxDisplay).toBe("00:00:06");
    expect(dur.temporalStats?.secondaryLabel).toBe("mean");
    expect(dur.temporalStats?.secondaryDisplay).toBe("00:00:03");
  });

  it("detects categorical stacked shares, ≈ unique, single_value, all_null, and bool columns", () => {
    const cols: SchemaColumn[] = [
      { name: "region", type: "string" },
      { name: "email", type: "string" },
      { name: "currency", type: "string" },
      { name: "coupon", type: "string" },
      { name: "active", type: "bool" },
    ];
    const table = new Table({
      region: vectorFromArray(
        ["EU", "EU", "EU", "US", "US", "APAC", "LATAM", "MEA", "UK", "JP"],
        new Utf8(),
      ),
      email: vectorFromArray(
        [
          "a@x",
          "b@x",
          "c@x",
          "d@x",
          "e@x",
          "f@x",
          "g@x",
          "h@x",
          "i@x",
          "j@x",
        ],
        new Utf8(),
      ),
      currency: vectorFromArray(
        ["EUR", "EUR", "EUR", "EUR", "EUR", "EUR", "EUR", "EUR", "EUR", null],
        new Utf8(),
      ),
      coupon: vectorFromArray(
        [null, null, null, null, null, null, null, null, null, null],
        new Utf8(),
      ),
      active: vectorFromArray(
        [true, false, true, true, false, true, false, true, true, true],
        new Bool(),
      ),
    });
    const store = storeFromTable(cols, [table]);
    const profile = profileArrowStore(store);

    // 7 distinct values -> stacked shares (top 4 + "3 others")
    const region = profile.columns[0]!;
    expect(region.distribution.kind).toBe("stacked_shares");
    if (region.distribution.kind === "stacked_shares") {
      expect(region.distribution.segments).toHaveLength(5);
      expect(region.distribution.segments[0]!.label).toBe("EU");
      expect(region.distribution.segments[0]!.count).toBe(3);
      expect(region.distribution.segments[4]!.isOthers).toBe(true);
      expect(region.distribution.segments[4]!.label).toBe("3 others");
    }
    expect(region.topValues?.items[0]?.value).toBe("EU");
    expect(region.topValues?.othersDistinctCount).toBe(3);

    // 10/10 distinct strings -> ≈ unique
    const email = profile.columns[1]!;
    expect(email.distinctCount).toBe(10);
    expect(email.distribution.kind).toBe("approx_unique");

    // 1 distinct string -> all "EUR" (quoted) with 10% nulls
    const currency = profile.columns[2]!;
    expect(currency.distinctCount).toBe(1);
    expect(currency.nullPct).toBeCloseTo(10, 5);
    expect(currency.distribution).toEqual({
      kind: "single_value",
      displayValue: "EUR",
      fullValue: "EUR",
      quoted: true,
    });

    // 10/10 nulls -> all NULL
    const coupon = profile.columns[3]!;
    expect(coupon.distinctCount).toBe(0);
    expect(coupon.nullPct).toBe(100);
    expect(coupon.distribution.kind).toBe("all_null");

    // Bool -> stacked_shares (70% true, 30% false)
    const active = profile.columns[4]!;
    expect(active.glyph).toBe("b");
    expect(active.distribution.kind).toBe("stacked_shares");
    expect(active.topValues?.items[0]).toMatchObject({
      value: "true",
      count: 7,
      pctOfTotal: 70,
    });
  });

  it("handles 2-row bool columns without marking them ≈ unique, and handles 0-row / Null-typed stores", () => {
    const boolCols: SchemaColumn[] = [{ name: "flag", type: "bool" }];
    const boolTable = new Table({
      flag: vectorFromArray([true, false], new Bool()),
    });
    const boolProfile = profileArrowStore(storeFromTable(boolCols, [boolTable]));
    expect(boolProfile.columns[0]!.distribution.kind).toBe("stacked_shares");

    // Empty 0-row store
    const emptyStore = createEmptyArrowStore([
      { name: "a", type: "string" },
      { name: "b", type: "long" },
    ]);
    const emptyProfile = profileArrowStore(emptyStore);
    expect(emptyProfile.totalRows).toBe(0);
    expect(emptyProfile.columns[0]!.distribution.kind).toBe("empty");
    expect(emptyProfile.columns[1]!.distribution.kind).toBe("empty");

    // Arrow Null type column
    const nullCols: SchemaColumn[] = [
      { name: "empty_col", type: "Null", arrowType: "Null" },
    ];
    const nullVec = makeVector(
      makeData({ type: new Null(), length: 3, nullCount: 3 }),
    );
    const nullTable = new Table(
      new Schema([new Field("empty_col", new Null(), true)]),
      { empty_col: nullVec },
    );
    const nullProfile = profileArrowStore(storeFromTable(nullCols, [nullTable]));
    expect(nullProfile.columns[0]!.nullCount).toBe(3);
    expect(nullProfile.columns[0]!.distribution.kind).toBe("all_null");
  });
});

describe("arrowProfiler — filtering, sorting, and formatting helpers", () => {
  it("filters by name/type and sorts by Default, Name, Null %, and Distinct", () => {
    const cols: SchemaColumn[] = [
      { name: "zeta", type: "string" },
      { name: "alpha", type: "long" },
      { name: "beta", type: "string" },
    ];
    const table = new Table({
      zeta: vectorFromArray(["a", "a", null, null], new Utf8()), // 50% null, 1 distinct
      alpha: vectorFromArray([1n, 2n, 3n, 4n], new Int64()), // 0% null, 4 distinct
      beta: vectorFromArray(["x", "y", "x", null], new Utf8()), // 25% null, 2 distinct
    });
    const profile = profileArrowStore(storeFromTable(cols, [table]));

    expect(
      filterAndSortColumnProfiles(profile.columns, "", "default").map(
        (c) => c.column.name,
      ),
    ).toEqual(["zeta", "alpha", "beta"]);

    expect(
      filterAndSortColumnProfiles(profile.columns, "", "name").map(
        (c) => c.column.name,
      ),
    ).toEqual(["alpha", "beta", "zeta"]);

    expect(
      filterAndSortColumnProfiles(profile.columns, "", "nullPct").map(
        (c) => c.column.name,
      ),
    ).toEqual(["zeta", "beta", "alpha"]);

    expect(
      filterAndSortColumnProfiles(profile.columns, "", "distinct").map(
        (c) => c.column.name,
      ),
    ).toEqual(["alpha", "beta", "zeta"]);

    expect(
      filterAndSortColumnProfiles(profile.columns, "long", "default").map(
        (c) => c.column.name,
      ),
    ).toEqual(["alpha"]);

    expect(
      filterAndSortColumnProfiles(profile.columns, "ET", "name").map(
        (c) => c.column.name,
      ),
    ).toEqual(["beta", "zeta"]);
  });

  it("formats null percentages, compact counts, and schema text cleanly", () => {
    expect(formatNullPct(0, 0, 100)).toBe("0%");
    expect(formatNullPct(0.05, 1, 2000)).toBe("<0.1%");
    expect(formatNullPct(0.4, 4, 1000)).toBe("0.4%");
    expect(formatNullPct(50.0, 5, 10)).toBe("50%");
    expect(formatNullPct(99.98, 9998, 10000)).toBe("99.9%");
    expect(formatNullPct(100, 10, 10)).toBe("100%");

    expect(formatCompactCount(4512)).toBe("4,512");
    expect(formatCompactCount(125_000)).toBe("125K");
    expect(formatCompactCount(1_450_000)).toBe("1.5M");

    expect(
      formatSchemaAsText([
        { name: "order_id", type: "string" },
        { name: "amount", type: "real" },
        { name: "raw_bin", type: "Binary", arrowType: "Binary" },
      ]),
    ).toBe("order_id: string\namount: real\nraw_bin: Binary (arrow: Binary)");
  });
});
