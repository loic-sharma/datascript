import type {
  CellDiagnostic,
  CellSuggestion,
  CellUtf16Span,
  CheckResponse,
  LetSummary,
} from "../runtime/types.ts";
import type { EditableCell } from "./types.ts";

export const EXPECTED_DIAGNOSTICS_JSON_VERSION = 1;

export interface MappedNotebookDiagnostics {
  /** Grouped diagnostics keyed by client `cell.id` (empty array omitted or `[]`). */
  readonly diagnosticsByCellId: Readonly<
    Record<string, readonly CellDiagnostic[]>
  >;
  /** In-scope `let` summaries keyed by client `cell.id` (used by M4-17 Scope tab). */
  readonly inScopeLetsByCellId: Readonly<Record<string, readonly LetSummary[]>>;
  /** Diagnostics without a valid cell location (or pointing outside the current cells). */
  readonly unattachedDiagnostics: readonly CellDiagnostic[];
  /** Non-null if the server returned an unsupported diagnostic JSON schema version. */
  readonly versionMismatch: string | null;
}

/**
 * Maps a whole-notebook `CheckResponse` (0-based `cellIndex` including Markdown cells) onto
 * client cell IDs, preserving order and safely isolating any unattached or out-of-range
 * diagnostics (WEB_UI.md §3, D-025).
 */
export function mapCheckResponseToCells(
  response: CheckResponse,
  cells: readonly Pick<EditableCell, "id" | "kind">[],
): MappedNotebookDiagnostics {
  if (response.version !== EXPECTED_DIAGNOSTICS_JSON_VERSION) {
    return {
      diagnosticsByCellId: {},
      inScopeLetsByCellId: {},
      unattachedDiagnostics: [],
      versionMismatch: `Unsupported diagnostics format version ${response.version} (expected ${EXPECTED_DIAGNOSTICS_JSON_VERSION}).`,
    };
  }

  const diagnosticsByCellId: Record<string, CellDiagnostic[]> = {};
  const inScopeLetsByCellId: Record<string, LetSummary[]> = {};
  const unattached: CellDiagnostic[] = [
    ...(response.unattachedDiagnostics ?? []),
  ];

  for (const cell of cells) {
    diagnosticsByCellId[cell.id] = [];
    inScopeLetsByCellId[cell.id] = [];
  }

  for (const entry of response.cells) {
    const cell = cells[entry.cellIndex];
    if (!cell) {
      unattached.push(...entry.diagnostics);
      continue;
    }
    inScopeLetsByCellId[cell.id] = [...entry.inScopeLets];

    if (cell.kind === "datascript") {
      diagnosticsByCellId[cell.id]!.push(...entry.diagnostics);
    } else if (entry.diagnostics.length > 0) {
      // Markdown cells are never compiled; keep any unexpected diagnostics visible as unattached.
      unattached.push(...entry.diagnostics);
    }
  }

  return {
    diagnosticsByCellId,
    inScopeLetsByCellId,
    unattachedDiagnostics: unattached,
    versionMismatch: null,
  };
}

export interface DiagnosticCounts {
  readonly errors: number;
  readonly warnings: number;
  readonly infos: number;
}

/** Counts diagnostics by severity for cell header status lines. */
export function countDiagnosticsBySeverity(
  diagnostics: readonly CellDiagnostic[],
): DiagnosticCounts {
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const d of diagnostics) {
    if (d.severity === "error") {
      errors += 1;
    } else if (d.severity === "warning") {
      warnings += 1;
    } else {
      infos += 1;
    }
  }
  return { errors, warnings, infos };
}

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
 * Applies non-overlapping UTF-16 range edits to `source` in a single pass.
 * Edits are sorted ascending by `from` and clamped to `[0, source.length]`.
 */
export function applyTextRangeEdits(
  source: string,
  edits: readonly { readonly from: number; readonly to: number; readonly insert: string }[],
): string {
  if (edits.length === 0) {
    return source;
  }
  const len = source.length;
  const sorted = [...edits]
    .map((e) => {
      const from = Math.max(0, Math.min(e.from, len));
      const to = Math.max(from, Math.min(e.to, len));
      return { from, to, insert: e.insert };
    })
    .sort((a, b) => a.from - b.from || a.to - b.to);

  let out = "";
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.from < cursor) {
      continue;
    }
    out += source.slice(cursor, edit.from) + edit.insert;
    cursor = edit.to;
  }
  out += source.slice(cursor);
  return out;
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
