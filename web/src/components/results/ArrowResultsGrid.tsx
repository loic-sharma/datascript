import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChartArea,
  ChartBar,
  ChartColumn,
  ChartLine,
  ChartPie,
  ChartScatter,
  Check,
  ChevronDown,
  Copy,
  LayoutGrid,
  Maximize2,
  Minimize2,
  SlidersHorizontal,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { RenderKind, SchemaColumn } from "../../runtime/types.ts";
import { cn } from "../ui/cn.ts";
import {
  Badge,
  Button,
  Icon,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  NullBadge,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip,
  TypeGlyph,
} from "../ui/index.ts";
import {
  buildSortedRowIndices,
  formatRowAsTsv,
  formatRowCount,
  formatSortedTruncatedLabel,
  formatStoreCell,
  formatTableAsTsv,
  formatTruncationLabel,
  isNumericColumn,
  typeGlyphForColumn,
  type ArrowResultStore,
} from "./arrowFormat.ts";
import { ExportResultMenu } from "./ExportResultMenu.tsx";
import type { SortDirection } from "./sortInQuery.ts";
import { suggestRenderKinds } from "./visualizeQuery.ts";

const ROW_HEIGHT = 28;
const HEADER_HEIGHT = 32;
const GUTTER_WIDTH = 48;
const MIN_COL_WIDTH = 64;
const MAX_COL_WIDTH = 600;
const ROW_LIMIT_PRESETS = [100, 1_000, 5_000, 10_000, 50_000, 100_000] as const;

const VISUALIZE_KIND_ICONS: Record<Exclude<RenderKind, "table">, LucideIcon> = {
  timechart: ChartLine,
  linechart: ChartLine,
  areachart: ChartArea,
  columnchart: ChartColumn,
  barchart: ChartBar,
  piechart: ChartPie,
  scatterchart: ChartScatter,
  card: LayoutGrid,
};

export interface ClientSortState {
  readonly colIndex: number;
  readonly columnName: string;
  readonly direction: SortDirection;
}

export interface ArrowResultsGridProps {
  /** Decoded columnar Arrow batches and schema metadata. */
  store: ArrowResultStore;
  /**
   * Stable identity for the current run + statement (e.g. `${runId}:${statementIndex}`).
   * When this changes (new run, Sort in query re-run, or sub-tab switch), local sort and cell
   * selection reset while preserving resized column widths for matching schemas.
   */
  resultKey?: string;
  /** True while batches are still streaming from the engine. */
  streaming?: boolean;
  /** True when the run stopped at `rowLimit` with more rows available (`DS4060`, D-066). */
  truncated?: boolean;
  /** Actual `rowLimit` enforced by this run (used for dynamic truncation/sort labels, D-066). */
  rowLimit: number;
  /** Current workspace default `rowLimit` preference (for the row-limit picker in truncated footers). */
  workspaceRowLimit?: number;
  /** Optional title shown in fullscreen expand mode. */
  title?: string;
  /** Invoked when the user clicks **Sort in query** on a column header or truncation notice. */
  onSortInQuery?: (columnName: string, direction: SortDirection) => void;
  /**
   * Invoked when the user picks a chart kind from the quiet **Visualize (`| render`)** helper
   * on a plain table query (D-064, M4-03).
   */
  onVisualize?: (kind: Exclude<RenderKind, "table">) => void;
  /** Invoked when the user clicks a column's null indicator (`∅`) or **Inspect column**. */
  onInspectColumn?: (columnName: string, colIndex: number) => void;
  /** Invoked when the user changes the workspace default `rowLimit` preference (M4-02 carry-over). */
  onChangeRowLimit?: (nextLimit: number) => void;
  /** Formats advertised by `Runtime.capabilities.exportFormats` (M4-14, D-066). */
  exportFormats?: readonly string[];
  /** True while a full-result export `POST /api/export` request is in flight for this result. */
  exporting?: boolean;
  /** Brief status feedback shown in the footer when a download starts. */
  exportFeedback?: string | null;
  /** True when the cell or an upstream `let` has been edited since this result ran. */
  isStale?: boolean;
  /** Invoked when the user picks a format from the **Export full result** menu (M4-14). */
  onExport?: (format: string) => void;
  /** Optional export error panel rendered inside the grid fullscreen overlay as well. */
  exportErrorFooter?: ReactNode | ((closeFullscreen: () => void) => ReactNode);
  /** Notifies parent shells when the fullscreen overlay opens/closes (so global shortcuts pause). */
  onFullscreenChange?: (open: boolean) => void;
  /** When true, fills parent flex height without rendering its own fullscreen modal chrome. */
  embeddedFullscreen?: boolean;
  /** When true, expands the grid body to fill available vertical flex space (standalone panels). */
  fillHeight?: boolean;
  /** When true, hides the footer fullscreen button (e.g. when a parent bar owns fullscreen). */
  hideFullscreenButton?: boolean;
  className?: string;
}

function estimateInitialColumnWidth(col: SchemaColumn): number {
  const nameLen = col.name.length;
  // Reserve room for TypeGlyph (16px), null indicator (18px), column menu trigger (20px), and padding (24px).
  const base = Math.max(132, nameLen * 8 + 84);
  if (col.type === "datetime") {
    return Math.max(base, 204);
  }
  if (col.type === "guid") {
    return Math.max(base, 280);
  }
  if (col.type === "dynamic") {
    return Math.max(base, 240);
  }
  return Math.min(260, base);
}

type GridSelection =
  | { readonly kind: "cell"; readonly displayRow: number; readonly colIndex: number }
  | { readonly kind: "row"; readonly displayRow: number }
  | null;

interface GridBodyProps {
  store: ArrowResultStore;
  resultKey?: string;
  rowOrder: readonly number[] | null;
  colWidths: readonly number[];
  clientSort: ClientSortState | null;
  selection: GridSelection;
  streaming: boolean;
  fullscreen: boolean;
  onToggleClientSort: (colIndex: number) => void;
  onSetClientSort: (colIndex: number, direction: SortDirection | null) => void;
  onSortInQuery?: (columnName: string, direction: SortDirection) => void;
  onInspectColumn?: (columnName: string, colIndex: number) => void;
  onCopyText: (text: string, label: string) => void;
  onSelectCell: (displayRow: number, colIndex: number, copyText: string) => void;
  onSelectRow: (displayRow: number, logicalRow: number) => void;
  onStartResizeCol: (
    e: ReactPointerEvent<HTMLDivElement>,
    colIndex: number,
  ) => void;
  onResetColWidth: (colIndex: number) => void;
}

function VirtualizedGridBody({
  store,
  resultKey,
  rowOrder,
  colWidths,
  clientSort,
  selection,
  streaming,
  fullscreen,
  onToggleClientSort,
  onSetClientSort,
  onSortInQuery,
  onInspectColumn,
  onCopyText,
  onSelectCell,
  onSelectRow,
  onStartResizeCol,
  onResetColWidth,
}: GridBodyProps) {
  const scrollParentRef = useRef<HTMLDivElement | null>(null);
  const rowCount = rowOrder ? rowOrder.length : store.totalRows;
  const colCount = store.columns.length;

  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });

  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: colCount,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: (index) => colWidths[index] ?? 132,
    overscan: 4,
  });

  // Re-measure column offsets whenever a column is resized or schema changes.
  useEffect(() => {
    colVirtualizer.measure();
  }, [colWidths, colVirtualizer]);

  // Reset scroll position when switching results or sub-tabs.
  useEffect(() => {
    if (scrollParentRef.current) {
      scrollParentRef.current.scrollTop = 0;
    }
  }, [resultKey]);

  const handleGridKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c" && selection) {
      if (selection.displayRow >= rowCount) {
        return;
      }
      e.preventDefault();
      if (selection.kind === "cell") {
        const logicalRow = rowOrder
          ? rowOrder[selection.displayRow]!
          : selection.displayRow;
        const formatted = formatStoreCell(store, logicalRow, selection.colIndex);
        onCopyText(formatted.fullText, "Copied cell");
      } else {
        const logicalRow = rowOrder
          ? rowOrder[selection.displayRow]!
          : selection.displayRow;
        onCopyText(
          formatRowAsTsv(store, logicalRow),
          `Copied row ${selection.displayRow + 1}`,
        );
      }
    }
  };

  const virtualRows = rowVirtualizer.getVirtualItems();
  const virtualCols = colVirtualizer.getVirtualItems();
  const totalWidth = GUTTER_WIDTH + colVirtualizer.getTotalSize();
  const totalHeight = HEADER_HEIGHT + rowVirtualizer.getTotalSize();

  if (colCount === 0) {
    return (
      <div className="px-3 py-6 text-center text-[12px] leading-4 text-text-tertiary">
        {streaming ? "Running query…" : "Query returned no columns."}
      </div>
    );
  }

  return (
    <div
      ref={scrollParentRef}
      tabIndex={0}
      role="grid"
      aria-label="Query results"
      aria-rowcount={rowCount + 1}
      aria-colcount={colCount + 1}
      data-testid="results-grid-scroll"
      onKeyDown={handleGridKeyDown}
      className={cn(
        "relative overflow-auto border-t border-border-subtle bg-surface-raised outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]",
        fullscreen ? "flex-1 min-h-0" : "max-h-[320px]",
      )}
    >
      <div
        style={{
          width: `${totalWidth}px`,
          minWidth: "100%",
          height: `${Math.max(totalHeight, HEADER_HEIGHT + (rowCount === 0 ? 56 : 0))}px`,
          position: "relative",
        }}
      >
        {/* Sticky 32px column header row */}
        <div
          role="row"
          aria-rowindex={1}
          style={{
            position: "sticky",
            top: 0,
            zIndex: 20,
            height: `${HEADER_HEIGHT}px`,
            width: `${totalWidth}px`,
            minWidth: "100%",
          }}
          className="bg-surface-grid-header border-b border-border-subtle"
        >
          {/* Sticky top-left row-index corner */}
          <div
            role="columnheader"
            aria-colindex={1}
            style={{
              position: "sticky",
              left: 0,
              zIndex: 30,
              width: `${GUTTER_WIDTH}px`,
              height: `${HEADER_HEIGHT}px`,
            }}
            className="bg-surface-grid-header border-r border-border-subtle"
          >
            <span className="sr-only">Row number</span>
          </div>

          {/* Virtualized column headers */}
          {virtualCols.map((vCol) => {
            const colIndex = vCol.index;
            const col = store.columns[colIndex]!;
            const arrowField = store.arrowFields[colIndex];
            const glyph = typeGlyphForColumn(col, arrowField);
            const hasNulls = store.hasNullByCol[colIndex] ?? false;
            const isSorted = clientSort?.colIndex === colIndex;
            const sortDir = isSorted ? clientSort.direction : null;
            const typeTooltip = col.arrowType
              ? `${col.name}: ${col.type} (arrow: ${col.arrowType})`
              : `${col.name}: ${col.type}`;

            return (
              <div
                key={vCol.key}
                role="columnheader"
                aria-colindex={colIndex + 2}
                aria-sort={
                  sortDir === "asc"
                    ? "ascending"
                    : sortDir === "desc"
                      ? "descending"
                      : "none"
                }
                data-testid={`grid-col-header-${col.name}`}
                data-col-name={col.name}
                data-sort-dir={sortDir ?? undefined}
                style={{
                  position: "absolute",
                  top: 0,
                  left: `${GUTTER_WIDTH + vCol.start}px`,
                  width: `${vCol.size}px`,
                  height: `${HEADER_HEIGHT}px`,
                }}
                className={cn(
                  "group/colhdr flex items-center gap-1 px-2 border-r border-border-subtle bg-surface-grid-header select-none",
                  isSorted && "shadow-[inset_0_-2px_0_var(--accent)]",
                )}
              >
                <Tooltip content={typeTooltip} side="top">
                  <button
                    type="button"
                    data-testid={`grid-col-sort-${col.name}`}
                    onClick={() => onToggleClientSort(colIndex)}
                    className="flex-1 min-w-0 h-6 flex items-center gap-1.5 text-left rounded-sm hover:bg-fill-hover active:bg-fill-selected px-1 -mx-1 transition-colors duration-100 cursor-pointer"
                  >
                    <TypeGlyph glyph={glyph} className="shrink-0" />
                    <span className="flex-1 min-w-0 truncate font-sans text-[12px] font-medium leading-4 text-text-primary">
                      {col.name}
                    </span>
                    {sortDir === "asc" && (
                      <Icon
                        icon={ArrowUp}
                        size={12}
                        className="shrink-0 text-accent"
                      />
                    )}
                    {sortDir === "desc" && (
                      <Icon
                        icon={ArrowDown}
                        size={12}
                        className="shrink-0 text-accent"
                      />
                    )}
                  </button>
                </Tooltip>

                {/* Subtle null indicator; clicking opens right-hand inspector/profiler */}
                {hasNulls && (
                  <Tooltip
                    content={`Column \`${col.name}\` contains NULL values — inspect column`}
                    side="top"
                  >
                    <button
                      type="button"
                      aria-label={`Inspect nulls in ${col.name}`}
                      data-testid={`grid-col-null-${col.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onInspectColumn?.(col.name, colIndex);
                      }}
                      className="shrink-0 h-5 px-1 rounded-sm font-mono text-[11px] leading-4 text-text-tertiary hover:text-text-primary hover:bg-fill-hover active:bg-fill-selected transition-colors duration-100 cursor-pointer"
                    >
                      ∅
                    </button>
                  </Tooltip>
                )}

                {/* Column header overflow menu (Sort in query, local sort, inspect, copy name) */}
                <Menu>
                  <MenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={`Column actions for ${col.name}`}
                      data-testid={`grid-col-menu-${col.name}`}
                      onClick={(e) => e.stopPropagation()}
                      className="shrink-0 w-5 h-5 inline-grid place-items-center rounded-sm text-text-tertiary hover:text-text-primary hover:bg-fill-hover active:bg-fill-selected opacity-0 group-hover/colhdr:opacity-100 group-focus-within/colhdr:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 transition-opacity duration-100 cursor-pointer"
                    >
                      <Icon icon={ChevronDown} size={12} />
                    </button>
                  </MenuTrigger>
                  <MenuContent align="end">
                    <MenuItem
                      icon={<Icon icon={ArrowUp} size={16} />}
                      onSelect={() => onSetClientSort(colIndex, "asc")}
                    >
                      Sort ascending (loaded)
                    </MenuItem>
                    <MenuItem
                      icon={<Icon icon={ArrowDown} size={16} />}
                      onSelect={() => onSetClientSort(colIndex, "desc")}
                    >
                      Sort descending (loaded)
                    </MenuItem>
                    {isSorted && (
                      <MenuItem
                        icon={<Icon icon={X} size={16} />}
                        onSelect={() => onSetClientSort(colIndex, null)}
                      >
                        Clear local sort
                      </MenuItem>
                    )}
                    {onSortInQuery && (
                      <>
                        <MenuSeparator />
                        <MenuItem
                          icon={<Icon icon={ArrowUpDown} size={16} />}
                          onSelect={() => onSortInQuery(col.name, "desc")}
                        >
                          Sort in query (desc)
                        </MenuItem>
                        <MenuItem
                          icon={<Icon icon={ArrowUpDown} size={16} />}
                          onSelect={() => onSortInQuery(col.name, "asc")}
                        >
                          Sort in query (asc)
                        </MenuItem>
                      </>
                    )}
                    <MenuSeparator />
                    {onInspectColumn && (
                      <MenuItem
                        icon={<Icon icon={SlidersHorizontal} size={16} />}
                        onSelect={() => onInspectColumn(col.name, colIndex)}
                      >
                        Inspect column
                      </MenuItem>
                    )}
                    <MenuItem
                      icon={<Icon icon={Copy} size={16} />}
                      onSelect={() =>
                        onCopyText(col.name, `Copied column "${col.name}"`)
                      }
                    >
                      Copy column name
                    </MenuItem>
                  </MenuContent>
                </Menu>

                {/* Column resize drag handle */}
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`Resize column ${col.name}`}
                  data-testid={`grid-col-resize-${col.name}`}
                  onPointerDown={(e) => onStartResizeCol(e, colIndex)}
                  onDoubleClick={() => onResetColWidth(colIndex)}
                  className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-accent/60 active:bg-accent transition-colors duration-100"
                />
              </div>
            );
          })}
        </div>

        {/* Empty rows message (schema present, 0 rows) */}
        {rowCount === 0 && (
          <div
            data-testid="grid-empty-rows"
            style={{
              position: "absolute",
              top: `${HEADER_HEIGHT}px`,
              left: 0,
              right: 0,
              height: "56px",
            }}
            className="flex items-center justify-center font-sans text-[12px] leading-4 text-text-tertiary"
          >
            {streaming ? "Running query…" : "0 rows returned"}
          </div>
        )}

        {/* Virtualized rows */}
        {virtualRows.map((vRow) => {
          const displayRow = vRow.index;
          const logicalRow = rowOrder ? rowOrder[displayRow]! : displayRow;
          const isRowSelected =
            selection?.kind === "row" && selection.displayRow === displayRow;

          return (
            <div
              key={vRow.key}
              role="row"
              aria-rowindex={displayRow + 2}
              data-testid="grid-row"
              data-row-index={displayRow}
              style={{
                position: "absolute",
                top: `${HEADER_HEIGHT + vRow.start}px`,
                left: 0,
                width: `${totalWidth}px`,
                minWidth: "100%",
                height: `${ROW_HEIGHT}px`,
              }}
              className={cn(
                "group/row hover:bg-fill-hover",
                isRowSelected && "bg-accent-fill",
              )}
            >
              {/* Sticky left row index gutter (opaque backing prevents horizontally scrolled cells bleeding through) */}
              <div
                role="rowheader"
                aria-colindex={1}
                style={{
                  position: "sticky",
                  left: 0,
                  zIndex: 10,
                  width: `${GUTTER_WIDTH}px`,
                  height: `${ROW_HEIGHT}px`,
                }}
                className="bg-surface-raised border-r border-b border-border-subtle"
              >
                <button
                  type="button"
                  aria-label={`Copy row ${displayRow + 1}`}
                  data-testid="grid-row-number"
                  onClick={() => onSelectRow(displayRow, logicalRow)}
                  className={cn(
                    "w-full h-full block px-2 text-right font-mono text-[12px] leading-[28px] tabular-nums text-text-disabled hover:text-text-primary hover:bg-fill-hover active:bg-fill-selected transition-colors duration-100 cursor-pointer",
                    isRowSelected && "text-text-primary bg-accent-fill",
                  )}
                >
                  {displayRow + 1}
                </button>
              </div>

              {/* Virtualized row cells */}
              {virtualCols.map((vCol) => {
                const colIndex = vCol.index;
                const col = store.columns[colIndex]!;
                const arrowField = store.arrowFields[colIndex];
                const numeric = isNumericColumn(col, arrowField);
                const formatted = formatStoreCell(store, logicalRow, colIndex);
                const isCellSelected =
                  selection?.kind === "cell" &&
                  selection.displayRow === displayRow &&
                  selection.colIndex === colIndex;

                return (
                  <div
                    key={vCol.key}
                    role="gridcell"
                    aria-colindex={colIndex + 2}
                    data-testid="grid-cell"
                    data-col-name={col.name}
                    data-selected={isCellSelected ? "true" : undefined}
                    data-null={formatted.isNull ? "true" : undefined}
                    data-collapsed={formatted.collapsed ? "true" : undefined}
                    title={
                      formatted.isNull
                        ? "NULL"
                        : formatted.fullText.length > 0
                          ? formatted.fullText
                          : undefined
                    }
                    onClick={() =>
                      onSelectCell(displayRow, colIndex, formatted.fullText)
                    }
                    style={{
                      position: "absolute",
                      top: 0,
                      left: `${GUTTER_WIDTH + vCol.start}px`,
                      width: `${vCol.size}px`,
                      height: `${ROW_HEIGHT}px`,
                    }}
                    className={cn(
                      "px-2 border-r border-b border-border-subtle font-mono text-[12px] leading-[28px] tabular-nums text-text-primary whitespace-nowrap overflow-hidden text-ellipsis cursor-pointer select-text",
                      numeric && "text-right",
                      isCellSelected &&
                        "bg-accent-fill shadow-[inset_0_0_0_1px_var(--accent)]",
                    )}
                  >
                    {formatted.isNull ? <NullBadge /> : formatted.display}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Decoupled, 2D-virtualized Apache Arrow results grid (`web/src/components/results/`, reused
 * directly by VS Code's M3-06 results panel; WEB_UI.md §4.2, DESIGN.md §6, D-066).
 */
export function ArrowResultsGrid({
  store,
  resultKey,
  streaming = false,
  truncated = false,
  rowLimit,
  workspaceRowLimit,
  title,
  onSortInQuery,
  onVisualize,
  onInspectColumn,
  onChangeRowLimit,
  exportFormats,
  exporting = false,
  exportFeedback = null,
  isStale = false,
  onExport,
  exportErrorFooter,
  onFullscreenChange,
  embeddedFullscreen = false,
  fillHeight = false,
  hideFullscreenButton = false,
  className,
}: ArrowResultsGridProps) {
  const [clientSort, setClientSort] = useState<ClientSortState | null>(null);
  const [selection, setSelection] = useState<GridSelection>(null);
  const [fullscreen, setFullscreenState] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [copiedTable, setCopiedTable] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const lastReportedFullscreenRef = useRef(false);
  const onFullscreenChangeRef = useRef(onFullscreenChange);
  onFullscreenChangeRef.current = onFullscreenChange;

  const setFullscreen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setFullscreenState(next);
    },
    [],
  );

  // Notify parent outside state updaters (React StrictMode-safe so parents can update state).
  useEffect(() => {
    if (lastReportedFullscreenRef.current !== fullscreen) {
      lastReportedFullscreenRef.current = fullscreen;
      onFullscreenChangeRef.current?.(fullscreen);
    }
  }, [fullscreen]);

  useEffect(() => {
    return () => {
      if (lastReportedFullscreenRef.current) {
        lastReportedFullscreenRef.current = false;
        onFullscreenChangeRef.current?.(false);
      }
    };
  }, []);

  // Reset local sort and cell selection whenever the run or result sub-tab changes
  // (e.g. after "Sort in query" re-runs with the same schema, or switching sub-tabs).
  const prevResultKeyRef = useRef(resultKey);
  useEffect(() => {
    if (prevResultKeyRef.current !== resultKey) {
      prevResultKeyRef.current = resultKey;
      setClientSort(null);
      setSelection(null);
    }
  }, [resultKey]);

  // Per-column widths, reset cleanly when the column list signature changes.
  const colSignature = useMemo(
    () => store.columns.map((c) => `${c.name}:${c.type}`).join("\0"),
    [store.columns],
  );
  const [colWidths, setColWidths] = useState<number[]>(() =>
    store.columns.map(estimateInitialColumnWidth),
  );
  const prevColSigRef = useRef(colSignature);
  useEffect(() => {
    if (prevColSigRef.current !== colSignature) {
      prevColSigRef.current = colSignature;
      setColWidths(store.columns.map(estimateInitialColumnWidth));
      setClientSort(null);
      setSelection(null);
    }
  }, [colSignature, store.columns]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Close fullscreen overlay on Escape (bubble phase so Radix menus/selects inside fullscreen
  // consume Escape first and close only the popup without exiting fullscreen).
  useEffect(() => {
    if (!fullscreen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, false);
    return () => window.removeEventListener("keydown", onKeyDown, false);
  }, [fullscreen, setFullscreen]);

  const showCopyFeedback = useCallback((label: string, isTable = false) => {
    setCopyFeedback(label);
    if (isTable) {
      setCopiedTable(true);
    }
    if (copyTimerRef.current !== undefined) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopyFeedback(null);
      setCopiedTable(false);
    }, 1_800);
  }, []);

  const copyText = useCallback(
    (text: string, label: string, isTable = false) => {
      const fallbackCopy = () => {
        if (typeof document === "undefined") {
          return false;
        }
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        textarea.style.pointerEvents = "none";
        document.body.appendChild(textarea);
        textarea.select();
        let ok = false;
        try {
          ok = document.execCommand("copy");
        } catch {
          ok = false;
        } finally {
          document.body.removeChild(textarea);
        }
        return ok;
      };

      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(
          () => showCopyFeedback(label, isTable),
          () => {
            if (fallbackCopy()) {
              showCopyFeedback(label, isTable);
            }
          },
        );
      } else if (fallbackCopy()) {
        showCopyFeedback(label, isTable);
      }
    },
    [showCopyFeedback],
  );

  // Client-side sort permutation array (null when unsorted).
  const rowOrder = useMemo<number[] | null>(() => {
    if (!clientSort || clientSort.colIndex >= store.columns.length) {
      return null;
    }
    return buildSortedRowIndices(
      store,
      clientSort.colIndex,
      clientSort.direction,
    );
  }, [store, clientSort]);

  const handleToggleClientSort = useCallback(
    (colIndex: number) => {
      const col = store.columns[colIndex];
      if (!col) {
        return;
      }
      setClientSort((prev) => {
        if (!prev || prev.colIndex !== colIndex) {
          return { colIndex, columnName: col.name, direction: "asc" };
        }
        if (prev.direction === "asc") {
          return { colIndex, columnName: col.name, direction: "desc" };
        }
        return null;
      });
    },
    [store.columns],
  );

  const handleSetClientSort = useCallback(
    (colIndex: number, direction: SortDirection | null) => {
      if (direction === null) {
        setClientSort(null);
        return;
      }
      const col = store.columns[colIndex];
      if (!col) {
        return;
      }
      setClientSort({ colIndex, columnName: col.name, direction });
    },
    [store.columns],
  );

  const handleSelectCell = useCallback(
    (displayRow: number, colIndex: number, fullText: string) => {
      setSelection({ kind: "cell", displayRow, colIndex });
      // Do not overwrite clipboard if the user drag-selected a substring inside the cell.
      const activeSelection =
        typeof window !== "undefined" ? window.getSelection()?.toString() : "";
      if (activeSelection && activeSelection.length > 0) {
        return;
      }
      copyText(fullText, "Copied cell");
    },
    [copyText],
  );

  const handleSelectRow = useCallback(
    (displayRow: number, logicalRow: number) => {
      setSelection({ kind: "row", displayRow });
      copyText(formatRowAsTsv(store, logicalRow), `Copied row ${displayRow + 1}`);
    },
    [copyText, store],
  );

  // Column pointer-drag resizing.
  const colWidthsRef = useRef(colWidths);
  colWidthsRef.current = colWidths;
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const handleStartResizeCol = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, colIndex: number) => {
      if (e.button !== 0) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      resizeCleanupRef.current?.();

      const startX = e.clientX;
      const startWidth = colWidthsRef.current[colIndex] ?? 128;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      const onMove = (moveEvent: PointerEvent) => {
        const nextWidth = Math.max(
          MIN_COL_WIDTH,
          Math.min(MAX_COL_WIDTH, Math.round(startWidth + (moveEvent.clientX - startX))),
        );
        setColWidths((prev) => {
          if (prev[colIndex] === nextWidth) {
            return prev;
          }
          const copy = [...prev];
          copy[colIndex] = nextWidth;
          return copy;
        });
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        resizeCleanupRef.current = null;
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      resizeCleanupRef.current = finish;
    },
    [],
  );

  const handleResetColWidth = useCallback(
    (colIndex: number) => {
      const col = store.columns[colIndex];
      if (!col) {
        return;
      }
      const nextWidth = estimateInitialColumnWidth(col);
      setColWidths((prev) => {
        const copy = [...prev];
        copy[colIndex] = nextWidth;
        return copy;
      });
    },
    [store.columns],
  );

  const effectiveLimitOption = workspaceRowLimit ?? rowLimit;
  const rowLimitOptions = useMemo(() => {
    const set = new Set<number>(ROW_LIMIT_PRESETS);
    if (effectiveLimitOption > 0) {
      set.add(effectiveLimitOption);
    }
    return [...set].sort((a, b) => a - b);
  }, [effectiveLimitOption]);

  const visualizeOptions = useMemo(
    () =>
      onVisualize ? suggestRenderKinds(store.columns, store.totalRows) : [],
    [onVisualize, store.columns, store.totalRows],
  );

  const footerBar = (isFullscreenView: boolean) => (
    <div
      data-testid="results-grid-footer"
      className="min-h-8 shrink-0 flex flex-wrap items-center gap-2 pl-3 pr-2 py-1 border-t border-border-subtle bg-surface-raised text-[12px] leading-4 text-text-tertiary"
    >
      {truncated ? (
        <span
          data-testid="truncation-notice"
          className="inline-flex items-center gap-2 font-mono tabular-nums text-text-secondary"
        >
          <span>{formatTruncationLabel(rowLimit)}</span>
          <span className="text-text-tertiary">·</span>
          <span className="text-info">truncated</span>
        </span>
      ) : (
        <span className="font-mono tabular-nums">
          {formatRowCount(store.totalRows)} · {store.columns.length}{" "}
          {store.columns.length === 1 ? "column" : "columns"}
        </span>
      )}

      {clientSort && truncated && (
        <Badge variant="warning" className="font-mono">
          <span data-testid="sorted-truncated-label">
            {formatSortedTruncatedLabel(rowLimit)}
          </span>
        </Badge>
      )}

      {clientSort && onSortInQuery && (
        <Button
          variant={truncated ? "secondary" : "ghost"}
          size="sm"
          data-testid="sort-in-query-button"
          leadingIcon={<Icon icon={ArrowUpDown} size={12} />}
          onClick={() => onSortInQuery(clientSort.columnName, clientSort.direction)}
        >
          Sort in query
        </Button>
      )}

      {copyFeedback && (
        <span
          data-testid="grid-copy-feedback"
          className="font-sans text-[12px] text-success"
        >
          {copyFeedback}
        </span>
      )}

      {!copyFeedback && exportFeedback && (
        <span
          data-testid="grid-export-feedback"
          className="font-sans text-[12px] text-success"
        >
          {exportFeedback}
        </span>
      )}

      <span className="flex-1" />

      {/* Quiet Visualize (`| render`) helper for non-empty plain table queries (D-064, M4-03) */}
      {onVisualize && store.totalRows > 0 && visualizeOptions.length > 0 && (
        <Menu>
          <MenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              data-testid="visualize-button"
              leadingIcon={<Icon icon={ChartLine} size={12} />}
              className="text-text-tertiary hover:text-text-primary"
            >
              Visualize
            </Button>
          </MenuTrigger>
          <MenuContent align="end">
            {visualizeOptions.map((opt) => (
              <MenuItem
                key={opt.kind}
                data-testid={`visualize-option-${opt.kind}`}
                icon={<Icon icon={VISUALIZE_KIND_ICONS[opt.kind]} size={16} />}
                shortcut={`| render ${opt.kind}`}
                shortcutAsKbd={false}
                shortcutClassName="font-mono"
                onSelect={() => onVisualize(opt.kind)}
              >
                {opt.recommended ? `${opt.label} (recommended)` : opt.label}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      )}

      {/* Workspace row_limit preference picker next to truncated results (M4-02 carry-over, WEB_UI.md §3) */}
      {truncated && onChangeRowLimit && (
        <div
          data-testid="row-limit-control"
          className="inline-flex items-center gap-1.5"
        >
          <span className="font-sans text-[11px] text-text-tertiary whitespace-nowrap">
            Row limit
          </span>
          <Select
            value={String(effectiveLimitOption)}
            onValueChange={(val) => {
              const parsed = Number(val);
              if (Number.isInteger(parsed) && parsed >= 1) {
                onChangeRowLimit(parsed);
              }
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label="Workspace row limit"
              data-testid="row-limit-select"
              className="w-[96px] font-mono text-[12px] tabular-nums"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              {rowLimitOptions.map((opt) => (
                <SelectItem
                  key={opt}
                  value={String(opt)}
                  className="font-mono tabular-nums"
                >
                  {opt.toLocaleString("en-US")}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {/* Streaming Export full result menu (M4-14, D-066) */}
      {onExport && exportFormats && exportFormats.length > 0 && (
        <ExportResultMenu
          formats={exportFormats}
          truncated={truncated}
          isStale={isStale}
          exporting={exporting}
          disabled={streaming}
          onSelectFormat={onExport}
        />
      )}

      <Tooltip content="Copy table (TSV)" side="top">
        <IconButton
          aria-label="Copy table as TSV"
          data-testid="copy-table-button"
          onClick={() =>
            copyText(formatTableAsTsv(store, rowOrder), "Copied table", true)
          }
        >
          <Icon icon={copiedTable ? Check : Copy} size={16} />
        </IconButton>
      </Tooltip>

      {!embeddedFullscreen && !hideFullscreenButton && (
        <Tooltip
          content={isFullscreenView ? "Exit fullscreen" : "Expand fullscreen"}
          shortcut={isFullscreenView ? "Esc" : undefined}
          side="top"
        >
          <IconButton
            aria-label={isFullscreenView ? "Exit fullscreen" : "Expand fullscreen"}
            data-testid={
              isFullscreenView ? "grid-exit-fullscreen" : "grid-expand-fullscreen"
            }
            onClick={() => setFullscreen((v) => !v)}
          >
            <Icon icon={isFullscreenView ? Minimize2 : Maximize2} size={16} />
          </IconButton>
        </Tooltip>
      )}
    </div>
  );

  const bodyProps: Omit<GridBodyProps, "fullscreen"> = {
    store,
    resultKey,
    rowOrder,
    colWidths,
    clientSort,
    selection,
    streaming,
    onToggleClientSort: handleToggleClientSort,
    onSetClientSort: handleSetClientSort,
    onSortInQuery,
    onInspectColumn,
    onCopyText: copyText,
    onSelectCell: handleSelectCell,
    onSelectRow: handleSelectRow,
    onStartResizeCol: handleStartResizeCol,
    onResetColWidth: handleResetColWidth,
  };

  const expandBody = embeddedFullscreen || fillHeight;

  return (
    <div
      data-testid="arrow-results-grid"
      className={cn(
        "min-w-0",
        expandBody && "flex-1 min-h-0 flex flex-col",
        !embeddedFullscreen && fillHeight && "min-h-[160px]",
        className,
      )}
    >
      {fullscreen && !embeddedFullscreen ? (
        <div className="px-3 py-6 text-center font-sans text-[12px] leading-4 text-text-tertiary border-t border-border-subtle">
          Viewing results in fullscreen…
        </div>
      ) : (
        <>
          <VirtualizedGridBody {...bodyProps} fullscreen={expandBody} />
          {footerBar(embeddedFullscreen)}
        </>
      )}

      {/* Fullscreen expand overlay */}
      {fullscreen && !embeddedFullscreen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={title ? `${title} — Fullscreen results` : "Fullscreen results"}
          data-testid="grid-fullscreen-overlay"
          className="fixed inset-0 z-50 flex flex-col bg-surface-base text-text-primary"
        >
          <div className="h-10 shrink-0 flex items-center gap-2 pl-4 pr-2 bg-surface-sunken border-b border-border-subtle">
            <span className="font-sans text-[13px] font-semibold leading-5 text-text-primary truncate">
              {title || "Query results"}
            </span>
            <span className="font-mono text-[12px] leading-4 text-text-tertiary tabular-nums">
              {formatRowCount(store.totalRows)} · {store.columns.length}{" "}
              {store.columns.length === 1 ? "column" : "columns"}
            </span>
            <span className="flex-1" />
            <Tooltip content="Exit fullscreen" shortcut="Esc" side="bottom" align="end">
              <IconButton
                aria-label="Close fullscreen results"
                data-testid="grid-close-fullscreen"
                onClick={() => setFullscreen(false)}
              >
                <Icon icon={X} size={16} />
              </IconButton>
            </Tooltip>
          </div>
          <VirtualizedGridBody
            {...bodyProps}
            onInspectColumn={
              onInspectColumn
                ? (colName, colIndex) => {
                    setFullscreen(false);
                    onInspectColumn(colName, colIndex);
                  }
                : undefined
            }
            fullscreen
          />
          {footerBar(true)}
          {typeof exportErrorFooter === "function"
            ? exportErrorFooter(() => setFullscreen(false))
            : exportErrorFooter}
        </div>
      )}
    </div>
  );
}
