import {
  splitStatements,
  type ParsedStatement,
} from "../components/results/statementSplitter.ts";
import type { Cell } from "../runtime/types.ts";

export {
  scanStringLiteral,
  skipTrivia,
  splitStatements,
  type ParsedStatement,
  type StatementSplitResult,
} from "../components/results/statementSplitter.ts";

export type CursorRunTarget =
  | { readonly mode: "statement"; readonly statementIndex: number }
  | { readonly mode: "bindings" }
  | { readonly mode: "cell" };

/**
 * Extracts every upstream `let` statement compiled before `targetCellIndex` (the exact `let`s
 * `StitchedProgram::for_cell` prepends; WEB_UI.md §3).
 *
 * Upstream Markdown cells and upstream query statements are ignored so editing prose or an
 * upstream query never falsely marks downstream cells Stale. If an upstream DataScript cell
 * cannot be split cleanly, its raw text is included so downstream cells still mark Stale.
 */
export function extractUpstreamLetSegments(
  cells: readonly Cell[],
  targetCellIndex: number,
): string[] {
  const segments: string[] = [];
  const limit = Math.min(targetCellIndex, cells.length);

  for (let idx = 0; idx < limit; idx += 1) {
    const cell = cells[idx]!;
    if (cell.kind !== "datascript") {
      continue;
    }
    const split = splitStatements(cell.text);
    if (split.unsplit) {
      segments.push(`\x00unsplit\x00${cell.text}`);
      continue;
    }
    for (const stmt of split.statements) {
      if (stmt.kind === "let") {
        segments.push(stmt.text);
      }
    }
  }

  return segments;
}

/**
 * Computes the staleness fingerprint for running `cells[targetCellIndex]`: its own source text
 * plus every upstream `let` statement in document order (WEB_UI.md §3, M4-09).
 */
export function computeCellRunFingerprint(
  cells: readonly Cell[],
  targetCellIndex: number,
): string {
  const target = cells[targetCellIndex];
  const ownText = target?.kind === "datascript" ? target.text : "";
  const upstreamLets = extractUpstreamLetSegments(cells, targetCellIndex);
  return `${upstreamLets.join("\x1e")}\x1d${ownText}`;
}

/**
 * Computes staleness fingerprints for every cell in `cells` in a single O(N) pass, splitting each
 * cell at most once. Produces strings identical to `computeCellRunFingerprint(cells, i)` for all
 * `0 <= i < cells.length`.
 */
export function computeAllCellRunFingerprints(
  cells: readonly Cell[],
): string[] {
  const fingerprints: string[] = new Array<string>(cells.length);
  const upstreamLets: string[] = [];

  for (let idx = 0; idx < cells.length; idx += 1) {
    const cell = cells[idx]!;
    if (cell.kind !== "datascript") {
      fingerprints[idx] = `${upstreamLets.join("\x1e")}\x1d`;
      continue;
    }
    fingerprints[idx] = `${upstreamLets.join("\x1e")}\x1d${cell.text}`;

    const split = splitStatements(cell.text);
    if (split.unsplit) {
      upstreamLets.push(`\x00unsplit\x00${cell.text}`);
    } else {
      for (const stmt of split.statements) {
        if (stmt.kind === "let") {
          upstreamLets.push(stmt.text);
        }
      }
    }
  }

  return fingerprints;
}

/**
 * Determines what "Run statement at cursor" (`Cmd/Ctrl+Alt+Enter` / gutter button) executes for
 * `cellText` at UTF-16 `cursorOffset` (WEB_UI.md §3):
 *
 * - On a query statement → `{ mode: "statement", statementIndex }`
 * - On a `let` statement (or in a `let`-only cell) → `{ mode: "bindings" }`
 * - Between statements → nearest preceding query statement, or `{ mode: "bindings" }` if none
 *   precedes (or the first query if cursor is in leading trivia before any statement in a cell
 *   with no `let`s).
 */
export function selectStatementAtCursor(
  cellText: string,
  cursorOffset: number,
): CursorRunTarget {
  const { statements } = splitStatements(cellText);
  if (statements.length === 0) {
    return { mode: "cell" };
  }

  const pos = Math.max(0, Math.min(cursorOffset, cellText.length));

  // 1. Direct hit inside a statement's non-trivia body `[start, end]`.
  for (const stmt of statements) {
    if (pos >= stmt.start && pos <= stmt.end) {
      return stmt.kind === "query"
        ? { mode: "statement", statementIndex: stmt.queryIndex! }
        : { mode: "bindings" };
    }
  }

  // 2. Hit directly on a statement's terminating semicolon `(end, fullEnd]`.
  for (const stmt of statements) {
    if (pos > stmt.end && pos <= stmt.fullEnd) {
      return stmt.kind === "query"
        ? { mode: "statement", statementIndex: stmt.queryIndex! }
        : { mode: "bindings" };
    }
  }

  // 3. Between statements (or after the last statement): nearest preceding query statement.
  let nearestPrecedingQuery: ParsedStatement | null = null;
  let anyPrecedingStatement = false;
  for (const stmt of statements) {
    if (stmt.end < pos) {
      anyPrecedingStatement = true;
      if (stmt.kind === "query") {
        nearestPrecedingQuery = stmt;
      }
    } else {
      break;
    }
  }

  if (nearestPrecedingQuery !== null) {
    return {
      mode: "statement",
      statementIndex: nearestPrecedingQuery.queryIndex!,
    };
  }

  if (anyPrecedingStatement) {
    return { mode: "bindings" };
  }

  // Cursor is in leading whitespace/comments before the very first statement.
  const first = statements[0]!;
  return first.kind === "query"
    ? { mode: "statement", statementIndex: first.queryIndex! }
    : { mode: "bindings" };
}
