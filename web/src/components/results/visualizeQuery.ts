import type { RenderKind, SchemaColumn } from "../../runtime/types.ts";
import {
  scanStringLiteral,
  skipTrivia,
  splitStatements,
} from "./statementSplitter.ts";

export interface RenderKindSuggestion {
  readonly kind: Exclude<RenderKind, "table">;
  readonly label: string;
  readonly description: string;
  readonly recommended?: boolean;
}

export interface VisualizeRewriteResult {
  readonly nextText: string;
  readonly changed: boolean;
}

const NUMERIC_TYPES = new Set(["int", "long", "real", "decimal"]);
// Scalar types accepted on chart axes (D-075, `LANGUAGE.md §6.2`).
// `dynamic` is rejected on chart axes and series (`DS5002`) — users convert fields with
// `to_string(...)`/`to_long(...)`/`to_real(...)` first — though `render card` accepts `dynamic`.
// `guid` remains projection-only until M2-10.
const TYPED_COLUMN_TYPES = new Set([
  "string",
  "int",
  "long",
  "real",
  "decimal",
  "bool",
  "datetime",
  "timespan",
]);

function isNumericSchemaColumn(col: SchemaColumn): boolean {
  return !col.arrowType && NUMERIC_TYPES.has(col.type);
}

function isTypedSchemaColumn(col: SchemaColumn): boolean {
  return !col.arrowType && TYPED_COLUMN_TYPES.has(col.type);
}

function isCardSchemaColumn(col: SchemaColumn): boolean {
  return !col.arrowType && (TYPED_COLUMN_TYPES.has(col.type) || col.type === "dynamic");
}

/**
 * Recommends valid starter `| render <kind>` options for a plain table result based on the
 * compiler's column-role rules (`LANGUAGE.md §6.2`), so the **Visualize (`| render`)** helper
 * never inserts a `DS5002`-invalid render operator.
 */
export function suggestRenderKinds(
  columns: readonly SchemaColumn[],
  rowCount: number,
): RenderKindSuggestion[] {
  const datetimeCols = columns.filter((c) => c.type === "datetime");
  const numericCols = columns.filter(isNumericSchemaColumn);
  const typedCols = columns.filter(isTypedSchemaColumn);

  const hasDatetime = datetimeCols.length > 0;
  const numCount = numericCols.length;
  const hasNonNumericTyped = typedCols.length > numCount;

  const canTimechart = hasDatetime && numCount >= 1;
  // linechart/areachart accept datetime x + >=1 numeric y, OR numeric x + >=1 remaining numeric y.
  const canLineOrArea = (hasDatetime && numCount >= 1) || numCount >= 2;
  // columnchart/barchart default x to first string, else first non-numeric typed column, else first numeric; y to remaining numeric.
  const canBarOrColumn = (hasNonNumericTyped && numCount >= 1) || numCount >= 2;
  // piechart defaults x to first string, else first non-numeric typed column, else first numeric; y to first remaining numeric.
  const canPie = (hasNonNumericTyped && numCount >= 1) || numCount >= 2;
  // scatterchart defaults x to first numeric (so needs >=2 numeric), or datetime x if numeric absent (only default picks numeric first).
  const canScatter = numCount >= 2;
  // card shows first row's typed columns, including `dynamic` (D-075).
  const canCard = columns.some(isCardSchemaColumn);

  // Choose the single best starter recommendation.
  let best: Exclude<RenderKind, "table"> | null = null;
  if (rowCount === 1 && canCard) {
    best = "card";
  } else if (canTimechart) {
    best = "timechart";
  } else if (hasNonNumericTyped && numCount >= 1) {
    best = "columnchart";
  } else if (canScatter) {
    best = "scatterchart";
  } else if (canCard) {
    best = "card";
  }

  const ordered: RenderKindSuggestion[] = [];
  const push = (
    kind: Exclude<RenderKind, "table">,
    label: string,
    description: string,
  ) => {
    ordered.push({
      kind,
      label,
      description,
      ...(best === kind ? { recommended: true } : {}),
    });
  };

  if (canTimechart) {
    push("timechart", "Time chart", "Time series over datetime");
  }
  if (canBarOrColumn) {
    push("columnchart", "Column chart", "Vertical bars by category");
    push("barchart", "Bar chart", "Horizontal bars by category");
  }
  if (canLineOrArea) {
    push("linechart", "Line chart", "Connected line series");
    push("areachart", "Area chart", "Filled area series");
  }
  if (canPie) {
    push("piechart", "Pie chart", "Share of total by category");
  }
  if (canScatter) {
    push("scatterchart", "Scatter chart", "Two numeric dimensions");
  }
  if (canCard) {
    push("card", "KPI card", "Headline metrics from row 1");
  }

  // Move the recommended option to the front while preserving relative order of the rest.
  if (best) {
    ordered.sort((a, b) => (a.recommended ? -1 : b.recommended ? 1 : 0));
  }

  return ordered;
}

interface TrailingRenderStage {
  readonly pipeStart: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly kindName: string | null;
  readonly kindStart: number | null;
  readonly kindEnd: number | null;
}

function findTrailingRenderStage(stmtText: string): {
  lastPipeStart: number | null;
  trailingRender: TrailingRenderStage | null;
} {
  const pipePositions: number[] = [];
  let depth = 0;
  let i = 0;

  while (i < stmtText.length) {
    const ch = stmtText[i]!;
    if (ch === "/" && stmtText[i + 1] === "/") {
      i += 2;
      while (i < stmtText.length && stmtText[i] !== "\n" && stmtText[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && stmtText[i + 1] === "*") {
      const close = stmtText.indexOf("*/", i + 2);
      if (close === -1) {
        break;
      }
      i = close + 2;
      continue;
    }
    if (
      ch === "'" ||
      ch === '"' ||
      (ch === "@" && (stmtText[i + 1] === "'" || stmtText[i + 1] === '"'))
    ) {
      i = scanStringLiteral(stmtText, i).nextIndex;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (ch === "|" && depth === 0) {
      if (stmtText[i + 1] === "|") {
        i += 2;
        continue;
      }
      pipePositions.push(i);
      i += 1;
      continue;
    }
    i += 1;
  }

  if (pipePositions.length === 0) {
    return { lastPipeStart: null, trailingRender: null };
  }

  const lastPipe = pipePositions[pipePositions.length - 1]!;
  const lead = skipTrivia(stmtText, lastPipe + 1, stmtText.length);
  const bodyStart = lead.index;
  let opEnd = bodyStart;
  if (bodyStart < stmtText.length && /[A-Za-z_]/.test(stmtText[bodyStart]!)) {
    opEnd = bodyStart + 1;
    while (opEnd < stmtText.length && /[A-Za-z0-9_-]/.test(stmtText[opEnd]!)) {
      opEnd += 1;
    }
  }
  // DataScript keywords are case-sensitive (LANGUAGE.md §1.1).
  const opName = stmtText.slice(bodyStart, opEnd);
  if (opName !== "render") {
    return { lastPipeStart: lastPipe, trailingRender: null };
  }

  // Capture the existing render kind token (e.g. `table`) so replacing `render table with (...)`
  // can keep `with (title = ...)` intact without risking `DS5006` (LANGUAGE.md §6.1).
  const afterRender = skipTrivia(stmtText, opEnd, stmtText.length);
  let kindStart: number | null = null;
  let kindEnd: number | null = null;
  let kindName: string | null = null;
  if (
    afterRender.index < stmtText.length &&
    /[A-Za-z_]/.test(stmtText[afterRender.index]!)
  ) {
    kindStart = afterRender.index;
    kindEnd = kindStart + 1;
    while (kindEnd < stmtText.length && /[A-Za-z0-9_-]/.test(stmtText[kindEnd]!)) {
      kindEnd += 1;
    }
    kindName = stmtText.slice(kindStart, kindEnd);
  }

  // Find last non-trivia char in the render stage.
  let scan = bodyStart;
  let bodyEnd = bodyStart;
  while (scan < stmtText.length) {
    const t = skipTrivia(stmtText, scan, stmtText.length);
    scan = t.index;
    if (scan >= stmtText.length) {
      break;
    }
    const c = stmtText[scan]!;
    if (
      c === "'" ||
      c === '"' ||
      (c === "@" && (stmtText[scan + 1] === "'" || stmtText[scan + 1] === '"'))
    ) {
      scan = Math.min(scanStringLiteral(stmtText, scan).nextIndex, stmtText.length);
      bodyEnd = scan;
      continue;
    }
    scan += 1;
    bodyEnd = scan;
  }

  return {
    lastPipeStart: lastPipe,
    trailingRender: {
      pipeStart: lastPipe,
      bodyStart,
      bodyEnd,
      kindName,
      kindStart,
      kindEnd,
    },
  };
}

function endsWithLineComment(stmtText: string): boolean {
  let i = 0;
  let inLineComment = false;
  while (i < stmtText.length) {
    const ch = stmtText[i]!;
    if (inLineComment) {
      if (ch === "\n" || ch === "\r") {
        inLineComment = false;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && stmtText[i + 1] === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && stmtText[i + 1] === "*") {
      const close = stmtText.indexOf("*/", i + 2);
      if (close === -1) {
        return false;
      }
      i = close + 2;
      continue;
    }
    if (
      ch === "'" ||
      ch === '"' ||
      (ch === "@" && (stmtText[i + 1] === "'" || stmtText[i + 1] === '"'))
    ) {
      i = scanStringLiteral(stmtText, i).nextIndex;
      continue;
    }
    i += 1;
  }
  return inLineComment;
}

/**
 * Rewrites a query statement (0-based `statementIndex` among query statements in `cellText`) to
 * append `| render <kind>` (or replace an existing trailing `| render ...`, e.g. `render table`),
 * keeping DataScript source code as the single source of truth (D-064, M4-03).
 */
export function rewriteQueryWithRender(
  cellText: string,
  kind: Exclude<RenderKind, "table">,
  statementIndex = 0,
): VisualizeRewriteResult {
  const { statements } = splitStatements(cellText);
  const targetStmt = statements.find(
    (s) => s.kind === "query" && s.queryIndex === statementIndex,
  );
  if (!targetStmt) {
    return { nextText: cellText, changed: false };
  }

  const stmtText = targetStmt.text;
  const { lastPipeStart, trailingRender } = findTrailingRenderStage(stmtText);
  const renderClause = `render ${kind}`;

  let nextStmtText: string;
  if (trailingRender) {
    // Per LANGUAGE.md §6.1, `title` is the only valid property on `render table` and is valid
    // on every render kind, so swapping only the `table` kind token preserves `with (title = ...)`.
    if (
      trailingRender.kindName === "table" &&
      trailingRender.kindStart !== null &&
      trailingRender.kindEnd !== null
    ) {
      nextStmtText =
        stmtText.slice(0, trailingRender.kindStart) +
        kind +
        stmtText.slice(trailingRender.kindEnd);
    } else {
      nextStmtText =
        stmtText.slice(0, trailingRender.bodyStart) +
        renderClause +
        stmtText.slice(trailingRender.bodyEnd);
    }
  } else if (stmtText.includes("\n") || endsWithLineComment(stmtText)) {
    let indent = "";
    if (lastPipeStart !== null) {
      const prevNl = stmtText.lastIndexOf("\n", lastPipeStart);
      if (prevNl >= 0) {
        const candidate = stmtText.slice(prevNl + 1, lastPipeStart);
        if (/^[ \t]*$/.test(candidate)) {
          indent = candidate;
        }
      }
    }
    nextStmtText = `${stmtText}\n${indent}| ${renderClause}`;
  } else {
    nextStmtText = `${stmtText} | ${renderClause}`;
  }

  const nextText =
    cellText.slice(0, targetStmt.start) +
    nextStmtText +
    cellText.slice(targetStmt.end);

  return {
    nextText,
    changed: nextText !== cellText,
  };
}
