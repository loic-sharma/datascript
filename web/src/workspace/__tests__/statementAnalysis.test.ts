import { describe, expect, it } from "vitest";
import type { Cell } from "../../runtime/types.ts";
import {
  computeAllCellRunFingerprints,
  computeCellRunFingerprint,
  extractUpstreamLetSegments,
  selectStatementAtCursor,
  splitStatements,
} from "../statementAnalysis.ts";

describe("splitStatements", () => {
  it("splits let and query statements while ignoring semicolons in strings and comments", () => {
    const src = [
      "// header; comment",
      "let a = from 'orders;2026.csv';",
      "/* block; comment */",
      'from a | where note != "x;y";',
      "from a | take 5",
    ].join("\n");

    const res = splitStatements(src);
    expect(res.unsplit).toBe(false);
    expect(res.statements).toHaveLength(3);
    expect(res.statements[0]).toMatchObject({
      kind: "let",
      text: "let a = from 'orders;2026.csv'",
    });
    expect(res.statements[0]?.queryIndex).toBeUndefined();
    expect(res.statements[1]).toMatchObject({
      kind: "query",
      queryIndex: 0,
      text: 'from a | where note != "x;y"',
    });
    expect(res.statements[2]).toMatchObject({
      kind: "query",
      queryIndex: 1,
      text: "from a | take 5",
    });
  });

  it("marks unsplit when strings or block comments are unterminated", () => {
    expect(splitStatements("let a = 'unterminated").unsplit).toBe(true);
    expect(splitStatements("/* unterminated").unsplit).toBe(true);
    expect(splitStatements("from (orders").unsplit).toBe(true);
  });
});

describe("upstream-let staleness fingerprinting", () => {
  const baseCells: Cell[] = [
    { kind: "markdown", text: "# Intro prose" },
    {
      kind: "datascript",
      text: "let orders = from 'orders.csv';\nfrom orders | take 5",
    },
    { kind: "datascript", text: "let min_amt = 10;" },
    { kind: "datascript", text: "from orders | where amount > min_amt" },
  ];

  it("extracts only upstream let statements in document order", () => {
    expect(extractUpstreamLetSegments(baseCells, 3)).toEqual([
      "let orders = from 'orders.csv'",
      "let min_amt = 10",
    ]);
  });

  it("does NOT change when an upstream Markdown cell or upstream query statement changes", () => {
    const fpBefore = computeCellRunFingerprint(baseCells, 3);

    const editedMd: Cell[] = baseCells.map((c, i) =>
      i === 0 ? { ...c, text: "# Completely different heading" } : c,
    );
    expect(computeCellRunFingerprint(editedMd, 3)).toBe(fpBefore);

    const editedUpstreamQuery: Cell[] = baseCells.map((c, i) =>
      i === 1
        ? {
            ...c,
            text: "let orders = from 'orders.csv';\nfrom orders | take 999",
          }
        : c,
    );
    expect(computeCellRunFingerprint(editedUpstreamQuery, 3)).toBe(fpBefore);
  });

  it("DOES change when an upstream let statement changes, is reordered, or own source changes", () => {
    const fpBefore = computeCellRunFingerprint(baseCells, 3);

    const editedLet: Cell[] = baseCells.map((c, i) =>
      i === 2 ? { ...c, text: "let min_amt = 20;" } : c,
    );
    expect(computeCellRunFingerprint(editedLet, 3)).not.toBe(fpBefore);

    const editedOwn: Cell[] = baseCells.map((c, i) =>
      i === 3 ? { ...c, text: "from orders | where amount > min_amt | take 5" } : c,
    );
    expect(computeCellRunFingerprint(editedOwn, 3)).not.toBe(fpBefore);

    // Moving cell 2 below cell 3 changes cell 3's upstream lets (now at index 2).
    const reordered: Cell[] = [
      baseCells[0]!,
      baseCells[1]!,
      baseCells[3]!,
      baseCells[2]!,
    ];
    expect(computeCellRunFingerprint(reordered, 2)).not.toBe(fpBefore);
  });

  it("changes when an upstream cell becomes un-splittable", () => {
    const fpBefore = computeCellRunFingerprint(baseCells, 3);
    const brokenUpstream: Cell[] = baseCells.map((c, i) =>
      i === 1 ? { ...c, text: "let orders = from 'orders.csv" } : c,
    );
    expect(computeCellRunFingerprint(brokenUpstream, 3)).not.toBe(fpBefore);
  });

  it("computeAllCellRunFingerprints matches computeCellRunFingerprint for every cell", () => {
    const mixed: Cell[] = [
      ...baseCells,
      { kind: "datascript", text: "let broken = 'unterminated" },
      { kind: "markdown", text: "## Footer" },
      { kind: "datascript", text: "from orders | count" },
    ];
    const batch = computeAllCellRunFingerprints(mixed);
    expect(batch).toHaveLength(mixed.length);
    for (let i = 0; i < mixed.length; i += 1) {
      expect(batch[i]).toBe(computeCellRunFingerprint(mixed, i));
    }
  });
});

describe("selectStatementAtCursor", () => {
  const multiStmt = [
    "let a = from 'orders.csv';",
    "",
    "from a | take 5;",
    "",
    "let b = 42;",
    "",
    "from a | where amount > b",
  ].join("\n");

  it("selects bindings when cursor is inside a let statement", () => {
    const offset = multiStmt.indexOf("orders.csv");
    expect(selectStatementAtCursor(multiStmt, offset)).toEqual({
      mode: "bindings",
    });

    const offsetB = multiStmt.indexOf("42");
    expect(selectStatementAtCursor(multiStmt, offsetB)).toEqual({
      mode: "bindings",
    });
  });

  it("selects the query statement when cursor is inside a query", () => {
    const offsetQ0 = multiStmt.indexOf("take 5");
    expect(selectStatementAtCursor(multiStmt, offsetQ0)).toEqual({
      mode: "statement",
      statementIndex: 0,
    });

    const offsetQ1 = multiStmt.indexOf("amount > b");
    expect(selectStatementAtCursor(multiStmt, offsetQ1)).toEqual({
      mode: "statement",
      statementIndex: 1,
    });
  });

  it("selects nearest preceding query when cursor is between statements", () => {
    // Blank line between `let a` and `from a | take 5` has no preceding query -> bindings
    const betweenLetAndQ0 = multiStmt.indexOf("\n\nfrom a | take 5") + 1;
    expect(selectStatementAtCursor(multiStmt, betweenLetAndQ0)).toEqual({
      mode: "bindings",
    });

    // Blank line between `let b = 42;` and query 1 -> nearest preceding query is query 0
    const betweenLetBAndQ1 = multiStmt.indexOf("\n\nfrom a | where") + 1;
    expect(selectStatementAtCursor(multiStmt, betweenLetBAndQ1)).toEqual({
      mode: "statement",
      statementIndex: 0,
    });

    // Trailing blank space after last query -> query 1
    const withTrailing = `${multiStmt}\n\n`;
    expect(selectStatementAtCursor(withTrailing, withTrailing.length)).toEqual({
      mode: "statement",
      statementIndex: 1,
    });
  });

  it("handles let-only cells and empty cells", () => {
    expect(selectStatementAtCursor("let x = 1;\nlet y = 2;", 12)).toEqual({
      mode: "bindings",
    });
    expect(selectStatementAtCursor("   \n  ", 2)).toEqual({
      mode: "cell",
    });
  });

  it("handles cursor in leading comment before first query (no lets)", () => {
    const src = "// summary\nfrom 'orders.csv' | take 10";
    expect(selectStatementAtCursor(src, 3)).toEqual({
      mode: "statement",
      statementIndex: 0,
    });
  });

  it("does not swallow a newline after a trailing backslash in an unterminated string", () => {
    const src = "from 'a.csv' | where s == 'abc\\\n; from 'b.csv' | take 1";
    const secondStmtOffset = src.indexOf("take 1");
    expect(selectStatementAtCursor(src, secondStmtOffset)).toEqual({
      mode: "statement",
      statementIndex: 1,
    });
  });
});
