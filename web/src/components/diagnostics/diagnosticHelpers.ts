import type {
  CellDiagnostic,
  CellSuggestion,
  CellUtf16Span,
} from "../../runtime/types.ts";

export interface TextSegment {
  readonly kind: "text" | "code";
  readonly value: string;
}

/**
 * Splits a diagnostic message or help line into plain prose and inline `` `code` `` segments so
 * identifiers and code snippets render inside styled monospace pills.
 */
export function parseBacktickSegments(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("`", cursor);
    if (open === -1) {
      segments.push({ kind: "text", value: text.slice(cursor) });
      break;
    }
    const close = text.indexOf("`", open + 1);
    if (close === -1) {
      segments.push({ kind: "text", value: text.slice(cursor) });
      break;
    }
    if (open > cursor) {
      segments.push({ kind: "text", value: text.slice(cursor, open) });
    }
    const inner = text.slice(open + 1, close);
    if (inner.length > 0) {
      segments.push({ kind: "code", value: inner });
    } else {
      segments.push({ kind: "text", value: "``" });
    }
    cursor = close + 1;
  }
  return segments;
}

export interface SnippetLine {
  readonly lineNumber: number;
  readonly source: string;
  /** 0-based UTF-16 column offset where the caret highlight starts on this line. */
  readonly caretStart: number;
  /** Number of caret characters (`^`) to draw on this line (at least 1). */
  readonly caretLen: number;
}

/**
 * Extracts up to 3 source lines around a diagnostic's primary UTF-16 span so a rustc-style
 * diagnostic card can display the line number gutter, source line, and aligned `^^^` carets.
 */
export function extractSnippetLines(
  cellText: string,
  span: CellUtf16Span,
): SnippetLine[] {
  const lines = cellText.split("\n");
  if (lines.length === 0) {
    return [];
  }

  const startLine = Math.max(1, Math.min(span.line, lines.length));
  const rawEndLine = Math.max(startLine, Math.min(span.endLine, lines.length));
  const maxLines = 3;
  const endLine = Math.min(rawEndLine, startLine + maxLines - 1);

  const result: SnippetLine[] = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    const rawLine = lines[ln - 1] ?? "";
    const lineLen = rawLine.length;

    let caretStart: number;
    let caretEnd: number;
    if (ln === startLine && ln === rawEndLine) {
      caretStart = Math.max(0, Math.min(span.column - 1, lineLen));
      caretEnd = Math.max(caretStart, Math.min(span.endColumn - 1, lineLen));
    } else if (ln === startLine) {
      caretStart = Math.max(0, Math.min(span.column - 1, lineLen));
      caretEnd = lineLen;
    } else if (ln === rawEndLine) {
      caretStart = 0;
      caretEnd = Math.max(0, Math.min(span.endColumn - 1, lineLen));
    } else {
      caretStart = 0;
      caretEnd = lineLen;
    }

    result.push({
      lineNumber: ln,
      source: rawLine,
      caretStart,
      caretLen: Math.max(1, caretEnd - caretStart),
    });
  }
  return result;
}

export interface SuggestionDiffPreview {
  readonly deleted: string;
  readonly inserted: string;
}

/**
 * Produces a concise inline `deleted → inserted` preview for a machine-applicable suggestion
 * (`DESIGN.md §6`: e.g. `amout → amount`). Returns `null` when edits span multiple lines or
 * multiple cells cleanly summarized by the help text instead.
 */
export function computeSuggestionPreview(
  cellText: string,
  cellIndex: number,
  suggestion: CellSuggestion,
): SuggestionDiffPreview | null {
  if (suggestion.edits.length !== 1) {
    return null;
  }
  const edit = suggestion.edits[0]!;
  if (edit.span.cellIndex !== cellIndex) {
    return null;
  }
  const from = Math.max(0, Math.min(edit.span.start, cellText.length));
  const to = Math.max(from, Math.min(edit.span.end, cellText.length));
  const deleted = cellText.slice(from, to);
  const inserted = edit.replacement;
  if (
    deleted.includes("\n") ||
    inserted.includes("\n") ||
    deleted.length > 48 ||
    inserted.length > 48
  ) {
    return null;
  }
  return { deleted, inserted };
}

/**
 * Formats a `CellDiagnostic` as plain rustc-style text for the diagnostic card's Copy button.
 */
export function formatPlainDiagnostic(
  diag: CellDiagnostic,
  cellText: string,
  locationPrefix?: string,
  isNotebook = true,
): string {
  const out: string[] = [];
  out.push(`${diag.severity}[${diag.code}]: ${diag.message}`);

  if (diag.primary) {
    const loc = `${diag.primary.span.line}:${diag.primary.span.column}`;
    out.push(`  --> ${locationPrefix ? `${locationPrefix} · ` : ""}${loc}`);
    const snippets = extractSnippetLines(cellText, diag.primary.span);
    const gutterWidth = Math.max(
      1,
      ...snippets.map((s) => String(s.lineNumber).length),
    );
    const pad = " ".repeat(gutterWidth);
    out.push(`${pad} |`);
    for (let i = 0; i < snippets.length; i++) {
      const s = snippets[i]!;
      const num = String(s.lineNumber).padStart(gutterWidth, " ");
      out.push(`${num} | ${s.source}`);
      const carets = " ".repeat(s.caretStart) + "^".repeat(s.caretLen);
      const msg =
        i === snippets.length - 1 && diag.primary.message
          ? ` ${diag.primary.message}`
          : "";
      out.push(`${pad} | ${carets}${msg}`);
    }
  }

  for (const sec of diag.secondary) {
    const secLoc = isNotebook
      ? `cell ${sec.span.cellIndex + 1} · ${sec.span.line}:${sec.span.column}`
      : `${sec.span.line}:${sec.span.column}`;
    out.push(
      `  = secondary (${secLoc})${sec.message ? `: ${sec.message}` : ""}`,
    );
  }
  for (const h of diag.help) {
    out.push(`  = help: ${h.message}`);
  }
  for (const n of diag.notes) {
    out.push(`  = note: ${n}`);
  }
  return out.join("\n");
}

/**
 * Returns the first machine-applicable suggestion on a `CellDiagnostic`, if any.
 */
export function getPrimaryMachineApplicableFix(
  diag: CellDiagnostic,
): { readonly helpMessage: string; readonly suggestion: CellSuggestion } | null {
  for (const h of diag.help) {
    if (
      h.suggestion &&
      h.suggestion.applicability === "machine-applicable" &&
      h.suggestion.edits.length > 0
    ) {
      return { helpMessage: h.message, suggestion: h.suggestion };
    }
  }
  return null;
}
