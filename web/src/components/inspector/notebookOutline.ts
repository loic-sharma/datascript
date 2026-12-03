import { Marked, type Token, type Tokens } from "marked";
import type { EditableCell } from "../../workspace/types.ts";
import {
  scanStringLiteral,
  skipTrivia,
  splitStatements,
} from "../results/statementSplitter.ts";

const outlineMarked = new Marked({ gfm: true, breaks: false });

export type OutlineItemKind = "heading" | "let" | "chart" | "query" | "empty";

export interface NotebookHeadingOutlineItem {
  readonly id: string;
  readonly kind: "heading";
  readonly cellId: string;
  readonly cellIndex: number;
  /** 1..6 Markdown heading level. */
  readonly level: number;
  /** 0-based index among all rendered `h1..h6` elements inside this cell. */
  readonly headingIndexInCell: number;
  /** UTF-16 offset of this heading inside `cell.text` (for jumping while editing). */
  readonly offset: number;
  readonly label: string;
  /** Visual indentation depth (0..3, 12px per level). */
  readonly indent: number;
}

export interface NotebookCellOutlineItem {
  readonly id: string;
  readonly kind: "let" | "chart" | "query" | "empty";
  readonly cellId: string;
  readonly cellIndex: number;
  readonly label: string;
  /** Optional secondary hint (e.g. `let` names on a cell that also renders a titled chart). */
  readonly subtitle?: string;
  /** Visual indentation depth under the most recent heading (0..3). */
  readonly indent: number;
  /** Number of error-severity diagnostics on this cell, if any. */
  readonly errorCount: number;
}

export type NotebookOutlineItem =
  | NotebookHeadingOutlineItem
  | NotebookCellOutlineItem;

export interface ScriptOutlineItem {
  readonly id: string;
  readonly kind: "let" | "chart" | "query";
  readonly label: string;
  readonly subtitle?: string;
  /** UTF-16 start offset inside `scriptText`. */
  readonly start: number;
  /** UTF-16 end offset inside `scriptText`. */
  readonly end: number;
  /** 1-based line number of the statement start. */
  readonly line: number;
}

export interface ExtractNotebookOutlineOptions {
  /** Optional map of `cellId -> render title` from the latest run outputs. */
  readonly renderTitleByCellId?: Readonly<Record<string, string | undefined>>;
  /** Optional map of `cellId -> error diagnostic count`. */
  readonly errorCountByCellId?: Readonly<Record<string, number | undefined>>;
}

const IDENT_START_RE = /[A-Za-z_]/;
const IDENT_CONT_RE = /[A-Za-z0-9_]/;

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
};

/** Single-pass HTML entity decoder (never double-unescapes `&amp;lt;`). */
function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(amp|lt|gt|quot|#39|#(\d+)|#x([0-9a-fA-F]+));/g,
    (match, name: string, dec?: string, hex?: string) => {
      if (dec !== undefined) {
        const n = Number.parseInt(dec, 10);
        return Number.isFinite(n) && n >= 0 && n <= 0x10ffff
          ? String.fromCodePoint(n)
          : match;
      }
      if (hex !== undefined) {
        const n = Number.parseInt(hex, 16);
        return Number.isFinite(n) && n >= 0 && n <= 0x10ffff
          ? String.fromCodePoint(n)
          : match;
      }
      return NAMED_HTML_ENTITIES[name] ?? match;
    },
  );
}

function extractInlinePlainText(
  tokens: readonly Token[] | undefined,
  fallback: string,
): string {
  if (!tokens || tokens.length === 0) {
    return decodeHtmlEntities(fallback).replace(/\s+/g, " ").trim();
  }
  const parts: string[] = [];
  const walk = (list: readonly Token[]) => {
    for (const token of list) {
      switch (token.type) {
        case "text": {
          const t = token as Tokens.Text;
          if (t.tokens && t.tokens.length > 0) {
            walk(t.tokens);
          } else {
            parts.push(decodeHtmlEntities(t.text));
          }
          break;
        }
        case "escape": {
          parts.push(decodeHtmlEntities((token as Tokens.Escape).text));
          break;
        }
        case "codespan": {
          parts.push(decodeHtmlEntities((token as Tokens.Codespan).text));
          break;
        }
        case "strong":
        case "em":
        case "del":
        case "link": {
          const nested = (token as Tokens.Generic).tokens as
            | readonly Token[]
            | undefined;
          if (nested && nested.length > 0) {
            walk(nested);
          } else if (typeof (token as Tokens.Generic).text === "string") {
            parts.push(
              decodeHtmlEntities((token as Tokens.Generic).text as string),
            );
          }
          break;
        }
        case "image": {
          const img = token as Tokens.Image;
          if (img.text) {
            parts.push(decodeHtmlEntities(img.text));
          }
          break;
        }
        case "br": {
          parts.push(" ");
          break;
        }
        default: {
          const generic = token as Tokens.Generic;
          if (Array.isArray(generic.tokens)) {
            walk(generic.tokens as readonly Token[]);
          } else if (typeof generic.text === "string") {
            parts.push(decodeHtmlEntities(generic.text));
          }
          break;
        }
      }
    }
  };
  walk(tokens);
  return parts.join("").replace(/\s+/g, " ").trim();
}

/**
 * Decodes a single- or double-quoted DataScript string literal (normal or `@` verbatim).
 */
export function decodeDataScriptStringLiteral(literal: string): string {
  const isVerbatim = literal.startsWith("@");
  const quoteIdx = isVerbatim ? 1 : 0;
  const quote = literal[quoteIdx];
  if (
    (quote !== "'" && quote !== '"') ||
    literal.length < quoteIdx + 2 ||
    literal[literal.length - 1] !== quote
  ) {
    return literal;
  }
  const inner = literal.slice(quoteIdx + 1, -1);
  if (isVerbatim) {
    return inner;
  }
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      switch (next) {
        case "n":
          out += "\n";
          i += 1;
          break;
        case "r":
          out += "\r";
          i += 1;
          break;
        case "t":
          out += "\t";
          i += 1;
          break;
        case "\\":
          out += "\\";
          i += 1;
          break;
        case "'":
          out += "'";
          i += 1;
          break;
        case '"':
          out += '"';
          i += 1;
          break;
        default:
          out += next;
          i += 1;
          break;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Extracts the binding name and its span (relative to `stmtText`) from a `let` statement.
 * Supports both bare identifiers (`let orders = ...`) and bracket-quoted names (`let ['my var'] = ...`).
 */
export function extractLetBindingInfo(stmtText: string): {
  readonly name: string;
  readonly nameStart: number;
  readonly nameEnd: number;
} | null {
  if (
    !stmtText.startsWith("let") ||
    (stmtText.length > 3 && IDENT_CONT_RE.test(stmtText[3]!))
  ) {
    return null;
  }
  const afterLet = skipTrivia(stmtText, 3).index;
  if (afterLet >= stmtText.length) {
    return null;
  }

  // Bracket-quoted name: `['...']` or `["..."]`
  if (stmtText[afterLet] === "[") {
    const innerStart = skipTrivia(stmtText, afterLet + 1).index;
    const ch = stmtText[innerStart];
    if (
      ch === "'" ||
      ch === '"' ||
      (ch === "@" &&
        (stmtText[innerStart + 1] === "'" || stmtText[innerStart + 1] === '"'))
    ) {
      const scanned = scanStringLiteral(stmtText, innerStart);
      if (!scanned.terminated) {
        return null;
      }
      const afterStr = skipTrivia(stmtText, scanned.nextIndex).index;
      if (stmtText[afterStr] !== "]") {
        return null;
      }
      const decoded = decodeDataScriptStringLiteral(
        stmtText.slice(innerStart, scanned.nextIndex),
      );
      if (decoded.length === 0) {
        return null;
      }
      return {
        name: decoded,
        nameStart: afterLet,
        nameEnd: afterStr + 1,
      };
    }
    return null;
  }

  // Bare identifier
  if (!IDENT_START_RE.test(stmtText[afterLet]!)) {
    return null;
  }
  let end = afterLet + 1;
  while (end < stmtText.length && IDENT_CONT_RE.test(stmtText[end]!)) {
    end += 1;
  }
  return {
    name: stmtText.slice(afterLet, end),
    nameStart: afterLet,
    nameEnd: end,
  };
}

/**
 * Scans a DataScript query statement for a top-level `| render <kind> with (... title = "..." ...)`
 * clause and returns the decoded `title` string if present.
 */
export function extractRenderTitle(stmtText: string): string | null {
  let depth = 0;
  let lastPipe = -1;
  let i = 0;

  while (i < stmtText.length) {
    const trivia = skipTrivia(stmtText, i);
    if (trivia.index > i) {
      i = trivia.index;
      continue;
    }
    const ch = stmtText[i]!;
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
      lastPipe = i;
    }
    i += 1;
  }

  if (lastPipe < 0) {
    return null;
  }

  let cursor = skipTrivia(stmtText, lastPipe + 1).index;
  if (
    !stmtText.startsWith("render", cursor) ||
    (cursor + 6 < stmtText.length && IDENT_CONT_RE.test(stmtText[cursor + 6]!))
  ) {
    return null;
  }
  cursor = skipTrivia(stmtText, cursor + 6).index;

  // Skip render kind identifier (e.g. `timechart`, `barchart`, `card`)
  if (cursor >= stmtText.length || !IDENT_START_RE.test(stmtText[cursor]!)) {
    return null;
  }
  while (cursor < stmtText.length && IDENT_CONT_RE.test(stmtText[cursor]!)) {
    cursor += 1;
  }
  cursor = skipTrivia(stmtText, cursor).index;

  // Expect `with`
  if (
    !stmtText.startsWith("with", cursor) ||
    (cursor + 4 < stmtText.length && IDENT_CONT_RE.test(stmtText[cursor + 4]!))
  ) {
    return null;
  }
  cursor = skipTrivia(stmtText, cursor + 4).index;
  if (stmtText[cursor] !== "(") {
    return null;
  }

  // Scan top-level properties inside `with (...)` for `title = <string>`
  cursor += 1;
  let parenDepth = 1;
  while (cursor < stmtText.length && parenDepth > 0) {
    cursor = skipTrivia(stmtText, cursor).index;
    if (cursor >= stmtText.length) {
      break;
    }
    const ch = stmtText[cursor]!;
    if (ch === ")") {
      parenDepth -= 1;
      cursor += 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      parenDepth += 1;
      cursor += 1;
      continue;
    }
    if (ch === "]" || ch === "}") {
      parenDepth = Math.max(1, parenDepth - 1);
      cursor += 1;
      continue;
    }
    if (
      ch === "'" ||
      ch === '"' ||
      (ch === "@" &&
        (stmtText[cursor + 1] === "'" || stmtText[cursor + 1] === '"'))
    ) {
      cursor = scanStringLiteral(stmtText, cursor).nextIndex;
      continue;
    }
    if (parenDepth === 1 && IDENT_START_RE.test(ch)) {
      const keyStart = cursor;
      while (cursor < stmtText.length && IDENT_CONT_RE.test(stmtText[cursor]!)) {
        cursor += 1;
      }
      const key = stmtText.slice(keyStart, cursor);
      const afterKey = skipTrivia(stmtText, cursor).index;
      if (key === "title" && stmtText[afterKey] === "=") {
        const valStart = skipTrivia(stmtText, afterKey + 1).index;
        const vch = stmtText[valStart];
        if (
          vch === "'" ||
          vch === '"' ||
          (vch === "@" &&
            (stmtText[valStart + 1] === "'" || stmtText[valStart + 1] === '"'))
        ) {
          const scanned = scanStringLiteral(stmtText, valStart);
          if (scanned.terminated) {
            const decoded = decodeDataScriptStringLiteral(
              stmtText.slice(valStart, scanned.nextIndex),
            ).trim();
            if (decoded.length > 0) {
              return decoded;
            }
          }
          cursor = scanned.nextIndex;
          continue;
        }
      }
      continue;
    }
    cursor += 1;
  }

  return null;
}

function extractFirstMeaningfulLine(text: string): string {
  const lead = skipTrivia(text, 0).index;
  if (lead < text.length) {
    const rest = text.slice(lead);
    const newlineIdx = rest.search(/\r?\n/);
    const firstLine = newlineIdx === -1 ? rest : rest.slice(0, newlineIdx);
    const collapsed = firstLine.replace(/\s+/g, " ").trim();
    if (collapsed.length > 0) {
      return collapsed;
    }
  }
  // Fallback: comment-only cell -> first non-empty line.
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return "";
}

interface ExtractedMarkdownHeading {
  readonly level: number;
  readonly text: string;
  readonly headingIndexInCell: number;
  readonly offset: number;
}

const RAW_HTML_HEADING_OPEN_RE = /<h[1-6](?=[\s>])/gi;

/**
 * Maps an index in LF-normalized text back to the exact UTF-16 offset in `original` (which may
 * contain `\r\n` or `\r` line endings).
 */
function buildLfToOriginalOffsetMap(original: string): {
  readonly normalized: string;
  readonly mapOffset: (lfIdx: number) => number;
} {
  if (!original.includes("\r")) {
    return {
      normalized: original,
      mapOffset: (idx) => Math.max(0, Math.min(idx, original.length)),
    };
  }
  const origOffsets: number[] = [];
  let normalized = "";
  for (let i = 0; i < original.length; i += 1) {
    const ch = original[i]!;
    origOffsets.push(i);
    if (ch === "\r") {
      if (original[i + 1] === "\n") {
        i += 1;
      }
      normalized += "\n";
    } else {
      normalized += ch;
    }
  }
  origOffsets.push(original.length);
  return {
    normalized,
    mapOffset: (idx) =>
      origOffsets[Math.max(0, Math.min(idx, origOffsets.length - 1))]!,
  };
}

/**
 * Extracts Markdown headings in exact GFM render order (matching `MarkdownView`), ignoring
 * headings inside fenced code blocks, accounting for raw HTML `<h1>..<h6>` tags in DOM index
 * counting, advancing offsets accurately past non-heading tokens (including CRLF), and stripping
 * inline Markdown syntax to plain text.
 */
export function extractMarkdownHeadings(
  source: string,
): ExtractedMarkdownHeading[] {
  if (source.trim().length === 0) {
    return [];
  }
  const { normalized, mapOffset } = buildLfToOriginalOffsetMap(source);
  const tokens = outlineMarked.lexer(normalized);
  const headings: ExtractedMarkdownHeading[] = [];
  let domHeadingCount = 0;
  let searchFrom = 0;

  const advanceCursor = (raw: string | undefined): number => {
    if (!raw || raw.length === 0) {
      return searchFrom;
    }
    const found = normalized.indexOf(raw, searchFrom);
    if (found >= 0) {
      searchFrom = found + raw.length;
      return found;
    }
    return searchFrom;
  };

  const countInlineHtmlHeadings = (inlineTokens: readonly Token[] | undefined) => {
    if (!inlineTokens) {
      return;
    }
    for (const tok of inlineTokens) {
      if (tok.type === "html") {
        const matches = (tok as Tokens.HTML).raw.match(RAW_HTML_HEADING_OPEN_RE);
        if (matches) {
          domHeadingCount += matches.length;
        }
      } else {
        const nested = (tok as Tokens.Generic).tokens as
          | readonly Token[]
          | undefined;
        if (Array.isArray(nested)) {
          countInlineHtmlHeadings(nested);
        }
      }
    }
  };

  const walk = (list: readonly Token[]) => {
    for (const token of list) {
      if (token.type === "heading") {
        const heading = token as Tokens.Heading;
        const label = extractInlinePlainText(heading.tokens, heading.text);
        let lfOffset = normalized.indexOf(heading.raw, searchFrom);
        if (lfOffset < 0 && heading.text) {
          lfOffset = normalized.indexOf(heading.text, searchFrom);
        }
        if (lfOffset < 0) {
          lfOffset = searchFrom;
        } else {
          searchFrom = lfOffset + Math.max(1, heading.raw.length);
        }
        headings.push({
          level: heading.depth,
          text: label || `Heading ${heading.depth}`,
          headingIndexInCell: domHeadingCount,
          offset: mapOffset(lfOffset),
        });
        domHeadingCount += 1;
      } else if (token.type === "blockquote") {
        const bq = token as Tokens.Blockquote;
        const blockStart = normalized.indexOf(bq.raw, searchFrom);
        const blockEnd =
          blockStart >= 0 ? blockStart + bq.raw.length : searchFrom;
        if (bq.tokens) {
          walk(bq.tokens);
        }
        if (blockEnd > searchFrom) {
          searchFrom = blockEnd;
        }
      } else if (token.type === "list") {
        const listTok = token as Tokens.List;
        const listStart = normalized.indexOf(listTok.raw, searchFrom);
        const listEnd =
          listStart >= 0 ? listStart + listTok.raw.length : searchFrom;
        for (const item of listTok.items) {
          if (item.tokens) {
            walk(item.tokens);
          }
        }
        if (listEnd > searchFrom) {
          searchFrom = listEnd;
        }
      } else if (token.type === "html") {
        const htmlTok = token as Tokens.HTML;
        advanceCursor(htmlTok.raw);
        const matches = htmlTok.raw.match(RAW_HTML_HEADING_OPEN_RE);
        if (matches) {
          domHeadingCount += matches.length;
        }
      } else {
        const generic = token as Tokens.Generic;
        advanceCursor(generic.raw);
        if (Array.isArray(generic.tokens)) {
          countInlineHtmlHeadings(generic.tokens as readonly Token[]);
        }
      }
    }
  };

  walk(tokens);
  return headings;
}

/**
 * Extracts an Obsidian-style interactive outline for a `.dsnb` notebook or Scratchpad
 * (`WEB_UI.md §4.3`, `M4-17`):
 * - Markdown cells contribute each `#`..`######` heading with its exact DOM heading index and
 *   UTF-16 source offset.
 * - DataScript cells contribute one jump item labelled by its `render` title, defined `let`
 *   names, or first meaningful line.
 */
export function extractNotebookOutline(
  cells: readonly Pick<EditableCell, "id" | "kind" | "text">[],
  options: ExtractNotebookOutlineOptions = {},
): NotebookOutlineItem[] {
  const items: NotebookOutlineItem[] = [];
  let currentHeadingDepth = 0;

  for (let cellIndex = 0; cellIndex < cells.length; cellIndex += 1) {
    const cell = cells[cellIndex]!;
    if (cell.kind === "markdown") {
      const headings = extractMarkdownHeadings(cell.text);
      for (const h of headings) {
        currentHeadingDepth = h.level;
        items.push({
          id: `${cell.id}:h:${h.headingIndexInCell}`,
          kind: "heading",
          cellId: cell.id,
          cellIndex,
          level: h.level,
          headingIndexInCell: h.headingIndexInCell,
          offset: h.offset,
          label: h.text,
          indent: Math.min(Math.max(0, h.level - 1), 3),
        });
      }
      continue;
    }

    const { statements } = splitStatements(cell.text);
    const letNames: string[] = [];
    let renderTitle: string | null = null;

    for (const stmt of statements) {
      if (stmt.kind === "let") {
        const info = extractLetBindingInfo(stmt.text);
        if (info) {
          letNames.push(info.name);
        }
      } else if (renderTitle === null) {
        renderTitle = extractRenderTitle(stmt.text);
      }
    }

    if (renderTitle === null) {
      const runtimeTitle = options.renderTitleByCellId?.[cell.id]?.trim();
      if (runtimeTitle) {
        renderTitle = runtimeTitle;
      }
    }

    const indent =
      currentHeadingDepth > 0 ? Math.min(currentHeadingDepth, 3) : 0;
    const errorCount = options.errorCountByCellId?.[cell.id] ?? 0;

    if (renderTitle !== null) {
      items.push({
        id: `${cell.id}:cell`,
        kind: "chart",
        cellId: cell.id,
        cellIndex,
        label: renderTitle,
        subtitle:
          letNames.length > 0 ? `let ${letNames.join(", ")}` : undefined,
        indent,
        errorCount,
      });
    } else if (letNames.length > 0) {
      items.push({
        id: `${cell.id}:cell`,
        kind: "let",
        cellId: cell.id,
        cellIndex,
        label: `let ${letNames.join(", ")}`,
        indent,
        errorCount,
      });
    } else {
      const firstLine = extractFirstMeaningfulLine(cell.text);
      items.push({
        id: `${cell.id}:cell`,
        kind: firstLine.length > 0 ? "query" : "empty",
        cellId: cell.id,
        cellIndex,
        label: firstLine.length > 0 ? firstLine : "Empty cell",
        indent,
        errorCount,
      });
    }
  }

  return items;
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  const clamped = Math.max(0, Math.min(offset, text.length));
  for (let i = 0; i < clamped; i += 1) {
    if (text[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

/**
 * Extracts top-level `let` and query statements for a `.ds` script tab's Outline view.
 */
export function extractScriptOutline(scriptText: string): ScriptOutlineItem[] {
  const { statements } = splitStatements(scriptText);
  return statements.map((stmt, idx) => {
    const line = lineNumberAtOffset(scriptText, stmt.start);
    if (stmt.kind === "let") {
      const info = extractLetBindingInfo(stmt.text);
      return {
        id: `stmt:${idx}:${stmt.start}`,
        kind: "let",
        label: info ? `let ${info.name}` : extractFirstMeaningfulLine(stmt.text),
        start: stmt.start,
        end: info ? stmt.start + info.nameEnd : stmt.end,
        line,
      };
    }
    const renderTitle = extractRenderTitle(stmt.text);
    if (renderTitle) {
      return {
        id: `stmt:${idx}:${stmt.start}`,
        kind: "chart",
        label: renderTitle,
        subtitle: extractFirstMeaningfulLine(stmt.text),
        start: stmt.start,
        end: stmt.end,
        line,
      };
    }
    return {
      id: `stmt:${idx}:${stmt.start}`,
      kind: "query",
      label: extractFirstMeaningfulLine(stmt.text) || `Query ${idx + 1}`,
      start: stmt.start,
      end: stmt.end,
      line,
    };
  });
}

/**
 * Finds the UTF-16 span of the `let <letName>` header inside `sourceText` so jumping to a `let`'s
 * defining cell or script location highlights the binding declaration directly.
 */
export function findLetStatementSpan(
  sourceText: string,
  letName: string,
): { readonly start: number; readonly end: number } | null {
  const { statements } = splitStatements(sourceText);
  for (const stmt of statements) {
    if (stmt.kind !== "let") {
      continue;
    }
    const info = extractLetBindingInfo(stmt.text);
    if (info && info.name === letName) {
      return {
        start: stmt.start + info.nameStart,
        end: stmt.start + info.nameEnd,
      };
    }
  }
  return null;
}
