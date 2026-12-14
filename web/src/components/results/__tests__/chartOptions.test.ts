import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Decimal,
  Float64,
  Int64,
  Table,
  TimestampMicrosecond,
  Utf8,
  makeData,
  makeVector,
  tableToIPC,
  vectorFromArray,
} from "apache-arrow";
import { describe, expect, it, vi } from "vitest";
import type { RenderSpec, SchemaColumn } from "../../../runtime/types.ts";
import {
  appendArrowIpcBatch,
  createEmptyArrowStore,
  type ArrowResultStore,
} from "../arrowFormat.ts";
import {
  MAX_CHART_CATEGORIES,
  MAX_CHART_MATRIX_POINTS,
  MAX_CHART_SERIES,
  MAX_PIE_SLICES,
  buildChartFromRenderSpec,
  isVisualRenderSpec,
} from "../chartOptions.ts";
import { buildChartExportFilename } from "../ChartResultsView.tsx";
import { DARK_CHART_PALETTE, LIGHT_CHART_PALETTE } from "../chartTheme.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOKENS_CSS_PATH = path.resolve(THIS_DIR, "../../../styles/tokens.css");

function buildStoreFromVectors(
  columns: SchemaColumn[],
  vectors: Record<string, ReturnType<typeof makeVector>>,
): ArrowResultStore {
  const ordered: Record<string, ReturnType<typeof makeVector>> = {};
  for (const col of columns) {
    ordered[col.name] = vectors[col.name]!;
  }
  const table = new Table(ordered);
  const ipc = tableToIPC(table, "stream");
  return appendArrowIpcBatch(createEmptyArrowStore(columns), ipc);
}

/**
 * Wraps an `ArrowResultStore` so tests can observe the highest logical row index accessed during
 * chart building, proving cardinality caps short-circuit early without relying on wall-clock timing.
 */
function instrumentStoreRowReads(store: ArrowResultStore): {
  store: ArrowResultStore;
  getMaxRowRead: () => number;
} {
  let maxRowRead = -1;
  const wrappedChunks = store.chunks.map((chunk) => {
    const wrappedBatch = new Proxy(chunk.batch, {
      get(target, prop, receiver) {
        if (prop === "getChildAt") {
          return (colIndex: number) => {
            const vec = target.getChildAt(colIndex);
            if (!vec) {
              return vec;
            }
            return new Proxy(vec, {
              get(vTarget, vProp, vReceiver) {
                if (vProp === "get") {
                  return (localRow: number) => {
                    const globalRow = chunk.rowOffset + localRow;
                    if (globalRow > maxRowRead) {
                      maxRowRead = globalRow;
                    }
                    return vTarget.get(localRow);
                  };
                }
                const val = Reflect.get(vTarget, vProp, vReceiver);
                return typeof val === "function" ? val.bind(vTarget) : val;
              },
            });
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    return { ...chunk, batch: wrappedBatch };
  });
  return {
    store: { ...store, chunks: wrappedChunks },
    getMaxRowRead: () => maxRowRead,
  };
}

describe("chartTheme — matches tokens.css", () => {
  it("keeps dark and light fallback palettes aligned with web/src/styles/tokens.css", () => {
    const css = fs.readFileSync(TOKENS_CSS_PATH, "utf8");
    const darkBlock = css.slice(
      css.indexOf('[data-theme="dark"] {'),
      css.indexOf('[data-theme="light"] {'),
    );
    const lightBlock = css.slice(css.indexOf('[data-theme="light"] {'));

    const parseVars = (block: string) => {
      const map = new Map<string, string>();
      for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
        map.set(m[1]!, m[2]!.trim().toLowerCase());
      }
      return map;
    };

    const darkVars = parseVars(darkBlock);
    const lightVars = parseVars(lightBlock);

    for (let i = 0; i < 8; i += 1) {
      expect(DARK_CHART_PALETTE.vizColors[i]!.toLowerCase()).toBe(
        darkVars.get(`--viz-${i + 1}`),
      );
      expect(LIGHT_CHART_PALETTE.vizColors[i]!.toLowerCase()).toBe(
        lightVars.get(`--viz-${i + 1}`),
      );
    }
    const normalizeCss = (v: string) =>
      v
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ")
        .replace(/\b0\.(\d*?)0+\b/g, (_, d: string) => (d ? `0.${d}` : "0"));

    const tokenChecks: ReadonlyArray<
      [keyof typeof DARK_CHART_PALETTE, string]
    > = [
      ["surfaceBase", "--surface-base"],
      ["surfaceRaised", "--surface-raised"],
      ["surfaceOverlay", "--surface-overlay"],
      ["borderSubtle", "--border-subtle"],
      ["borderDefault", "--border-default"],
      ["borderStrong", "--border-strong"],
      ["textPrimary", "--text-primary"],
      ["textSecondary", "--text-secondary"],
      ["textTertiary", "--text-tertiary"],
      ["textDisabled", "--text-disabled"],
      ["accent", "--accent"],
      ["accentFill", "--accent-fill"],
    ];

    for (const [prop, cssVar] of tokenChecks) {
      expect(normalizeCss(String(DARK_CHART_PALETTE[prop]))).toBe(
        normalizeCss(darkVars.get(cssVar)!),
      );
      expect(normalizeCss(String(LIGHT_CHART_PALETTE[prop]))).toBe(
        normalizeCss(lightVars.get(cssVar)!),
      );
    }
  });
});

describe("buildChartFromRenderSpec — all 9 render kinds", () => {
  it("handles `table` as a non-visual pass-through", () => {
    const spec: RenderSpec = { kind: "table", title: "Raw orders" };
    expect(isVisualRenderSpec(spec)).toBe(false);
    const store = createEmptyArrowStore([{ name: "id", type: "long" }]);
    expect(buildChartFromRenderSpec(spec, store, DARK_CHART_PALETTE)).toEqual({
      kind: "table",
      title: "Raw orders",
    });
  });

  it("maps `timechart` with multi-column series, UTC time axis, titles, ymin/ymax, and legend", () => {
    const t1 = 1_704_067_200_000_000n; // 2024-01-01T00:00:00Z
    const t2 = 1_706_745_600_000_000n; // 2024-02-01T00:00:00Z
    const store = buildStoreFromVectors(
      [
        { name: "month", type: "datetime" },
        { name: "region", type: "string" },
        { name: "segment", type: "string" },
        { name: "revenue", type: "real" },
      ],
      {
        month: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([t2, t1, t1, t2]),
          }),
        ),
        region: vectorFromArray(["EMEA", "EMEA", "APAC", "APAC"], new Utf8()),
        segment: vectorFromArray(["Ent", "Ent", "SMB", "SMB"], new Utf8()),
        revenue: vectorFromArray([240.5, 120.0, 90.0, 150.0], new Float64()),
      },
    );

    const spec: RenderSpec = {
      kind: "timechart",
      x: "month",
      y: ["revenue"],
      series: ["region", "segment"],
      title: "Monthly Revenue",
      xtitle: "Month",
      ytitle: "EUR",
      legend: "visible",
      ymin: 0,
      ymax: 300,
    };

    expect(isVisualRenderSpec(spec)).toBe(true);
    const res = buildChartFromRenderSpec(spec, store, DARK_CHART_PALETTE);
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;

    expect(res.seriesCount).toBe(2);
    expect(res.pointCount).toBe(4);
    expect(res.supportsZoom).toBe(true);
    expect(res.option.useUTC).toBe(true);
    expect(res.option.animation).toBe(false);
    expect(res.option.color).toEqual([...DARK_CHART_PALETTE.vizColors]);

    const xAxis = res.option.xAxis as { type: string; name?: string };
    const yAxis = res.option.yAxis as {
      type: string;
      name?: string;
      min?: number;
      max?: number;
    };
    expect(xAxis.type).toBe("time");
    expect(xAxis.name).toBe("Month");
    expect(yAxis.type).toBe("value");
    expect(yAxis.name).toBe("EUR");
    expect(yAxis.min).toBe(0);
    expect(yAxis.max).toBe(300);

    const series = res.option.series as Array<{
      name: string;
      type: string;
      data: Array<[number, number]>;
    }>;
    expect(series.map((s) => s.name)).toEqual(["EMEA · Ent", "APAC · SMB"]);
    // Points must be sorted chronologically ascending (t1 before t2).
    expect(series[0]!.data).toEqual([
      [1_704_067_200_000, 120],
      [1_706_745_600_000, 240.5],
    ]);
  });

  it("maps `linechart` with numeric x-axis and hidden legend", () => {
    const store = buildStoreFromVectors(
      [
        { name: "step", type: "long" },
        { name: "a", type: "real" },
        { name: "b", type: "real" },
      ],
      {
        step: vectorFromArray([3n, 1n, 2n], new Int64()),
        a: vectorFromArray([30, 10, 20], new Float64()),
        b: vectorFromArray([15, 5, 10], new Float64()),
      },
    );

    const res = buildChartFromRenderSpec(
      {
        kind: "linechart",
        x: "step",
        y: ["a", "b"],
        legend: "hidden",
      },
      store,
      LIGHT_CHART_PALETTE,
    );
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;

    const xAxis = res.option.xAxis as { type: string; scale?: boolean };
    expect(xAxis.type).toBe("value");
    expect(xAxis.scale).toBe(true);
    expect((res.option.legend as { show?: boolean }).show).toBe(false);
    const series = res.option.series as Array<{
      name: string;
      data: Array<[number, number]>;
    }>;
    expect(series[0]!.name).toBe("a");
    expect(series[0]!.data).toEqual([
      [1, 10],
      [2, 20],
      [3, 30],
    ]);
  });

  it("maps `areachart` with `stacked` and `stacked100` normalization", () => {
    const store = buildStoreFromVectors(
      [
        { name: "x", type: "long" },
        { name: "a", type: "real" },
        { name: "b", type: "real" },
      ],
      {
        x: vectorFromArray([1n, 2n], new Int64()),
        a: vectorFromArray([20, 30], new Float64()),
        b: vectorFromArray([80, 70], new Float64()),
      },
    );

    const stacked100 = buildChartFromRenderSpec(
      {
        kind: "areachart",
        x: "x",
        y: ["a", "b"],
        stacking: "stacked100",
      },
      store,
      DARK_CHART_PALETTE,
    );
    expect(stacked100.kind).toBe("echarts");
    if (stacked100.kind !== "echarts") return;

    const yAxis = stacked100.option.yAxis as { min?: number; max?: number };
    expect(yAxis.min).toBe(0);
    expect(yAxis.max).toBe(100);
    const series = stacked100.option.series as Array<{
      stack?: string;
      areaStyle?: object;
      data: Array<[number, number, number]>;
    }>;
    expect(series[0]!.stack).toBe("total");
    expect(series[0]!.areaStyle).toBeDefined();
    expect(series[0]!.data).toEqual([
      [1, 20, 20],
      [2, 30, 30],
    ]);
    expect(series[1]!.data).toEqual([
      [1, 80, 80],
      [2, 70, 70],
    ]);
  });

  it("maps `columnchart` (vertical) and `barchart` (horizontal) with inverted axes & stacking", () => {
    const store = buildStoreFromVectors(
      [
        { name: "country", type: "string" },
        { name: "channel", type: "string" },
        { name: "revenue", type: "real" },
      ],
      {
        country: vectorFromArray(["DE", "DE", "US", "US"], new Utf8()),
        channel: vectorFromArray(["Web", "Direct", "Web", "Direct"], new Utf8()),
        revenue: vectorFromArray([60, 40, 25, 75], new Float64()),
      },
    );

    const bar = buildChartFromRenderSpec(
      {
        kind: "barchart",
        x: "country",
        y: ["revenue"],
        series: ["channel"],
        xtitle: "Country",
        ytitle: "Revenue",
        stacking: "stacked",
      },
      store,
      DARK_CHART_PALETTE,
    );
    expect(bar.kind).toBe("echarts");
    if (bar.kind !== "echarts") return;

    // Horizontal barchart turns the chart: category is yAxis (inverse: true), value is xAxis.
    const xAxis = bar.option.xAxis as { type: string; name?: string };
    const yAxis = bar.option.yAxis as {
      type: string;
      inverse?: boolean;
      name?: string;
      data?: string[];
    };
    expect(xAxis.type).toBe("value");
    expect(xAxis.name).toBe("Revenue");
    expect(yAxis.type).toBe("category");
    expect(yAxis.inverse).toBe(true);
    expect(yAxis.name).toBe("Country");
    expect(yAxis.data).toEqual(["DE", "US"]);

    const barSeries = bar.option.series as Array<{
      name: string;
      type: string;
      stack?: string;
      data: number[];
    }>;
    expect(barSeries).toHaveLength(2);
    expect(barSeries[0]!.stack).toBe("total");
    expect(barSeries[0]!.data).toEqual([60, 25]);
    expect(barSeries[1]!.data).toEqual([40, 75]);

    const col = buildChartFromRenderSpec(
      {
        kind: "columnchart",
        x: "country",
        y: ["revenue"],
        series: ["channel"],
        stacking: "stacked100",
      },
      store,
      DARK_CHART_PALETTE,
    );
    expect(col.kind).toBe("echarts");
    if (col.kind !== "echarts") return;
    expect((col.option.xAxis as { type: string }).type).toBe("category");
    expect((col.option.yAxis as { type: string; max?: number }).type).toBe(
      "value",
    );
    expect((col.option.yAxis as { max?: number }).max).toBe(100);
    const colSeries = col.option.series as Array<{ data: number[] }>;
    expect(colSeries[0]!.data).toEqual([60, 25]);
    expect(colSeries[1]!.data).toEqual([40, 75]);
  });

  it("maps `piechart` slices and degrades cleanly on negative values", () => {
    const store = buildStoreFromVectors(
      [
        { name: "region", type: "string" },
        { name: "orders", type: "long" },
      ],
      {
        region: vectorFromArray(["EMEA", "APAC", "AMER"], new Utf8()),
        orders: vectorFromArray([50n, 30n, 20n], new Int64()),
      },
    );

    const res = buildChartFromRenderSpec(
      {
        kind: "piechart",
        x: "region",
        y: ["orders"],
        title: "Orders share",
      },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;
    expect(res.supportsZoom).toBe(false);
    const series = res.option.series as Array<{
      type: string;
      data: Array<{ name: string; value: number }>;
    }>;
    expect(series[0]!.type).toBe("pie");
    expect(series[0]!.data).toEqual([
      { name: "EMEA", value: 50 },
      { name: "APAC", value: 30 },
      { name: "AMER", value: 20 },
    ]);

    const negStore = buildStoreFromVectors(
      [
        { name: "region", type: "string" },
        { name: "delta", type: "real" },
      ],
      {
        region: vectorFromArray(["EMEA", "APAC"], new Utf8()),
        delta: vectorFromArray([50, -10], new Float64()),
      },
    );
    const negRes = buildChartFromRenderSpec(
      { kind: "piechart", x: "region", y: ["delta"] },
      negStore,
      DARK_CHART_PALETTE,
    );
    expect(negRes.kind).toBe("degraded");
    if (negRes.kind === "degraded") {
      expect(negRes.reason).toBe("invalid-pie-values");
    }
  });

  it("maps `scatterchart` with two numeric dimensions and optional series", () => {
    const store = buildStoreFromVectors(
      [
        { name: "orders", type: "long" },
        { name: "revenue", type: "real" },
        { name: "tier", type: "string" },
      ],
      {
        orders: vectorFromArray([5n, 12n, 3n], new Int64()),
        revenue: vectorFromArray([120.5, 480.0, 75.25], new Float64()),
        tier: vectorFromArray(["Pro", "Pro", "Free"], new Utf8()),
      },
    );

    const res = buildChartFromRenderSpec(
      {
        kind: "scatterchart",
        x: "orders",
        y: ["revenue"],
        series: ["tier"],
      },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;

    expect(res.seriesCount).toBe(2);
    const series = res.option.series as Array<{
      type: string;
      name: string;
      data: Array<[number, number]>;
    }>;
    expect(series[0]!.type).toBe("scatter");
    expect(series[0]!.name).toBe("Pro");
    expect(series[0]!.data).toEqual([
      [5, 120.5],
      [12, 480],
    ]);
    expect(series[1]!.name).toBe("Free");
    expect(series[1]!.data).toEqual([[3, 75.25]]);
  });

  it("maps `card` to KPI items from row 0 (including NULL and Decimal128 scaling)", () => {
    // 12345.67 with scale 2 -> unscaled 1234567
    const decWords = new Uint32Array([1_234_567, 0, 0, 0]);
    const decData = makeData({
      type: new Decimal(2, 10, 128),
      data: decWords,
      length: 1,
    });
    const store = buildStoreFromVectors(
      [
        { name: "total_orders", type: "long" },
        { name: "revenue", type: "decimal" },
        { name: "note", type: "string" },
      ],
      {
        total_orders: vectorFromArray([42n], new Int64()),
        revenue: makeVector(decData),
        note: vectorFromArray([null], new Utf8()),
      },
    );

    const res = buildChartFromRenderSpec(
      {
        kind: "card",
        y: ["total_orders", "revenue", "note"],
        title: "Headline KPIs",
      },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("card");
    if (res.kind !== "card") return;
    expect(res.title).toBe("Headline KPIs");
    expect(res.totalRows).toBe(1);
    expect(res.items).toEqual([
      {
        columnName: "total_orders",
        columnType: "long",
        typeGlyph: "#",
        isNumeric: true,
        isNull: false,
        display: "42",
        fullText: "42",
      },
      {
        columnName: "revenue",
        columnType: "decimal",
        typeGlyph: "#",
        isNumeric: true,
        isNull: false,
        display: "12345.67",
        fullText: "12345.67",
      },
      {
        columnName: "note",
        columnType: "string",
        typeGlyph: "T",
        isNumeric: false,
        isNull: true,
        display: "NULL",
        fullText: "",
      },
    ]);
  });

  it("extracts scaled Arrow Decimal128 numbers for ECharts series", () => {
    // Two rows: 123.45 and -0.50 (scale 2 -> 12345 and -50 in two's complement 128-bit)
    const words = new Uint32Array([
      12_345,
      0,
      0,
      0,
      0xffff_ffce, // -50
      0xffff_ffff,
      0xffff_ffff,
      0xffff_ffff,
    ]);
    const decVec = makeVector(
      makeData({
        type: new Decimal(2, 10, 128),
        data: words,
        length: 2,
      }),
    );
    const store = buildStoreFromVectors(
      [
        { name: "label", type: "string" },
        { name: "amount", type: "decimal" },
      ],
      {
        label: vectorFromArray(["A", "B"], new Utf8()),
        amount: decVec,
      },
    );
    const res = buildChartFromRenderSpec(
      { kind: "columnchart", x: "label", y: ["amount"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;
    const series = res.option.series as Array<{
      data: Array<number | { value: number; itemStyle?: { borderRadius: number[] } }>;
    }>;
    expect(series[0]!.data).toEqual([
      123.45,
      { value: -0.5, itemStyle: { borderRadius: [0, 0, 2, 2] } },
    ]);
  });
});

describe("buildChartFromRenderSpec — graceful degradation & performance guards", () => {
  it("degrades immediately on empty (0-row) results for charts and cards", () => {
    const emptyStore = createEmptyArrowStore([
      { name: "x", type: "string" },
      { name: "y", type: "real" },
    ]);

    for (const spec of [
      { kind: "columnchart", x: "x", y: ["y"] },
      { kind: "piechart", x: "x", y: ["y"] },
      { kind: "card", y: ["x", "y"] },
    ] satisfies RenderSpec[]) {
      const res = buildChartFromRenderSpec(spec, emptyStore, DARK_CHART_PALETTE);
      expect(res.kind).toBe("degraded");
      if (res.kind === "degraded") {
        expect(res.reason).toBe("empty");
      }
    }
  });

  it("degrades on all-null plotted values", () => {
    const store = buildStoreFromVectors(
      [
        { name: "ts", type: "datetime" },
        { name: "val", type: "real" },
      ],
      {
        ts: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([1_704_067_200_000_000n, 1_706_745_600_000_000n]),
          }),
        ),
        val: vectorFromArray([null, null], new Float64()),
      },
    );

    const res = buildChartFromRenderSpec(
      { kind: "timechart", x: "ts", y: ["val"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("degraded");
    if (res.kind === "degraded") {
      expect(res.reason).toBe("all-null");
    }
  });

  it("short-circuits immediately on 10,000 distinct series without hanging", () => {
    const n = 10_000;
    const timestamps = new BigInt64Array(n);
    const seriesKeys: string[] = new Array(n);
    const values = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      timestamps[i] = 1_704_067_200_000_000n + BigInt(i) * 1_000_000n;
      seriesKeys[i] = `series-${i}`;
      values[i] = i;
    }

    const store = buildStoreFromVectors(
      [
        { name: "ts", type: "datetime" },
        { name: "key", type: "string" },
        { name: "val", type: "real" },
      ],
      {
        ts: makeVector(
          makeData({ type: new TimestampMicrosecond(), data: timestamps }),
        ),
        key: vectorFromArray(seriesKeys, new Utf8()),
        val: makeVector(makeData({ type: new Float64(), data: values })),
      },
    );

    const { store: instrumented, getMaxRowRead } =
      instrumentStoreRowReads(store);
    const res = buildChartFromRenderSpec(
      { kind: "timechart", x: "ts", y: ["val"], series: ["key"] },
      instrumented,
      DARK_CHART_PALETTE,
    );

    expect(res.kind).toBe("degraded");
    if (res.kind === "degraded") {
      expect(res.reason).toBe("too-many-series");
      expect(res.title).toBe("Too many series to chart.");
      expect(res.description).toContain(String(MAX_CHART_SERIES));
    }
    // Must short-circuit as soon as the (MAX_CHART_SERIES + 1)-th series appears rather than
    // scanning all 10,000 rows.
    expect(getMaxRowRead()).toBe(MAX_CHART_SERIES);
  });

  it("short-circuits immediately on >500 pie slices", () => {
    const n = MAX_PIE_SLICES + 50;
    const labels = Array.from({ length: n }, (_, i) => `cat-${i}`);
    const values = Float64Array.from({ length: n }, (_, i) => i + 1);
    const store = buildStoreFromVectors(
      [
        { name: "cat", type: "string" },
        { name: "val", type: "real" },
      ],
      {
        cat: vectorFromArray(labels, new Utf8()),
        val: makeVector(makeData({ type: new Float64(), data: values })),
      },
    );

    const res = buildChartFromRenderSpec(
      { kind: "piechart", x: "cat", y: ["val"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("degraded");
    if (res.kind === "degraded") {
      expect(res.reason).toBe("too-many-slices");
    }
  });

  it("degrades cleanly when a spec names a column absent from the store", () => {
    const store = buildStoreFromVectors(
      [{ name: "a", type: "long" }],
      { a: vectorFromArray([1n], new Int64()) },
    );
    const res = buildChartFromRenderSpec(
      { kind: "columnchart", x: "missing_x", y: ["a"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("degraded");
    if (res.kind === "degraded") {
      expect(res.reason).toBe("missing-column");
    }
  });

  it("handles stacked100 with negative values and all-zero denominators without clipping negatives", () => {
    const store = buildStoreFromVectors(
      [
        { name: "cat", type: "string" },
        { name: "pos", type: "real" },
        { name: "neg", type: "real" },
      ],
      {
        cat: vectorFromArray(["Q1", "Q2"], new Utf8()),
        pos: vectorFromArray([75, 0], new Float64()),
        neg: vectorFromArray([-25, 0], new Float64()),
      },
    );

    const res = buildChartFromRenderSpec(
      { kind: "columnchart", x: "cat", y: ["pos", "neg"], stacking: "stacked100" },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;

    const yAxis = res.option.yAxis as { min?: number; max?: number };
    expect(yAxis.min).toBeUndefined();
    expect(yAxis.max).toBe(100);
    const series = res.option.series as Array<{ data: number[] }>;
    expect(series[0]!.data).toEqual([75, 0]);
    expect(series[1]!.data).toEqual([-25, 0]);
  });

  it("sums duplicate (category, series) rows in barchart and does not let null overwrite non-null", () => {
    const store = buildStoreFromVectors(
      [
        { name: "country", type: "string" },
        { name: "channel", type: "string" },
        { name: "revenue", type: "real" },
      ],
      {
        country: vectorFromArray(["DE", "DE", "DE"], new Utf8()),
        channel: vectorFromArray(["Web", "Web", "Web"], new Utf8()),
        revenue: vectorFromArray([40, 60, null], new Float64()),
      },
    );

    const res = buildChartFromRenderSpec(
      { kind: "barchart", x: "country", y: ["revenue"], series: ["channel"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;
    const series = res.option.series as Array<{ data: number[] }>;
    expect(series[0]!.data).toEqual([100]);
  });

  it("short-circuits >500 series on barchart/columnchart and handles large category counts safely", () => {
    const n = MAX_CHART_SERIES + 20;
    const cats = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? "Q1" : "Q2"));
    const keys = Array.from({ length: n }, (_, i) => `s-${i}`);
    const vals = Float64Array.from({ length: n }, (_, i) => i + 1);
    const store = buildStoreFromVectors(
      [
        { name: "cat", type: "string" },
        { name: "k", type: "string" },
        { name: "v", type: "real" },
      ],
      {
        cat: vectorFromArray(cats, new Utf8()),
        k: vectorFromArray(keys, new Utf8()),
        v: makeVector(makeData({ type: new Float64(), data: vals })),
      },
    );

    const degraded = buildChartFromRenderSpec(
      { kind: "columnchart", x: "cat", y: ["v"], series: ["k"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(degraded.kind).toBe("degraded");
    if (degraded.kind === "degraded") {
      expect(degraded.reason).toBe("too-many-series");
    }

    // Without series split, >500 distinct categories must short-circuit immediately with too-many-categories.
    const bigN = 10_000;
    const bigCats = Array.from({ length: bigN }, (_, i) => `row-${i}`);
    const bigVals = Float64Array.from({ length: bigN }, (_, i) => i + 1);
    const bigStore = buildStoreFromVectors(
      [
        { name: "cat", type: "string" },
        { name: "v", type: "real" },
      ],
      {
        cat: vectorFromArray(bigCats, new Utf8()),
        v: makeVector(makeData({ type: new Float64(), data: bigVals })),
      },
    );
    const { store: instrumentedBig, getMaxRowRead: getBigMaxRowRead } =
      instrumentStoreRowReads(bigStore);
    const bigBar = buildChartFromRenderSpec(
      { kind: "barchart", x: "cat", y: ["v"], xtitle: "Row" },
      instrumentedBig,
      DARK_CHART_PALETTE,
    );
    expect(bigBar.kind).toBe("degraded");
    if (bigBar.kind === "degraded") {
      expect(bigBar.reason).toBe("too-many-categories");
      expect(bigBar.description).toContain(String(MAX_CHART_CATEGORIES));
    }
    // Must short-circuit as soon as the (MAX_CHART_CATEGORIES + 1)-th category appears.
    expect(getBigMaxRowRead()).toBe(MAX_CHART_CATEGORIES);

    // Repeated categories without `series` sum consistently with the `series` path and stay within cap.
    const dupStore = buildStoreFromVectors(
      [
        { name: "cat", type: "string" },
        { name: "v", type: "real" },
      ],
      {
        cat: vectorFromArray(["a", "a", "a", "b"], new Utf8()),
        v: vectorFromArray([1, 2, null, 3], new Float64()),
      },
    );
    const dupCol = buildChartFromRenderSpec(
      { kind: "columnchart", x: "cat", y: ["v"] },
      dupStore,
      DARK_CHART_PALETTE,
    );
    expect(dupCol.kind).toBe("echarts");
    if (dupCol.kind === "echarts") {
      expect((dupCol.option.xAxis as { data: string[] }).data).toEqual(["a", "b"]);
      expect(
        (dupCol.option.series as Array<{ data: number[] }>)[0]!.data,
      ).toEqual([3, 3]);
    }
  });

  it("shows NULL (not 0) in stacked area tooltips while preserving real 0 values", () => {
    const store = buildStoreFromVectors(
      [
        { name: "x", type: "long" },
        { name: "a", type: "real" },
        { name: "b", type: "real" },
      ],
      {
        x: vectorFromArray([1n, 2n, 3n], new Int64()),
        a: vectorFromArray([10, null, 0], new Float64()),
        b: vectorFromArray([10, 20, 10], new Float64()),
      },
    );

    const stacked = buildChartFromRenderSpec(
      { kind: "areachart", x: "x", y: ["a", "b"], stacking: "stacked" },
      store,
      DARK_CHART_PALETTE,
    );
    expect(stacked.kind).toBe("echarts");
    if (stacked.kind !== "echarts") return;

    const stackedSeries = stacked.option.series as Array<{
      data: Array<[number, number, number | null]>;
    }>;
    // ECharts receives 0 for stacking continuity, while dimension 2 preserves real null vs 0.
    expect(stackedSeries[0]!.data).toEqual([
      [1, 10, 10],
      [2, 0, null],
      [3, 0, 0],
    ]);

    const fmt = (
      stacked.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter;
    const nullTip = fmt([
      { axisValue: 2, seriesName: "a", value: [2, 0, null], marker: "" },
      { axisValue: 2, seriesName: "b", value: [2, 20, 20], marker: "" },
    ]);
    expect(nullTip).toContain(">NULL<");
    expect(nullTip).toContain(">20<");

    const zeroTip = fmt([
      { axisValue: 3, seriesName: "a", value: [3, 0, 0], marker: "" },
      { axisValue: 3, seriesName: "b", value: [3, 10, 10], marker: "" },
    ]);
    expect(zeroTip).not.toContain(">NULL<");
    expect(zeroTip).toContain(">0<");

    const stacked100 = buildChartFromRenderSpec(
      { kind: "areachart", x: "x", y: ["a", "b"], stacking: "stacked100" },
      store,
      DARK_CHART_PALETTE,
    );
    expect(stacked100.kind).toBe("echarts");
    if (stacked100.kind !== "echarts") return;
    const fmt100 = (
      stacked100.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter;
    const nullTip100 = fmt100([
      { axisValue: 2, seriesName: "a", value: [2, 0, null], marker: "" },
    ]);
    expect(nullTip100).toContain(">NULL<");
    const zeroTip100 = fmt100([
      { axisValue: 3, seriesName: "a", value: [3, 0, 0], marker: "" },
    ]);
    expect(zeroTip100).toContain("0.0% (0)");
  });

  it("reports `unplottable-column` instead of `all-null` when x or y has non-null unplottable types", () => {
    const store = buildStoreFromVectors(
      [
        { name: "label", type: "string" },
        { name: "val", type: "real" },
      ],
      {
        label: vectorFromArray(["alpha", "beta"], new Utf8()),
        val: vectorFromArray([10, 20], new Float64()),
      },
    );

    const badX = buildChartFromRenderSpec(
      { kind: "linechart", x: "label", y: ["val"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(badX.kind).toBe("degraded");
    if (badX.kind === "degraded") {
      expect(badX.reason).toBe("unplottable-column");
      expect(badX.description).toContain("`label`");
      expect(badX.description).not.toContain("NULL");
    }

    const badY = buildChartFromRenderSpec(
      { kind: "columnchart", x: "label", y: ["label"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(badY.kind).toBe("degraded");
    if (badY.kind === "degraded") {
      expect(badY.reason).toBe("unplottable-column");
    }
  });

  it("short-circuits stacked areachart when series × distinct x exceeds MAX_CHART_MATRIX_POINTS", () => {
    // 400 series across 20,000 distinct timestamps would expand to 8,000,000 points without a guard.
    const n = 20_000;
    const xs = new BigInt64Array(n);
    const groups: string[] = new Array(n);
    const vals = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      xs[i] = BigInt(i);
      groups[i] = `s-${i % 400}`;
      vals[i] = (i % 10) + 1;
    }
    const store = buildStoreFromVectors(
      [
        { name: "x", type: "long" },
        { name: "g", type: "string" },
        { name: "v", type: "real" },
      ],
      {
        x: makeVector(makeData({ type: new Int64(), data: xs })),
        g: vectorFromArray(groups, new Utf8()),
        v: makeVector(makeData({ type: new Float64(), data: vals })),
      },
    );

    const setAddSpy = vi.spyOn(Set.prototype, "add");
    let res: ReturnType<typeof buildChartFromRenderSpec>;
    let numericXAdds = 0;
    try {
      res = buildChartFromRenderSpec(
        {
          kind: "areachart",
          x: "x",
          y: ["v"],
          series: ["g"],
          stacking: "stacked",
        },
        store,
        DARK_CHART_PALETTE,
      );
      numericXAdds = setAddSpy.mock.calls.filter(
        ([v]) => typeof v === "number",
      ).length;
    } finally {
      setAddSpy.mockRestore();
    }

    expect(res.kind).toBe("degraded");
    if (res.kind === "degraded") {
      expect(res.reason).toBe("too-many-points");
      expect(res.description).toContain(
        MAX_CHART_MATRIX_POINTS.toLocaleString("en-US"),
      );
    }
    // Must short-circuit once distinct x values exceed `floor(MAX_CHART_MATRIX_POINTS / 400)` (250)
    // instead of scanning all 20,000 points or allocating the 8,000,000-cell matrix.
    const maxDistinctX = Math.floor(MAX_CHART_MATRIX_POINTS / 400);
    expect(numericXAdds).toBe(maxDistinctX + 1);
  });

  it("short-circuits bar/column chart when series × categories exceeds MAX_CHART_MATRIX_POINTS", () => {
    // 400 series × 300 categories = 120,000 bars (> 100,000 cap) while staying under 500 series / 500 categories.
    const cats: string[] = [];
    const groups: string[] = [];
    const vals: number[] = [];
    for (let i = 0; i < 400; i += 1) {
      cats.push(`c-${i % 300}`);
      groups.push(`s-${i}`);
      vals.push(i + 1);
    }
    const store = buildStoreFromVectors(
      [
        { name: "c", type: "string" },
        { name: "g", type: "string" },
        { name: "v", type: "real" },
      ],
      {
        c: vectorFromArray(cats, new Utf8()),
        g: vectorFromArray(groups, new Utf8()),
        v: vectorFromArray(vals, new Float64()),
      },
    );

    const res = buildChartFromRenderSpec(
      { kind: "columnchart", x: "c", y: ["v"], series: ["g"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("degraded");
    if (res.kind === "degraded") {
      expect(res.reason).toBe("too-many-points");
    }
  });

  it("enables `large` on scatterchart and `sampling: 'lttb'` on large unstacked linecharts", () => {
    const n = 2_500;
    const xs = new BigInt64Array(n);
    const ys = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      xs[i] = BigInt(i);
      ys[i] = Math.sin(i / 50);
    }
    const store = buildStoreFromVectors(
      [
        { name: "x", type: "long" },
        { name: "y", type: "real" },
      ],
      {
        x: makeVector(makeData({ type: new Int64(), data: xs })),
        y: makeVector(makeData({ type: new Float64(), data: ys })),
      },
    );

    const line = buildChartFromRenderSpec(
      { kind: "linechart", x: "x", y: ["y"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(line.kind).toBe("echarts");
    if (line.kind === "echarts") {
      const s = (line.option.series as Array<{ sampling?: string }>)[0]!;
      expect(s.sampling).toBe("lttb");
    }

    const scatter = buildChartFromRenderSpec(
      { kind: "scatterchart", x: "x", y: ["y"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(scatter.kind).toBe("echarts");
    if (scatter.kind === "echarts") {
      const s = (scatter.option.series as Array<{ large?: boolean }>)[0]!;
      expect(s.large).toBe(true);
    }
  });

  it("sums duplicate slice labels in piechart and keeps SQL NULL distinct from literal 'NULL'", () => {
    const store = buildStoreFromVectors(
      [
        { name: "region", type: "string" },
        { name: "orders", type: "long" },
      ],
      {
        region: vectorFromArray(["EMEA", "EMEA", null, "NULL", "APAC"], new Utf8()),
        orders: vectorFromArray([10n, 25n, 5n, 7n, 20n], new Int64()),
      },
    );

    const res = buildChartFromRenderSpec(
      { kind: "piechart", x: "region", y: ["orders"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;
    const data = (
      res.option.series as Array<{ data: Array<{ name: string; value: number }> }>
    )[0]!.data;
    expect(data).toEqual([
      { name: "EMEA", value: 35 },
      { name: "NULL", value: 5 },
      { name: "NULL (2)", value: 7 },
      { name: "APAC", value: 20 },
    ]);
  });

  it("requires Ctrl/pinch for inline wheel zoom by default and allows bare wheel zoom when wheelZoom is 'always'", () => {
    const store = buildStoreFromVectors(
      [
        { name: "cat", type: "string" },
        { name: "x", type: "long" },
        { name: "y", type: "real" },
      ],
      {
        cat: vectorFromArray(["A", "B"], new Utf8()),
        x: vectorFromArray([1n, 2n], new Int64()),
        y: vectorFromArray([10, 20], new Float64()),
      },
    );

    const inlineScatter = buildChartFromRenderSpec(
      { kind: "scatterchart", x: "x", y: ["y"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(inlineScatter.kind).toBe("echarts");
    if (inlineScatter.kind === "echarts") {
      const dz = inlineScatter.option.dataZoom as Array<{
        zoomOnMouseWheel?: boolean | string;
        moveOnMouseWheel?: boolean;
      }>;
      expect(dz).toHaveLength(2);
      expect(dz[0]!.zoomOnMouseWheel).toBe("ctrl");
      expect(dz[0]!.moveOnMouseWheel).toBe(false);
      expect(dz[1]!.zoomOnMouseWheel).toBe("ctrl");
      expect(dz[1]!.moveOnMouseWheel).toBe(false);
    }

    const fullscreenBar = buildChartFromRenderSpec(
      { kind: "barchart", x: "cat", y: ["y"] },
      store,
      DARK_CHART_PALETTE,
      { wheelZoom: "always" },
    );
    expect(fullscreenBar.kind).toBe("echarts");
    if (fullscreenBar.kind === "echarts") {
      const dz = fullscreenBar.option.dataZoom as Array<{
        zoomOnMouseWheel?: boolean | string;
        moveOnMouseWheel?: boolean;
      }>;
      expect(dz[0]!.zoomOnMouseWheel).toBe(true);
      expect(dz[0]!.moveOnMouseWheel).toBe(false);
    }
  });

  it("reports `unsupported-kind` for unknown forward-compatible render kinds", () => {
    const store = buildStoreFromVectors(
      [{ name: "a", type: "long" }],
      { a: vectorFromArray([1n], new Int64()) },
    );
    const res = buildChartFromRenderSpec(
      { kind: "futurechart" as RenderSpec["kind"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("degraded");
    if (res.kind === "degraded") {
      expect(res.reason).toBe("unsupported-kind");
    }
  });

  it("keys categories and pie slices on full text so long dynamic JSON values (>80 chars) never merge", () => {
    const sharedPrefix = `{"payload":"${"x".repeat(80)}`;
    const jsonA = `${sharedPrefix}_A"}`;
    const jsonB = `${sharedPrefix}_B"}`;
    const store = buildStoreFromVectors(
      [
        { name: "meta", type: "dynamic" },
        { name: "n", type: "long" },
      ],
      {
        meta: vectorFromArray([jsonA, jsonB], new Utf8()),
        n: vectorFromArray([1n, 2n], new Int64()),
      },
    );

    const col = buildChartFromRenderSpec(
      { kind: "columnchart", x: "meta", y: ["n"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(col.kind).toBe("echarts");
    if (col.kind === "echarts") {
      expect((col.option.xAxis as { data: string[] }).data).toHaveLength(2);
      expect(
        (col.option.series as Array<{ data: number[] }>)[0]!.data,
      ).toEqual([1, 2]);
    }

    const pie = buildChartFromRenderSpec(
      { kind: "piechart", x: "meta", y: ["n"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(pie.kind).toBe("echarts");
    if (pie.kind === "echarts") {
      const slices = (
        pie.option.series as Array<{
          data: Array<{ name: string; value: number }>;
        }>
      )[0]!.data;
      expect(slices).toHaveLength(2);
      expect(slices.map((s) => s.value)).toEqual([1, 2]);
      expect(slices[0]!.name).not.toBe(slices[1]!.name);
    }
  });

  it("keeps SQL NULL distinct from literal 'NULL' and avoids multi-column series key collisions", () => {
    const store = buildStoreFromVectors(
      [
        { name: "x", type: "long" },
        { name: "a", type: "string" },
        { name: "b", type: "string" },
        { name: "v", type: "real" },
      ],
      {
        x: vectorFromArray([1n, 2n, 1n, 2n], new Int64()),
        a: vectorFromArray([null, "NULL", "A · B", "A"], new Utf8()),
        b: vectorFromArray(["k", "k", "C", "B · C"], new Utf8()),
        v: vectorFromArray([10, 20, 30, 40], new Float64()),
      },
    );

    const res = buildChartFromRenderSpec(
      { kind: "linechart", x: "x", y: ["v"], series: ["a", "b"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;
    // All 4 combinations must remain 4 distinct series with unique legend names.
    expect(res.seriesCount).toBe(4);
    const names = (res.option.series as Array<{ name: string }>).map(
      (s) => s.name,
    );
    expect(names).toEqual([
      "NULL · k",
      "NULL · k (2)",
      "A · B · C",
      "A · B · C (2)",
    ]);
  });

  it("escapes HTML in tooltip formatters and uses y column name (not series name) in scatter tooltips", () => {
    const store = buildStoreFromVectors(
      [
        { name: "orders", type: "long" },
        { name: "revenue", type: "real" },
        { name: "country", type: "string" },
      ],
      {
        orders: vectorFromArray([7n], new Int64()),
        revenue: vectorFromArray([1250.5], new Float64()),
        country: vectorFromArray(["<script>alert(1)</script>"], new Utf8()),
      },
    );

    const res = buildChartFromRenderSpec(
      {
        kind: "scatterchart",
        x: "orders",
        y: ["revenue"],
        series: ["country"],
      },
      store,
      DARK_CHART_PALETTE,
    );
    expect(res.kind).toBe("echarts");
    if (res.kind !== "echarts") return;

    const formatter = (
      res.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter;
    const html = formatter({
      seriesName: "<script>alert(1)</script>",
      seriesIndex: 0,
      value: [7, 1250.5],
      marker: "<span>●</span>",
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("revenue: 1,250.5");
  });

  it("supports datetime x-axis and multi-column y on scatterchart, filters NaN/Infinity, and tracks totalRows on card", () => {
    const t1 = 1_704_067_200_000_000n;
    const t2 = 1_706_745_600_000_000n;
    const store = buildStoreFromVectors(
      [
        { name: "ts", type: "datetime" },
        { name: "y1", type: "real" },
        { name: "y2", type: "real" },
      ],
      {
        ts: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([t1, t2]),
          }),
        ),
        y1: vectorFromArray([10, Number.NaN], new Float64()),
        y2: vectorFromArray([Number.POSITIVE_INFINITY, 25], new Float64()),
      },
    );

    const scatter = buildChartFromRenderSpec(
      { kind: "scatterchart", x: "ts", y: ["y1", "y2"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(scatter.kind).toBe("echarts");
    if (scatter.kind !== "echarts") return;
    expect((scatter.option.xAxis as { type: string }).type).toBe("time");
    expect(scatter.seriesCount).toBe(2);
    expect(scatter.pointCount).toBe(2);

    const card = buildChartFromRenderSpec(
      { kind: "card", y: ["ts", "y1"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(card.kind).toBe("card");
    if (card.kind === "card") {
      expect(card.totalRows).toBe(2);
    }
  });

  it("shortens midnight UTC datetime category labels for columnchart, barchart and piechart while keeping full tooltips and row order", () => {
    const jan = 1_704_067_200_000_000n; // 2024-01-01T00:00:00Z
    const feb = 1_706_745_600_000_000n; // 2024-02-01T00:00:00Z
    const mar = 1_709_251_200_000_000n; // 2024-03-01T00:00:00Z
    // Non-chronological row order (Feb, Jan, Mar) must be preserved on categorical charts.
    const store = buildStoreFromVectors(
      [
        { name: "month", type: "datetime" },
        { name: "revenue", type: "real" },
      ],
      {
        month: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([feb, jan, mar]),
          }),
        ),
        revenue: vectorFromArray([200, 100, 300], new Float64()),
      },
    );

    const col = buildChartFromRenderSpec(
      { kind: "columnchart", x: "month", y: ["revenue"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(col.kind).toBe("echarts");
    if (col.kind !== "echarts") return;
    const colXAxis = col.option.xAxis as {
      data: string[];
      axisLabel: { fontFamily: string };
    };
    expect(colXAxis.data).toEqual(["2024-02-01", "2024-01-01", "2024-03-01"]);
    expect(colXAxis.axisLabel.fontFamily).toBe(DARK_CHART_PALETTE.fontMono);
    const colFmt = (
      col.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter;
    const colTip = colFmt([
      {
        axisValueLabel: "2024-02-01",
        dataIndex: 0,
        seriesName: "revenue",
        value: 200,
        marker: "",
      },
    ]);
    expect(colTip).toContain("2024-02-01T00:00:00Z");
    expect(colTip).toContain("200");

    const bar = buildChartFromRenderSpec(
      { kind: "barchart", x: "month", y: ["revenue"] },
      store,
      DARK_CHART_PALETTE,
    );
    expect(bar.kind).toBe("echarts");
    if (bar.kind !== "echarts") return;
    const barYAxis = bar.option.yAxis as {
      data: string[];
      axisLabel: { fontFamily: string };
    };
    expect(barYAxis.data).toEqual(["2024-02-01", "2024-01-01", "2024-03-01"]);
    expect(barYAxis.axisLabel.fontFamily).toBe(DARK_CHART_PALETTE.fontMono);
    const barFmt = (
      bar.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter;
    const barTip = barFmt([
      {
        axisValueLabel: "2024-01-01",
        dataIndex: 1,
        seriesName: "revenue",
        value: 100,
        marker: "",
      },
    ]);
    expect(barTip).toContain("2024-01-01T00:00:00Z");
    expect(barTip).toContain("100");

    const pie = buildChartFromRenderSpec(
      { kind: "piechart", x: "month", y: ["revenue"], xtitle: "Month" },
      store,
      DARK_CHART_PALETTE,
    );
    expect(pie.kind).toBe("echarts");
    if (pie.kind !== "echarts") return;
    const slices = (
      pie.option.series as Array<{
        data: Array<{ name: string; value: number }>;
      }>
    )[0]!.data;
    expect(slices).toEqual([
      { name: "2024-02-01", value: 200 },
      { name: "2024-01-01", value: 100 },
      { name: "2024-03-01", value: 300 },
    ]);
    const pieFmt = (
      pie.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter;
    const pieTipByIdx = pieFmt({
      name: "2024-03-01",
      dataIndex: 2,
      value: 300,
      percent: 50,
      marker: "",
    });
    expect(pieTipByIdx).toContain("Month: 2024-03-01T00:00:00Z");
  });

  it("shortens non-midnight and nullable datetime category labels without collisions and keeps full tooltips", () => {
    // Same-day hourly timestamps keep MM-DD so the date stays visible on the axis
    const h08 = 1_704_096_000_000_000n; // 2024-01-01T08:00:00Z
    const h14 = 1_704_119_400_000_000n; // 2024-01-01T14:30:00Z
    const sameDayStore = buildStoreFromVectors(
      [
        { name: "ts", type: "datetime" },
        { name: "v", type: "real" },
      ],
      {
        ts: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([h08, h14]),
          }),
        ),
        v: vectorFromArray([10, 20], new Float64()),
      },
    );
    const sameDayCol = buildChartFromRenderSpec(
      { kind: "columnchart", x: "ts", y: ["v"] },
      sameDayStore,
      DARK_CHART_PALETTE,
    );
    expect(sameDayCol.kind).toBe("echarts");
    if (sameDayCol.kind !== "echarts") return;
    expect((sameDayCol.option.xAxis as { data: string[] }).data).toEqual([
      "01-01 08:00",
      "01-01 14:30",
    ]);
    const sameDayTip = (
      sameDayCol.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter([
      {
        axisValueLabel: "01-01 14:30",
        dataIndex: 1,
        seriesName: "v",
        value: 20,
      },
    ]);
    expect(sameDayTip).toContain("2024-01-01T14:30:00Z");

    // Multi-day same-year with non-zero seconds + NULL
    const d1 = 1_704_096_000_000_000n; // 2024-01-01T08:00:00Z
    const d2 = 1_704_205_815_000_000n; // 2024-01-02T14:30:15Z
    const multiDayStore = buildStoreFromVectors(
      [
        { name: "ts", type: "datetime" },
        { name: "v", type: "real" },
      ],
      {
        ts: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([d1, 0n, d2]),
            nullBitmap: new Uint8Array([0b101]),
          }),
        ),
        v: vectorFromArray([5, 7, 9], new Float64()),
      },
    );
    const multiDayCol = buildChartFromRenderSpec(
      { kind: "columnchart", x: "ts", y: ["v"] },
      multiDayStore,
      DARK_CHART_PALETTE,
    );
    expect(multiDayCol.kind).toBe("echarts");
    if (multiDayCol.kind !== "echarts") return;
    expect((multiDayCol.option.xAxis as { data: string[] }).data).toEqual([
      "01-01 08:00:00",
      "NULL",
      "01-02 14:30:15",
    ]);
    const multiDayFmt = (
      multiDayCol.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter;
    expect(
      multiDayFmt([
        { axisValueLabel: "NULL", dataIndex: 1, seriesName: "v", value: 7 },
      ]),
    ).toContain("NULL");
    expect(
      multiDayFmt([
        {
          axisValueLabel: "01-02 14:30:15",
          dataIndex: 2,
          seriesName: "v",
          value: 9,
        },
      ]),
    ).toContain("2024-01-02T14:30:15Z");

    // Cross-year non-midnight timestamps retain the year and get 120px width on columnchart too
    const y2023 = 1_704_063_600_000_000n; // 2023-12-31T23:00:00Z
    const y2024 = 1_704_070_800_000_000n; // 2024-01-01T01:00:00Z
    const crossYearStore = buildStoreFromVectors(
      [
        { name: "ts", type: "datetime" },
        { name: "v", type: "real" },
      ],
      {
        ts: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([y2023, y2024]),
          }),
        ),
        v: vectorFromArray([12, 18], new Float64()),
      },
    );
    const crossYearCol = buildChartFromRenderSpec(
      { kind: "columnchart", x: "ts", y: ["v"] },
      crossYearStore,
      DARK_CHART_PALETTE,
    );
    expect(crossYearCol.kind).toBe("echarts");
    if (crossYearCol.kind !== "echarts") return;
    const crossYearXAxis = crossYearCol.option.xAxis as {
      data: string[];
      axisLabel: { width: number };
    };
    expect(crossYearXAxis.data).toEqual([
      "2023-12-31 23:00",
      "2024-01-01 01:00",
    ]);
    expect(crossYearXAxis.axisLabel.width).toBe(120);

    // Single non-midnight row retains the date rather than collapsing to HH:mm
    const singleTs = 1_705_329_000_000_000n; // 2024-01-15T14:30:00Z
    const singleStore = buildStoreFromVectors(
      [
        { name: "ts", type: "datetime" },
        { name: "v", type: "real" },
      ],
      {
        ts: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([singleTs]),
          }),
        ),
        v: vectorFromArray([42], new Float64()),
      },
    );
    const singleCol = buildChartFromRenderSpec(
      { kind: "columnchart", x: "ts", y: ["v"] },
      singleStore,
      DARK_CHART_PALETTE,
    );
    expect(singleCol.kind).toBe("echarts");
    if (singleCol.kind !== "echarts") return;
    expect((singleCol.option.xAxis as { data: string[] }).data).toEqual([
      "2024-01-15 14:30",
    ]);

    // Fractional seconds keep seconds + fraction so distinct timestamps never collide
    const frac0 = 1_704_067_200_000_000n; // 2024-01-01T00:00:00Z
    const frac25 = 1_704_067_200_250_000n; // 2024-01-01T00:00:00.25Z
    const fracStore = buildStoreFromVectors(
      [
        { name: "ts", type: "datetime" },
        { name: "v", type: "real" },
      ],
      {
        ts: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([frac0, frac25]),
          }),
        ),
        v: vectorFromArray([3, 7], new Float64()),
      },
    );
    const fracCol = buildChartFromRenderSpec(
      { kind: "columnchart", x: "ts", y: ["v"] },
      fracStore,
      DARK_CHART_PALETTE,
    );
    expect(fracCol.kind).toBe("echarts");
    if (fracCol.kind !== "echarts") return;
    expect((fracCol.option.xAxis as { data: string[] }).data).toEqual([
      "01-01 00:00:00",
      "01-01 00:00:00.25",
    ]);
    const fracTip = (
      fracCol.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter([
      {
        axisValueLabel: "01-01 00:00:00.25",
        dataIndex: 1,
        seriesName: "v",
        value: 7,
      },
    ]);
    expect(fracTip).toContain("2024-01-01T00:00:00.25Z");

    // ISO-like string columns are not treated as datetime: labels stay verbatim with fontSans/96px
    const strIsoStore = buildStoreFromVectors(
      [
        { name: "label", type: "string" },
        { name: "v", type: "real" },
      ],
      {
        label: vectorFromArray(["2024-01-01T00:00:00Z"], new Utf8()),
        v: vectorFromArray([10], new Float64()),
      },
    );
    const strIsoCol = buildChartFromRenderSpec(
      { kind: "columnchart", x: "label", y: ["v"] },
      strIsoStore,
      DARK_CHART_PALETTE,
    );
    expect(strIsoCol.kind).toBe("echarts");
    if (strIsoCol.kind !== "echarts") return;
    const strIsoXAxis = strIsoCol.option.xAxis as {
      data: string[];
      axisLabel: { fontFamily: string; width: number };
    };
    expect(strIsoXAxis.data).toEqual(["2024-01-01T00:00:00Z"]);
    expect(strIsoXAxis.axisLabel.fontFamily).toBe(DARK_CHART_PALETTE.fontSans);
    expect(strIsoXAxis.axisLabel.width).toBe(96);

    // stacked100 columnchart with datetime x keeps full UTC ISO header alongside `% (raw)`
    const jan = 1_704_067_200_000_000n; // 2024-01-01T00:00:00Z
    const stackedStore = buildStoreFromVectors(
      [
        { name: "month", type: "datetime" },
        { name: "a", type: "real" },
        { name: "b", type: "real" },
      ],
      {
        month: makeVector(
          makeData({
            type: new TimestampMicrosecond(),
            data: new BigInt64Array([jan]),
          }),
        ),
        a: vectorFromArray([25], new Float64()),
        b: vectorFromArray([75], new Float64()),
      },
    );
    const stacked100Col = buildChartFromRenderSpec(
      {
        kind: "columnchart",
        x: "month",
        y: ["a", "b"],
        stacking: "stacked100",
      },
      stackedStore,
      DARK_CHART_PALETTE,
    );
    expect(stacked100Col.kind).toBe("echarts");
    if (stacked100Col.kind !== "echarts") return;
    expect((stacked100Col.option.xAxis as { data: string[] }).data).toEqual([
      "2024-01-01",
    ]);
    const stacked100Tip = (
      stacked100Col.option.tooltip as { formatter: (p: unknown) => string }
    ).formatter([
      {
        axisValueLabel: "2024-01-01",
        dataIndex: 0,
        seriesIndex: 0,
        seriesName: "a",
        value: 25,
      },
      {
        axisValueLabel: "2024-01-01",
        dataIndex: 0,
        seriesIndex: 1,
        seriesName: "b",
        value: 75,
      },
    ]);
    expect(stacked100Tip).toContain("2024-01-01T00:00:00Z");
    expect(stacked100Tip).toContain("25.0% (25)");
    expect(stacked100Tip).toContain("75.0% (75)");
  });
});

describe("results package hygiene & export filenames", () => {
  it("sanitizes chart titles into clean kebab-case PNG/SVG filenames", () => {
    expect(
      buildChartExportFilename(
        { kind: "timechart", title: "Monthly Revenue (EUR) / Region" },
        "png",
      ),
    ).toBe("monthly-revenue-eur-region.png");
    expect(buildChartExportFilename({ kind: "piechart" }, "svg")).toBe(
      "piechart.svg",
    );
    expect(
      buildChartExportFilename({ kind: "barchart", title: "   " }, "png"),
    ).toBe("barchart.png");
  });

  it("keeps web/src/components/results/ decoupled from workspace/ and editor/ for VS Code M3-06 reuse", () => {
    const resultsDir = path.resolve(THIS_DIR, "..");
    const files = fs
      .readdirSync(resultsDir)
      .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(0);

    const forbidden =
      /from\s+["'](?:\.\.\/\.\.\/(?:workspace|editor)\/|@codemirror\/)/;
    for (const file of files) {
      const src = fs.readFileSync(path.join(resultsDir, file), "utf8");
      expect(
        forbidden.test(src),
        `${file} must not import from workspace/, editor/, or @codemirror/*`,
      ).toBe(false);
    }
  });
});
