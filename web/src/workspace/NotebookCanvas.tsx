import type { EditorState } from "@codemirror/state";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Eye,
  FileCode,
  FileText,
  GripVertical,
  ListEnd,
  Lock,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Square,
  StepForward,
  Table,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { DiagnosticCard } from "../components/diagnostics/index.ts";
import { MarkdownEditable } from "../components/markdown/index.ts";
import {
  CellResultsView,
  formatDurationMs,
  formatRowCount,
  formatSourceCount,
  type CellRunOutput,
  type SortDirection,
} from "../components/results/index.ts";
import { cn } from "../components/ui/cn.ts";
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  ExtLabel,
  FileIcon,
  Icon,
  IconButton,
  Kbd,
  KeyHint,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Tooltip,
  splitFileExtension,
} from "../components/ui/index.ts";
import type {
  Cell,
  CellDiagnostic,
  CellKind,
  CellSuggestion,
  CellUtf16Span,
  FileEntry,
  RenderKind,
  RunMode,
} from "../runtime/types.ts";
import {
  formatBinaryBytes,
  formatBinaryLimit,
  type ConfirmLargeFileOptions,
  type LargeFileGate,
  type TabReadOnlyReason,
} from "./largeFileGuard.ts";
import {
  CodeMirrorEditor,
  type CodeMirrorHandle,
  type EditorIdeProvider,
} from "./CodeMirrorEditor.tsx";
import {
  DELETE_CHORD_TIMEOUT_MS,
  matchesCommandModeLetter,
  resolveCommandModeKey,
} from "./commandMode.ts";
import { countDiagnosticsBySeverity } from "./diagnosticMapping.ts";
import { formatBytes, formatDataFileSnippet } from "./paths.ts";
import {
  escapeKeyDisplay,
  formatShortcutKeys,
  isMacPlatform,
} from "./platform.ts";
import { computeAllCellRunFingerprints } from "./statementAnalysis.ts";
import { resolveDragMove } from "./tabHelpers.ts";
import {
  isDataScriptSingleEditorTab,
  isNonDataScriptTab,
  isNotebookTab,
  type OpenTab,
} from "./types.ts";
import type { CellExportHandle } from "./useCellExport.ts";
import type { AddCellOptions, ConvertCellKindOptions } from "./useOpenTabs.ts";
import {
  EMPTY_TAB_CHECK_STATE,
  canApplySuggestionForTab,
  computeCheckSignature,
  type TabCheckState,
} from "./useLiveCheck.ts";

const EMPTY_CELL_DIAGNOSTICS: readonly CellDiagnostic[] = [];
const EMPTY_OUTPUTS_BY_CELL: Readonly<Record<string, CellRunOutput>> = {};

function formatReadOnlyNote(reason?: TabReadOnlyReason): string {
  if (reason === "executable") {
    return "Executable files cannot be edited in the web UI.";
  }
  if (reason === "hiddenPath") {
    return "Files under hidden or system paths cannot be edited in the web UI.";
  }
  if (reason === "largeFile") {
    return "Opened read-only to avoid auto-save slowdowns on large files.";
  }
  if (reason === "largeMarkdown") {
    return "Opened as read-only plain text to avoid Markdown rendering slowdowns.";
  }
  return "This file cannot be edited in the web UI.";
}

function LargeFileGateCard({
  tab,
  gate,
  onConfirmOpen,
  onRecheck,
  onClose,
}: {
  tab: OpenTab;
  gate: LargeFileGate;
  onConfirmOpen?: (options?: ConfirmLargeFileOptions) => void;
  onRecheck?: () => void;
  onClose?: () => void;
}) {
  const displayPath = tab.path ?? tab.title;
  const iconKind =
    tab.kind === "markdown"
      ? "markdown"
      : tab.kind === "script"
        ? "script"
        : tab.kind === "notebook"
          ? "notebook"
          : "text";

  if (gate.kind === "too_large") {
    const limitLabel = formatBinaryLimit(gate.maxBytes);
    const sizeLabel =
      gate.sizeBytes !== undefined ? formatBinaryBytes(gate.sizeBytes) : "";

    return (
      <div
        data-testid="large-file-too-large"
        role="alert"
        className="max-w-[560px] mx-auto mt-10 rounded-md border border-border-default bg-surface-raised overflow-hidden relative"
      >
        <span
          aria-hidden="true"
          className="absolute left-0 top-0 bottom-0 w-[3px] bg-error"
        />
        <div className="p-5 pl-6">
          <div className="flex items-center gap-2">
            <Icon icon={CircleAlert} size={16} className="text-error shrink-0" />
            <h2 className="m-0 font-sans text-[15px] font-semibold leading-5 text-text-primary">
              File too large to open
            </h2>
          </div>

          <div
            data-testid="large-file-meta"
            className="mt-2 flex items-center gap-2 min-w-0 font-mono text-[12px] leading-4 text-text-tertiary tabular-nums"
          >
            <FileIcon kind={iconKind} className="text-text-tertiary shrink-0" />
            <Tooltip content={displayPath} side="top">
              <span
                tabIndex={0}
                className="truncate text-text-secondary rounded-sm focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--accent)]"
              >
                {displayPath}
              </span>
            </Tooltip>
            {sizeLabel && (
              <>
                <span aria-hidden="true">·</span>
                <span className="shrink-0">{sizeLabel}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="shrink-0">{limitLabel} limit</span>
          </div>

          <p className="mt-3 mb-0 font-sans text-[13px] leading-5 text-text-secondary">
            Files larger than{" "}
            <span className="tabular-nums font-medium text-text-primary">
              {limitLabel}
            </span>{" "}
            cannot be opened in the web editor to keep the workspace responsive.
          </p>
          <p className="mt-2 mb-0 font-sans text-[12px] leading-4 text-text-tertiary">
            Open this file in an external editor, or trim it below {limitLabel}{" "}
            and check again.
          </p>
        </div>

        <div className="px-5 py-3 pl-6 border-t border-border-subtle bg-surface-sunken flex items-center justify-end gap-2 flex-wrap">
          {onRecheck && (
            <Button
              variant="ghost"
              size="sm"
              data-testid="large-file-recheck-button"
              leadingIcon={<Icon icon={RefreshCw} size={12} />}
              onClick={onRecheck}
            >
              Check again
            </Button>
          )}
          {onClose &&
            (tab.pinned ? (
              <Tooltip content="Unpin tab to close" side="top">
                <span className="inline-flex">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled
                    data-testid="large-file-close-button"
                  >
                    Close tab
                  </Button>
                </span>
              </Tooltip>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                data-testid="large-file-close-button"
                onClick={onClose}
              >
                Close tab
              </Button>
            ))}
        </div>
      </div>
    );
  }

  const thresholdLabel = formatBinaryLimit(gate.thresholdBytes);
  const sizeLabel = formatBinaryBytes(gate.sizeBytes);
  const title =
    gate.fileKind === "markdown"
      ? "Large Markdown file"
      : gate.fileKind === "text"
        ? "Large text file"
        : gate.fileKind === "script"
          ? "Large DataScript file"
          : "Large notebook file";

  const description =
    gate.fileKind === "markdown"
      ? `Rendering Markdown files larger than ${thresholdLabel} can briefly freeze the tab. Opening as read-only plain text stays fast and skips Markdown rendering.`
      : gate.fileKind === "text"
        ? `Editing text files larger than ${thresholdLabel} can slow down auto-save. Opening read-only skips auto-save while keeping scrolling and copy fast.`
        : `Opening files larger than ${thresholdLabel} can slow down syntax highlighting and live checking.`;

  return (
    <div
      data-testid="large-file-warning"
      data-file-kind={gate.fileKind}
      role="alert"
      className="max-w-[560px] mx-auto mt-10 rounded-md border border-border-default bg-surface-raised overflow-hidden relative"
    >
      <span
        aria-hidden="true"
        className="absolute left-0 top-0 bottom-0 w-[3px] bg-warning"
      />
      <div className="p-5 pl-6">
        <div className="flex items-center gap-2">
          <Icon
            icon={AlertTriangle}
            size={16}
            className="text-warning shrink-0"
          />
          <h2 className="m-0 font-sans text-[15px] font-semibold leading-5 text-text-primary">
            {title}
          </h2>
        </div>

        <div
          data-testid="large-file-meta"
          className="mt-2 flex items-center gap-2 min-w-0 font-mono text-[12px] leading-4 text-text-tertiary tabular-nums"
        >
          <FileIcon kind={iconKind} className="text-text-tertiary shrink-0" />
          <Tooltip content={displayPath} side="top">
            <span
              tabIndex={0}
              className="truncate text-text-secondary rounded-sm focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--accent)]"
            >
              {displayPath}
            </span>
          </Tooltip>
          <span aria-hidden="true">·</span>
          <span className="shrink-0">{sizeLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="shrink-0">&gt; {thresholdLabel}</span>
        </div>

        <p className="mt-3 mb-0 font-sans text-[13px] leading-5 text-text-secondary">
          {description}
        </p>
      </div>

      <div className="px-5 py-3 pl-6 border-t border-border-subtle bg-surface-sunken flex items-center justify-end gap-2 flex-wrap">
        {onClose &&
          (tab.pinned ? (
            <Tooltip content="Unpin tab to close" side="top">
              <span className="inline-flex">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled
                  data-testid="large-file-cancel-button"
                >
                  Cancel
                </Button>
              </span>
            </Tooltip>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              data-testid="large-file-cancel-button"
              onClick={onClose}
            >
              Cancel
            </Button>
          ))}
        {gate.fileKind === "markdown" ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              data-testid="large-file-open-rendered-button"
              onClick={() =>
                onConfirmOpen?.({ asPlainText: false, readOnly: false })
              }
            >
              Open rendered
            </Button>
            <Button
              variant="secondary"
              size="sm"
              data-testid="large-file-open-plaintext-button"
              leadingIcon={<Icon icon={Eye} size={12} />}
              onClick={() =>
                onConfirmOpen?.({ asPlainText: true, readOnly: true })
              }
            >
              Open as plain text
            </Button>
          </>
        ) : gate.fileKind === "text" ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              data-testid="large-file-open-edit-button"
              leadingIcon={<Icon icon={Pencil} size={12} />}
              onClick={() => onConfirmOpen?.({ readOnly: false })}
            >
              Open for editing
            </Button>
            <Button
              variant="secondary"
              size="sm"
              data-testid="large-file-open-readonly-button"
              leadingIcon={<Icon icon={Eye} size={12} />}
              onClick={() => onConfirmOpen?.({ readOnly: true })}
            >
              Open read-only
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            data-testid="large-file-open-anyway-button"
            onClick={() => onConfirmOpen?.({})}
          >
            Open anyway
          </Button>
        )}
      </div>
    </div>
  );
}

function diagnosticIdentityKey(d: CellDiagnostic): string {
  return `${d.code}\0${d.message}\0${d.primary?.span.start ?? -1}\0${d.primary?.span.end ?? -1}`;
}

function deduplicateRunOutput(
  output: CellRunOutput,
  liveDiagnostics: readonly CellDiagnostic[],
): CellRunOutput {
  if (output.diagnostics.length === 0 || liveDiagnostics.length === 0) {
    return output;
  }
  const seen = new Set(liveDiagnostics.map(diagnosticIdentityKey));
  const filtered = output.diagnostics.filter(
    (d) => !seen.has(diagnosticIdentityKey(d)),
  );
  if (filtered.length === output.diagnostics.length) {
    return output;
  }
  return { ...output, diagnostics: filtered };
}

/**
 * Returns true when `NotebookCanvas` renders a collapsible results panel for
 * `output` (excluding `let`-only validated runs whose only diagnostic is `DS0004`,
 * and excluding run diagnostics that are already deduplicated against live check).
 */
export function hasCollapsibleCellOutput(
  output: CellRunOutput | null,
  liveDiagnostics: readonly CellDiagnostic[],
): boolean {
  if (!output) {
    return false;
  }
  const deduped = deduplicateRunOutput(output, liveDiagnostics);
  const visibleRunDiagnostics =
    deduped.bindingsCount > 0
      ? deduped.diagnostics.filter((d) => d.code !== "DS0004")
      : deduped.diagnostics;
  return (
    deduped.status === "running" ||
    deduped.status === "cancelled" ||
    deduped.results.length > 0 ||
    visibleRunDiagnostics.length > 0 ||
    deduped.transportError !== null
  );
}

function RunStatusSummary({
  output,
  isStale,
}: {
  output: CellRunOutput;
  isStale: boolean;
}) {
  if (output.status === "running") {
    return (
      <Badge variant="accent">
        <span data-testid="cell-running-badge">Running…</span>
      </Badge>
    );
  }

  if (output.status === "cancelled") {
    return (
      <span
        data-testid="cell-status-line"
        className="font-mono text-[12px] leading-4 text-text-tertiary select-none"
      >
        Cancelled
      </span>
    );
  }

  const isLetOnlyValidated =
    output.status === "done" &&
    output.ok &&
    output.results.length === 0 &&
    output.bindingsCount > 0;

  if (isLetOnlyValidated) {
    return (
      <span className="inline-flex items-center gap-2 min-w-0">
        <span
          data-testid="bindings-validated-line"
          className="inline-flex items-center gap-1.5 font-mono text-[12px] leading-4 tabular-nums text-text-tertiary select-none truncate"
        >
          <Icon icon={Check} size={12} className="text-success shrink-0" />
          <span>
            validated · {output.bindingsCount}{" "}
            {output.bindingsCount === 1 ? "binding" : "bindings"}
            {output.durationMs !== null
              ? ` · ${formatDurationMs(output.durationMs)}`
              : ""}
          </span>
        </span>
        {isStale && (
          <Badge variant="warning">
            <span data-testid="cell-stale-badge">Stale</span>
          </Badge>
        )}
      </span>
    );
  }

  if (output.results.length === 1) {
    const res = output.results[0]!;
    return (
      <span className="inline-flex items-center gap-2 min-w-0">
        <span
          data-testid="cell-status-line"
          className="inline-flex items-center gap-1.5 font-mono text-[12px] leading-4 tabular-nums text-text-tertiary select-none truncate"
        >
          <span className="text-text-secondary">{formatRowCount(res.rows)}</span>
          {res.durationMs !== null && (
            <>
              <span>·</span>
              <span>{formatDurationMs(res.durationMs)}</span>
            </>
          )}
          <span>·</span>
          <span data-testid="result-source-count">
            {formatSourceCount(res.sourceCount)}
          </span>
        </span>
        {isStale && (
          <Badge variant="warning">
            <span data-testid="cell-stale-badge">Stale</span>
          </Badge>
        )}
      </span>
    );
  }

  if (output.results.length > 1) {
    return (
      <span className="inline-flex items-center gap-2 min-w-0">
        <span
          data-testid="cell-status-line"
          className="inline-flex items-center gap-1.5 font-mono text-[12px] leading-4 tabular-nums text-text-tertiary select-none truncate"
        >
          <span className="text-text-secondary">
            {output.results.length} results
          </span>
          {output.durationMs !== null && (
            <>
              <span>·</span>
              <span>{formatDurationMs(output.durationMs)}</span>
            </>
          )}
        </span>
        {isStale && (
          <Badge variant="warning">
            <span data-testid="cell-stale-badge">Stale</span>
          </Badge>
        )}
      </span>
    );
  }

  if (isStale) {
    return (
      <Badge variant="warning">
        <span data-testid="cell-stale-badge">Stale</span>
      </Badge>
    );
  }

  return null;
}

export interface FocusCellFrameOptions {
  /**
   * When true, defers focusing until after the next React commit (`useEffect([tab.cells])`)
   * so DOM reorders (`move`, `undo` of move, `delete`, `cut`, `paste`) or tab switches do not
   * blur the target element after focus is applied.
   */
  readonly defer?: boolean;
  /** Optional target tab ID; when set, deferred focus only applies once that tab is rendered. */
  readonly tabId?: string;
}

export type FocusTabContentTarget =
  | "markdown-card"
  | "text-card"
  | "loading"
  | "load-error";

export interface NotebookCanvasProps {
  tab: OpenTab;
  rootName: string;
  /** Discovered workspace data files for the Scratchpad quick-preview strip. */
  workspaceDataFiles: readonly FileEntry[];
  /** Live check results (`POST /api/check`) for the active tab. */
  checkState?: TabCheckState;
  /** Per-cell execution outputs for notebook/scratchpad tabs (persisted across tab switches). */
  outputsByCellId?: Readonly<Record<string, CellRunOutput>>;
  /** Execution output for `.ds` script tabs. */
  scriptOutput?: CellRunOutput | null;
  /** Current workspace default row limit preference (for truncated grid footer picker). */
  workspaceRowLimit?: number;
  /** Formats advertised by `Runtime.capabilities.exportFormats` (M4-14, D-066). */
  exportFormats?: readonly string[];
  /** Export coordinator for full-result streaming downloads and error footers (M4-14). */
  cellExport?: CellExportHandle;
  /** Shared CodeMirror `EditorState` cache across tab switches (preserves undo history). */
  editorStateCache: Map<string, EditorState>;
  /** Persisted selected multi-statement sub-tab index keyed by cell ID or `"script"`. */
  activeSubTabByTarget?: Readonly<Record<string, number>>;
  /** Shared cache of the last diagnostics array pushed into each CodeMirror editor (M4-32). */
  editorDiagnosticsCache?: Map<string, readonly CellDiagnostic[]>;
  /** Shared scroll-top map keyed by tab ID (preserves scroll position across tab switches). */
  scrollTopCache: Map<string, number>;
  /** Optional ref exposing the scrollable canvas container to the parent shell. */
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  /** Set of cell IDs whose output panel is currently collapsed (Command Mode `o`, M4-05). */
  collapsedOutputCellIds?: ReadonlySet<string>;
  /** True while a conflict resolution action (`Reload` / `Overwrite`) is in flight. */
  resolvingConflict: "reload" | "overwrite" | null;
  onRegisterEditorHandle: (
    editorId: string,
    handle: CodeMirrorHandle | null,
  ) => void;
  /** Optional callback registering an imperative helper to focus a cell frame (or empty canvas when `null`) in Command Mode. */
  onRegisterFocusCellFrame?: (
    fn: ((cellId: string | null, options?: FocusCellFrameOptions) => void) | null,
  ) => void;
  /** Optional callback registering an imperative helper to focus non-cell tab content (Markdown card, read-only text card, or loading/error content area; M4-36). */
  onRegisterFocusTabContent?: (
    fn:
      | ((
          target: FocusTabContentTarget,
          options?: FocusCellFrameOptions,
        ) => void)
      | null,
  ) => void;
  /** Called when focus enters an element inside the active document canvas (used by `Esc` from File Explorer to restore prior focus; M4-36). */
  onDocumentFocus?: (tabId: string, element: HTMLElement) => void;
  onCellChange: (tabId: string, cellId: string, nextText: string) => void;
  onScriptChange: (tabId: string, nextText: string) => void;
  onFocusCell: (tabId: string, cellId: string) => void;
  onAddCell: (
    tabId: string,
    kind: CellKind,
    afterIndex?: number,
    options?: AddCellOptions,
  ) => string | null | void;
  onDeleteCell: (tabId: string, cellId: string) => string | null | void;
  onMoveCell: (tabId: string, fromIndex: number, toIndex: number) => void;
  onConvertCellKind: (
    tabId: string,
    cellId: string,
    nextKind: CellKind,
    options?: ConvertCellKindOptions,
  ) => void;
  onCopyCell?: (tabId: string, cellId: string) => CellKind | null;
  onCutCell?: (tabId: string, cellId: string) => string | null;
  onPasteCell?: (
    tabId: string,
    afterIndex?: number,
    options?: AddCellOptions,
  ) => string | null;
  onUndoCellStructure?: (
    tabId: string,
  ) => { readonly focusCellId: string | null; readonly announcement: string } | null;
  onToggleCollapseOutput?: (tabId: string, cellId: string) => void;
  onOpenShortcutsSheet?: () => void;
  onSetCellEditing: (tabId: string, cellId: string, editing: boolean) => void;
  onSetMarkdownEditing?: (tabId: string, editing: boolean) => void;
  onApplyFix: (
    tabId: string,
    suggestion: CellSuggestion,
    originCellIndex?: number,
  ) => void;
  onJumpToSpan: (tabId: string, span: CellUtf16Span) => void;
  onJumpToSpanFromRun?: (
    tabId: string,
    span: CellUtf16Span,
    runDocumentSignature?: string,
  ) => void;
  onRunCell?: (tabId: string, cellId: string) => void;
  onRunStatementAtCursor?: (tabId: string, target: string | "script") => void;
  onRunCellAndBelow?: (tabId: string, cellId: string) => void;
  onRunScript?: (tabId: string) => void;
  onCancelRun?: (tabId: string, target: string | "script") => void;
  onClearCellOutput?: (tabId: string, cellId: string) => void;
  onSortInQuery?: (
    tabId: string,
    target: string | "script",
    statementIndex: number,
    columnName: string,
    direction: SortDirection,
    expectedCellText?: string,
    runMode?: RunMode,
    runStatementIndex?: number,
  ) => void;
  onVisualizeQuery?: (
    tabId: string,
    target: string | "script",
    statementIndex: number,
    kind: Exclude<RenderKind, "table">,
    expectedCellText?: string,
    runMode?: RunMode,
    runStatementIndex?: number,
  ) => void;
  onInspectColumn?: (
    tabId: string,
    target: string | "script",
    statementIndex: number,
    columnName: string,
    colIndex: number,
  ) => void;
  onActiveSubTabChange?: (
    tabId: string,
    target: string | "script",
    subTabIndex: number,
  ) => void;
  onChangeRowLimit?: (nextLimit: number) => void;
  onGridFullscreenChange?: (open: boolean) => void;
  onPreviewDataFile: (entry: FileEntry) => void;
  onDismissQuickPreview: (tabId: string) => void;
  onReloadFromDisk: (tabId: string) => void;
  onOverwriteDisk: (tabId: string) => void;
  onRetrySave: (tabId: string) => void;
  onRetryLoad: (tabId: string) => void;
  onRetryCheck?: (tabId: string) => void;
  onConfirmOpenLargeFile?: (
    tabId: string,
    options?: ConfirmLargeFileOptions,
  ) => void;
  onRecheckTooLargeFile?: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
  onPreviewLargeDataFile?: (tabId: string) => void;
  onRunLargeDataFile?: (tabId: string) => void;
  /** Optional factory providing completion, hover, and signature help for DataScript editors (M4-33). */
  getIdeProvider?: (
    tabId: string,
    target: string | "script",
  ) => EditorIdeProvider;
}

interface ActiveDragState {
  readonly cellId: string;
  readonly fromIndex: number;
  readonly dropSlot: number;
}

const DRAG_THRESHOLD_PX = 4;
/** Pointer distance from the scroll container top/bottom edges that triggers drag auto-scroll (M4-15 carry-over). */
const DRAG_AUTO_SCROLL_EDGE_PX = 48;
const DRAG_AUTO_SCROLL_MAX_PX_PER_FRAME = 18;
const EMPTY_COLLAPSED_SET: ReadonlySet<string> = new Set();

function InsertDivider({
  alwaysVisible = false,
  hiddenForDrag = false,
  positionLabel,
  onAdd,
  testIdPrefix,
}: {
  alwaysVisible?: boolean;
  hiddenForDrag?: boolean;
  positionLabel: string;
  onAdd: (kind: CellKind) => void;
  testIdPrefix?: string;
}) {
  return (
    <div
      data-testid={testIdPrefix ? `${testIdPrefix}-divider` : "insert-divider"}
      className={cn(
        "group/insert grid grid-cols-[28px_minmax(0,1fr)]",
        alwaysVisible
          ? "mt-1"
          : "-mt-2 mb-2 opacity-0 hover:opacity-100 focus-within:opacity-100 transition-opacity duration-100",
        hiddenForDrag && "invisible pointer-events-none",
      )}
    >
      <span aria-hidden="true" />
      <div className="relative h-6 flex items-center justify-center gap-2">
        <span
          aria-hidden="true"
          className="absolute inset-x-0 top-1/2 h-px bg-border-default group-hover/insert:bg-accent group-focus-within/insert:bg-accent transition-colors duration-100"
        />
        <Button
          variant="secondary"
          size="sm"
          aria-label={`Insert DataScript cell ${positionLabel}`}
          data-testid={testIdPrefix ? `${testIdPrefix}-datascript` : undefined}
          leadingIcon={<Icon icon={Plus} size={12} />}
          onClick={() => onAdd("datascript")}
          className="relative bg-surface-base text-text-secondary hover:text-text-primary"
        >
          DataScript
        </Button>
        <Button
          variant="secondary"
          size="sm"
          aria-label={`Insert Markdown cell ${positionLabel}`}
          data-testid={testIdPrefix ? `${testIdPrefix}-markdown` : undefined}
          leadingIcon={<Icon icon={Plus} size={12} />}
          onClick={() => onAdd("markdown")}
          className="relative bg-surface-base text-text-secondary hover:text-text-primary"
        >
          Markdown
        </Button>
      </div>
    </div>
  );
}

function DropIndicatorLine() {
  return (
    <div
      aria-hidden="true"
      className="relative h-0 pointer-events-none z-20"
    >
      <div className="absolute inset-x-0 -top-2 grid grid-cols-[28px_minmax(0,1fr)]">
        <span />
        <div
          data-testid="cell-drop-indicator"
          className="h-[2px] rounded-full bg-accent"
        />
      </div>
    </div>
  );
}

function DiagnosticStatusSummary({
  diagnostics,
}: {
  diagnostics: readonly CellDiagnostic[];
}) {
  const counts = countDiagnosticsBySeverity(diagnostics);
  if (counts.errors === 0 && counts.warnings === 0) {
    return null;
  }

  return (
    <span
      data-testid="cell-diagnostic-summary"
      className="inline-flex items-center gap-2 font-mono text-[12px] leading-4 tabular-nums select-none"
    >
      {counts.errors > 0 && (
        <span className="inline-flex items-center gap-1 text-error">
          <Icon icon={CircleAlert} size={12} />
          <span>
            {counts.errors} {counts.errors === 1 ? "error" : "errors"}
          </span>
        </span>
      )}
      {counts.warnings > 0 && (
        <span className="inline-flex items-center gap-1 text-warning">
          <Icon icon={AlertTriangle} size={12} />
          <span>
            {counts.warnings} {counts.warnings === 1 ? "warning" : "warnings"}
          </span>
        </span>
      )}
    </span>
  );
}

/**
 * Center pane scrollable document canvas for `.dsnb` notebooks, `.ds` scripts, and Scratchpads.
 * Supports GFM Markdown cells (DOMPurify + CodeMirror), DataScript highlighting (D-026),
 * whole-notebook live checking with inline squiggles & rustc-style diagnostic cards,
 * drag-and-drop & keyboard cell reordering, and per-tab scroll/undo preservation.
 */
export function NotebookCanvas({
  tab,
  rootName,
  workspaceDataFiles,
  checkState = EMPTY_TAB_CHECK_STATE,
  outputsByCellId = EMPTY_OUTPUTS_BY_CELL,
  scriptOutput = null,
  activeSubTabByTarget,
  workspaceRowLimit,
  exportFormats,
  cellExport,
  editorStateCache,
  editorDiagnosticsCache,
  scrollTopCache,
  scrollContainerRef,
  collapsedOutputCellIds = EMPTY_COLLAPSED_SET,
  resolvingConflict,
  onRegisterEditorHandle,
  onRegisterFocusCellFrame,
  onRegisterFocusTabContent,
  onDocumentFocus,
  onCellChange,
  onScriptChange,
  onFocusCell,
  onAddCell,
  onDeleteCell,
  onMoveCell,
  onConvertCellKind,
  onCopyCell,
  onCutCell,
  onPasteCell,
  onUndoCellStructure,
  onToggleCollapseOutput,
  onOpenShortcutsSheet,
  onSetCellEditing,
  onSetMarkdownEditing,
  onApplyFix,
  onJumpToSpan,
  onJumpToSpanFromRun,
  onRunCell,
  onRunStatementAtCursor,
  onRunCellAndBelow,
  onRunScript,
  onCancelRun,
  onClearCellOutput,
  onSortInQuery,
  onVisualizeQuery,
  onInspectColumn,
  onActiveSubTabChange,
  onChangeRowLimit,
  onGridFullscreenChange,
  onPreviewDataFile,
  onDismissQuickPreview,
  onReloadFromDisk,
  onOverwriteDisk,
  onRetrySave,
  onRetryLoad,
  onRetryCheck,
  onConfirmOpenLargeFile,
  onRecheckTooLargeFile,
  onCloseTab,
  onPreviewLargeDataFile,
  onRunLargeDataFile,
  getIdeProvider,
}: NotebookCanvasProps) {
  const runCellKeys = useMemo(() => formatShortcutKeys("↵", { mod: true }), []);
  const shiftEnterKeys = useMemo(
    () => formatShortcutKeys("↵", { shift: true }),
    [],
  );
  const runStmtKeys = useMemo(
    () => formatShortcutKeys("↵", { mod: true, alt: true }),
    [],
  );
  const moveUpKeys = useMemo(
    () => formatShortcutKeys("↑", { shift: true }),
    [],
  );
  const moveDownKeys = useMemo(
    () => formatShortcutKeys("↓", { shift: true }),
    [],
  );
  const escKey = useMemo(() => escapeKeyDisplay(), []);
  const stopKeys = useMemo(() => formatShortcutKeys(".", { mod: true }), []);

  const wireCells = useMemo<readonly Cell[]>(
    () =>
      isNonDataScriptTab(tab)
        ? []
        : isDataScriptSingleEditorTab({ kind: tab.kind })
          ? [{ kind: "datascript", text: tab.scriptText }]
          : tab.cells.map(({ kind, text }) => ({ kind, text })),
    [tab.kind, tab.scriptText, tab.cells],
  );
  const cellRunFingerprints = useMemo(
    () => computeAllCellRunFingerprints(wireCells),
    [wireCells],
  );
  const currentDocumentSignature = useMemo(
    () => computeCheckSignature(tab),
    [tab],
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const restoringScrollRef = useRef(false);
  const cellNodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const dragHandleRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const emptyCanvasRef = useRef<HTMLDivElement | null>(null);
  const markdownFileContainerRef = useRef<HTMLDivElement | null>(null);
  const textEditorCardRef = useRef<HTMLDivElement | null>(null);
  const loadingContainerRef = useRef<HTMLDivElement | null>(null);
  const loadErrorContainerRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusHandleCellIdRef = useRef<string | null>(null);
  const pendingFocusFrameCellIdRef = useRef<string | null>(null);
  const pendingFocusFrameTabIdRef = useRef<string | null>(null);
  const pendingFocusEmptyCanvasRef = useRef(false);
  const pendingFocusEmptyCanvasTabIdRef = useRef<string | null>(null);
  const pendingFocusTabContentRef = useRef<{
    readonly target: FocusTabContentTarget;
    readonly tabId?: string;
  } | null>(null);
  const prevCommittedTabIdRef = useRef(tab.id);
  const deleteChordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const [commandModeCellId, setCommandModeCellId] = useState<string | null>(
    null,
  );
  const [pendingDeleteCellId, setPendingDeleteCellId] = useState<string | null>(
    null,
  );
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  // Keep latest tab/callbacks in refs for window pointer listeners during cell dragging.
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const onMoveCellRef = useRef(onMoveCell);
  onMoveCellRef.current = onMoveCell;

  const setScrollNode = (el: HTMLDivElement | null) => {
    scrollRef.current = el;
    if (scrollContainerRef) {
      scrollContainerRef.current = el;
    }
  };

  // Restore saved scroll position whenever the active tab switches, suppressing browser-clamped
  // scroll events until child CodeMirror editors finish laying out.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    restoringScrollRef.current = true;
    el.scrollTop = scrollTopCache.get(tab.id) ?? 0;
  }, [tab.id, scrollTopCache]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const target = scrollTopCache.get(tab.id) ?? 0;
    if (el.scrollTop !== target) {
      el.scrollTop = target;
    }
    const rafId = requestAnimationFrame(() => {
      if (scrollRef.current && scrollRef.current.scrollTop !== target) {
        scrollRef.current.scrollTop = target;
      }
      restoringScrollRef.current = false;
    });
    return () => {
      cancelAnimationFrame(rafId);
      restoringScrollRef.current = false;
    };
  }, [tab.id, tab.loading, scrollTopCache]);

  const clearDeleteChord = useCallback(() => {
    if (deleteChordTimerRef.current !== null) {
      clearTimeout(deleteChordTimerRef.current);
      deleteChordTimerRef.current = null;
    }
    setPendingDeleteCellId(null);
  }, []);

  // Clear pending `d d` delete chord on tab switch or unmount.
  useEffect(() => {
    clearDeleteChord();
    setCommandModeCellId(null);
    return () => {
      clearDeleteChord();
    };
  }, [tab.id, clearDeleteChord]);

  const focusCellFrameNow = useCallback((cellId: string) => {
    const node = cellNodeRefs.current.get(cellId);
    if (!node) {
      return false;
    }
    node.focus();
    node.scrollIntoView({ block: "nearest" });
    return true;
  }, []);

  const focusCellFrame = useCallback(
    (cellId: string, options?: FocusCellFrameOptions) => {
      // Focus synchronously when the cell frame is already mounted (closing any Esc -> j/d race),
      // unless `defer` is requested (for structural mutations like move/undo where a DOM reorder
      // is about to commit and would blur a synchronously focused `<article>`).
      const targetTabId = options?.tabId ?? null;
      if (
        !options?.defer &&
        (targetTabId === null || tabRef.current.id === targetTabId) &&
        focusCellFrameNow(cellId)
      ) {
        pendingFocusFrameCellIdRef.current = null;
        pendingFocusFrameTabIdRef.current = null;
        return;
      }
      pendingFocusFrameCellIdRef.current = cellId;
      pendingFocusFrameTabIdRef.current = targetTabId;
      requestAnimationFrame(() => {
        if (
          pendingFocusFrameCellIdRef.current === cellId &&
          pendingFocusFrameTabIdRef.current === targetTabId &&
          (targetTabId === null || tabRef.current.id === targetTabId) &&
          focusCellFrameNow(cellId)
        ) {
          pendingFocusFrameCellIdRef.current = null;
          pendingFocusFrameTabIdRef.current = null;
        }
      });
    },
    [focusCellFrameNow],
  );

  const focusTabContentNow = useCallback((target: FocusTabContentTarget) => {
    const el =
      target === "markdown-card"
        ? markdownFileContainerRef.current
        : target === "text-card"
          ? textEditorCardRef.current
          : target === "loading"
            ? loadingContainerRef.current
            : loadErrorContainerRef.current;
    if (!el || !el.isConnected) {
      return false;
    }
    el.focus();
    return true;
  }, []);

  const focusTabContent = useCallback(
    (target: FocusTabContentTarget, options?: FocusCellFrameOptions) => {
      pendingFocusFrameCellIdRef.current = null;
      pendingFocusFrameTabIdRef.current = null;
      pendingFocusEmptyCanvasRef.current = false;
      pendingFocusEmptyCanvasTabIdRef.current = null;
      const targetTabId = options?.tabId;
      if (
        !options?.defer &&
        (targetTabId === undefined || tabRef.current.id === targetTabId) &&
        focusTabContentNow(target)
      ) {
        pendingFocusTabContentRef.current = null;
        return;
      }
      const pending = { target, tabId: targetTabId };
      pendingFocusTabContentRef.current = pending;
      requestAnimationFrame(() => {
        if (
          pendingFocusTabContentRef.current === pending &&
          (pending.tabId === undefined ||
            tabRef.current.id === pending.tabId) &&
          focusTabContentNow(pending.target)
        ) {
          pendingFocusTabContentRef.current = null;
        }
      });
    },
    [focusTabContentNow],
  );

  useEffect(() => {
    if (!onRegisterFocusCellFrame) {
      return;
    }
    onRegisterFocusCellFrame(
      (cellId: string | null, options?: FocusCellFrameOptions) => {
        if (cellId === null) {
          pendingFocusTabContentRef.current = null;
          pendingFocusFrameCellIdRef.current = null;
          pendingFocusFrameTabIdRef.current = null;
          const targetTabId = options?.tabId ?? null;
          if (
            !options?.defer &&
            (targetTabId === null || tabRef.current.id === targetTabId) &&
            emptyCanvasRef.current
          ) {
            pendingFocusEmptyCanvasRef.current = false;
            pendingFocusEmptyCanvasTabIdRef.current = null;
            emptyCanvasRef.current.focus();
          } else {
            pendingFocusEmptyCanvasRef.current = true;
            pendingFocusEmptyCanvasTabIdRef.current = targetTabId;
          }
          return;
        }
        pendingFocusTabContentRef.current = null;
        pendingFocusEmptyCanvasRef.current = false;
        pendingFocusEmptyCanvasTabIdRef.current = null;
        focusCellFrame(cellId, options);
      },
    );
    return () => {
      onRegisterFocusCellFrame(null);
    };
  }, [onRegisterFocusCellFrame, focusCellFrame]);

  useEffect(() => {
    if (!onRegisterFocusTabContent) {
      return;
    }
    onRegisterFocusTabContent(focusTabContent);
    return () => {
      onRegisterFocusTabContent(null);
    };
  }, [onRegisterFocusTabContent, focusTabContent]);

  // Keep keyboard focus on the moved cell's drag handle, Command Mode cell frame, or tab content after commits.
  useEffect(() => {
    const tabChanged = prevCommittedTabIdRef.current !== tab.id;
    prevCommittedTabIdRef.current = tab.id;

    const targetHandleId = pendingFocusHandleCellIdRef.current;
    if (targetHandleId) {
      pendingFocusHandleCellIdRef.current = null;
      dragHandleRefs.current.get(targetHandleId)?.focus();
    }
    const targetFrameId = pendingFocusFrameCellIdRef.current;
    if (targetFrameId) {
      const targetFrameTabId = pendingFocusFrameTabIdRef.current;
      if (
        tabChanged &&
        targetFrameTabId !== null &&
        targetFrameTabId !== tab.id
      ) {
        pendingFocusFrameCellIdRef.current = null;
        pendingFocusFrameTabIdRef.current = null;
      } else if (targetFrameTabId === null || targetFrameTabId === tab.id) {
        if (focusCellFrameNow(targetFrameId)) {
          pendingFocusFrameCellIdRef.current = null;
          pendingFocusFrameTabIdRef.current = null;
        } else if (
          !tab.loading &&
          (tab.loadError !== null ||
            !isNotebookTab(tab) ||
            !tab.cells.some((c) => c.id === targetFrameId))
        ) {
          pendingFocusFrameCellIdRef.current = null;
          pendingFocusFrameTabIdRef.current = null;
        }
      }
    }
    if (pendingFocusEmptyCanvasRef.current) {
      const targetEmptyTabId = pendingFocusEmptyCanvasTabIdRef.current;
      if (
        tabChanged &&
        targetEmptyTabId !== null &&
        targetEmptyTabId !== tab.id
      ) {
        pendingFocusEmptyCanvasRef.current = false;
        pendingFocusEmptyCanvasTabIdRef.current = null;
      } else if (targetEmptyTabId === null || targetEmptyTabId === tab.id) {
        if (
          !tab.loading &&
          tab.loadError === null &&
          tab.cells.length === 0 &&
          emptyCanvasRef.current
        ) {
          pendingFocusEmptyCanvasRef.current = false;
          pendingFocusEmptyCanvasTabIdRef.current = null;
          emptyCanvasRef.current.focus();
        } else if (
          !tab.loading &&
          (tab.loadError !== null || tab.cells.length > 0)
        ) {
          pendingFocusEmptyCanvasRef.current = false;
          pendingFocusEmptyCanvasTabIdRef.current = null;
        }
      }
    }
    const targetContent = pendingFocusTabContentRef.current;
    if (targetContent) {
      if (
        tabChanged &&
        targetContent.tabId !== undefined &&
        targetContent.tabId !== tab.id
      ) {
        pendingFocusTabContentRef.current = null;
      } else if (
        targetContent.tabId === undefined ||
        targetContent.tabId === tab.id
      ) {
        if (focusTabContentNow(targetContent.target)) {
          pendingFocusTabContentRef.current = null;
        } else {
          const impossible =
            (targetContent.target === "loading" && !tab.loading) ||
            (targetContent.target === "load-error" &&
              (tab.loading || tab.loadError === null)) ||
            (targetContent.target === "markdown-card" &&
              (tab.loading ||
                tab.loadError !== null ||
                tab.kind !== "markdown")) ||
            (targetContent.target === "text-card" &&
              (tab.loading || tab.loadError !== null || tab.kind !== "text"));
          if (impossible) {
            pendingFocusTabContentRef.current = null;
          }
        }
      }
    }
  }, [
    tab.id,
    tab.kind,
    tab.cells,
    tab.loading,
    tab.loadError,
    tab.readOnly,
    tab.markdownEditing,
    focusCellFrameNow,
    focusTabContentNow,
  ]);

  const handleScroll = () => {
    if (restoringScrollRef.current) {
      return;
    }
    const el = scrollRef.current;
    if (el) {
      scrollTopCache.set(tab.id, el.scrollTop);
    }
  };

  const handleAdvanceFromCell = useCallback(
    (currentIndex: number) => {
      const currentTab = tabRef.current;
      const nextCell = currentTab.cells[currentIndex + 1];
      if (!nextCell) {
        // At the bottom of the notebook: insert a new DataScript cell and focus it (WEB_UI.md §3).
        onAddCell(currentTab.id, "datascript", currentIndex);
        return;
      }
      onFocusCell(currentTab.id, nextCell.id);
      if (nextCell.kind === "datascript") {
        // Focus the next DataScript cell's CodeMirror editor directly.
        requestAnimationFrame(() => {
          const node = cellNodeRefs.current.get(nextCell.id);
          const cm = node?.querySelector<HTMLElement>(".cm-content");
          if (cm) {
            cm.focus();
          } else {
            node?.focus();
          }
        });
      } else {
        focusCellFrame(nextCell.id);
      }
    },
    [onAddCell, onFocusCell, focusCellFrame],
  );

  // Compute the insertion slot (`0..cells.length`) for a given pointer Y coordinate.
  const computeDropSlot = useCallback((clientY: number): number => {
    const cells = tabRef.current.cells;
    for (let i = 0; i < cells.length; i++) {
      const node = cellNodeRefs.current.get(cells[i]!.id);
      if (!node) {
        continue;
      }
      const rect = node.getBoundingClientRect();
      const midpoint = rect.top + rect.height / 2;
      if (clientY < midpoint) {
        return i;
      }
    }
    return cells.length;
  }, []);

  // Pointer-based drag-and-drop reordering on the 28px cell gutter handle.
  const activeDragCleanupRef = useRef<(() => void) | null>(null);

  // Cancel any in-progress pointer drag if the user switches tabs or unmounts.
  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
    };
  }, [tab.id]);

  const handleDragHandlePointerDown = useCallback(
    (
      e: ReactPointerEvent<HTMLButtonElement>,
      cellId: string,
      fromIndex: number,
    ) => {
      if (e.button !== 0 || tabRef.current.cells.length < 2) {
        return;
      }
      activeDragCleanupRef.current?.();

      const startTabId = tabRef.current.id;
      const startY = e.clientY;
      let started = false;
      let ended = false;
      let latestDropSlot = fromIndex;
      let lastPointerY = startY;
      let autoScrollRafId: number | null = null;

      const updateDropSlotFromPointer = (pointerY: number) => {
        if (ended) {
          return;
        }
        const liveFromIndex = tabRef.current.cells.findIndex(
          (c) => c.id === cellId,
        );
        if (liveFromIndex === -1) {
          finish(false);
          return;
        }
        const slot = computeDropSlot(pointerY);
        latestDropSlot = slot;
        setDragState({ cellId, fromIndex: liveFromIndex, dropSlot: slot });
      };

      const stepAutoScroll = () => {
        autoScrollRafId = null;
        if (ended || !started || tabRef.current.id !== startTabId) {
          return;
        }
        const container = scrollRef.current;
        if (container) {
          const rect = container.getBoundingClientRect();
          let delta = 0;
          if (
            lastPointerY < rect.top + DRAG_AUTO_SCROLL_EDGE_PX &&
            container.scrollTop > 0
          ) {
            const ratio = Math.min(
              1,
              Math.max(
                0,
                (rect.top + DRAG_AUTO_SCROLL_EDGE_PX - lastPointerY) /
                  DRAG_AUTO_SCROLL_EDGE_PX,
              ),
            );
            delta = -Math.max(
              4,
              Math.round(ratio * DRAG_AUTO_SCROLL_MAX_PX_PER_FRAME),
            );
          } else if (
            lastPointerY > rect.bottom - DRAG_AUTO_SCROLL_EDGE_PX &&
            container.scrollTop + container.clientHeight <
              container.scrollHeight
          ) {
            const ratio = Math.min(
              1,
              Math.max(
                0,
                (lastPointerY - (rect.bottom - DRAG_AUTO_SCROLL_EDGE_PX)) /
                  DRAG_AUTO_SCROLL_EDGE_PX,
              ),
            );
            delta = Math.max(
              4,
              Math.round(ratio * DRAG_AUTO_SCROLL_MAX_PX_PER_FRAME),
            );
          }

          if (delta !== 0) {
            const prevTop = container.scrollTop;
            container.scrollTop = prevTop + delta;
            if (container.scrollTop !== prevTop) {
              updateDropSlotFromPointer(lastPointerY);
            }
          }
        }
        if (!ended && started && tabRef.current.id === startTabId) {
          autoScrollRafId = requestAnimationFrame(stepAutoScroll);
        }
      };

      const onPointerMove = (moveEvent: PointerEvent) => {
        if (ended || tabRef.current.id !== startTabId) {
          finish(false);
          return;
        }
        lastPointerY = moveEvent.clientY;
        if (!started) {
          if (Math.abs(moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) {
            return;
          }
          started = true;
          document.body.style.userSelect = "none";
          autoScrollRafId = requestAnimationFrame(stepAutoScroll);
        }
        updateDropSlotFromPointer(moveEvent.clientY);
      };

      const finish = (commit: boolean) => {
        if (ended) {
          return;
        }
        const wasStarted = started;
        ended = true;
        started = false;
        if (autoScrollRafId !== null) {
          cancelAnimationFrame(autoScrollRafId);
          autoScrollRafId = null;
        }
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerCancel);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("blur", onWindowBlur);
        document.body.style.userSelect = "";
        activeDragCleanupRef.current = null;
        setDragState(null);

        if (commit && wasStarted) {
          const currentTab = tabRef.current;
          if (currentTab.id !== startTabId) {
            return;
          }
          const move = resolveDragMove(
            currentTab.cells,
            cellId,
            latestDropSlot,
          );
          if (move) {
            onMoveCellRef.current(
              currentTab.id,
              move.fromIndex,
              move.toIndex,
            );
            setLiveAnnouncement(
              `Moved cell to position ${move.toIndex + 1} of ${currentTab.cells.length}.`,
            );
          }
        }
      };

      const onPointerUp = () => finish(true);
      const onPointerCancel = () => finish(false);
      const onWindowBlur = () => finish(false);
      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === "Escape") {
          finish(false);
        }
      };

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerCancel);
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("blur", onWindowBlur);

      activeDragCleanupRef.current = () => finish(false);
    },
    [computeDropSlot],
  );

  const handleDragHandleKeyDown = useCallback(
    (
      e: ReactKeyboardEvent<HTMLButtonElement>,
      cellId: string,
      index: number,
      total: number,
    ) => {
      if (e.key === "ArrowUp" && index > 0) {
        e.preventDefault();
        pendingFocusHandleCellIdRef.current = cellId;
        onMoveCell(tab.id, index, index - 1);
        setLiveAnnouncement(`Moved cell to position ${index} of ${total}.`);
      } else if (e.key === "ArrowDown" && index < total - 1) {
        e.preventDefault();
        pendingFocusHandleCellIdRef.current = cellId;
        onMoveCell(tab.id, index, index + 1);
        setLiveAnnouncement(
          `Moved cell to position ${index + 2} of ${total}.`,
        );
      }
    },
    [onMoveCell, tab.id],
  );

  const isNotebookLike = tab.kind === "notebook" || tab.kind === "scratchpad";
  const isConflict = tab.saveState?.status === "conflict";
  const isSaveError = tab.saveState?.status === "error";

  const showQuickPreview =
    tab.kind === "scratchpad" &&
    !tab.quickPreviewDismissed &&
    workspaceDataFiles.length > 0 &&
    tab.cells.length === 1 &&
    tab.cells[0]!.kind === "datascript" &&
    tab.cells[0]!.text.trim().length === 0;

  const firstDataFile = workspaceDataFiles[0]?.path;
  const scratchpadPlaceholder = firstDataFile
    ? formatDataFileSnippet(null, firstDataFile, { preview: true })
    : "from 'orders.csv' | take 100";

  const allScriptDiagnostics = [
    ...checkState.scriptDiagnostics,
    ...checkState.unattachedDiagnostics,
  ];
  const scriptDiagCounts = countDiagnosticsBySeverity(allScriptDiagnostics);
  const canApplyFix = canApplySuggestionForTab(tab, checkState);

  return (
    <div
      ref={setScrollNode}
      id={`tabpanel-${tab.id}`}
      role="tabpanel"
      aria-labelledby={`tab-${tab.id}`}
      tabIndex={-1}
      data-testid="canvas-scroll"
      data-active-tab-id={tab.id}
      onScroll={handleScroll}
      onFocusCapture={(e) => {
        if (e.target instanceof HTMLElement && e.target !== e.currentTarget) {
          onDocumentFocus?.(tab.id, e.target);
        }
      }}
      className="flex-1 min-h-0 overflow-y-auto bg-surface-base outline-none"
    >
      {/* Screen-reader live region for cell reorder announcements */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      <div className="pt-6 pr-8 pb-12 pl-4">
        <div className="max-w-[1120px] mx-auto">
          {/* 409 Conflict Banner */}
          {isConflict && (
            <div
              data-testid="conflict-banner"
              className={cn("mb-4", isNotebookLike && "ml-7")}
            >
              <Banner
                severity="warning"
                title={`${tab.title} changed on disk.`}
                description="Auto-save is paused, so neither version has been overwritten."
                actions={
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="conflict-reload-button"
                      loading={resolvingConflict === "reload"}
                      disabled={resolvingConflict === "overwrite"}
                      leadingIcon={<Icon icon={RefreshCw} size={12} />}
                      onClick={() => onReloadFromDisk(tab.id)}
                    >
                      Reload from disk
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      tone="danger"
                      data-testid="conflict-overwrite-button"
                      loading={resolvingConflict === "overwrite"}
                      disabled={resolvingConflict === "reload"}
                      onClick={() => onOverwriteDisk(tab.id)}
                    >
                      Overwrite disk
                    </Button>
                  </>
                }
              />
            </div>
          )}

          {/* Terminal Save Error or Auto-save Init Failure Banner */}
          {(isSaveError || Boolean(tab.autoSaveInitError)) && (
            <div
              data-testid="save-error-banner"
              className={cn("mb-4", isNotebookLike && "ml-7")}
            >
              <Banner
                severity="error"
                title={
                  tab.autoSaveInitError
                    ? `Created ${tab.title}, but could not start auto-save.`
                    : `Could not save ${tab.title}.`
                }
                description={
                  tab.autoSaveInitError ??
                  tab.saveState?.error?.message ??
                  "Edits are kept in this tab until saving succeeds."
                }
                actions={
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="retry-save-button"
                    onClick={() => onRetrySave(tab.id)}
                  >
                    Retry now
                  </Button>
                }
              />
            </div>
          )}

          {/* Live check transport/version error banner (if any; never shown for plain text or Markdown tabs) */}
          {!isNonDataScriptTab(tab) && checkState.checkError && (
            <div
              data-testid="check-error-banner"
              className={cn("mb-4", isNotebookLike && "ml-7")}
            >
              <Banner
                severity="warning"
                title="Live checking unavailable."
                description={checkState.checkError}
                actions={
                  onRetryCheck && (
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="retry-check-button"
                      leadingIcon={<Icon icon={RefreshCw} size={12} />}
                      onClick={() => onRetryCheck(tab.id)}
                    >
                      Retry
                    </Button>
                  )
                }
              />
            </div>
          )}

          {/* File load & large-file guard states */}
          {tab.loading ? (
            <div
              ref={loadingContainerRef}
              tabIndex={-1}
              data-testid="document-loading"
              className="py-12 text-center text-[13px] text-text-tertiary outline-none focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 rounded-md"
            >
              Loading {tab.title}…
            </div>
          ) : tab.largeFileGate ? (
            <LargeFileGateCard
              tab={tab}
              gate={tab.largeFileGate}
              onConfirmOpen={(options) =>
                onConfirmOpenLargeFile?.(tab.id, options)
              }
              onRecheck={() => onRecheckTooLargeFile?.(tab.id)}
              onClose={() => onCloseTab?.(tab.id)}
            />
          ) : tab.loadError ? (
            <div
              ref={loadErrorContainerRef}
              tabIndex={-1}
              data-testid="document-load-error"
              className={cn(
                "outline-none focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 rounded-md",
                isNotebookLike && "ml-7",
              )}
            >
              <Banner
                severity="error"
                title={`Could not open ${tab.title}.`}
                description={tab.loadError}
                actions={
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon={<Icon icon={RefreshCw} size={12} />}
                    onClick={() => onRetryLoad(tab.id)}
                  >
                    Retry
                  </Button>
                }
              />
            </div>
          ) : tab.kind === "text" ? (
            /* Plain text file editor (M4-26: no highlighting, no DataScript check, no Run controls) */
            (() => {
              const isReadOnly = Boolean(tab.readOnly);
              const readOnlyNote = formatReadOnlyNote(tab.readOnlyReason);
              return (
                <div
                  ref={textEditorCardRef}
                  tabIndex={-1}
                  data-testid="text-editor-card"
                  data-readonly={isReadOnly ? "true" : "false"}
                  className="relative rounded-md border border-border-default bg-surface-raised overflow-hidden transition-[border-color] duration-100 ease-ds focus-within:border-border-strong outline-none focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
                >
                  <div className="h-8 flex items-center gap-2 px-3 border-b border-border-subtle">
                    <Icon
                      icon={FileText}
                      size={12}
                      className="text-text-tertiary"
                    />
                    <span className="font-sans text-[11px] font-medium leading-4 text-text-tertiary">
                      Plain text
                    </span>
                    {isReadOnly && (
                      <Badge variant="neutral">
                        <span
                          data-testid="text-readonly-badge"
                          className="inline-flex items-center gap-1"
                        >
                          <Icon icon={Lock} size={12} />
                          Read-only
                        </span>
                      </Badge>
                    )}
                  </div>
                  {isReadOnly && (
                    <div
                      data-testid="text-readonly-note"
                      role="note"
                      className="flex items-center gap-2 px-3 py-2 border-b border-border-subtle bg-surface-sunken font-sans text-[12px] leading-4 text-text-secondary"
                    >
                      <span>{readOnlyNote}</span>
                    </div>
                  )}
                  <CodeMirrorEditor
                    editorId={tab.scriptEditorId}
                    initialDoc={tab.scriptText}
                    stateCache={editorStateCache}
                    ariaLabel={
                      isReadOnly
                        ? `Read-only text viewer for ${tab.title}`
                        : `Plain text editor for ${tab.title}`
                    }
                    language="plain"
                    readOnly={isReadOnly}
                    placeholder={isReadOnly ? undefined : "Start typing…"}
                    onDocChange={(nextText) => onScriptChange(tab.id, nextText)}
                    registerHandle={onRegisterEditorHandle}
                    className="min-h-[240px]"
                  />
                </div>
              );
            })()
          ) : tab.kind === "markdown" ? (
            /* Standalone `.md` file tab (M4-27: reuses M4-15's MarkdownEditable unchanged) */
            (() => {
              const isReadOnly = Boolean(tab.readOnly);
              const isEditing = Boolean(tab.markdownEditing) && !isReadOnly;
              const readOnlyNote = formatReadOnlyNote(tab.readOnlyReason);
              return (
                <div
                  ref={markdownFileContainerRef}
                  tabIndex={-1}
                  data-testid="markdown-file-card"
                  data-readonly={isReadOnly ? "true" : "false"}
                  data-editing={isEditing ? "true" : "false"}
                  onKeyDown={(e) => {
                    if (
                      e.target !== e.currentTarget ||
                      e.nativeEvent.isComposing ||
                      e.keyCode === 229 ||
                      e.metaKey ||
                      e.ctrlKey ||
                      e.altKey ||
                      e.shiftKey
                    ) {
                      return;
                    }
                    if (e.key === "Enter" && !isReadOnly && !isEditing) {
                      e.preventDefault();
                      onSetMarkdownEditing?.(tab.id, true);
                    }
                  }}
                  className="outline-none focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 rounded-md"
                >
                  {isReadOnly && (
                    <div
                      data-testid="markdown-readonly-note"
                      role="note"
                      className="mb-4 flex items-center gap-2 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2 font-sans text-[12px] leading-4 text-text-secondary"
                    >
                      <Badge variant="neutral">
                        <span
                          data-testid="markdown-readonly-badge"
                          className="inline-flex items-center gap-1"
                        >
                          <Icon icon={Lock} size={12} />
                          Read-only
                        </span>
                      </Badge>
                      <span>{readOnlyNote}</span>
                    </div>
                  )}
                  <div
                    className={cn(
                      "relative min-w-0 rounded-md border transition-[border-color,background-color] duration-100 ease-ds",
                      isEditing
                        ? "overflow-hidden bg-surface-raised border-border-default focus-within:border-border-strong"
                        : isReadOnly
                          ? "bg-transparent border-transparent"
                          : "bg-transparent border-border-subtle hover:border-border-default",
                    )}
                  >
                    <MarkdownEditable
                      value={tab.scriptText}
                      editing={isEditing}
                      onEditingChange={(nextEditing) =>
                        onSetMarkdownEditing?.(tab.id, nextEditing)
                      }
                      onChange={(nextText) => onScriptChange(tab.id, nextText)}
                      editorId={tab.scriptEditorId}
                      stateCache={editorStateCache}
                      ariaLabel={`Markdown editor for ${tab.title}`}
                      placeholder="# Heading or notes…"
                      emptyPlaceholder={
                        isReadOnly
                          ? "Empty Markdown file"
                          : "Empty Markdown file — click to edit"
                      }
                      readOnly={isReadOnly}
                      isFocused={!isReadOnly}
                      onEscapeToView={() => {
                        markdownFileContainerRef.current?.focus();
                      }}
                      registerHandle={onRegisterEditorHandle}
                      editHeaderLeading={
                        <span className="inline-flex items-center gap-1.5 font-sans text-[11px] font-medium leading-4 text-text-tertiary">
                          <Icon
                            icon={BookOpen}
                            size={12}
                            className="text-text-tertiary"
                          />
                          <span>Markdown</span>
                        </span>
                      }
                      editorClassName="min-h-[240px]"
                    />
                  </div>
                </div>
              );
            })()
          ) : isDataScriptSingleEditorTab(tab) ? (
            /* Plain `.ds` script editor or temporary one-cell data file view (M4-28) */
            (() => {
              const isDataTab = tab.kind === "data";
              const isScriptRunning = scriptOutput?.status === "running";
              const scriptFingerprint = cellRunFingerprints[0] ?? "";
              const isScriptStale = Boolean(
                scriptOutput &&
                  scriptOutput.status !== "running" &&
                  (scriptOutput.fromCache ||
                    scriptOutput.runFingerprint !== scriptFingerprint),
              );
              const dedupedScriptOutput = scriptOutput
                ? deduplicateRunOutput(scriptOutput, allScriptDiagnostics)
                : null;
              const isScriptLetOnlyHeader = Boolean(
                dedupedScriptOutput &&
                  dedupedScriptOutput.status === "done" &&
                  dedupedScriptOutput.ok &&
                  dedupedScriptOutput.results.length === 0 &&
                  dedupedScriptOutput.bindingsCount > 0,
              );

              return (
                <>
                  {isDataTab && tab.largeDataWarningBytes !== undefined && (
                    <div
                      data-testid="large-data-warning-banner"
                      className="mb-4"
                    >
                      <Banner
                        severity="warning"
                        title={
                          <>
                            Large data file (
                            <span className="font-mono tabular-nums">
                              {formatBytes(tab.largeDataWarningBytes)}
                            </span>
                            ).
                          </>
                        }
                        description="Auto-run was skipped to avoid stalling the tab on wide or large rows."
                        actions={
                          <>
                            <Button
                              variant="secondary"
                              size="sm"
                              data-testid="large-data-preview-button"
                              leadingIcon={<Icon icon={Play} size={12} />}
                              onClick={() => onPreviewLargeDataFile?.(tab.id)}
                            >
                              Preview 100 rows
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              data-testid="large-data-run-button"
                              onClick={() => onRunLargeDataFile?.(tab.id)}
                            >
                              Run query
                            </Button>
                          </>
                        }
                      />
                    </div>
                  )}
                  <div
                    data-testid={
                      isDataTab ? "data-editor-card" : "script-editor-card"
                    }
                  className={cn(
                    "relative rounded-md border bg-surface-raised overflow-hidden transition-[border-color] duration-100 ease-ds",
                    scriptDiagCounts.errors > 0
                      ? "border-error-border"
                      : "border-border-default focus-within:border-border-strong",
                  )}
                >
                  <div className="h-8 flex items-center gap-2 pl-1.5 pr-2 border-b border-border-subtle">
                    <Tooltip
                      content={
                        isScriptRunning
                          ? "Stop"
                          : isDataTab
                            ? "Run query"
                            : "Run script"
                      }
                      shortcut={isScriptRunning ? stopKeys : runCellKeys}
                      side="top"
                    >
                      <button
                        type="button"
                        aria-label={
                          isScriptRunning
                            ? isDataTab
                              ? "Stop query"
                              : "Stop script"
                            : isDataTab
                              ? "Run query"
                              : "Run script"
                        }
                        data-testid={
                          isDataTab ? "data-run-button" : "script-run-button"
                        }
                        data-running={isScriptRunning ? "true" : undefined}
                        onClick={() => {
                          if (isScriptRunning) {
                            onCancelRun?.(tab.id, "script");
                          } else {
                            onRunScript?.(tab.id);
                          }
                        }}
                        className={cn(
                          "w-6 h-6 shrink-0 inline-grid place-items-center rounded-sm border transition-colors duration-100 cursor-pointer",
                          isScriptRunning
                            ? "text-accent border-accent bg-accent-fill"
                            : "text-text-tertiary border-transparent hover:text-text-primary hover:border-border-default hover:bg-fill-hover",
                        )}
                      >
                        <Icon
                          icon={isScriptRunning ? Square : Play}
                          size={12}
                        />
                      </button>
                    </Tooltip>
                    {scriptOutput ? (
                      <RunStatusSummary
                        output={scriptOutput}
                        isStale={isScriptStale}
                      />
                    ) : (
                      <>
                        <Icon
                          icon={isDataTab ? Table : FileCode}
                          size={12}
                          className="text-text-tertiary"
                        />
                        <span className="font-sans text-[11px] font-medium leading-4 text-text-tertiary">
                          {isDataTab ? "Data view" : "DataScript script"}
                        </span>
                      </>
                    )}
                    <DiagnosticStatusSummary
                      diagnostics={allScriptDiagnostics}
                    />
                    <span className="flex-1" />
                    {isDataTab && (
                      <Tooltip
                        content="Temporary data view — edits are not saved to disk"
                        side="top"
                      >
                        <span
                          data-testid="data-temporary-hint"
                          className="font-sans text-[11px] font-medium leading-4 text-text-tertiary select-none truncate"
                        >
                          Temporary · not saved
                        </span>
                      </Tooltip>
                    )}
                    <Tooltip
                      content="Run statement at cursor"
                      shortcut={runStmtKeys}
                      side="top"
                    >
                      <IconButton
                        aria-label="Run statement at cursor"
                        data-testid={
                          isDataTab
                            ? "data-run-statement-button"
                            : "script-run-statement-button"
                        }
                        onClick={() =>
                          onRunStatementAtCursor?.(tab.id, "script")
                        }
                      >
                        <Icon icon={StepForward} size={16} />
                      </IconButton>
                    </Tooltip>
                  </div>
                  <CodeMirrorEditor
                    editorId={tab.scriptEditorId}
                    initialDoc={tab.scriptText}
                    stateCache={editorStateCache}
                    diagnosticsCache={editorDiagnosticsCache}
                    ariaLabel={
                      isDataTab
                        ? `Query editor for ${tab.title}`
                        : `Script editor for ${tab.title}`
                    }
                    language="datascript"
                    placeholder="from 'orders.csv' | take 100"
                    diagnostics={checkState.scriptDiagnostics}
                    onApplySuggestion={(suggestion) =>
                      onApplyFix(tab.id, suggestion, 0)
                    }
                    canApplySuggestion={canApplyFix}
                    ideProvider={getIdeProvider?.(tab.id, "script")}
                    onDocChange={(nextText) =>
                      onScriptChange(tab.id, nextText)
                    }
                    onModEnter={() => {
                      onRunScript?.(tab.id);
                      return true;
                    }}
                    onModAltEnter={() => {
                      onRunStatementAtCursor?.(tab.id, "script");
                      return true;
                    }}
                    registerHandle={onRegisterEditorHandle}
                    className={isDataTab ? undefined : "min-h-[240px]"}
                  />
                  {allScriptDiagnostics.length > 0 && (
                    <div
                      data-testid="script-diagnostics"
                      className="px-3 pb-3 space-y-2"
                    >
                      {checkState.scriptDiagnostics.map((diag, idx) => (
                        <DiagnosticCard
                          key={`${diag.code}-${diag.primary?.span.start ?? idx}-${idx}`}
                          diagnostic={diag}
                          cellText={
                            checkState.checkedSignature !== null
                              ? checkState.checkedScriptText
                              : tab.scriptText
                          }
                          cellIndex={0}
                          isNotebook={false}
                          canApplyFix={canApplyFix}
                          onApplyFix={(suggestion) =>
                            onApplyFix(tab.id, suggestion, 0)
                          }
                          onJumpToSpan={(span) => onJumpToSpan(tab.id, span)}
                        />
                      ))}
                      {checkState.unattachedDiagnostics.map((diag, idx) => (
                        <DiagnosticCard
                          key={`${diag.code}-unattached-${idx}`}
                          diagnostic={diag}
                          cellText=""
                          cellIndex={null}
                          isNotebook={false}
                          canApplyFix={canApplyFix}
                          onApplyFix={(suggestion) =>
                            onApplyFix(tab.id, suggestion, 0)
                          }
                          onJumpToSpan={(span) => onJumpToSpan(tab.id, span)}
                        />
                      ))}
                    </div>
                  )}
                  {dedupedScriptOutput && !isScriptLetOnlyHeader && (
                    <CellResultsView
                      output={dedupedScriptOutput}
                      cellIndex={0}
                      isNotebook={false}
                      workspaceRowLimit={workspaceRowLimit}
                      canJumpFromRun={
                        !dedupedScriptOutput.fromCache &&
                        dedupedScriptOutput.documentSignature ===
                          currentDocumentSignature
                      }
                      canApplyFix={
                        canApplyFix &&
                        !dedupedScriptOutput.fromCache &&
                        dedupedScriptOutput.documentSignature ===
                          currentDocumentSignature
                      }
                      onApplyFix={(suggestion) =>
                        onApplyFix(tab.id, suggestion, 0)
                      }
                      onJumpToSpan={(span) =>
                        onJumpToSpanFromRun
                          ? onJumpToSpanFromRun(
                              tab.id,
                              span,
                              dedupedScriptOutput.documentSignature,
                            )
                          : onJumpToSpan(tab.id, span)
                      }
                      onSortInQuery={
                        onSortInQuery && !isScriptStale
                          ? (stmtIdx, colName, dir) =>
                              onSortInQuery(
                                tab.id,
                                "script",
                                stmtIdx,
                                colName,
                                dir,
                                dedupedScriptOutput.cellTextSnapshot,
                                dedupedScriptOutput.mode,
                                dedupedScriptOutput.statementIndex,
                              )
                          : undefined
                      }
                      onVisualize={
                        onVisualizeQuery && !isScriptStale
                          ? (stmtIdx, kind) =>
                              onVisualizeQuery(
                                tab.id,
                                "script",
                                stmtIdx,
                                kind,
                                dedupedScriptOutput.cellTextSnapshot,
                                dedupedScriptOutput.mode,
                                dedupedScriptOutput.statementIndex,
                              )
                          : undefined
                      }
                      onInspectColumn={
                        onInspectColumn
                          ? (colName, stmtIdx, colIndex) =>
                              onInspectColumn(
                                tab.id,
                                "script",
                                stmtIdx,
                                colName,
                                colIndex,
                              )
                          : undefined
                      }
                      initialSubTabIndex={activeSubTabByTarget?.["script"] ?? 0}
                      onActiveSubTabChange={
                        onActiveSubTabChange
                          ? (subTabIdx) =>
                              onActiveSubTabChange(tab.id, "script", subTabIdx)
                          : undefined
                      }
                      onChangeRowLimit={onChangeRowLimit}
                      exportFormats={exportFormats}
                      isStale={isScriptStale}
                      isStatementExporting={
                        cellExport
                          ? (stmtIdx) =>
                              cellExport.isExporting(
                                dedupedScriptOutput.runId,
                                stmtIdx,
                              )
                          : undefined
                      }
                      getStatementExportError={
                        cellExport
                          ? (stmtIdx) =>
                              cellExport.getExportError(
                                dedupedScriptOutput.runId,
                                stmtIdx,
                              )
                          : undefined
                      }
                      getStatementExportFeedback={
                        cellExport
                          ? (stmtIdx) =>
                              cellExport.getExportFeedback(
                                dedupedScriptOutput.runId,
                                stmtIdx,
                              )
                          : undefined
                      }
                      onExportResult={
                        cellExport
                          ? (stmtIdx, fmt) => {
                              void cellExport.exportStatement(
                                dedupedScriptOutput,
                                stmtIdx,
                                fmt,
                              );
                            }
                          : undefined
                      }
                      onDismissExportError={
                        cellExport
                          ? (stmtIdx) =>
                              cellExport.dismissExportError(
                                dedupedScriptOutput.runId,
                                stmtIdx,
                              )
                          : undefined
                      }
                      onFullscreenChange={onGridFullscreenChange}
                    />
                  )}
                  </div>
                </>
              );
            })()
          ) : (
            /* `.dsnb` notebook or Scratchpad cell list */
            <div>
              {tab.cells.length === 0 ? (
                <div
                  ref={emptyCanvasRef}
                  tabIndex={-1}
                  data-testid="empty-notebook-state"
                  onKeyDown={(e) => {
                    if (
                      e.target !== e.currentTarget ||
                      e.repeat ||
                      e.nativeEvent.isComposing ||
                      e.keyCode === 229
                    ) {
                      return;
                    }
                    if (e.metaKey || e.ctrlKey || e.altKey) {
                      return;
                    }
                    if (
                      !e.shiftKey &&
                      matchesCommandModeLetter(e, "z", "KeyZ") &&
                      onUndoCellStructure
                    ) {
                      e.preventDefault();
                      const res = onUndoCellStructure(tab.id);
                      if (res) {
                        setLiveAnnouncement(res.announcement);
                        if (res.focusCellId) {
                          pendingFocusFrameCellIdRef.current = res.focusCellId;
                        }
                      }
                    } else if (
                      !e.shiftKey &&
                      (matchesCommandModeLetter(e, "a", "KeyA") ||
                        matchesCommandModeLetter(e, "b", "KeyB"))
                    ) {
                      e.preventDefault();
                      const newId = onAddCell(tab.id, "datascript", -1, {
                        focusMode: "frame",
                      });
                      if (typeof newId === "string") {
                        pendingFocusFrameCellIdRef.current = newId;
                        setLiveAnnouncement("Inserted DataScript cell.");
                      }
                    } else if (
                      !e.shiftKey &&
                      matchesCommandModeLetter(e, "v", "KeyV") &&
                      onPasteCell
                    ) {
                      e.preventDefault();
                      const pastedId = onPasteCell(tab.id, -1, {
                        focusMode: "frame",
                      });
                      if (pastedId) {
                        pendingFocusFrameCellIdRef.current = pastedId;
                        setLiveAnnouncement("Pasted cell.");
                      }
                    } else if (e.key === "?" && onOpenShortcutsSheet) {
                      e.preventDefault();
                      onOpenShortcutsSheet();
                    }
                  }}
                  className="ml-7 mb-4 rounded-md border border-border-subtle bg-surface-base focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
                >
                  <EmptyState
                    icon={FileCode}
                    title="Empty notebook"
                    description="Add a DataScript cell to query local files or a Markdown cell for notes."
                    action={
                      <div className="flex items-center gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          leadingIcon={<Icon icon={Plus} size={12} />}
                          onClick={() => onAddCell(tab.id, "datascript")}
                        >
                          DataScript cell
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          leadingIcon={<Icon icon={Plus} size={12} />}
                          onClick={() => onAddCell(tab.id, "markdown")}
                        >
                          Markdown cell
                        </Button>
                      </div>
                    }
                  />
                </div>
              ) : (
                <>
                  {/* Subtle top insert divider (hover or keyboard focus) */}
                  <InsertDivider
                    hiddenForDrag={dragState !== null}
                    positionLabel="at top of notebook"
                    testIdPrefix="insert-top"
                    onAdd={(kind) => onAddCell(tab.id, kind, -1)}
                  />

                  {tab.cells.map((cell, index) => {
                    const isFocused = tab.activeCellId === cell.id;
                    const isDragging = dragState?.cellId === cell.id;
                    const isMarkdown = cell.kind === "markdown";
                    const isMarkdownEditing = isMarkdown && Boolean(cell.editing);
                    const kindLabel = isMarkdown ? "Markdown" : "DataScript";
                    const otherKind: CellKind = isMarkdown
                      ? "datascript"
                      : "markdown";
                    const otherKindLabel = isMarkdown
                      ? "DataScript"
                      : "Markdown";

                    const cellDiagnostics =
                      checkState.diagnosticsByCellId[cell.id] ??
                      EMPTY_CELL_DIAGNOSTICS;
                    const diagCounts =
                      countDiagnosticsBySeverity(cellDiagnostics);
                    const cellOutput = !isMarkdown
                      ? (outputsByCellId[cell.id] ?? null)
                      : null;
                    const isCellRunning = cellOutput?.status === "running";
                    const currentFingerprint = !isMarkdown
                      ? (cellRunFingerprints[index] ?? "")
                      : "";
                    const isCellStale = Boolean(
                      cellOutput &&
                        cellOutput.status !== "running" &&
                        (cellOutput.fromCache ||
                          cellOutput.runFingerprint !== currentFingerprint),
                    );
                    const dedupedOutput = cellOutput
                      ? deduplicateRunOutput(cellOutput, cellDiagnostics)
                      : null;
                    const hasRunErrors = Boolean(
                      cellOutput &&
                        (cellOutput.transportError !== null ||
                          cellOutput.diagnostics.some(
                            (d) => d.severity === "error",
                          ) ||
                          cellOutput.results.some((r) =>
                            r.diagnostics.some((d) => d.severity === "error"),
                          )),
                    );
                    const hasErrors =
                      !isMarkdown && (diagCounts.errors > 0 || hasRunErrors);
                    const showResultsPanel = hasCollapsibleCellOutput(
                      cellOutput,
                      cellDiagnostics,
                    );
                    const isRunDocumentFresh = Boolean(
                      dedupedOutput &&
                        !dedupedOutput.fromCache &&
                        dedupedOutput.documentSignature ===
                          currentDocumentSignature,
                    );
                    const isOutputCollapsed =
                      showResultsPanel && collapsedOutputCellIds.has(cell.id);
                    const isCommandMode = commandModeCellId === cell.id;
                    const isDeleteArmed = pendingDeleteCellId === cell.id;

                    const cellPlaceholder =
                      cell.kind === "datascript"
                        ? tab.kind === "scratchpad" && index === 0
                          ? scratchpadPlaceholder
                          : "from 'data/orders.csv' | take 100"
                        : "# Heading or notes…";

                    const showDropBefore =
                      dragState !== null &&
                      dragState.dropSlot === index &&
                      dragState.fromIndex !== index &&
                      dragState.fromIndex + 1 !== index;

                    const cellOverflowMenu = (
                      <Menu>
                        <MenuTrigger asChild>
                          <IconButton
                            aria-label={`More actions for cell ${index + 1}`}
                            data-testid="cell-more-button"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <Icon icon={MoreHorizontal} size={16} />
                          </IconButton>
                        </MenuTrigger>
                        <MenuContent align="end">
                          {!isMarkdown && (
                            <>
                              <MenuItem
                                icon={<Icon icon={Play} size={16} />}
                                shortcut={runCellKeys}
                                onSelect={() => onRunCell?.(tab.id, cell.id)}
                              >
                                Run cell
                              </MenuItem>
                              <MenuItem
                                icon={<Icon icon={StepForward} size={16} />}
                                shortcut={runStmtKeys}
                                onSelect={() =>
                                  onRunStatementAtCursor?.(tab.id, cell.id)
                                }
                              >
                                Run statement at cursor
                              </MenuItem>
                              <MenuItem
                                icon={<Icon icon={ListEnd} size={16} />}
                                onSelect={() =>
                                  onRunCellAndBelow?.(tab.id, cell.id)
                                }
                              >
                                Run cell &amp; below
                              </MenuItem>
                              {onToggleCollapseOutput && (
                                <MenuItem
                                  disabled={!showResultsPanel}
                                  icon={
                                    <Icon
                                      icon={
                                        isOutputCollapsed
                                          ? ChevronRight
                                          : ChevronDown
                                      }
                                      size={16}
                                    />
                                  }
                                  shortcut="o"
                                  data-testid="cell-menu-toggle-collapse-output"
                                  onSelect={() =>
                                    onToggleCollapseOutput(tab.id, cell.id)
                                  }
                                >
                                  {isOutputCollapsed
                                    ? "Expand output"
                                    : "Collapse output"}
                                </MenuItem>
                              )}
                              {onClearCellOutput && (
                                <MenuItem
                                  disabled={!cellOutput}
                                  icon={<Icon icon={X} size={16} />}
                                  onSelect={() =>
                                    onClearCellOutput(tab.id, cell.id)
                                  }
                                >
                                  Clear output
                                </MenuItem>
                              )}
                              <MenuSeparator />
                            </>
                          )}
                          <MenuItem
                            disabled={index === 0}
                            icon={<Icon icon={ArrowUp} size={16} />}
                            shortcut={moveUpKeys}
                            onSelect={() =>
                              onMoveCell(tab.id, index, index - 1)
                            }
                          >
                            Move cell up
                          </MenuItem>
                          <MenuItem
                            disabled={index === tab.cells.length - 1}
                            icon={<Icon icon={ArrowDown} size={16} />}
                            shortcut={moveDownKeys}
                            onSelect={() =>
                              onMoveCell(tab.id, index, index + 1)
                            }
                          >
                            Move cell down
                          </MenuItem>
                          <MenuSeparator />
                          <MenuItem
                            icon={<Icon icon={ArrowLeftRight} size={16} />}
                            shortcut={isMarkdown ? "y" : "m"}
                            onSelect={() =>
                              onConvertCellKind(tab.id, cell.id, otherKind)
                            }
                          >
                            Convert to {otherKindLabel}
                          </MenuItem>
                          <MenuItem
                            icon={<Icon icon={Plus} size={16} />}
                            shortcut="b"
                            onSelect={() =>
                              onAddCell(tab.id, "datascript", index)
                            }
                          >
                            Add DataScript cell below
                          </MenuItem>
                          <MenuItem
                            icon={<Icon icon={Plus} size={16} />}
                            onSelect={() =>
                              onAddCell(tab.id, "markdown", index)
                            }
                          >
                            Add Markdown cell below
                          </MenuItem>
                          <MenuSeparator />
                          <MenuItem
                            tone="danger"
                            icon={<Icon icon={Trash2} size={16} />}
                            shortcut={["d", "d"]}
                            onSelect={() => onDeleteCell(tab.id, cell.id)}
                          >
                            Delete cell
                          </MenuItem>
                        </MenuContent>
                      </Menu>
                    );

                    const kindSwitchButton = (
                      <Tooltip
                        content={`Switch to ${otherKindLabel} cell`}
                        side="top"
                      >
                        <button
                          type="button"
                          data-testid="cell-kind-switch"
                          aria-label={`Switch cell ${index + 1} to ${otherKindLabel}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onConvertCellKind(tab.id, cell.id, otherKind);
                          }}
                          className="h-6 px-1.5 rounded-sm font-sans text-[11px] font-medium leading-4 text-text-tertiary hover:text-text-primary hover:bg-fill-hover active:bg-fill-selected transition-colors duration-100 cursor-pointer"
                        >
                          {kindLabel}
                        </button>
                      </Tooltip>
                    );

                    return (
                      <div key={cell.id}>
                        {index > 0 && (
                          <InsertDivider
                            hiddenForDrag={dragState !== null}
                            positionLabel={`between cell ${index} and cell ${index + 1}`}
                            onAdd={(kind) =>
                              onAddCell(tab.id, kind, index - 1)
                            }
                          />
                        )}
                        {showDropBefore && <DropIndicatorLine />}

                        <article
                          ref={(el: HTMLDivElement | null) => {
                            if (el) {
                              cellNodeRefs.current.set(cell.id, el);
                            } else {
                              cellNodeRefs.current.delete(cell.id);
                            }
                          }}
                          tabIndex={
                            isFocused || (isMarkdown && !isMarkdownEditing)
                              ? 0
                              : -1
                          }
                          aria-label={`Cell ${index + 1}: ${kindLabel}`}
                          data-testid="notebook-cell"
                          data-cell-id={cell.id}
                          data-cell-kind={cell.kind}
                          data-cell-index={index}
                          data-cell-editing={
                            isMarkdown
                              ? isMarkdownEditing
                                ? "true"
                                : "false"
                              : "true"
                          }
                          data-command-mode={isCommandMode ? "true" : undefined}
                          data-delete-armed={isDeleteArmed ? "true" : undefined}
                          data-focused={isFocused ? "true" : undefined}
                          data-has-errors={hasErrors ? "true" : undefined}
                          data-dragging={isDragging ? "true" : undefined}
                          className={cn(
                            "group/cell relative grid grid-cols-[28px_minmax(0,1fr)] mb-4 rounded-md focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1",
                            isDragging && "opacity-50",
                          )}
                          onMouseDown={() => {
                            if (!isFocused) {
                              onFocusCell(tab.id, cell.id);
                            }
                          }}
                          onFocus={(e) => {
                            if (!isFocused) {
                              onFocusCell(tab.id, cell.id);
                            }
                            if (e.target === e.currentTarget) {
                              setCommandModeCellId(cell.id);
                            } else {
                              setCommandModeCellId((cur) =>
                                cur === cell.id ? null : cur,
                              );
                              if (pendingDeleteCellId === cell.id) {
                                clearDeleteChord();
                              }
                            }
                          }}
                          onBlur={(e) => {
                            if (e.target === e.currentTarget) {
                              setCommandModeCellId((cur) =>
                                cur === cell.id ? null : cur,
                              );
                              if (pendingDeleteCellId === cell.id) {
                                clearDeleteChord();
                              }
                            }
                          }}
                          onKeyDown={(e) => {
                            if (
                              e.target !== e.currentTarget ||
                              e.nativeEvent.isComposing ||
                              e.keyCode === 229
                            ) {
                              return;
                            }
                            const action = resolveCommandModeKey(e, {
                              deleteChordArmed: isDeleteArmed,
                              isMac: isMacPlatform(),
                            });
                            if (!action) {
                              return;
                            }
                            e.preventDefault();
                            if (action.type !== "arm_delete_chord") {
                              clearDeleteChord();
                            }

                            switch (action.type) {
                              case "select_next": {
                                const nextCell = tab.cells[index + 1];
                                if (nextCell) {
                                  onFocusCell(tab.id, nextCell.id);
                                  focusCellFrameNow(nextCell.id);
                                }
                                break;
                              }
                              case "select_prev": {
                                const prevCell = tab.cells[index - 1];
                                if (prevCell) {
                                  onFocusCell(tab.id, prevCell.id);
                                  focusCellFrameNow(prevCell.id);
                                }
                                break;
                              }
                              case "move_up": {
                                if (index > 0) {
                                  pendingFocusFrameCellIdRef.current = cell.id;
                                  onMoveCell(tab.id, index, index - 1);
                                  setLiveAnnouncement(
                                    `Moved cell to position ${index} of ${tab.cells.length}.`,
                                  );
                                }
                                break;
                              }
                              case "move_down": {
                                if (index < tab.cells.length - 1) {
                                  pendingFocusFrameCellIdRef.current = cell.id;
                                  onMoveCell(tab.id, index, index + 1);
                                  setLiveAnnouncement(
                                    `Moved cell to position ${index + 2} of ${tab.cells.length}.`,
                                  );
                                }
                                break;
                              }
                              case "enter_edit": {
                                if (isMarkdown && !isMarkdownEditing) {
                                  onSetCellEditing(tab.id, cell.id, true);
                                } else {
                                  const cm =
                                    e.currentTarget.querySelector<HTMLElement>(
                                      ".cm-content",
                                    );
                                  cm?.focus();
                                }
                                break;
                              }
                              case "run_cell": {
                                if (!isMarkdown) {
                                  onRunCell?.(tab.id, cell.id);
                                } else if (isMarkdownEditing) {
                                  onSetCellEditing(tab.id, cell.id, false);
                                }
                                break;
                              }
                              case "run_cell_and_advance": {
                                if (!isMarkdown) {
                                  onRunCell?.(tab.id, cell.id);
                                } else if (isMarkdownEditing) {
                                  onSetCellEditing(tab.id, cell.id, false);
                                }
                                handleAdvanceFromCell(index);
                                break;
                              }
                              case "run_statement_at_cursor": {
                                if (!isMarkdown) {
                                  onRunStatementAtCursor?.(tab.id, cell.id);
                                }
                                break;
                              }
                              case "insert_above": {
                                const newId = onAddCell(
                                  tab.id,
                                  "datascript",
                                  index - 1,
                                  { focusMode: "frame" },
                                );
                                if (typeof newId === "string") {
                                  pendingFocusFrameCellIdRef.current = newId;
                                  setLiveAnnouncement(
                                    "Inserted DataScript cell above.",
                                  );
                                }
                                break;
                              }
                              case "insert_below": {
                                const newId = onAddCell(
                                  tab.id,
                                  "datascript",
                                  index,
                                  { focusMode: "frame" },
                                );
                                if (typeof newId === "string") {
                                  pendingFocusFrameCellIdRef.current = newId;
                                  setLiveAnnouncement(
                                    "Inserted DataScript cell below.",
                                  );
                                }
                                break;
                              }
                              case "convert_to_markdown": {
                                if (cell.kind !== "markdown") {
                                  pendingFocusFrameCellIdRef.current = cell.id;
                                  onConvertCellKind(
                                    tab.id,
                                    cell.id,
                                    "markdown",
                                    { focusMode: "frame", editing: false },
                                  );
                                  setLiveAnnouncement(
                                    "Converted cell to Markdown.",
                                  );
                                }
                                break;
                              }
                              case "convert_to_datascript": {
                                if (cell.kind !== "datascript") {
                                  pendingFocusFrameCellIdRef.current = cell.id;
                                  onConvertCellKind(
                                    tab.id,
                                    cell.id,
                                    "datascript",
                                    { focusMode: "frame" },
                                  );
                                  setLiveAnnouncement(
                                    "Converted cell to DataScript.",
                                  );
                                }
                                break;
                              }
                              case "arm_delete_chord": {
                                clearDeleteChord();
                                setPendingDeleteCellId(cell.id);
                                setLiveAnnouncement(
                                  "Press d again to delete cell.",
                                );
                                deleteChordTimerRef.current = setTimeout(() => {
                                  deleteChordTimerRef.current = null;
                                  setPendingDeleteCellId(null);
                                }, DELETE_CHORD_TIMEOUT_MS);
                                break;
                              }
                              case "confirm_delete": {
                                const nextId = onDeleteCell(tab.id, cell.id);
                                setLiveAnnouncement("Deleted cell.");
                                if (typeof nextId === "string") {
                                  pendingFocusFrameCellIdRef.current = nextId;
                                } else {
                                  pendingFocusEmptyCanvasRef.current = true;
                                }
                                break;
                              }
                              case "cancel_delete_chord": {
                                break;
                              }
                              case "undo_structure": {
                                const res = onUndoCellStructure?.(tab.id);
                                if (res) {
                                  setLiveAnnouncement(res.announcement);
                                  if (res.focusCellId) {
                                    pendingFocusFrameCellIdRef.current =
                                      res.focusCellId;
                                  } else {
                                    pendingFocusEmptyCanvasRef.current = true;
                                  }
                                }
                                break;
                              }
                              case "cut_cell": {
                                const nextId = onCutCell?.(tab.id, cell.id);
                                setLiveAnnouncement("Cut cell.");
                                if (typeof nextId === "string") {
                                  pendingFocusFrameCellIdRef.current = nextId;
                                } else if (tab.cells.length === 1) {
                                  pendingFocusEmptyCanvasRef.current = true;
                                }
                                break;
                              }
                              case "copy_cell": {
                                const copiedKind = onCopyCell?.(
                                  tab.id,
                                  cell.id,
                                );
                                if (copiedKind) {
                                  setLiveAnnouncement(
                                    copiedKind === "markdown"
                                      ? "Copied Markdown cell."
                                      : "Copied DataScript cell.",
                                  );
                                }
                                break;
                              }
                              case "paste_cell": {
                                const pastedId = onPasteCell?.(tab.id, index, {
                                  focusMode: "frame",
                                });
                                if (pastedId) {
                                  pendingFocusFrameCellIdRef.current = pastedId;
                                  setLiveAnnouncement("Pasted cell below.");
                                }
                                break;
                              }
                              case "toggle_output_collapse": {
                                if (!isMarkdown && showResultsPanel) {
                                  onToggleCollapseOutput?.(tab.id, cell.id);
                                  setLiveAnnouncement(
                                    isOutputCollapsed
                                      ? "Expanded cell output."
                                      : "Collapsed cell output.",
                                  );
                                }
                                break;
                              }
                              case "open_shortcuts": {
                                onOpenShortcutsSheet?.();
                                break;
                              }
                            }
                          }}
                        >
                          {/* 28px quiet cell gutter with drag handle + Run-statement-at-cursor button */}
                          <div className="flex flex-col items-center pt-1 gap-1 select-none">
                            <Tooltip
                              content="Drag to reorder (or press ↑ / ↓)"
                              side="left"
                            >
                              <button
                                ref={(el) => {
                                  if (el) {
                                    dragHandleRefs.current.set(cell.id, el);
                                  } else {
                                    dragHandleRefs.current.delete(cell.id);
                                  }
                                }}
                                type="button"
                                data-testid="cell-drag-handle"
                                aria-label={`Reorder cell ${index + 1} (${kindLabel})`}
                                aria-roledescription="sortable cell handle"
                                onPointerDown={(e) =>
                                  handleDragHandlePointerDown(e, cell.id, index)
                                }
                                onKeyDown={(e) =>
                                  handleDragHandleKeyDown(
                                    e,
                                    cell.id,
                                    index,
                                    tab.cells.length,
                                  )
                                }
                                className={cn(
                                  "w-5 h-6 inline-grid place-items-center rounded-sm text-text-tertiary hover:text-text-primary hover:bg-fill-hover active:bg-fill-selected transition-opacity duration-100 touch-none",
                                  tab.cells.length > 1
                                    ? "cursor-grab active:cursor-grabbing"
                                    : "cursor-default",
                                  isFocused || isDragging
                                    ? "opacity-100"
                                    : "opacity-0 group-hover/cell:opacity-100 group-focus-within/cell:opacity-100 focus-visible:opacity-100",
                                )}
                              >
                                <Icon icon={GripVertical} size={16} />
                              </button>
                            </Tooltip>
                            {!isMarkdown && onRunStatementAtCursor && (
                              <Tooltip
                                content="Run statement at cursor"
                                shortcut={runStmtKeys}
                                side="left"
                              >
                                <button
                                  type="button"
                                  data-testid="cell-run-statement-button"
                                  aria-label={`Run statement at cursor in cell ${index + 1}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRunStatementAtCursor(tab.id, cell.id);
                                  }}
                                  className={cn(
                                    "w-5 h-6 inline-grid place-items-center rounded-sm text-text-tertiary hover:text-text-primary hover:bg-fill-hover active:bg-fill-selected transition-opacity duration-100 cursor-pointer",
                                    isFocused
                                      ? "opacity-100"
                                      : "opacity-0 group-hover/cell:opacity-100 group-focus-within/cell:opacity-100 focus-visible:opacity-100",
                                  )}
                                >
                                  <Icon icon={StepForward} size={12} />
                                </button>
                              </Tooltip>
                            )}
                          </div>

                          {/* Cell body */}
                          {isMarkdown ? (
                            <div
                              className={cn(
                                "relative min-w-0 rounded-md border transition-[border-color,background-color] duration-100 ease-ds",
                                isMarkdownEditing
                                  ? cn(
                                      "overflow-hidden bg-surface-raised",
                                      isFocused
                                        ? "border-border-strong"
                                        : "border-border-subtle group-hover/cell:border-border-default",
                                    )
                                  : cn(
                                      "bg-transparent",
                                      isCommandMode
                                        ? "border-border-strong"
                                        : isFocused
                                          ? "border-border-subtle"
                                          : "border-transparent group-hover/cell:border-border-subtle",
                                    ),
                              )}
                            >
                              {/* 2px accent bar while editing or in Command Mode on a focused Markdown cell */}
                              {(isMarkdownEditing || isCommandMode) &&
                                isFocused && (
                                  <span
                                    aria-hidden="true"
                                    className="absolute left-0 top-0 bottom-0 w-[2px] bg-accent pointer-events-none"
                                  />
                                )}
                              {isDeleteArmed && !isMarkdownEditing && (
                                <span
                                  data-testid="delete-chord-badge"
                                  className="absolute left-3 -top-3 z-10"
                                >
                                  <Badge variant="error">
                                    Press d again to delete
                                  </Badge>
                                </span>
                              )}

                              <MarkdownEditable
                                value={cell.text}
                                editing={isMarkdownEditing}
                                onEditingChange={(nextEditing) =>
                                  onSetCellEditing(tab.id, cell.id, nextEditing)
                                }
                                onChange={(nextText) =>
                                  onCellChange(tab.id, cell.id, nextText)
                                }
                                editorId={cell.id}
                                stateCache={editorStateCache}
                                ariaLabel={`Markdown cell ${index + 1}`}
                                placeholder={cellPlaceholder}
                                isFocused={isFocused}
                                onFocus={() => onFocusCell(tab.id, cell.id)}
                                onEscapeToView={() => focusCellFrame(cell.id)}
                                onRenderAndAdvance={() =>
                                  handleAdvanceFromCell(index)
                                }
                                registerHandle={onRegisterEditorHandle}
                                editHeaderLeading={
                                  isDeleteArmed ? (
                                    <Badge variant="error">
                                      <span data-testid="delete-chord-badge">
                                        Press d again to delete
                                      </span>
                                    </Badge>
                                  ) : undefined
                                }
                                editToolbarActions={
                                  <>
                                    {kindSwitchButton}
                                    <Tooltip content="Delete cell" side="top">
                                      <IconButton
                                        aria-label={`Delete cell ${index + 1}`}
                                        data-testid="delete-cell-button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onDeleteCell(tab.id, cell.id);
                                        }}
                                      >
                                        <Icon icon={Trash2} size={16} />
                                      </IconButton>
                                    </Tooltip>
                                    {cellOverflowMenu}
                                  </>
                                }
                                viewToolbarActions={
                                  <>
                                    <Tooltip content="Delete cell" side="top">
                                      <IconButton
                                        aria-label={`Delete cell ${index + 1}`}
                                        data-testid="delete-cell-button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onDeleteCell(tab.id, cell.id);
                                        }}
                                      >
                                        <Icon icon={Trash2} size={16} />
                                      </IconButton>
                                    </Tooltip>
                                    {cellOverflowMenu}
                                  </>
                                }
                              />
                            </div>
                          ) : (
                            /* DataScript cell card */
                            <div
                              className={cn(
                                "relative min-w-0 overflow-hidden rounded-md border bg-surface-raised transition-[border-color] duration-100 ease-ds",
                                hasErrors
                                  ? "border-error-border"
                                  : isFocused
                                    ? "border-border-strong"
                                    : "border-border-subtle group-hover/cell:border-border-default",
                              )}
                            >
                              {/* 2px accent bar clipped cleanly by the card's --r-md corners */}
                              {isFocused && (
                                <span
                                  aria-hidden="true"
                                  className="absolute left-0 top-0 bottom-0 w-[2px] bg-accent pointer-events-none"
                                />
                              )}

                              {/* 32px cell header (DESIGN.md §6: always-visible Play/Stop + status + quiet toolbar) */}
                              <div className="h-8 flex items-center gap-2 pl-1.5 pr-2">
                                <Tooltip
                                  content={isCellRunning ? "Stop" : "Run cell"}
                                  shortcut={
                                    isCellRunning ? stopKeys : runCellKeys
                                  }
                                  side="top"
                                >
                                  <button
                                    type="button"
                                    aria-label={
                                      isCellRunning
                                        ? `Stop cell ${index + 1}`
                                        : `Run cell ${index + 1}`
                                    }
                                    data-testid="cell-run-button"
                                    data-running={
                                      isCellRunning ? "true" : undefined
                                    }
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (isCellRunning) {
                                        onCancelRun?.(tab.id, cell.id);
                                      } else {
                                        onRunCell?.(tab.id, cell.id);
                                      }
                                    }}
                                    className={cn(
                                      "w-6 h-6 shrink-0 inline-grid place-items-center rounded-sm border transition-colors duration-100 cursor-pointer",
                                      isCellRunning || isFocused
                                        ? "text-accent border-accent bg-accent-fill hover:bg-accent-fill-strong"
                                        : "text-text-tertiary border-transparent group-hover/cell:text-text-primary group-hover/cell:border-border-default hover:bg-fill-hover",
                                    )}
                                  >
                                    <Icon
                                      icon={isCellRunning ? Square : Play}
                                      size={12}
                                    />
                                  </button>
                                </Tooltip>

                                {cellOutput && (
                                  <RunStatusSummary
                                    output={cellOutput}
                                    isStale={isCellStale}
                                  />
                                )}

                                {(diagCounts.errors > 0 ||
                                  diagCounts.warnings > 0) && (
                                  <DiagnosticStatusSummary
                                    diagnostics={cellDiagnostics}
                                  />
                                )}

                                {isDeleteArmed && (
                                  <Badge variant="error">
                                    <span data-testid="delete-chord-badge">
                                      Press d again to delete
                                    </span>
                                  </Badge>
                                )}

                                {!cellOutput &&
                                  !isDeleteArmed &&
                                  diagCounts.errors === 0 &&
                                  diagCounts.warnings === 0 && (
                                    <span
                                      className={cn(
                                        "font-sans text-[11px] font-medium leading-4 text-text-tertiary select-none transition-opacity duration-100",
                                        isFocused
                                          ? "opacity-0"
                                          : "opacity-100 group-hover/cell:opacity-0 group-focus-within/cell:opacity-0",
                                      )}
                                    >
                                      DataScript
                                    </span>
                                  )}

                                <span className="flex-1" />
                                <div
                                  className={cn(
                                    "flex items-center gap-0.5 transition-opacity duration-100",
                                    isFocused
                                      ? "opacity-100"
                                      : "opacity-0 group-hover/cell:opacity-100 group-focus-within/cell:opacity-100",
                                  )}
                                >
                                  {kindSwitchButton}
                                  <Tooltip content="Delete cell" side="top">
                                    <IconButton
                                      aria-label={`Delete cell ${index + 1}`}
                                      data-testid="delete-cell-button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onDeleteCell(tab.id, cell.id);
                                      }}
                                    >
                                      <Icon icon={Trash2} size={16} />
                                    </IconButton>
                                  </Tooltip>
                                  {cellOverflowMenu}
                                </div>
                              </div>

                              {/* DataScript CodeMirror 6 editor with syntax highlighting & lint squiggles */}
                              <CodeMirrorEditor
                                editorId={cell.id}
                                initialDoc={cell.text}
                                stateCache={editorStateCache}
                                diagnosticsCache={editorDiagnosticsCache}
                                ariaLabel={`DataScript cell ${index + 1}`}
                                language="datascript"
                                placeholder={cellPlaceholder}
                                diagnostics={cellDiagnostics}
                                onApplySuggestion={(suggestion) =>
                                  onApplyFix(tab.id, suggestion, index)
                                }
                                canApplySuggestion={canApplyFix}
                                ideProvider={getIdeProvider?.(tab.id, cell.id)}
                                onDocChange={(nextText) =>
                                  onCellChange(tab.id, cell.id, nextText)
                                }
                                onFocus={() => onFocusCell(tab.id, cell.id)}
                                onModEnter={() => {
                                  onRunCell?.(tab.id, cell.id);
                                  return true;
                                }}
                                onShiftEnter={() => {
                                  onRunCell?.(tab.id, cell.id);
                                  handleAdvanceFromCell(index);
                                  return true;
                                }}
                                onModAltEnter={() => {
                                  onRunStatementAtCursor?.(tab.id, cell.id);
                                  return true;
                                }}
                                onEscape={() => {
                                  focusCellFrame(cell.id);
                                  return true;
                                }}
                                registerHandle={onRegisterEditorHandle}
                              />

                              {/* Rustc / Claude-Code-style live-check diagnostic cards */}
                              {cellDiagnostics.length > 0 && (
                                <div
                                  data-testid="cell-diagnostics"
                                  className="px-3 pb-3 space-y-2"
                                >
                                  {cellDiagnostics.map((diag, diagIdx) => (
                                    <DiagnosticCard
                                      key={`${diag.code}-${diag.primary?.span.start ?? diagIdx}-${diagIdx}`}
                                      diagnostic={diag}
                                      cellText={
                                        checkState.checkedTextByCellId[
                                          cell.id
                                        ] ?? cell.text
                                      }
                                      cellIndex={index}
                                      isNotebook
                                      canApplyFix={canApplyFix}
                                      onApplyFix={(suggestion) =>
                                        onApplyFix(tab.id, suggestion, index)
                                      }
                                      onJumpToSpan={(span) =>
                                        onJumpToSpan(tab.id, span)
                                      }
                                    />
                                  ))}
                                </div>
                              )}

                              {/* Virtualized Arrow results grid, multi-statement sub-tabs & run diagnostics */}
                              {showResultsPanel &&
                                dedupedOutput &&
                                (isOutputCollapsed ? (
                                  <div
                                    data-testid="collapsed-output-bar"
                                    className="h-8 px-3 border-t border-border-subtle bg-surface-sunken flex items-center gap-2 text-[12px] leading-4 text-text-tertiary"
                                  >
                                    <button
                                      type="button"
                                      data-testid="expand-output-button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onToggleCollapseOutput?.(
                                          tab.id,
                                          cell.id,
                                        );
                                      }}
                                      className="inline-flex items-center gap-1.5 text-text-secondary hover:text-text-primary cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
                                    >
                                      <Icon icon={ChevronRight} size={12} />
                                      <span>Output collapsed</span>
                                    </button>
                                    {dedupedOutput.results.length === 1 && (
                                      <span className="font-mono tabular-nums text-text-tertiary">
                                        ·{" "}
                                        {formatRowCount(
                                          dedupedOutput.results[0]!.rows,
                                        )}
                                      </span>
                                    )}
                                    {dedupedOutput.results.length > 1 && (
                                      <span className="font-mono tabular-nums text-text-tertiary">
                                        · {dedupedOutput.results.length} results
                                      </span>
                                    )}
                                    <span className="ml-auto inline-flex items-center gap-1.5 font-sans text-[11px] text-text-tertiary">
                                      <span>Press</span>
                                      <Kbd>o</Kbd>
                                      <span>to expand</span>
                                    </span>
                                  </div>
                                ) : (
                                  <CellResultsView
                                    output={dedupedOutput}
                                    cellIndex={index}
                                    isNotebook
                                    workspaceRowLimit={workspaceRowLimit}
                                    canJumpFromRun={isRunDocumentFresh}
                                    canApplyFix={
                                      canApplyFix && isRunDocumentFresh
                                    }
                                    onApplyFix={(suggestion) =>
                                      onApplyFix(tab.id, suggestion, index)
                                    }
                                    onJumpToSpan={(span) =>
                                      onJumpToSpanFromRun
                                        ? onJumpToSpanFromRun(
                                            tab.id,
                                            span,
                                            dedupedOutput.documentSignature,
                                          )
                                        : onJumpToSpan(tab.id, span)
                                    }
                                    onSortInQuery={
                                      onSortInQuery && !isCellStale
                                        ? (stmtIdx, colName, dir) =>
                                            onSortInQuery(
                                              tab.id,
                                              cell.id,
                                              stmtIdx,
                                              colName,
                                              dir,
                                              dedupedOutput.cellTextSnapshot,
                                              dedupedOutput.mode,
                                              dedupedOutput.statementIndex,
                                            )
                                        : undefined
                                    }
                                    onVisualize={
                                      onVisualizeQuery && !isCellStale
                                        ? (stmtIdx, kind) =>
                                            onVisualizeQuery(
                                              tab.id,
                                              cell.id,
                                              stmtIdx,
                                              kind,
                                              dedupedOutput.cellTextSnapshot,
                                              dedupedOutput.mode,
                                              dedupedOutput.statementIndex,
                                            )
                                        : undefined
                                    }
                                    onInspectColumn={
                                      onInspectColumn
                                        ? (colName, stmtIdx, colIndex) =>
                                            onInspectColumn(
                                              tab.id,
                                              cell.id,
                                              stmtIdx,
                                              colName,
                                              colIndex,
                                            )
                                        : undefined
                                    }
                                    initialSubTabIndex={
                                      activeSubTabByTarget?.[cell.id] ?? 0
                                    }
                                    onActiveSubTabChange={
                                      onActiveSubTabChange
                                        ? (subTabIdx) =>
                                            onActiveSubTabChange(
                                              tab.id,
                                              cell.id,
                                              subTabIdx,
                                            )
                                        : undefined
                                    }
                                    onChangeRowLimit={onChangeRowLimit}
                                    exportFormats={exportFormats}
                                    isStale={isCellStale}
                                    isStatementExporting={
                                      cellExport
                                        ? (stmtIdx) =>
                                            cellExport.isExporting(
                                              dedupedOutput.runId,
                                              stmtIdx,
                                            )
                                        : undefined
                                    }
                                    getStatementExportError={
                                      cellExport
                                        ? (stmtIdx) =>
                                            cellExport.getExportError(
                                              dedupedOutput.runId,
                                              stmtIdx,
                                            )
                                        : undefined
                                    }
                                    getStatementExportFeedback={
                                      cellExport
                                        ? (stmtIdx) =>
                                            cellExport.getExportFeedback(
                                              dedupedOutput.runId,
                                              stmtIdx,
                                            )
                                        : undefined
                                    }
                                    onExportResult={
                                      cellExport
                                        ? (stmtIdx, fmt) => {
                                            void cellExport.exportStatement(
                                              dedupedOutput,
                                              stmtIdx,
                                              fmt,
                                            );
                                          }
                                        : undefined
                                    }
                                    onDismissExportError={
                                      cellExport
                                        ? (stmtIdx) =>
                                            cellExport.dismissExportError(
                                              dedupedOutput.runId,
                                              stmtIdx,
                                            )
                                        : undefined
                                    }
                                    onFullscreenChange={onGridFullscreenChange}
                                  />
                                ))}

                              {/* Subtle empty Scratchpad cell keycap footer hints (DESIGN.md §6, mock screen d) */}
                              {tab.kind === "scratchpad" &&
                                tab.cells.length === 1 &&
                                index === 0 &&
                                cell.text.trim().length === 0 &&
                                !showResultsPanel &&
                                cellDiagnostics.length === 0 && (
                                  <div
                                    data-testid="scratchpad-cell-hints"
                                    className="h-8 px-3 border-t border-border-subtle bg-surface-sunken flex items-center gap-4 select-none overflow-x-auto"
                                  >
                                    <KeyHint shortcut={runCellKeys} label="Run" />
                                    <KeyHint
                                      shortcut={shiftEnterKeys}
                                      label="Run and add cell"
                                    />
                                    <KeyHint
                                      shortcut={escKey}
                                      label="Command mode"
                                    />
                                  </div>
                                )}
                            </div>
                          )}
                        </article>
                      </div>
                    );
                  })}

                  {/* Drop indicator at the very bottom when dragging below the last cell */}
                  {dragState !== null &&
                    dragState.dropSlot === tab.cells.length &&
                    dragState.fromIndex !== tab.cells.length - 1 && (
                      <DropIndicatorLine />
                    )}

                  {/* Unattached diagnostics (if any) */}
                  {checkState.unattachedDiagnostics.length > 0 && (
                    <div
                      data-testid="unattached-diagnostics"
                      className="ml-7 mb-4 space-y-2"
                    >
                      {checkState.unattachedDiagnostics.map((diag, idx) => (
                        <DiagnosticCard
                          key={`${diag.code}-unattached-${idx}`}
                          diagnostic={diag}
                          cellText=""
                          cellIndex={null}
                          isNotebook
                          canApplyFix={canApplyFix}
                          onApplyFix={(suggestion) =>
                            onApplyFix(tab.id, suggestion)
                          }
                          onJumpToSpan={(span) => onJumpToSpan(tab.id, span)}
                        />
                      ))}
                    </div>
                  )}
                </>
              )}

              {/* Scratchpad Quick-Preview Strip (WEB_UI.md §2, DESIGN.md §6) */}
              {showQuickPreview && (
                <section
                  aria-label={`Data files in ${rootName}`}
                  data-testid="quick-preview-strip"
                  className="ml-7 mb-4 rounded-md border border-border-subtle bg-surface-base overflow-hidden"
                >
                  <div className="h-9 flex items-center gap-2 pl-3 pr-2 border-b border-border-subtle">
                    <span className="font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary">
                      Data files in {rootName}
                    </span>
                    <span className="text-[12px] leading-4 text-text-tertiary truncate">
                      · Preview inserts and runs{" "}
                      <code className="font-mono text-[12px]">
                        from &apos;…&apos; | take 100
                      </code>
                    </span>
                    <span className="flex-1" />
                    <Tooltip content="Dismiss" side="top">
                      <IconButton
                        aria-label="Dismiss quick preview"
                        data-testid="dismiss-quick-preview"
                        onClick={() => onDismissQuickPreview(tab.id)}
                      >
                        <Icon icon={X} size={16} />
                      </IconButton>
                    </Tooltip>
                  </div>
                  <div>
                    {workspaceDataFiles.map((file) => {
                      const { extension } = splitFileExtension(
                        file.name,
                        "data",
                      );
                      return (
                        <div
                          key={file.path}
                          data-testid={`quick-preview-row-${file.path}`}
                          className="h-9 grid grid-cols-[16px_minmax(0,1fr)_56px_72px_auto] items-center gap-3 pl-3 pr-2 border-b border-border-subtle last:border-b-0 hover:bg-fill-hover transition-colors duration-100"
                        >
                          <FileIcon
                            kind="data"
                            className="text-text-tertiary"
                          />
                          <Tooltip
                            content={file.path}
                            side="top"
                            align="start"
                          >
                            <span className="min-w-0 truncate font-mono text-[12px] leading-4 text-text-primary">
                              {file.path}
                            </span>
                          </Tooltip>
                          <span className="text-right">
                            {extension && <ExtLabel>{extension}</ExtLabel>}
                          </span>
                          <span className="font-mono text-[12px] leading-4 text-text-tertiary text-right tabular-nums">
                            {formatBytes(file.sizeBytes)}
                          </span>
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid={`preview-file-${file.path}`}
                            leadingIcon={<Icon icon={Eye} size={12} />}
                            onClick={() => onPreviewDataFile(file)}
                          >
                            Preview
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Bottom insert divider (always visible) */}
              {tab.cells.length > 0 && (
                <InsertDivider
                  alwaysVisible
                  hiddenForDrag={dragState !== null}
                  positionLabel="at end of notebook"
                  testIdPrefix="add-cell"
                  onAdd={(kind) => onAddCell(tab.id, kind)}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
