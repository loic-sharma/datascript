export interface ParsedStatement {
  readonly kind: "let" | "query";
  /** UTF-16 offset of the first non-trivia character of this statement. */
  readonly start: number;
  /** UTF-16 offset right past the last non-trivia character (excluding trailing `;`). */
  readonly end: number;
  /** UTF-16 offset right past the terminating `;` if present, otherwise `end`. */
  readonly fullEnd: number;
  /** Trimmed statement source text (`cellText.slice(start, end)`). */
  readonly text: string;
  /** 0-based index among `"query"` statements in this cell (undefined for `"let"` statements). */
  readonly queryIndex?: number;
}

export interface StatementSplitResult {
  readonly statements: readonly ParsedStatement[];
  /**
   * True when an unterminated string/block comment or unbalanced grouping prevented reliable
   * statement splitting (mirrors `CellRunPlan::CheckOnly` in `datascript-compiler`).
   */
  readonly unsplit: boolean;
}

const IDENT_CONT_RE = /[A-Za-z0-9_]/;

/**
 * Advances past a DataScript string literal starting at `index` (`'`, `"`, `@'`, `@"`).
 * Returns `{ nextIndex, terminated }`.
 */
export function scanStringLiteral(
  src: string,
  index: number,
): { nextIndex: number; terminated: boolean } {
  const isVerbatim = src[index] === "@";
  const quoteIndex = isVerbatim ? index + 1 : index;
  const quote = src[quoteIndex];
  let i = quoteIndex + 1;

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\n" || ch === "\r") {
      // DataScript string literals do not span newlines.
      return { nextIndex: i, terminated: false };
    }
    if (!isVerbatim && ch === "\\") {
      if (
        i + 1 >= src.length ||
        src[i + 1] === "\n" ||
        src[i + 1] === "\r"
      ) {
        return { nextIndex: i + 1, terminated: false };
      }
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { nextIndex: i + 1, terminated: true };
    }
    i += 1;
  }

  return { nextIndex: src.length, terminated: false };
}

/**
 * Skips leading whitespace and `//` / `/* ... *\/` comments starting at `index`.
 * Returns `{ index, unterminatedComment }`.
 */
export function skipTrivia(
  src: string,
  startIndex: number,
  endIndex: number = src.length,
): { index: number; unterminatedComment: boolean } {
  let i = startIndex;
  while (i < endIndex) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < endIndex && src[i] !== "\n" && src[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      if (close === -1 || close + 2 > endIndex) {
        return { index: endIndex, unterminatedComment: true };
      }
      i = close + 2;
      continue;
    }
    break;
  }
  return { index: i, unterminatedComment: false };
}

function trimTrailingTrivia(
  src: string,
  startIndex: number,
  endIndex: number,
): number {
  let i = startIndex;
  let lastNonTriviaEnd = startIndex;
  while (i < endIndex) {
    const trivia = skipTrivia(src, i, endIndex);
    i = trivia.index;
    if (i >= endIndex) {
      break;
    }
    const ch = src[i]!;
    if (
      ch === "'" ||
      ch === '"' ||
      (ch === "@" && (src[i + 1] === "'" || src[i + 1] === '"'))
    ) {
      const scanned = scanStringLiteral(src, i);
      i = Math.min(scanned.nextIndex, endIndex);
      lastNonTriviaEnd = i;
      continue;
    }
    i += 1;
    lastNonTriviaEnd = i;
  }
  return lastNonTriviaEnd;
}

function classifyStatementKind(
  src: string,
  start: number,
  end: number,
): "let" | "query" {
  if (
    src.startsWith("let", start) &&
    (start + 3 >= end || !IDENT_CONT_RE.test(src[start + 3]!))
  ) {
    return "let";
  }
  return "query";
}

/**
 * Splits a DataScript cell's text into top-level `let` and `query` statements separated by `;`,
 * respecting strings, comments, and balanced `()` / `[]` / `{}`.
 */
export function splitStatements(src: string): StatementSplitResult {
  const statements: ParsedStatement[] = [];
  let unsplit = false;
  let queryIndex = 0;

  let depth = 0;
  let segStart = 0;
  let i = 0;

  const pushSegment = (segEnd: number, fullEnd: number) => {
    const lead = skipTrivia(src, segStart, segEnd);
    if (lead.unterminatedComment) {
      unsplit = true;
    }
    if (lead.index >= segEnd) {
      return;
    }
    const start = lead.index;
    const end = trimTrailingTrivia(src, start, segEnd);
    if (end <= start) {
      return;
    }
    const kind = classifyStatementKind(src, start, end);
    const stmt: ParsedStatement =
      kind === "query"
        ? {
            kind,
            start,
            end,
            fullEnd,
            text: src.slice(start, end),
            queryIndex: queryIndex++,
          }
        : {
            kind,
            start,
            end,
            fullEnd,
            text: src.slice(start, end),
          };
    statements.push(stmt);
  };

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n" && src[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      if (close === -1) {
        unsplit = true;
        i = src.length;
        break;
      }
      i = close + 2;
      continue;
    }
    if (
      ch === "'" ||
      ch === '"' ||
      (ch === "@" && (src[i + 1] === "'" || src[i + 1] === '"'))
    ) {
      const scanned = scanStringLiteral(src, i);
      if (!scanned.terminated) {
        unsplit = true;
      }
      i = scanned.nextIndex;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) {
        unsplit = true;
      } else {
        depth -= 1;
      }
      i += 1;
      continue;
    }
    if (ch === ";" && depth === 0) {
      pushSegment(i, i + 1);
      i += 1;
      segStart = i;
      continue;
    }
    i += 1;
  }

  if (depth !== 0) {
    unsplit = true;
  }
  pushSegment(src.length, src.length);

  return { statements, unsplit };
}
