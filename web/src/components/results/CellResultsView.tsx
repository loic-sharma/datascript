import { Check, CircleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  CellDiagnostic,
  CellSuggestion,
  CellUtf16Span,
  RenderSpec,
  RunMode,
} from "../../runtime/types.ts";
import { DiagnosticCard } from "../diagnostics/index.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/index.ts";
import {
  formatDurationMs,
  formatRowCount,
  formatSourceCount,
  type ArrowResultStore,
} from "./arrowFormat.ts";
import { ArrowResultsGrid } from "./ArrowResultsGrid.tsx";
import type { SortDirection } from "./sortInQuery.ts";

export interface StatementResultState {
  readonly statementIndex: number;
  readonly sourceCount: number;
  readonly store: ArrowResultStore;
  readonly render?: RenderSpec;
  readonly rows: number;
  readonly truncated: boolean;
  readonly durationMs: number | null;
  readonly done: boolean;
  readonly diagnostics: readonly CellDiagnostic[];
}

export interface CellRunOutput {
  readonly runId: string;
  /** Execution mode used to produce this output (`"cell"`, `"statement"`, or `"bindings"`). */
  readonly mode: RunMode;
  /** Target query statement index when `mode === "statement"`. */
  readonly statementIndex?: number;
  readonly status: "running" | "done" | "error" | "cancelled";
  readonly nowMicros: number | null;
  readonly rowLimit: number;
  readonly durationMs: number | null;
  readonly ok: boolean;
  readonly bindingsCount: number;
  readonly results: readonly StatementResultState[];
  /** Check-phase / `DS1085` / query-start diagnostics emitted by `done`. */
  readonly diagnostics: readonly CellDiagnostic[];
  /** Protocol-level error message (from WS `error` frame), if any. */
  readonly transportError: string | null;
  /** Snapshot of the cell text at run time for anchoring run diagnostic snippets. */
  readonly cellTextSnapshot: string;
  /** Staleness fingerprint captured when the run started (`computeCellRunFingerprint`). */
  readonly runFingerprint: string;
  /** Structural document signature at run start (for validating `DS1085` jump links & Apply fix). */
  readonly documentSignature: string;
}

export interface CellResultsViewProps {
  output: CellRunOutput;
  /** 0-based cell index in the notebook (`0` for `.ds` scripts). */
  cellIndex: number;
  /** True for `.dsnb` notebooks / Scratchpads; false for `.ds` scripts. */
  isNotebook?: boolean;
  /** Workspace default row limit preference (for the truncation footer picker). */
  workspaceRowLimit?: number;
  /** Whether run-time diagnostics' jump links are still valid for current cell positions. */
  canJumpFromRun?: boolean;
  /** Whether Apply fix suggestions on run diagnostics match the current text. */
  canApplyFix?: boolean;
  onApplyFix?: (suggestion: CellSuggestion) => void;
  onJumpToSpan?: (span: CellUtf16Span) => void;
  onSortInQuery?: (
    statementIndex: number,
    columnName: string,
    direction: SortDirection,
  ) => void;
  onInspectColumn?: (columnName: string) => void;
  onChangeRowLimit?: (nextLimit: number) => void;
  onFullscreenChange?: (open: boolean) => void;
  className?: string;
}

function getSubTabTitle(result: StatementResultState, displayIdx: number): string {
  const renderTitle = result.render?.title?.trim();
  if (renderTitle && renderTitle.length > 0) {
    return renderTitle;
  }
  return `Result ${displayIdx + 1}`;
}

/**
 * Complete output frame below a DataScript cell or script editor:
 * - Multi-statement sub-tabs (`Result 1`, `Result 2`, …, or `render` title, D-065)
 * - Per-result status bar (`rows · duration · N sources`)
 * - Virtualized Arrow results grid (`ArrowResultsGrid`)
 * - `let`-only validation confirmation (`✓ validated · N bindings · Xms`, `DS0004` suppressed)
 * - Run-phase diagnostics (`DS1085` upstream-block cards with jump link, `DS4060` truncation info,
 *   runtime errors)
 */
export function CellResultsView({
  output,
  cellIndex,
  isNotebook = true,
  workspaceRowLimit,
  canJumpFromRun = true,
  canApplyFix = false,
  onApplyFix,
  onJumpToSpan,
  onSortInQuery,
  onInspectColumn,
  onChangeRowLimit,
  onFullscreenChange,
  className,
}: CellResultsViewProps) {
  const [selectedSubTab, setSelectedSubTab] = useState(0);

  // Reset sub-tab index when a new run starts or when fewer results exist.
  useEffect(() => {
    setSelectedSubTab(0);
  }, [output.runId]);

  const clampedSubTab =
    output.results.length > 0
      ? Math.min(selectedSubTab, output.results.length - 1)
      : 0;
  const activeResult = output.results[clampedSubTab] ?? null;

  // Only suppress DS0004 for `let`-only / bindings cells (empty cells still surface DS0004).
  const suppressDs0004 = output.bindingsCount > 0;
  const runErrorAndWarningDiags = suppressDs0004
    ? output.diagnostics.filter((d) => d.code !== "DS0004")
    : output.diagnostics;
  const activeResultDiags = activeResult
    ? suppressDs0004
      ? activeResult.diagnostics.filter((d) => d.code !== "DS0004")
      : activeResult.diagnostics
    : [];

  const isLetOnlyValidated =
    output.status === "done" &&
    output.ok &&
    output.results.length === 0 &&
    output.bindingsCount > 0 &&
    runErrorAndWarningDiags.filter((d) => d.severity === "error").length === 0;

  // Nothing to render yet while waiting for first event? Show a quiet running bar.
  if (
    output.status === "running" &&
    output.results.length === 0 &&
    runErrorAndWarningDiags.length === 0 &&
    !output.transportError
  ) {
    return (
      <div
        data-testid="cell-output-running"
        className={cn(
          "border-t border-border-subtle px-3 py-2 font-mono text-[12px] leading-4 text-text-tertiary",
          className,
        )}
      >
        Running query…
      </div>
    );
  }

  // Cancelled before producing any results: show a subtle cancelled notice.
  if (
    output.status === "cancelled" &&
    output.results.length === 0 &&
    runErrorAndWarningDiags.length === 0
  ) {
    return (
      <div
        data-testid="cell-output-cancelled"
        className={cn(
          "border-t border-border-subtle px-3 py-2 font-mono text-[12px] leading-4 text-text-tertiary",
          className,
        )}
      >
        Query cancelled
      </div>
    );
  }

  return (
    <div
      data-testid="cell-results-view"
      className={cn("border-t border-border-subtle min-w-0", className)}
    >
      {/* Protocol / transport error */}
      {output.transportError && (
        <div
          data-testid="cell-run-error"
          className="flex items-center gap-2 px-3 py-2 text-[12px] leading-4 text-error bg-error-fill border-b border-border-subtle"
        >
          <Icon icon={CircleAlert} size={12} className="shrink-0" />
          <span className="font-sans">{output.transportError}</span>
        </div>
      )}

      {/* `let`-only validation line (`DS0004` suppressed, DESIGN.md §6, D-065) */}
      {isLetOnlyValidated && (
        <div
          data-testid="bindings-validated-line"
          className="h-8 flex items-center gap-2 px-3 font-mono text-[12px] leading-4 tabular-nums text-text-tertiary"
        >
          <Icon icon={Check} size={12} className="text-success shrink-0" />
          <span>
            validated · {output.bindingsCount}{" "}
            {output.bindingsCount === 1 ? "binding" : "bindings"}
            {output.durationMs !== null
              ? ` · ${formatDurationMs(output.durationMs)}`
              : ""}
          </span>
        </div>
      )}

      {/* Multi-statement result sub-tabs (D-065) */}
      {output.results.length > 1 && (
        <div
          role="tablist"
          aria-label="Query results"
          data-testid="result-subtabs"
          className="h-8 flex items-stretch gap-0 px-2 bg-surface-sunken border-b border-border-subtle overflow-x-auto"
        >
          {output.results.map((res, idx) => {
            const isSelected = idx === clampedSubTab;
            const label = getSubTabTitle(res, idx);
            return (
              <button
                key={res.statementIndex}
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-testid="result-subtab"
                data-statement-index={res.statementIndex}
                onClick={() => setSelectedSubTab(idx)}
                className={cn(
                  "relative px-2 flex items-center gap-1.5 font-sans text-[12px] leading-4 whitespace-nowrap transition-colors duration-100 cursor-pointer active:bg-fill-selected",
                  isSelected
                    ? "text-text-primary font-medium"
                    : "text-text-tertiary hover:text-text-secondary hover:bg-fill-hover",
                )}
              >
                <span>{label}</span>
                <span className="font-mono text-[11px] tabular-nums text-text-tertiary">
                  {res.rows.toLocaleString("en-US")}
                </span>
                {isSelected && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-1 bottom-0 h-[2px] bg-accent"
                  />
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Per-result status bar for the active result (multi-statement or single-statement) */}
      {activeResult && output.results.length > 1 && (
        <div
          data-testid="result-subtab-status"
          className="h-7 flex items-center gap-2 px-3 bg-surface-raised font-mono text-[12px] leading-4 tabular-nums text-text-tertiary"
        >
          <span className="text-text-secondary">
            {formatRowCount(activeResult.rows)}
          </span>
          {activeResult.durationMs !== null && (
            <>
              <span>·</span>
              <span>{formatDurationMs(activeResult.durationMs)}</span>
            </>
          )}
          <span>·</span>
          <span data-testid="result-source-count">
            {formatSourceCount(activeResult.sourceCount)}
          </span>
        </div>
      )}

      {/* Active result virtualized Arrow grid */}
      {activeResult && (
        <ArrowResultsGrid
          store={activeResult.store}
          resultKey={`${output.runId}:${activeResult.statementIndex}`}
          streaming={!activeResult.done && output.status === "running"}
          truncated={activeResult.truncated}
          rowLimit={output.rowLimit}
          workspaceRowLimit={workspaceRowLimit}
          title={getSubTabTitle(activeResult, clampedSubTab)}
          onSortInQuery={
            onSortInQuery
              ? (colName, dir) =>
                  onSortInQuery(activeResult.statementIndex, colName, dir)
              : undefined
          }
          onInspectColumn={onInspectColumn}
          onChangeRowLimit={onChangeRowLimit}
          onFullscreenChange={onFullscreenChange}
        />
      )}

      {/* Per-result diagnostics (`DS4060` truncation info or mid-stream runtime errors) */}
      {activeResultDiags.length > 0 && (
        <div
          data-testid="result-diagnostics"
          className="px-3 py-2 space-y-2 border-t border-border-subtle"
        >
          {activeResultDiags.map((diag, idx) => (
            <DiagnosticCard
              key={`${diag.code}-${diag.primary?.span.start ?? idx}-${idx}`}
              diagnostic={diag}
              cellText={output.cellTextSnapshot}
              cellIndex={cellIndex}
              isNotebook={isNotebook}
              canApplyFix={canApplyFix}
              canJump={canJumpFromRun}
              disabledJumpHint="Re-run cell to update diagnostic locations"
              onApplyFix={onApplyFix}
              onJumpToSpan={onJumpToSpan}
            />
          ))}
        </div>
      )}

      {/* Run-level diagnostics (e.g. `DS1085` blocked by upstream `let`, or runtime errors) */}
      {runErrorAndWarningDiags.length > 0 && (
        <div
          data-testid="run-diagnostics"
          className="px-3 py-2 space-y-2 border-t border-border-subtle"
        >
          {runErrorAndWarningDiags.map((diag, idx) => (
            <DiagnosticCard
              key={`${diag.code}-${diag.primary?.span.start ?? idx}-${idx}`}
              diagnostic={diag}
              cellText={output.cellTextSnapshot}
              cellIndex={cellIndex}
              isNotebook={isNotebook}
              canApplyFix={canApplyFix}
              canJump={canJumpFromRun}
              disabledJumpHint="Re-run cell to update diagnostic locations"
              onApplyFix={onApplyFix}
              onJumpToSpan={onJumpToSpan}
            />
          ))}
        </div>
      )}
    </div>
  );
}
