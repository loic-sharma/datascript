import type {
  CellDiagnostic,
  CellSuggestion,
  CheckResponse,
  LetSummary,
} from "../runtime/types.ts";
import type { EditableCell } from "./types.ts";

export {
  computeSuggestionPreview,
  extractSnippetLines,
  formatPlainDiagnostic,
  parseBacktickSegments,
  type SnippetLine,
  type SuggestionDiffPreview,
  type TextSegment,
} from "../components/diagnostics/diagnosticHelpers.ts";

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

export interface PlannedCellFix {
  readonly cellIndex: number;
  readonly edits: readonly { from: number; to: number; insert: string }[];
  readonly focus: boolean;
}

/**
 * Groups a `CellSuggestion`'s edits by `cellIndex` and marks exactly one cell with `focus: true`:
 * `originCellIndex` when present among the edited cells, otherwise the first edited cell
 * (M4-32 carry-over so multi-cell **Apply fix** keeps focus on the originating cell).
 */
export function planMultiCellSuggestionEdits(
  suggestion: CellSuggestion,
  originCellIndex?: number,
): PlannedCellFix[] {
  const byCell = new Map<
    number,
    Array<{ from: number; to: number; insert: string }>
  >();
  for (const edit of suggestion.edits) {
    const list = byCell.get(edit.span.cellIndex) ?? [];
    list.push({
      from: edit.span.start,
      to: edit.span.end,
      insert: edit.replacement,
    });
    byCell.set(edit.span.cellIndex, list);
  }
  if (byCell.size === 0) {
    return [];
  }

  const focusTarget =
    originCellIndex !== undefined && byCell.has(originCellIndex)
      ? originCellIndex
      : byCell.keys().next().value!;

  const plan: PlannedCellFix[] = [];
  for (const [cellIndex, edits] of byCell) {
    plan.push({
      cellIndex,
      edits,
      focus: cellIndex === focusTarget,
    });
  }
  return plan;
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
