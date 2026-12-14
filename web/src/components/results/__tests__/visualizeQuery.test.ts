import { describe, expect, it } from "vitest";
import {
  rewriteQueryWithRender,
  suggestRenderKinds,
} from "../visualizeQuery.ts";

describe("suggestRenderKinds", () => {
  it("recommends timechart first when datetime + numeric columns exist", () => {
    const suggestions = suggestRenderKinds(
      [
        { name: "month", type: "datetime" },
        { name: "region", type: "string" },
        { name: "revenue", type: "real" },
      ],
      12,
    );
    expect(suggestions[0]?.kind).toBe("timechart");
    expect(suggestions[0]?.recommended).toBe(true);
    expect(suggestions.map((s) => s.kind)).toContain("columnchart");
    expect(suggestions.map((s) => s.kind)).toContain("barchart");
    expect(suggestions.map((s) => s.kind)).toContain("piechart");
    expect(suggestions.map((s) => s.kind)).toContain("card");
  });

  it("recommends columnchart first for string + numeric schemas without datetime", () => {
    const suggestions = suggestRenderKinds(
      [
        { name: "country", type: "string" },
        { name: "orders", type: "long" },
      ],
      5,
    );
    expect(suggestions[0]?.kind).toBe("columnchart");
    expect(suggestions[0]?.recommended).toBe(true);
    expect(suggestions.map((s) => s.kind)).not.toContain("timechart");
    expect(suggestions.map((s) => s.kind)).not.toContain("scatterchart");
  });

  it("offers columnchart, barchart, and piechart for non-string typed x columns (datetime, bool, timespan)", () => {
    const dtSuggestions = suggestRenderKinds(
      [
        { name: "month", type: "datetime" },
        { name: "revenue", type: "real" },
      ],
      6,
    );
    expect(dtSuggestions[0]?.kind).toBe("timechart");
    expect(dtSuggestions[0]?.recommended).toBe(true);
    const dtKinds = dtSuggestions.map((s) => s.kind);
    expect(dtKinds).toContain("columnchart");
    expect(dtKinds).toContain("barchart");
    expect(dtKinds).toContain("piechart");

    for (const colType of ["bool", "timespan"]) {
      const suggestions = suggestRenderKinds(
        [
          { name: "bucket", type: colType },
          { name: "orders", type: "long" },
        ],
        4,
      );
      expect(suggestions[0]?.kind).toBe("columnchart");
      expect(suggestions[0]?.recommended).toBe(true);
      const kinds = suggestions.map((s) => s.kind);
      expect(kinds).toContain("barchart");
      expect(kinds).toContain("piechart");
    }
  });

  it("rejects `dynamic` on chart axes while allowing `card` (D-075), and skips projection-only `guid`/`arrowType` columns", () => {
    const dynCol = { name: "props", type: "dynamic" };
    // `dynamic` alone: `card` is valid, axis charts are not.
    expect(suggestRenderKinds([dynCol], 5).map((s) => s.kind)).toEqual(["card"]);
    // `dynamic` + 1 numeric: still only `card` (no categorical charts -> no `DS5002`).
    expect(
      suggestRenderKinds([dynCol, { name: "duration_ms", type: "long" }], 5).map(
        (s) => s.kind,
      ),
    ).toEqual(["card"]);

    for (const col of [
      { name: "tenant_id", type: "guid" },
      { name: "raw", type: "string", arrowType: "Binary" },
    ]) {
      // Alone: cannot even draw a KPI card (`DS5002`).
      expect(suggestRenderKinds([col], 5)).toEqual([]);

      // Paired with 1 numeric column: only `card` is valid (no categorical charts -> no `DS5002`).
      const withOneNumeric = suggestRenderKinds(
        [col, { name: "duration_ms", type: "long" }],
        5,
      ).map((s) => s.kind);
      expect(withOneNumeric).toEqual(["card"]);
    }
  });

  it("recommends scatterchart first for two numeric columns while also offering categorical charts, and omits them for a single numeric column", () => {
    const suggestions = suggestRenderKinds(
      [
        { name: "qty", type: "long" },
        { name: "price", type: "real" },
      ],
      50,
    );
    expect(suggestions[0]?.kind).toBe("scatterchart");
    expect(suggestions[0]?.recommended).toBe(true);
    const kinds = suggestions.map((s) => s.kind);
    expect(kinds).toContain("linechart");
    expect(kinds).toContain("areachart");
    expect(kinds).toContain("columnchart");
    expect(kinds).toContain("barchart");
    expect(kinds).toContain("piechart");

    const singleNumericKinds = suggestRenderKinds(
      [{ name: "revenue", type: "real" }],
      10,
    ).map((s) => s.kind);
    expect(singleNumericKinds).toEqual(["card"]);
  });

  it("recommends card for single-row KPI outputs", () => {
    const suggestions = suggestRenderKinds(
      [
        { name: "total_revenue", type: "real" },
        { name: "order_count", type: "long" },
      ],
      1,
    );
    expect(suggestions[0]?.kind).toBe("card");
    expect(suggestions[0]?.recommended).toBe(true);
  });

  it("handles empty, untyped, string-only, and datetime-only schemas cleanly", () => {
    expect(suggestRenderKinds([], 0)).toEqual([]);
    expect(
      suggestRenderKinds([{ name: "raw", type: "Binary" }], 10),
    ).toEqual([]);
    expect(
      suggestRenderKinds([{ name: "name", type: "string" }], 10).map(
        (s) => s.kind,
      ),
    ).toEqual(["card"]);
    expect(
      suggestRenderKinds([{ name: "ts", type: "datetime" }], 10).map(
        (s) => s.kind,
      ),
    ).toEqual(["card"]);
  });
});

describe("rewriteQueryWithRender", () => {
  it("appends `| render <kind>` inline for single-line queries", () => {
    const res = rewriteQueryWithRender(
      "from 'orders.csv' | summarize total = sum(amount) by region",
      "columnchart",
    );
    expect(res.changed).toBe(true);
    expect(res.nextText).toBe(
      "from 'orders.csv' | summarize total = sum(amount) by region | render columnchart",
    );
  });

  it("appends `| render <kind>` on a new line matching indentation for multi-line queries", () => {
    const src = [
      "from orders",
      "  | summarize revenue = sum(amount) by month = start_of_month(timestamp)",
      "  | sort by month asc",
    ].join("\n");
    const res = rewriteQueryWithRender(src, "timechart");
    expect(res.changed).toBe(true);
    expect(res.nextText).toBe(`${src}\n  | render timechart`);
  });

  it("replaces an existing trailing `| render table` kind in place while preserving `with (...)` settings", () => {
    const src =
      "from 'orders.csv' | summarize total = sum(amount) by region | render table with (title = 'Summary')";
    const res = rewriteQueryWithRender(src, "barchart");
    expect(res.changed).toBe(true);
    expect(res.nextText).toBe(
      "from 'orders.csv' | summarize total = sum(amount) by region | render barchart with (title = 'Summary')",
    );

    const nonTable =
      "from 'orders.csv' | summarize total = sum(amount) by region | render barchart with (kind = stacked)";
    const nonTableRes = rewriteQueryWithRender(nonTable, "piechart");
    expect(nonTableRes.changed).toBe(true);
    expect(nonTableRes.nextText).toBe(
      "from 'orders.csv' | summarize total = sum(amount) by region | render piechart",
    );
  });

  it("rewrites only the targeted query statement in a multi-statement cell", () => {
    const src = [
      "let o = from 'orders.csv';",
      "from o | take 5;",
      "from o | summarize rev = sum(amount) by customer_id",
    ].join("\n");
    const res = rewriteQueryWithRender(src, "piechart", 1);
    expect(res.changed).toBe(true);
    expect(res.nextText).toBe(
      [
        "let o = from 'orders.csv';",
        "from o | take 5;",
        "from o | summarize rev = sum(amount) by customer_id | render piechart",
      ].join("\n"),
    );
  });

  it("ignores pipes inside strings/subqueries, preserves comments, respects case-sensitive render, and skips let-only cells", () => {
    expect(rewriteQueryWithRender("let x = 1;", "card")).toEqual({
      nextText: "let x = 1;",
      changed: false,
    });

    const withSubquery =
      "from (from 'orders.csv' | where note != 'a | render foo') | take 5 // keep";
    const subRes = rewriteQueryWithRender(withSubquery, "columnchart");
    expect(subRes.changed).toBe(true);
    expect(subRes.nextText).toBe(
      "from (from 'orders.csv' | where note != 'a | render foo') | take 5 | render columnchart // keep",
    );

    const withBlockComment =
      "from 'orders.csv' | take 5 /* trailing comment */";
    expect(rewriteQueryWithRender(withBlockComment, "card").nextText).toBe(
      "from 'orders.csv' | take 5 | render card /* trailing comment */",
    );

    const upperRender = "from 'orders.csv' | RENDER table";
    const upperRes = rewriteQueryWithRender(upperRender, "barchart");
    expect(upperRes.nextText).toBe(
      "from 'orders.csv' | RENDER table | render barchart",
    );
  });
});
