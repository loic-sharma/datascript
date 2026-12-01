import { describe, expect, it } from "vitest";
import { formatSortColumnName, rewriteQueryWithSort } from "../sortInQuery.ts";

describe("formatSortColumnName", () => {
  it("keeps plain identifiers unquoted and quotes reserved words or special characters", () => {
    expect(formatSortColumnName("amount")).toBe("amount");
    expect(formatSortColumnName("customer_id")).toBe("customer_id");
    expect(formatSortColumnName("order id")).toBe("['order id']");
    expect(formatSortColumnName("let")).toBe("['let']");
    expect(formatSortColumnName("null")).toBe("['null']");
    expect(formatSortColumnName("asc")).toBe("['asc']");
    expect(formatSortColumnName("by")).toBe("['by']");
    expect(formatSortColumnName("in")).toBe("in");
    expect(formatSortColumnName("NULL")).toBe("NULL");
    expect(formatSortColumnName("a'b")).toBe("['a\\'b']");
  });
});

describe("rewriteQueryWithSort", () => {
  it("appends explicit asc/desc sort to a single-line query", () => {
    const res = rewriteQueryWithSort("from 'orders.csv' | take 100", "amount", "desc");
    expect(res.changed).toBe(true);
    expect(res.nextText).toBe("from 'orders.csv' | take 100 | sort by amount desc");

    const asc = rewriteQueryWithSort("from 'orders.csv'", "customer_id", "asc");
    expect(asc.nextText).toBe("from 'orders.csv' | sort by customer_id asc");
  });

  it("appends on a new line for multi-line queries", () => {
    const query = [
      "from orders",
      "| summarize revenue = sum(amount) by region",
    ].join("\n");
    const res = rewriteQueryWithSort(query, "revenue", "desc");
    expect(res.nextText).toBe(
      [
        "from orders",
        "| summarize revenue = sum(amount) by region",
        "| sort by revenue desc",
      ].join("\n"),
    );
  });

  it("inserts sort BEFORE a trailing `| render timechart` (single-line and multi-line)", () => {
    const single =
      "from orders | summarize rev = sum(amount) by month | render timechart";
    expect(rewriteQueryWithSort(single, "rev", "desc").nextText).toBe(
      "from orders | summarize rev = sum(amount) by month | sort by rev desc | render timechart",
    );

    const multi = [
      "from orders",
      "| summarize rev = sum(amount) by month",
      "| render timechart with (title = 'Monthly Revenue')",
    ].join("\n");
    expect(rewriteQueryWithSort(multi, "month", "asc").nextText).toBe(
      [
        "from orders",
        "| summarize rev = sum(amount) by month",
        "| sort by month asc",
        "| render timechart with (title = 'Monthly Revenue')",
      ].join("\n"),
    );
  });

  it("updates an existing trailing `| sort by ...` or `| order by ...` stage in place (including before `| render`)", () => {
    const existing = [
      "from orders",
      "| sort by amount asc",
      "| render barchart",
    ].join("\n");
    expect(rewriteQueryWithSort(existing, "amount", "desc").nextText).toBe(
      [
        "from orders",
        "| sort by amount desc",
        "| render barchart",
      ].join("\n"),
    );

    const trailingOrderBy = "from orders | order by customer_id desc";
    expect(rewriteQueryWithSort(trailingOrderBy, "amount", "asc").nextText).toBe(
      "from orders | sort by amount asc",
    );
  });

  it("appends a new sort after `| take N` or `| limit N` instead of rewriting an earlier sort", () => {
    const withTake = "from orders | order by customer_id desc | take 20";
    expect(rewriteQueryWithSort(withTake, "amount", "asc").nextText).toBe(
      "from orders | order by customer_id desc | take 20 | sort by amount asc",
    );

    const withLimit = "from orders | sort by revenue desc | limit 5";
    expect(rewriteQueryWithSort(withLimit, "name", "asc").nextText).toBe(
      "from orders | sort by revenue desc | limit 5 | sort by name asc",
    );

    const withTakeAndRender =
      "from orders | sort by revenue desc | take 20 | render barchart";
    expect(
      rewriteQueryWithSort(withTakeAndRender, "name", "asc").nextText,
    ).toBe(
      "from orders | sort by revenue desc | take 20 | sort by name asc | render barchart",
    );
  });

  it("ignores `| sort by` inside parenthesized subqueries", () => {
    const joined =
      "from orders | join (from customers | sort by name asc) on customer_id";
    expect(rewriteQueryWithSort(joined, "amount", "desc").nextText).toBe(
      "from orders | join (from customers | sort by name asc) on customer_id | sort by amount desc",
    );
  });

  it("rewrites only the targeted query statement in a multi-statement cell", () => {
    const cell = [
      "let o = from 'orders.csv';",
      "from o | take 5;",
      "from o | summarize rev = sum(amount) by customer_id | render barchart;",
    ].join("\n");

    const res = rewriteQueryWithSort(cell, "rev", "desc", 1);
    expect(res.nextText).toBe(
      [
        "let o = from 'orders.csv';",
        "from o | take 5;",
        "from o | summarize rev = sum(amount) by customer_id | sort by rev desc | render barchart;",
      ].join("\n"),
    );
  });

  it("quotes column names with spaces or reserved words", () => {
    const res = rewriteQueryWithSort("from t", "order total", "asc");
    expect(res.nextText).toBe("from t | sort by ['order total'] asc");
  });

  it("handles multiline queries where `| render` shares a line with a prior stage", () => {
    const query = [
      "from orders",
      "| take 10 | render timechart",
    ].join("\n");
    const res = rewriteQueryWithSort(query, "amount", "desc");
    expect(res.nextText).toBe(
      [
        "from orders",
        "| take 10 | sort by amount desc | render timechart",
      ].join("\n"),
    );
  });

  it("appends a new sort instead of rewriting an earlier `| sort by` before `| summarize`", () => {
    const query =
      "from orders | sort by ts asc | summarize total = sum(amount) by region";
    const res = rewriteQueryWithSort(query, "total", "desc");
    expect(res.nextText).toBe(
      "from orders | sort by ts asc | summarize total = sum(amount) by region | sort by total desc",
    );
  });
});
