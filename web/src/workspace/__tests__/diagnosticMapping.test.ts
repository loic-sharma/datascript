import { describe, expect, it } from "vitest";
import {
  clampDiagnosticRange,
  toCodeMirrorDiagnostics,
} from "../../editor/cmDiagnostics.ts";
import type {
  CellDiagnostic,
  CellSuggestion,
  CheckResponse,
} from "../../runtime/types.ts";
import {
  applyTextRangeEdits,
  computeSuggestionPreview,
  countDiagnosticsBySeverity,
  extractSnippetLines,
  formatPlainDiagnostic,
  mapCheckResponseToCells,
  parseBacktickSegments,
  planMultiCellSuggestionEdits,
} from "../diagnosticMapping.ts";

function makeDiag(overrides: Partial<CellDiagnostic> = {}): CellDiagnostic {
  return {
    code: "DS1001",
    severity: "error",
    message: "unknown column `amout`",
    cellIndex: 2,
    primary: {
      span: {
        cellIndex: 2,
        start: 24,
        end: 29,
        line: 1,
        column: 25,
        endLine: 1,
        endColumn: 30,
      },
      message: "no column named `amout` here",
    },
    secondary: [],
    help: [
      {
        message: "a column with a similar name exists: `amount`",
        suggestion: {
          applicability: "machine-applicable",
          edits: [
            {
              span: {
                cellIndex: 2,
                start: 24,
                end: 29,
                line: 1,
                column: 25,
                endLine: 1,
                endColumn: 30,
              },
              replacement: "amount",
            },
          ],
        },
      },
    ],
    notes: ["columns available at this point: amount, customer_id"],
    ...overrides,
  };
}

describe("mapCheckResponseToCells", () => {
  it("maps grouped diagnostics and inScopeLets onto client cell IDs across mixed Markdown and DataScript cells", () => {
    const cells = [
      { id: "cell-md", kind: "markdown" as const },
      { id: "cell-let", kind: "datascript" as const },
      { id: "cell-query", kind: "datascript" as const },
    ];
    const d1 = makeDiag({ cellIndex: 2 });
    const d2 = makeDiag({
      code: "DS2103",
      severity: "warning",
      message: "`sort` without direction defaults to ascending",
      cellIndex: 2,
    });
    const response: CheckResponse = {
      version: 1,
      cells: [
        { cellIndex: 0, diagnostics: [], inScopeLets: [] },
        {
          cellIndex: 1,
          diagnostics: [],
          inScopeLets: [
            { name: "orders", kind: "table", cellIndex: 1 },
          ],
        },
        {
          cellIndex: 2,
          diagnostics: [d1, d2],
          inScopeLets: [
            { name: "orders", kind: "table", cellIndex: 1 },
          ],
        },
      ],
    };

    const mapped = mapCheckResponseToCells(response, cells);
    expect(mapped.versionMismatch).toBeNull();
    expect(mapped.unattachedDiagnostics).toEqual([]);
    expect(mapped.diagnosticsByCellId["cell-md"]).toEqual([]);
    expect(mapped.diagnosticsByCellId["cell-let"]).toEqual([]);
    expect(mapped.diagnosticsByCellId["cell-query"]).toEqual([d1, d2]);
    expect(mapped.inScopeLetsByCellId["cell-query"]).toEqual([
      { name: "orders", kind: "table", cellIndex: 1 },
    ]);
  });

  it("isolates unattached diagnostics, out-of-range cell indexes, and diagnostics on Markdown cells", () => {
    const cells = [
      { id: "cell-md", kind: "markdown" as const },
      { id: "cell-ds", kind: "datascript" as const },
    ];
    const unattachedDiag = makeDiag({
      code: "DS0004",
      severity: "warning",
      cellIndex: null,
      primary: null,
    });
    const mdDiag = makeDiag({ code: "DS9001", cellIndex: 0 });
    const oobDiag = makeDiag({ code: "DS1002", cellIndex: 5 });

    const response: CheckResponse = {
      version: 1,
      cells: [
        { cellIndex: 0, diagnostics: [mdDiag], inScopeLets: [] },
        { cellIndex: 1, diagnostics: [], inScopeLets: [] },
        { cellIndex: 5, diagnostics: [oobDiag], inScopeLets: [] },
      ],
      unattachedDiagnostics: [unattachedDiag],
    };

    const mapped = mapCheckResponseToCells(response, cells);
    expect(mapped.diagnosticsByCellId["cell-md"]).toEqual([]);
    expect(mapped.diagnosticsByCellId["cell-ds"]).toEqual([]);
    expect(mapped.unattachedDiagnostics).toEqual([
      unattachedDiag,
      mdDiag,
      oobDiag,
    ]);
  });

  it("reports a version mismatch when CheckResponse.version is unsupported", () => {
    const mapped = mapCheckResponseToCells(
      { version: 99, cells: [] },
      [{ id: "c1", kind: "datascript" }],
    );
    expect(mapped.versionMismatch).toContain("99");
    expect(mapped.diagnosticsByCellId).toEqual({});
  });
});

describe("diagnostic formatting, snippet extraction, and edits", () => {
  it("counts diagnostics by severity", () => {
    const counts = countDiagnosticsBySeverity([
      makeDiag({ severity: "error" }),
      makeDiag({ severity: "error" }),
      makeDiag({ severity: "warning" }),
      makeDiag({ severity: "info" }),
    ]);
    expect(counts).toEqual({ errors: 2, warnings: 1, infos: 1 });
  });

  it("splits inline backtick code spans cleanly", () => {
    expect(parseBacktickSegments("unknown column `amout` near `sum`")).toEqual(
      [
        { kind: "text", value: "unknown column " },
        { kind: "code", value: "amout" },
        { kind: "text", value: " near " },
        { kind: "code", value: "sum" },
      ],
    );
    expect(parseBacktickSegments("unclosed `backtick")).toEqual([
      { kind: "text", value: "unclosed `backtick" },
    ]);
  });

  it("extracts aligned snippet lines for single-line and multi-line spans", () => {
    const text = "from orders\n| summarize sum(amout)\n| take 5";
    const single = extractSnippetLines(text, {
      cellIndex: 0,
      start: 28,
      end: 33,
      line: 2,
      column: 17,
      endLine: 2,
      endColumn: 22,
    });
    expect(single).toEqual([
      {
        lineNumber: 2,
        source: "| summarize sum(amout)",
        caretStart: 16,
        caretLen: 5,
      },
    ]);

    const multi = extractSnippetLines(text, {
      cellIndex: 0,
      start: 5,
      end: 20,
      line: 1,
      column: 6,
      endLine: 2,
      endColumn: 9,
    });
    expect(multi).toHaveLength(2);
    expect(multi[0]).toMatchObject({ lineNumber: 1, caretStart: 5, caretLen: 6 });
    expect(multi[1]).toMatchObject({ lineNumber: 2, caretStart: 0, caretLen: 8 });
  });

  it("computes single-edit suggestion diff preview and applies multiple edits accurately", () => {
    const src = "from orders | summarize sum(amout)";
    const suggestion: CellSuggestion = {
      applicability: "machine-applicable",
      edits: [
        {
          span: {
            cellIndex: 2,
            start: 28,
            end: 33,
            line: 1,
            column: 29,
            endLine: 1,
            endColumn: 34,
          },
          replacement: "amount",
        },
      ],
    };

    expect(computeSuggestionPreview(src, 2, suggestion)).toEqual({
      deleted: "amout",
      inserted: "amount",
    });
    // Cross-cell edit returns null inline preview.
    expect(computeSuggestionPreview(src, 0, suggestion)).toBeNull();

    expect(
      applyTextRangeEdits("a && !b", [
        { from: 2, to: 4, insert: "and" },
        { from: 5, to: 6, insert: "not " },
      ]),
    ).toBe("a and not b");
  });

  it("plans multi-cell Apply fix edits so focus stays on the originating cell (M4-32 carry-over)", () => {
    const span = (cellIndex: number, start: number, end: number) => ({
      cellIndex,
      start,
      end,
      line: 1,
      column: start + 1,
      endLine: 1,
      endColumn: end + 1,
    });
    const multiCellSuggestion: CellSuggestion = {
      applicability: "machine-applicable",
      edits: [
        { span: span(0, 4, 10), replacement: "sales" },
        { span: span(2, 5, 11), replacement: "sales" },
        { span: span(4, 5, 11), replacement: "sales" },
      ],
    };

    // Originating cell is cell 2: only cell 2 gets focus: true; cells 0 and 4 get focus: false.
    const planWithOrigin = planMultiCellSuggestionEdits(multiCellSuggestion, 2);
    expect(planWithOrigin).toEqual([
      { cellIndex: 0, edits: [{ from: 4, to: 10, insert: "sales" }], focus: false },
      { cellIndex: 2, edits: [{ from: 5, to: 11, insert: "sales" }], focus: true },
      { cellIndex: 4, edits: [{ from: 5, to: 11, insert: "sales" }], focus: false },
    ]);

    // When originCellIndex is omitted or not among edited cells, focuses only the first edited cell.
    const planFallback = planMultiCellSuggestionEdits(multiCellSuggestion);
    expect(planFallback.map((p) => ({ cellIndex: p.cellIndex, focus: p.focus }))).toEqual([
      { cellIndex: 0, focus: true },
      { cellIndex: 2, focus: false },
      { cellIndex: 4, focus: false },
    ]);
  });

  it("formats plain rustc-style diagnostic text for Copy", () => {
    const src = "from orders | summarize amout";
    const diag = makeDiag({
      primary: {
        span: {
          cellIndex: 2,
          start: 24,
          end: 29,
          line: 1,
          column: 25,
          endLine: 1,
          endColumn: 30,
        },
        message: "no column named `amout` here",
      },
    });
    const plain = formatPlainDiagnostic(diag, src, "cell 3");
    expect(plain).toContain("error[DS1001]: unknown column `amout`");
    expect(plain).toContain("--> cell 3 · 1:25");
    expect(plain).toContain("^^^^^ no column named `amout` here");
    expect(plain).toContain("= help: a column with a similar name exists: `amount`");

    // Script diagnostics (`isNotebook = false`) omit any `cell N ·` prefix on primary and secondary labels.
    const scriptDiag = makeDiag({
      code: "DS1003",
      message: "duplicate definition `orders`",
      primary: {
        span: {
          cellIndex: 0,
          start: 0,
          end: 10,
          line: 2,
          column: 5,
          endLine: 2,
          endColumn: 11,
        },
        message: "redefined here",
      },
      secondary: [
        {
          span: {
            cellIndex: 0,
            start: 0,
            end: 6,
            line: 1,
            column: 5,
            endLine: 1,
            endColumn: 11,
          },
          message: "first defined here",
        },
      ],
    });
    const scriptPlain = formatPlainDiagnostic(
      scriptDiag,
      "let orders = 1;\nlet orders = 2;",
      undefined,
      false,
    );
    expect(scriptPlain).toContain("--> 2:5");
    expect(scriptPlain).toContain("= secondary (1:5): first defined here");
    expect(scriptPlain).not.toContain("cell ");
  });

  it("converts diagnostics to clamped CodeMirror lint diagnostics with quick-fix action", () => {
    expect(clampDiagnosticRange(100, 120, 10)).toEqual({ from: 9, to: 10 });
    expect(clampDiagnosticRange(3, 3, 10)).toEqual({ from: 3, to: 4 });

    let applied: CellSuggestion | null = null;
    const cmDiags = toCodeMirrorDiagnostics(
      [makeDiag()],
      35,
      (s) => {
        applied = s;
      },
    );
    expect(cmDiags).toHaveLength(1);
    expect(cmDiags[0]).toMatchObject({
      from: 24,
      to: 29,
      severity: "error",
      source: "DS1001",
    });
    expect(cmDiags[0]?.actions).toHaveLength(1);
    cmDiags[0]?.actions?.[0]?.apply({} as never, 24, 29);
    expect(applied).not.toBeNull();
  });
});
