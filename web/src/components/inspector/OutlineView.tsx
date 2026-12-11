import {
  BarChart3,
  Braces,
  CircleAlert,
  Code2,
  Hash,
  ListTree,
  Loader2,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cn } from "../ui/cn.ts";
import {
  Banner,
  Button,
  EmptyState,
  Icon,
  TextInput,
  Tooltip,
} from "../ui/index.ts";
import type {
  NotebookCellOutlineItem,
  NotebookHeadingOutlineItem,
  NotebookOutlineItem,
  ScriptOutlineItem,
} from "./notebookOutline.ts";

export interface OutlineViewProps {
  /** Stable key identifying the active tab (resets search filter on tab switch). */
  readonly tabKey: string;
  /** `"notebook"` renders notebook headings & cells; `"markdown"` renders Markdown file headings; `"script"` / `"data"` renders statements; `"text"` shows plain-text empty state. */
  readonly mode: "notebook" | "script" | "data" | "text" | "markdown";
  /** Notebook or Markdown file outline items (used when `mode === "notebook"` or `"markdown"`). */
  readonly notebookItems: readonly NotebookOutlineItem[];
  /** Script / data-view outline items (used when `mode === "script"` or `"data"`). */
  readonly scriptItems: readonly ScriptOutlineItem[];
  /** Currently focused cell ID in a notebook/scratchpad. */
  readonly activeCellId: string | null;
  /** True while the active file tab is still loading from disk. */
  readonly loading?: boolean;
  /** Non-null if the active file tab failed to load. */
  readonly loadError?: string | null;
  readonly onJumpToHeading: (item: NotebookHeadingOutlineItem) => void;
  readonly onJumpToCell: (item: NotebookCellOutlineItem) => void;
  readonly onJumpToScriptStatement: (item: ScriptOutlineItem) => void;
}

function headingLevelWeight(level: number): string {
  if (level <= 1) {
    return "font-semibold text-text-primary";
  }
  if (level === 2) {
    return "font-medium text-text-primary";
  }
  return "font-normal text-text-secondary";
}

function CellOutlineIcon({ kind }: { kind: NotebookCellOutlineItem["kind"] }) {
  if (kind === "chart") {
    return (
      <Icon
        icon={BarChart3}
        size={12}
        className="text-text-tertiary shrink-0"
      />
    );
  }
  if (kind === "let") {
    return (
      <Icon icon={Braces} size={12} className="text-text-tertiary shrink-0" />
    );
  }
  return (
    <Icon icon={Code2} size={12} className="text-text-tertiary shrink-0" />
  );
}

/**
 * Obsidian-style interactive document outline for `.dsnb` notebooks, Scratchpads, and `.ds`
 * scripts (`WEB_UI.md §4.3`, `M4-17`).
 */
export function OutlineView({
  tabKey,
  mode,
  notebookItems,
  scriptItems,
  activeCellId,
  loading = false,
  loadError = null,
  onJumpToHeading,
  onJumpToCell,
  onJumpToScriptStatement,
}: OutlineViewProps) {
  const [filterQuery, setFilterQuery] = useState("");
  // Track which heading was explicitly selected inside a multi-heading Markdown cell so only one
  // heading highlights at a time instead of every heading in that cell lighting up together.
  const [selectedHeading, setSelectedHeading] = useState<{
    readonly cellId: string;
    readonly itemId: string;
  } | null>(null);

  useEffect(() => {
    setFilterQuery("");
    setSelectedHeading(null);
  }, [tabKey]);

  useEffect(() => {
    setSelectedHeading((prev) =>
      prev && prev.cellId === activeCellId ? prev : null,
    );
  }, [activeCellId]);

  const isHeadingListMode = mode === "notebook" || mode === "markdown";

  const activeHeadingItemId = useMemo(() => {
    if (!isHeadingListMode) {
      return null;
    }
    if (mode === "markdown") {
      if (
        selectedHeading &&
        notebookItems.some((it) => it.id === selectedHeading.itemId)
      ) {
        return selectedHeading.itemId;
      }
      return null;
    }
    if (!activeCellId) {
      return null;
    }
    if (
      selectedHeading &&
      selectedHeading.cellId === activeCellId &&
      notebookItems.some((it) => it.id === selectedHeading.itemId)
    ) {
      return selectedHeading.itemId;
    }
    const firstInCell = notebookItems.find(
      (it) => it.kind === "heading" && it.cellId === activeCellId,
    );
    return firstInCell?.id ?? null;
  }, [isHeadingListMode, mode, activeCellId, selectedHeading, notebookItems]);

  const trimmedFilter = filterQuery.trim();
  const normalizedFilter = trimmedFilter.toLowerCase();

  const visibleNotebookItems = useMemo(() => {
    if (!isHeadingListMode || normalizedFilter.length === 0) {
      return notebookItems;
    }
    return notebookItems.filter((item) => {
      if (item.label.toLowerCase().includes(normalizedFilter)) {
        return true;
      }
      if (
        item.kind !== "heading" &&
        item.subtitle?.toLowerCase().includes(normalizedFilter)
      ) {
        return true;
      }
      return mode === "notebook" && `cell ${item.cellIndex + 1}`.includes(normalizedFilter);
    });
  }, [isHeadingListMode, mode, notebookItems, normalizedFilter]);

  const isStatementMode = mode === "script" || mode === "data";

  const visibleScriptItems = useMemo(() => {
    if (!isStatementMode || normalizedFilter.length === 0) {
      return scriptItems;
    }
    return scriptItems.filter(
      (item) =>
        item.label.toLowerCase().includes(normalizedFilter) ||
        (item.subtitle?.toLowerCase().includes(normalizedFilter) ?? false),
    );
  }, [isStatementMode, scriptItems, normalizedFilter]);

  const totalCount = isHeadingListMode
    ? notebookItems.length
    : isStatementMode
      ? scriptItems.length
      : 0;
  const visibleCount = isHeadingListMode
    ? visibleNotebookItems.length
    : isStatementMode
      ? visibleScriptItems.length
      : 0;

  const headingCount = useMemo(
    () =>
      isHeadingListMode
        ? notebookItems.reduce(
            (n, item) => n + (item.kind === "heading" ? 1 : 0),
            0,
          )
        : 0,
    [isHeadingListMode, notebookItems],
  );
  const cellCount =
    mode === "notebook" ? notebookItems.length - headingCount : 0;

  return (
    <div
      data-testid="inspector-outline"
      className="flex-1 min-h-0 flex flex-col"
    >
      {/* Search filter (shown when there are items) */}
      {totalCount > 0 && (
        <div className="px-3 py-2 border-b border-border-subtle shrink-0">
          <TextInput
            aria-label="Filter outline"
            data-testid="outline-filter-input"
            placeholder="Filter outline"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onClear={() => setFilterQuery("")}
            clearLabel="Clear outline filter"
            leadingIcon={<Icon icon={Search} size={16} />}
          />
        </div>
      )}

      {/* Scrollable outline jump list */}
      <div className="flex-1 min-h-0 overflow-y-auto py-1">
        {loading ? (
          <div
            data-testid="outline-loading"
            className="px-3 py-6 flex items-center justify-center gap-2 font-sans text-[12px] leading-4 text-text-tertiary"
          >
            <Icon icon={Loader2} size={12} className="ds-spin shrink-0" />
            <span>Loading file…</span>
          </div>
        ) : loadError ? (
          <div data-testid="outline-error" className="p-3">
            <Banner
              severity="error"
              title="Could not open file."
              description={loadError}
            />
          </div>
        ) : totalCount === 0 ? (
          <div className="p-3 h-full flex flex-col justify-center">
            <EmptyState
              icon={ListTree}
              title={
                mode === "text"
                  ? "No outline for plain text"
                  : mode === "markdown"
                    ? "No headings yet"
                    : isStatementMode
                      ? "No statements yet"
                      : "Outline is empty"
              }
              description={
                mode === "text"
                  ? "Switch to a notebook, Markdown file, or DataScript script to browse headings, cells, and statements."
                  : mode === "markdown"
                    ? "Add Markdown headings (#, ##, ###) to navigate this file."
                    : mode === "data"
                      ? "Write a let binding or query in this data view to jump between statements here."
                      : mode === "script"
                        ? "Write a let binding or query in this script to jump between statements here."
                        : "Add Markdown headings (#, ##, ###) or DataScript cells to navigate this notebook."
              }
            />
          </div>
        ) : visibleCount === 0 ? (
          <div className="p-3">
            <EmptyState
              icon={Search}
              title={`No matches for “${trimmedFilter}”`}
              description={
                mode === "markdown"
                  ? "Try a different heading."
                  : "Try a different heading, cell label, or cell number."
              }
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setFilterQuery("")}
                >
                  Clear filter
                </Button>
              }
            />
          </div>
        ) : isHeadingListMode ? (
          <nav
            aria-label={
              mode === "markdown" ? "Markdown outline" : "Notebook outline"
            }
            className="flex flex-col"
          >
            {visibleNotebookItems.map((item) => {
              const isSelected =
                item.kind === "heading"
                  ? item.id === activeHeadingItemId
                  : item.cellId === activeCellId;
              const paddingLeft = 12 + item.indent * 12;

              if (item.kind === "heading") {
                const tooltipText =
                  mode === "markdown"
                    ? `H${item.level}: ${item.label}`
                    : `H${item.level}: ${item.label} (cell ${item.cellIndex + 1})`;
                return (
                  <Tooltip key={item.id} content={tooltipText} side="left">
                    <button
                      type="button"
                      data-testid="outline-item"
                      data-outline-kind="heading"
                      data-heading-level={item.level}
                      data-cell-id={item.cellId}
                      data-cell-index={item.cellIndex}
                      data-selected={isSelected ? "true" : "false"}
                      onClick={() => {
                        setSelectedHeading({
                          cellId: item.cellId,
                          itemId: item.id,
                        });
                        onJumpToHeading(item);
                      }}
                      style={{ paddingLeft }}
                      className={cn(
                        "relative w-full min-h-7 pr-3 py-1 flex items-center gap-1.5 text-left transition-colors duration-100 cursor-pointer",
                        "focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]",
                        isSelected
                          ? "bg-fill-selected"
                          : "hover:bg-fill-hover active:bg-fill-pressed",
                      )}
                    >
                      {isSelected && (
                        <span
                          aria-hidden="true"
                          className="absolute left-0 top-1 bottom-1 w-[2px] bg-accent rounded-r-full"
                        />
                      )}
                      <Icon
                        icon={Hash}
                        size={12}
                        className="text-text-tertiary shrink-0"
                      />
                      <span
                        className={cn(
                          "flex-1 min-w-0 font-sans text-[13px] leading-5 truncate",
                          headingLevelWeight(item.level),
                        )}
                      >
                        {item.label}
                      </span>
                      <span
                        data-dim="true"
                        className="shrink-0 font-mono text-[11px] leading-4 text-text-tertiary tabular-nums"
                      >
                        H{item.level}
                      </span>
                    </button>
                  </Tooltip>
                );
              }

              const tooltipText = item.subtitle
                ? `${item.label} · ${item.subtitle} (cell ${item.cellIndex + 1})`
                : `${item.label} (cell ${item.cellIndex + 1})`;
              const isCodeLabel = item.kind === "let" || item.kind === "query";

              return (
                <Tooltip key={item.id} content={tooltipText} side="left">
                  <button
                    type="button"
                    data-testid="outline-item"
                    data-outline-kind={item.kind}
                    data-cell-id={item.cellId}
                    data-cell-index={item.cellIndex}
                    data-selected={isSelected ? "true" : "false"}
                    onClick={() => onJumpToCell(item)}
                    style={{ paddingLeft }}
                    className={cn(
                      "relative w-full min-h-7 pr-3 py-1 flex items-center gap-1.5 text-left transition-colors duration-100 cursor-pointer",
                      "focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]",
                      isSelected
                        ? "bg-fill-selected"
                        : "hover:bg-fill-hover active:bg-fill-pressed",
                    )}
                  >
                    {isSelected && (
                      <span
                        aria-hidden="true"
                        className="absolute left-0 top-1 bottom-1 w-[2px] bg-accent rounded-r-full"
                      />
                    )}
                    <CellOutlineIcon kind={item.kind} />
                    <span
                      data-dim={item.kind === "empty" ? "true" : undefined}
                      className={cn(
                        "flex-1 min-w-0 truncate",
                        isCodeLabel
                          ? "font-mono text-[12px] leading-4 text-text-primary"
                          : item.kind === "chart"
                            ? "font-sans text-[12px] font-medium leading-4 text-text-primary"
                            : "font-sans text-[12px] italic leading-4 text-text-tertiary",
                      )}
                    >
                      {item.label}
                    </span>
                    {item.errorCount > 0 && (
                      <span
                        aria-label={`${item.errorCount} ${item.errorCount === 1 ? "error" : "errors"}`}
                        className="inline-flex items-center text-error shrink-0"
                      >
                        <Icon icon={CircleAlert} size={12} />
                      </span>
                    )}
                    <span
                      data-dim="true"
                      className="shrink-0 font-mono text-[11px] leading-4 text-text-tertiary tabular-nums"
                    >
                      #{item.cellIndex + 1}
                    </span>
                  </button>
                </Tooltip>
              );
            })}
          </nav>
        ) : (
          <nav
            aria-label={mode === "data" ? "Query outline" : "Script outline"}
            className="flex flex-col"
          >
            {visibleScriptItems.map((item) => {
              const tooltipText = item.subtitle
                ? `${item.label} — ${item.subtitle} (line ${item.line})`
                : `${item.label} (line ${item.line})`;
              const isCodeLabel = item.kind === "let" || item.kind === "query";

              return (
                <Tooltip key={item.id} content={tooltipText} side="left">
                  <button
                    type="button"
                    data-testid="outline-item"
                    data-outline-kind={item.kind}
                    data-line={item.line}
                    onClick={() => onJumpToScriptStatement(item)}
                    className="w-full min-h-7 px-3 py-1 flex items-center gap-1.5 text-left hover:bg-fill-hover active:bg-fill-pressed transition-colors duration-100 cursor-pointer focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]"
                  >
                    <CellOutlineIcon kind={item.kind} />
                    <span
                      className={cn(
                        "flex-1 min-w-0 truncate",
                        isCodeLabel
                          ? "font-mono text-[12px] leading-4 text-text-primary"
                          : "font-sans text-[12px] font-medium leading-4 text-text-primary",
                      )}
                    >
                      {item.label}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] leading-4 text-text-tertiary tabular-nums">
                      L{item.line}
                    </span>
                  </button>
                </Tooltip>
              );
            })}
          </nav>
        )}
      </div>

      {/* 32px pane footer */}
      <div
        data-testid="outline-footer"
        className="h-8 shrink-0 flex items-center justify-between gap-2 px-3 border-t border-border-subtle font-sans text-[11px] leading-4 text-text-tertiary tabular-nums"
      >
        <span className="truncate">
          {loading
            ? "Loading…"
            : loadError
              ? "Unavailable"
              : mode === "text"
                ? "Plain text file"
                : mode === "markdown"
                  ? `${headingCount} ${headingCount === 1 ? "heading" : "headings"}`
                  : mode === "script"
                    ? `${scriptItems.length} ${scriptItems.length === 1 ? "statement" : "statements"}`
                    : `${headingCount} ${headingCount === 1 ? "heading" : "headings"} · ${cellCount} ${cellCount === 1 ? "cell" : "cells"}`}
        </span>
        {!loading && !loadError && trimmedFilter.length > 0 && (
          <span className="shrink-0">
            {visibleCount} of {totalCount}
          </span>
        )}
      </div>
    </div>
  );
}
