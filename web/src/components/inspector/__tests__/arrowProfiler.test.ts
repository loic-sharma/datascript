import {
  Bool,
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

    // Small integer range 1..5 uses 5 exact bins instead of 13 sparse ones.
    const count = profile.columns[1]!;
    expect(count.distinctCount).toBe(5);
    expect(count.nullCount).toBe(0);
    expect(count.numericStats?.p50).toBe(3);
    expect(count.distribution.kind).toBe("histogram");
    if (count.distribution.kind === "histogram") {
      expect(count.distribution.bins).toHaveLength(5);
      expect(count.distribution.bins.every((b) => b.count === 2)).toBe(true);
    }
  });

  it("handles NaN/Infinity in real columns and Decimal128 values cleanly", () => {
    const cols: SchemaColumn[] = [
      { name: "ratio", type: "real" },
      { name: "price", type: "decimal" },
    ];
    // Decimal(10, 2): 1250 -> 12.5, 2500 -> 25
    const decType = new Decimal(2, 10);
    const decValues = new Uint32Array(2 * 4);
    decValues[0] = 1250;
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
        new Field("price", decType, false),
      ]),
      {
        ratio: vectorFromArray([1.5, Number.NaN], new Float64()),
        price: makeVector(decData),
      },
    );
    const store = storeFromTable(cols, [table]);
    const profile = profileArrowStore(store);

    const ratio = profile.columns[0]!;
    expect(ratio.nullCount).toBe(0);
    expect(ratio.nonNullCount).toBe(2);
    expect(ratio.numericStats?.nonFiniteCount).toBe(1);
    expect(ratio.numericStats?.min).toBe(1.5);
    expect(ratio.numericStats?.max).toBe(1.5);

    const price = profile.columns[1]!;
    expect(price.kind).toBe("numeric");
    expect(price.numericStats?.min).toBe(12.5);
    expect(price.numericStats?.max).toBe(25);
    expect(price.numericStats?.mean).toBe(18.75);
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
