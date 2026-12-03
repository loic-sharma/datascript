import { describe, expect, it } from "vitest";
import {
  decodeDataScriptStringLiteral,
  extractLetBindingInfo,
  extractMarkdownHeadings,
  extractNotebookOutline,
  extractRenderTitle,
  extractScriptOutline,
  findLetStatementSpan,
} from "../notebookOutline.ts";

describe("notebookOutline", () => {
  it("extracts Markdown headings in render order, ignoring fenced code blocks and stripping inline syntax", () => {
    const md = [
      "# **Revenue** & `orders` Overview",
      "",
      "Some body prose with no heading.",
      "",
      "```bash",
      "# not a heading inside a fence",
      "```",
      "",
      "## Regional [Breakdown](https://example.com)",
      "",
      "### Top Customers",
      "",
      "Setext Section",
      "--------------",
    ].join("\n");

    const headings = extractMarkdownHeadings(md);
    expect(headings.map((h) => [h.level, h.text, h.headingIndexInCell])).toEqual([
      [1, "Revenue & orders Overview", 0],
      [2, "Regional Breakdown", 1],
      [3, "Top Customers", 2],
      [2, "Setext Section", 3],
    ]);

    // Verify UTF-16 offsets point right at each heading in the source.
    expect(md.slice(headings[0]!.offset)).toMatch(/^# \*\*Revenue\*\*/);
    expect(md.slice(headings[1]!.offset)).toMatch(/^## Regional/);
    expect(md.slice(headings[2]!.offset)).toMatch(/^### Top Customers/);
    expect(md.slice(headings[3]!.offset)).toMatch(/^Setext Section/);
  });

  it("advances heading offsets accurately past fenced code blocks, CRLF line endings, and raw HTML headings", () => {
    const md = [
      "```bash",
      "# Duplicate Title",
      "```",
      "",
      "<h2>Raw HTML Heading</h2>",
      "",
      "# Duplicate Title",
    ].join("\r\n");

    const headings = extractMarkdownHeadings(md);
    expect(headings).toHaveLength(1);
    const h = headings[0]!;
    expect(h.text).toBe("Duplicate Title");
    // Raw HTML <h2> occupies DOM heading index 0, so the Markdown heading is index 1.
    expect(h.headingIndexInCell).toBe(1);
    // Offset must point to the real heading after the code fence, NOT inside the code fence.
    expect(h.offset).toBe(md.lastIndexOf("# Duplicate Title"));
  });

  it("decodes HTML entities in headings in a single pass and counts inline raw HTML headings", () => {
    const md = [
      "Intro with inline <h3>Inline Heading</h3> tag.",
      "",
      "# Literal &amp;lt;tag&amp;gt; &amp; &quot;quotes&quot;",
    ].join("\n");

    const headings = extractMarkdownHeadings(md);
    expect(headings).toHaveLength(1);
    expect(headings[0]!.headingIndexInCell).toBe(1);
    expect(headings[0]!.text).toBe('Literal &lt;tag&gt; & "quotes"');
  });

  it("extracts bare and bracket-quoted let binding names with exact relative spans", () => {
    expect(extractLetBindingInfo("let orders = from 'orders.csv'")).toEqual({
      name: "orders",
      nameStart: 4,
      nameEnd: 10,
    });

    expect(
      extractLetBindingInfo("let ['my orders'] = from 'orders.csv'"),
    ).toEqual({
      name: "my orders",
      nameStart: 4,
      nameEnd: 17,
    });

    expect(extractLetBindingInfo('let ["a\\"b"] = 42')).toEqual({
      name: 'a"b',
      nameStart: 4,
      nameEnd: 12,
    });

    expect(extractLetBindingInfo("from orders | take 5")).toBeNull();
    expect(extractLetBindingInfo("letter = 1")).toBeNull();
  });

  it("extracts render titles from syntax while ignoring non-title properties and strings", () => {
    expect(
      extractRenderTitle(
        `from orders | summarize total = sum(amount) by region | render barchart with (xcolumn = title, title = "Revenue by Region", ymin = 0)`,
      ),
    ).toBe("Revenue by Region");

    expect(
      extractRenderTitle(
        `from orders | render timechart with (xtitle = "Month", title = 'Monthly \\'Net\\' Sales')`,
      ),
    ).toBe("Monthly 'Net' Sales");

    expect(
      extractRenderTitle(
        `from orders | render timechart with (title = @"Raw \\ Title")`,
      ),
    ).toBe("Raw \\ Title");

    expect(extractRenderTitle("from orders | render barchart")).toBeNull();
    expect(
      extractRenderTitle(`from orders | where title == "fake" | take 5`),
    ).toBeNull();
  });

  it("decodes normal and verbatim DataScript string literals", () => {
    expect(decodeDataScriptStringLiteral('"hello\\nworld"')).toBe(
      "hello\nworld",
    );
    expect(decodeDataScriptStringLiteral("@'C:\\data\\orders.csv'")).toBe(
      "C:\\data\\orders.csv",
    );
  });

  it("builds a hierarchical notebook outline from headings, let cells, render titles, queries, and empty cells", () => {
    const cells = [
      { id: "c0", kind: "markdown" as const, text: "# Sales Report\n\nIntro." },
      { id: "c1", kind: "markdown" as const, text: "Just prose without headings." },
      {
        id: "c2",
        kind: "datascript" as const,
        text: "let threshold = 100;\nlet orders = from '../data/orders.csv';",
      },
      { id: "c3", kind: "markdown" as const, text: "## Charts\n\n### Regional" },
      {
        id: "c4",
        kind: "datascript" as const,
        text: `from orders\n| summarize rev = sum(amount) by region\n| render columnchart with (title = "Regional Revenue")`,
      },
      {
        id: "c5",
        kind: "datascript" as const,
        text: "// inspect top rows\nfrom orders\n| take 10",
      },
      { id: "c6", kind: "datascript" as const, text: "   \n" },
    ];

    const outline = extractNotebookOutline(cells, {
      errorCountByCellId: { c5: 2 },
    });

    expect(outline).toEqual([
      {
        id: "c0:h:0",
        kind: "heading",
        cellId: "c0",
        cellIndex: 0,
        level: 1,
        headingIndexInCell: 0,
        offset: 0,
        label: "Sales Report",
        indent: 0,
      },
      {
        id: "c2:cell",
        kind: "let",
        cellId: "c2",
        cellIndex: 2,
        label: "let threshold, orders",
        indent: 1,
        errorCount: 0,
      },
      {
        id: "c3:h:0",
        kind: "heading",
        cellId: "c3",
        cellIndex: 3,
        level: 2,
        headingIndexInCell: 0,
        offset: 0,
        label: "Charts",
        indent: 1,
      },
      {
        id: "c3:h:1",
        kind: "heading",
        cellId: "c3",
        cellIndex: 3,
        level: 3,
        headingIndexInCell: 1,
        offset: 11,
        label: "Regional",
        indent: 2,
      },
      {
        id: "c4:cell",
        kind: "chart",
        cellId: "c4",
        cellIndex: 4,
        label: "Regional Revenue",
        subtitle: undefined,
        indent: 3,
        errorCount: 0,
      },
      {
        id: "c5:cell",
        kind: "query",
        cellId: "c5",
        cellIndex: 5,
        label: "from orders",
        indent: 3,
        errorCount: 2,
      },
      {
        id: "c6:cell",
        kind: "empty",
        cellId: "c6",
        cellIndex: 6,
        label: "Empty cell",
        indent: 3,
        errorCount: 0,
      },
    ]);
  });

  it("extracts script outline items and locates let spans accurately", () => {
    const script = [
      "// setup",
      "let min_amt = 50;",
      "let ['filtered orders'] = from 'orders.csv' | where amount >= min_amt;",
      "from ['filtered orders'] | render barchart with (title = 'Filtered')",
    ].join("\n");

    const items = extractScriptOutline(script);
    expect(items.map((it) => [it.kind, it.label, it.line])).toEqual([
      ["let", "let min_amt", 2],
      ["let", "let filtered orders", 3],
      ["chart", "Filtered", 4],
    ]);

    const span1 = findLetStatementSpan(script, "min_amt");
    expect(span1).not.toBeNull();
    expect(script.slice(span1!.start, span1!.end)).toBe("min_amt");

    const span2 = findLetStatementSpan(script, "filtered orders");
    expect(span2).not.toBeNull();
    expect(script.slice(span2!.start, span2!.end)).toBe("['filtered orders']");

    expect(findLetStatementSpan(script, "nonexistent")).toBeNull();
  });
});
