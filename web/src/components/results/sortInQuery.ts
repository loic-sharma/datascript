import {
  scanStringLiteral,
  skipTrivia,
  splitStatements,
} from "./statementSplitter.ts";

export type SortDirection = "asc" | "desc";

export interface SortInQueryResult {
  readonly nextText: string;
  readonly changed: boolean;
}

/**
 * Reserved words (`crates/datascript-syntax/src/syntax_kind.rs`) plus contextual sort words
 * that should be bracket-quoted if used as column names in `sort by <col> <dir>`.
 */
const MUST_QUOTE_SORT_NAMES = new Set([
  "let",
  "true",
  "false",
  "null",
  "and",
  "or",
  "not",
  "asc",
  "desc",
  "nulls",
  "by",
]);

const PLAIN_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Trailing pipeline stages that preserve row order and column visibility after a `sort` / `order`
 * stage. Only when every stage after an existing sort is in this set can we rewrite that sort in
 * place instead of appending/inserting a new sort stage at the end.
 */
const SAFE_TRAILING_AFTER_SORT = new Set(["take", "limit", "render"]);

/**
 * Formats a column name for DataScript `sort by <col> <dir>`, quoting non-identifiers and
 * reserved words as `['...']`.
 */
export function formatSortColumnName(columnName: string): string {
  if (
    PLAIN_IDENT_RE.test(columnName) &&
    !MUST_QUOTE_SORT_NAMES.has(columnName)
  ) {
    return columnName;
  }
  const escaped = columnName
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
  return `['${escaped}']`;
}

interface PipelineStage {
  /** UTF-16 offset of the `|` token (or `-1` for the initial source stage). */
  readonly pipeStart: number;
  /** UTF-16 offset of the first non-trivia character of the stage body. */
  readonly bodyStart: number;
  /** UTF-16 offset right past the last non-trivia character of the stage body. */
  readonly bodyEnd: number;
  /** Lowercased leading operator name (empty for the initial source stage). */
  readonly operatorName: string;
}

/**
 * Finds top-level pipe stages (`| ...`) in a single DataScript query statement, ignoring pipes
 * inside parenthesized subqueries, strings, and comments.
 */
function parsePipelineStages(stmtText: string): PipelineStage[] {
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
        // Illegal `||`, skip both chars.
        i += 2;
        continue;
      }
      pipePositions.push(i);
      i += 1;
      continue;
    }
    i += 1;
  }

  const stages: PipelineStage[] = [];
  for (let s = 0; s < pipePositions.length; s += 1) {
    const pipeStart = pipePositions[s]!;
    const nextLimit =
      s + 1 < pipePositions.length ? pipePositions[s + 1]! : stmtText.length;

    const lead = skipTrivia(stmtText, pipeStart + 1, nextLimit);
    const bodyStart = lead.index;

    // Extract operator word (including hyphenated names like `project-away`).
    let opEnd = bodyStart;
    if (bodyStart < nextLimit && /[A-Za-z_]/.test(stmtText[bodyStart]!)) {
      opEnd = bodyStart + 1;
      while (opEnd < nextLimit && /[A-Za-z0-9_-]/.test(stmtText[opEnd]!)) {
        opEnd += 1;
      }
    }
    const operatorName = stmtText.slice(bodyStart, opEnd).toLowerCase();

    // Find the end of the last non-trivia token in `[bodyStart, nextLimit)` so trailing
    // whitespace and comments before the next pipe stay intact when replacing a stage.
    let scan = bodyStart;
    let bodyEnd = bodyStart;
    while (scan < nextLimit) {
      const t = skipTrivia(stmtText, scan, nextLimit);
      scan = t.index;
      if (scan >= nextLimit) {
        break;
      }
      const c = stmtText[scan]!;
      if (
        c === "'" ||
        c === '"' ||
        (c === "@" && (stmtText[scan + 1] === "'" || stmtText[scan + 1] === '"'))
      ) {
        scan = Math.min(scanStringLiteral(stmtText, scan).nextIndex, nextLimit);
        bodyEnd = scan;
        continue;
      }
      scan += 1;
      bodyEnd = scan;
    }

    stages.push({
      pipeStart,
      bodyStart,
      bodyEnd,
      operatorName,
    });
  }

  return stages;
}

/**
 * Rewrites a DataScript query statement (by 0-based `statementIndex` among the cell's query
 * statements) to sort by `columnName` in explicit `direction` (`asc` or `desc`, so `DS2103`
 * never fires; D-005, D-066):
 *
 * 1. If the query already has a top-level `| sort by ...` (or `| order by ...`) stage, updates
 *    that last sort stage in place.
 * 2. Otherwise, if the query ends with a top-level `| render ...` stage, inserts
 *    `| sort by <col> <dir>` immediately before `| render ...`.
 * 3. Otherwise, appends `| sort by <col> <dir>` at the end of the query statement.
 */
export function rewriteQueryWithSort(
  cellText: string,
  columnName: string,
  direction: SortDirection,
  statementIndex = 0,
): SortInQueryResult {
  const { statements } = splitStatements(cellText);
  const targetStmt = statements.find(
    (s) => s.kind === "query" && s.queryIndex === statementIndex,
  );
  if (!targetStmt) {
    return { nextText: cellText, changed: false };
  }

  const stmtText = targetStmt.text;
  const stages = parsePipelineStages(stmtText);
  const formattedCol = formatSortColumnName(columnName);
  const sortClause = `sort by ${formattedCol} ${direction}`;

  let nextStmtText: string;

  // 1. Update an existing top-level `sort` / `order` stage in place ONLY when every stage after
  //    it preserves row order and column visibility (e.g. `take`, `limit`, `render`). If an
  //    order-destroying or schema-changing stage like `summarize` or `join` follows, append/insert
  //    a new sort stage at the end instead so we never reference post-aggregate columns too early.
  let existingSortStage: PipelineStage | null = null;
  for (let i = stages.length - 1; i >= 0; i -= 1) {
    const stage = stages[i]!;
    if (stage.operatorName === "sort" || stage.operatorName === "order") {
      existingSortStage = stage;
      break;
    }
    if (!SAFE_TRAILING_AFTER_SORT.has(stage.operatorName)) {
      break;
    }
  }

  if (existingSortStage !== null) {
    nextStmtText =
      stmtText.slice(0, existingSortStage.bodyStart) +
      sortClause +
      stmtText.slice(existingSortStage.bodyEnd);
  } else {
    const isMultiline = stmtText.includes("\n");
    const lastStage = stages.length > 0 ? stages[stages.length - 1]! : null;

    if (lastStage !== null && lastStage.operatorName === "render") {
      // 2. Insert before trailing `| render ...`.
      const beforeRender = stmtText.slice(0, lastStage.pipeStart);
      const renderAndAfter = stmtText.slice(lastStage.pipeStart);
      if (isMultiline) {
        const lastNewline = beforeRender.lastIndexOf("\n");
        const lineBeforeRender =
          lastNewline >= 0 ? beforeRender.slice(lastNewline + 1) : beforeRender;
        if (/^[ \t]*$/.test(lineBeforeRender)) {
          // `| render` starts on its own line: insert `| sort by ...` on its own line with matching indent.
          const prefix = beforeRender.trimEnd();
          nextStmtText = `${prefix}\n${lineBeforeRender}| ${sortClause}\n${lineBeforeRender}${renderAndAfter}`;
        } else {
          // `| render` shares a line with a prior stage (e.g. `| take 10 | render timechart`): insert inline.
          const prefix = beforeRender.trimEnd();
          nextStmtText = `${prefix} | ${sortClause} ${renderAndAfter}`;
        }
      } else {
        const prefix = beforeRender.trimEnd();
        nextStmtText = `${prefix} | ${sortClause} ${renderAndAfter}`;
      }
    } else {
      // 3. Append at the end of the query statement.
      if (isMultiline) {
        // Match indentation of the last `|` line if present.
        let indent = "";
        if (lastStage !== null) {
          const prevNl = stmtText.lastIndexOf("\n", lastStage.pipeStart);
          if (prevNl >= 0) {
            const candidate = stmtText.slice(prevNl + 1, lastStage.pipeStart);
            if (/^[ \t]*$/.test(candidate)) {
              indent = candidate;
            }
          }
        }
        nextStmtText = `${stmtText}\n${indent}| ${sortClause}`;
      } else {
        nextStmtText = `${stmtText} | ${sortClause}`;
      }
    }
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
