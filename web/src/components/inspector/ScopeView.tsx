import {
  ArrowUpRight,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Search,
  Table,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { LetColumn, LetSummary } from "../../runtime/types.ts";
import {
  isDataScriptSingleEditorTab,
  type TabKind,
} from "../../workspace/types.ts";
import { typeGlyphForColumn } from "../results/arrowFormat.ts";
import {
  Banner,
  Button,
  EmptyState,
  Icon,
  TextInput,
  Tooltip,
  TypeGlyph,
} from "../ui/index.ts";
import { copyTextToClipboard } from "./clipboard.ts";

export interface ScopeViewProps {
  /** Stable key identifying the active tab (resets filter/collapse state on tab switch). */
  readonly tabKey: string;
  readonly activeTabKind: TabKind;
  /** Short context label (e.g. `"cell 3"`, `"script"`). */
  readonly contextLabel: string;
  /** 0-based index of the currently focused cell (`-1` when none or for `.ds` scripts). */
  readonly activeCellIndex: number;
  /** Kind of the currently focused cell (`null` for `.ds` scripts or empty notebooks). */
  readonly activeCellKind: "datascript" | "markdown" | null;
  /** In-scope `let` bindings visible to the focused cell or script (from `POST /api/check`). */
  readonly lets: readonly LetSummary[];
  /** True while the active file tab is still loading from disk. */
  readonly loading?: boolean;
  /** Non-null if the active file tab failed to load. */
  readonly loadError?: string | null;
  /** True while `POST /api/check` is in flight. */
  readonly checking: boolean;
  /** True when the displayed bindings predate the latest local edits/reorders. */
  readonly checkStale?: boolean;
  /** Non-null if `POST /api/check` failed. */
  readonly checkError: string | null;
  /** Jump to the defining cell (and `let` declaration) of a binding. */
  readonly onJumpToLet: (letSummary: LetSummary) => void;
  readonly onRetryCheck?: () => void;
}

function formatCellLinkLabel(
  letSummary: LetSummary,
  activeTabKind: TabKind,
  activeCellIndex: number,
): string {
  if (isDataScriptSingleEditorTab({ kind: activeTabKind })) {
    return "jump";
  }
  if (letSummary.cellIndex === activeCellIndex) {
    return "this cell";
  }
  return `cell ${letSummary.cellIndex + 1}`;
}

function TableLetCard({
  binding,
  activeTabKind,
  activeCellIndex,
  collapsed,
  copiedKey,
  jumpDisabled,
  onToggleCollapse,
  onJump,
  onCopyColumn,
}: {
  binding: LetSummary;
  activeTabKind: TabKind;
  activeCellIndex: number;
  collapsed: boolean;
  copiedKey: string | null;
  jumpDisabled: boolean;
  onToggleCollapse: () => void;
  onJump: () => void;
  onCopyColumn: (colKey: string, col: LetColumn) => void;
}) {
  const columns = binding.columns;
  const colCount = columns?.length ?? null;
  const jumpLabel = formatCellLinkLabel(
    binding,
    activeTabKind,
    activeCellIndex,
  );
  const isSingleEditorDs = isDataScriptSingleEditorTab({
    kind: activeTabKind,
  });
  const jumpTooltip = jumpDisabled
    ? "Updating scope…"
    : isSingleEditorDs
      ? `Jump to let ${binding.name}`
      : `Jump to cell ${binding.cellIndex + 1}`;
  const toggleTooltip =
    colCount !== null
      ? `let ${binding.name} (table · ${colCount} ${colCount === 1 ? "column" : "columns"})`
      : `let ${binding.name} (table)`;

  return (
    <div
      data-testid={`scope-let-${binding.name}`}
      data-let-kind="table"
      data-defining-cell-index={binding.cellIndex}
      className="border-b border-border-subtle"
    >
      {/* Header row: expand toggle + name + column count grouped left, defining cell link right */}
      <div className="min-h-8 px-3 py-1 flex items-center gap-2 hover:bg-fill-hover transition-colors duration-100">
        <Tooltip content={toggleTooltip} side="left">
          <button
            type="button"
            aria-expanded={!collapsed}
            data-testid={`scope-table-toggle-${binding.name}`}
            onClick={onToggleCollapse}
            className="flex-1 min-w-0 flex items-center gap-1.5 py-1 rounded-sm text-left cursor-pointer focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--accent)]"
          >
            <Icon
              icon={collapsed ? ChevronRight : ChevronDown}
              size={12}
              className="text-text-tertiary shrink-0"
            />
            <Icon
              icon={Table}
              size={12}
              className="text-text-tertiary shrink-0"
            />
            <span className="font-mono text-[12px] font-medium leading-4 text-text-primary truncate">
              {binding.name}
            </span>
            <span className="shrink-0 font-mono text-[11px] leading-4 text-text-tertiary tabular-nums">
              {colCount !== null
                ? `${colCount} ${colCount === 1 ? "col" : "cols"}`
                : "unknown"}
            </span>
          </button>
        </Tooltip>

        <Tooltip content={jumpTooltip} side="left">
          <span className="shrink-0 inline-flex">
            <button
              type="button"
              disabled={jumpDisabled}
              data-testid={`scope-let-jump-${binding.name}`}
              aria-label={
                isSingleEditorDs
                  ? `Jump to ${binding.name}`
                  : `Jump to ${binding.name} in cell ${binding.cellIndex + 1}`
              }
              onClick={onJump}
              className="h-6 px-1 rounded-sm inline-flex items-center gap-1 font-sans text-[11px] leading-4 text-text-tertiary hover:text-text-primary hover:bg-fill-selected active:bg-fill-pressed disabled:text-text-disabled disabled:pointer-events-none transition-colors duration-100 cursor-pointer tabular-nums focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--accent)]"
            >
              <span>{jumpLabel}</span>
              <Icon icon={ArrowUpRight} size={12} />
            </button>
          </span>
        </Tooltip>
      </div>

      {/* Inferred output columns */}
      {!collapsed && (
        <div
          data-testid={`scope-table-columns-${binding.name}`}
          className="pb-1"
        >
          {columns === undefined ? (
            <div className="pl-7 pr-3 py-1 font-sans text-[11px] italic leading-4 text-text-tertiary">
              Columns unavailable (upstream error)
            </div>
          ) : columns.length === 0 ? (
            <div className="pl-7 pr-3 py-1 font-sans text-[11px] italic leading-4 text-text-tertiary">
              0 columns
            </div>
          ) : (
            columns.map((col, idx) => {
              const colKey = `${binding.name}:${idx}:${col.name}`;
              const isCopied = copiedKey === colKey;
              const isProjectionOnly = Boolean(col.arrowType);
              const colTooltip = isCopied
                ? `Copied "${col.name}"`
                : isProjectionOnly
                  ? `${col.name}: projection-only Arrow type (${col.arrowType}, DS2008) — click to copy`
                  : `${col.name}: ${col.type} — click to copy`;
              return (
                <Tooltip key={colKey} content={colTooltip} side="left">
                  <button
                    type="button"
                    data-testid={`scope-col-${binding.name}-${col.name}`}
                    onClick={() => onCopyColumn(colKey, col)}
                    className="w-full min-h-6 pl-7 pr-3 py-1 grid grid-cols-[16px_minmax(0,1fr)_auto] gap-x-2 items-center text-left hover:bg-fill-hover active:bg-fill-pressed transition-colors duration-100 cursor-pointer focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]"
                  >
                    <TypeGlyph glyph={typeGlyphForColumn(col)} />
                    <span className="font-mono text-[12px] leading-4 text-text-primary truncate">
                      {col.name}
                    </span>
                    {isCopied ? (
                      <span className="inline-flex items-center gap-1 font-sans text-[11px] leading-4 text-success shrink-0">
                        <Icon icon={Check} size={12} />
                        Copied
                      </span>
                    ) : isProjectionOnly ? (
                      <span className="font-mono text-[11px] leading-4 text-warning truncate max-w-[100px]">
                        arrow:{col.arrowType}
                      </span>
                    ) : (
                      <span className="font-mono text-[11px] leading-4 text-text-secondary shrink-0">
                        {col.type}
                      </span>
                    )}
                  </button>
                </Tooltip>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

function ScalarLetRow({
  binding,
  activeTabKind,
  activeCellIndex,
  jumpDisabled,
  onJump,
}: {
  binding: LetSummary;
  activeTabKind: TabKind;
  activeCellIndex: number;
  jumpDisabled: boolean;
  onJump: () => void;
}) {
  const jumpLabel = formatCellLinkLabel(
    binding,
    activeTabKind,
    activeCellIndex,
  );
  const isSingleEditorDs = isDataScriptSingleEditorTab({
    kind: activeTabKind,
  });
  const jumpTooltip = jumpDisabled
    ? "Updating scope…"
    : isSingleEditorDs
      ? `Jump to let ${binding.name}`
      : `Jump to cell ${binding.cellIndex + 1}`;
  const typeLabel = binding.type ?? "unknown";
  const valueTooltip =
    binding.value !== undefined
      ? `let ${binding.name}: ${typeLabel} = ${binding.value}`
      : `let ${binding.name}: ${typeLabel}`;
  const glyph = binding.type
    ? typeGlyphForColumn({ name: binding.name, type: binding.type })
    : "?";

  return (
    <div
      data-testid={`scope-let-${binding.name}`}
      data-let-kind="scalar"
      data-defining-cell-index={binding.cellIndex}
      className="px-3 py-2 border-b border-border-subtle hover:bg-fill-hover transition-colors duration-100"
    >
      <div className="flex items-center gap-2 min-w-0">
        <TypeGlyph glyph={glyph} />
        <Tooltip content={valueTooltip} side="left">
          <span
            tabIndex={0}
            className="font-mono text-[12px] font-medium leading-4 text-text-primary truncate rounded-sm focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--accent)]"
          >
            {binding.name}
          </span>
        </Tooltip>
        <span className="font-mono text-[11px] leading-4 text-text-secondary shrink-0">
          {typeLabel}
        </span>

        <Tooltip content={jumpTooltip} side="left">
          <span className="ml-auto shrink-0 inline-flex">
            <button
              type="button"
              disabled={jumpDisabled}
              data-testid={`scope-let-jump-${binding.name}`}
              aria-label={
                isSingleEditorDs
                  ? `Jump to ${binding.name}`
                  : `Jump to ${binding.name} in cell ${binding.cellIndex + 1}`
              }
              onClick={onJump}
              className="h-6 px-1 rounded-sm inline-flex items-center gap-1 font-sans text-[11px] leading-4 text-text-tertiary hover:text-text-primary hover:bg-fill-selected active:bg-fill-pressed disabled:text-text-disabled disabled:pointer-events-none transition-colors duration-100 cursor-pointer tabular-nums focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--accent)]"
            >
              <span>{jumpLabel}</span>
              <Icon icon={ArrowUpRight} size={12} />
            </button>
          </span>
        </Tooltip>
      </div>

      {binding.value !== undefined && (
        <div className="mt-1 pl-6 flex items-baseline gap-1 min-w-0">
          <span className="font-mono text-[11px] leading-4 text-text-tertiary shrink-0">
            =
          </span>
          <Tooltip content={binding.value} side="left">
            <span
              tabIndex={0}
              data-testid={`scope-let-value-${binding.name}`}
              className="font-mono text-[12px] leading-4 text-text-secondary tabular-nums truncate rounded-sm focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--accent)]"
            >
              {binding.value}
            </span>
          </Tooltip>
        </div>
      )}
    </div>
  );
}

/**
 * Scope (`let`s) inspector view (`WEB_UI.md §4.3`, `M4-17`): lists every scalar `let` (name, type,
 * constant value if known) and tabular `let` (name, inferred output columns & types, defining cell
 * link) visible to the currently focused cell or `.ds` script.
 */
export function ScopeView({
  tabKey,
  activeTabKind,
  contextLabel,
  activeCellIndex,
  activeCellKind,
  lets,
  loading = false,
  loadError = null,
  checking,
  checkStale = false,
  checkError,
  onJumpToLet,
  onRetryCheck,
}: ScopeViewProps) {
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // While filtering, matching tables auto-expand by default, while still allowing explicit
  // collapse/expand clicks to take immediate effect for the active filter query.
  const [filteredCollapsedKeys, setFilteredCollapsedKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const trimmedFilter = filterQuery.trim();
  const normalizedFilter = trimmedFilter.toLowerCase();

  useEffect(() => {
    setFilterQuery("");
    setCollapsedKeys(new Set());
    setFilteredCollapsedKeys(new Set());
    setCopiedKey(null);
  }, [tabKey]);

  useEffect(() => {
    setFilteredCollapsedKeys(new Set());
  }, [normalizedFilter]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleToggleCollapse = (key: string) => {
    const setter =
      normalizedFilter.length > 0 ? setFilteredCollapsedKeys : setCollapsedKeys;
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const handleCopyColumn = (colKey: string, col: LetColumn) => {
    void copyTextToClipboard(col.name).then((ok) => {
      if (!ok) {
        return;
      }
      setCopiedKey(colKey);
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedKey((cur) => (cur === colKey ? null : cur));
      }, 1_600);
    });
  };

  const filteredLets = useMemo(() => {
    if (normalizedFilter.length === 0) {
      return lets;
    }
    return lets.filter((l) => {
      if (l.name.toLowerCase().includes(normalizedFilter)) {
        return true;
      }
      if (l.type?.toLowerCase().includes(normalizedFilter)) {
        return true;
      }
      if (l.value?.toLowerCase().includes(normalizedFilter)) {
        return true;
      }
      if (
        l.columns?.some(
          (c) =>
            c.name.toLowerCase().includes(normalizedFilter) ||
            c.type.toLowerCase().includes(normalizedFilter) ||
            (c.arrowType?.toLowerCase().includes(normalizedFilter) ?? false),
        )
      ) {
        return true;
      }
      return false;
    });
  }, [lets, normalizedFilter]);

  const tableLets = useMemo(
    () => filteredLets.filter((l) => l.kind === "table"),
    [filteredLets],
  );
  const scalarLets = useMemo(
    () => filteredLets.filter((l) => l.kind === "scalar"),
    [filteredLets],
  );

  const isTextFile = activeTabKind === "text";
  const isMarkdownFile = activeTabKind === "markdown";
  const isNonDsFile = isTextFile || isMarkdownFile;
  const isSingleEditorDs = isDataScriptSingleEditorTab({
    kind: activeTabKind,
  });
  const isMarkdownCell =
    !isSingleEditorDs && !isNonDsFile && activeCellKind === "markdown";

  return (
    <div
      data-testid="inspector-scope"
      className="flex-1 min-h-0 flex flex-col"
    >
      {/* Filter input (shown when bindings exist) */}
      {!isNonDsFile && !isMarkdownCell && lets.length > 0 && (
        <div className="px-3 py-2 border-b border-border-subtle shrink-0">
          <TextInput
            aria-label="Filter bindings in scope"
            data-testid="scope-filter-input"
            placeholder="Filter bindings or columns"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onClear={() => setFilterQuery("")}
            clearLabel="Clear scope filter"
            leadingIcon={<Icon icon={Search} size={16} />}
          />
        </div>
      )}

      {/* Scrollable bindings body */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        {loading ? (
          <div
            data-testid="scope-loading"
            className="px-3 py-6 flex items-center justify-center gap-2 font-sans text-[12px] leading-4 text-text-tertiary"
          >
            <Icon icon={Loader2} size={12} className="ds-spin shrink-0" />
            <span>Loading file…</span>
          </div>
        ) : loadError ? (
          <div data-testid="scope-error" className="p-3">
            <Banner
              severity="error"
              title="Could not open file."
              description={loadError}
            />
          </div>
        ) : isNonDsFile ? (
          <div className="p-3 h-full flex flex-col justify-center">
            <EmptyState
              icon={Braces}
              title={isMarkdownFile ? "Markdown file" : "Plain text file"}
              description="Switch to a notebook or DataScript script to inspect let bindings in scope."
            />
          </div>
        ) : isMarkdownCell ? (
          <div className="p-3 h-full flex flex-col justify-center">
            <EmptyState
              icon={Braces}
              title="Markdown cell"
              description="Focus a DataScript cell to inspect the let bindings visible in its scope."
            />
          </div>
        ) : checkError && lets.length === 0 ? (
          <div data-testid="scope-error" className="p-3">
            <Banner
              severity="error"
              title="Could not check scope."
              description={checkError}
              actions={
                onRetryCheck && (
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon={<Icon icon={RefreshCw} size={12} />}
                    onClick={onRetryCheck}
                  >
                    Retry
                  </Button>
                )
              }
            />
          </div>
        ) : checking && lets.length === 0 ? (
          <div
            data-testid="scope-loading"
            className="px-3 py-6 flex items-center justify-center gap-2 font-sans text-[12px] leading-4 text-text-tertiary"
          >
            <Icon icon={Loader2} size={12} className="ds-spin shrink-0" />
            <span>Checking scope…</span>
          </div>
        ) : lets.length === 0 ? (
          <div
            data-testid="scope-empty-state"
            className="p-3 h-full flex flex-col justify-center"
          >
            <EmptyState
              icon={Braces}
              title="No bindings in scope"
              description={
                activeTabKind === "script"
                  ? "Define a let statement in this script to inspect its type, value, or columns here."
                  : activeTabKind === "data"
                    ? "Define a let statement in this query to inspect its type, value, or columns here."
                    : `No let bindings are visible in ${contextLabel}. Define a let here or in an upstream cell.`
              }
            />
          </div>
        ) : filteredLets.length === 0 ? (
          <div>
            {checkError && (
              <div
                data-testid="scope-error"
                className="p-3 border-b border-border-subtle"
              >
                <Banner
                  severity="error"
                  title="Scope may be out of date."
                  description={checkError}
                  actions={
                    onRetryCheck && (
                      <Button
                        variant="secondary"
                        size="sm"
                        leadingIcon={<Icon icon={RefreshCw} size={12} />}
                        onClick={onRetryCheck}
                      >
                        Retry
                      </Button>
                    )
                  }
                />
              </div>
            )}
            <div className="p-3">
              <EmptyState
                icon={Search}
                title={`No bindings match “${trimmedFilter}”`}
                description="Try a different binding name, type, or column name."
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
          </div>
        ) : (
          <div>
            {checkError && (
              <div
                data-testid="scope-error"
                className="p-3 border-b border-border-subtle"
              >
                <Banner
                  severity="error"
                  title="Scope may be out of date."
                  description={checkError}
                  actions={
                    onRetryCheck && (
                      <Button
                        variant="secondary"
                        size="sm"
                        leadingIcon={<Icon icon={RefreshCw} size={12} />}
                        onClick={onRetryCheck}
                      >
                        Retry
                      </Button>
                    )
                  }
                />
              </div>
            )}

            {tableLets.length > 0 && (
              <section aria-label="Tabular bindings">
                <div className="px-3 h-7 flex items-center justify-between border-b border-border-subtle font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary select-none tabular-nums">
                  <span>Tables</span>
                  <span>{tableLets.length}</span>
                </div>
                {tableLets.map((binding) => {
                  const collapseKey = binding.name;
                  const isCollapsed =
                    normalizedFilter.length > 0
                      ? filteredCollapsedKeys.has(collapseKey)
                      : collapsedKeys.has(collapseKey);
                  return (
                    <TableLetCard
                      key={`${binding.cellIndex}:${binding.name}`}
                      binding={binding}
                      activeTabKind={activeTabKind}
                      activeCellIndex={activeCellIndex}
                      collapsed={isCollapsed}
                      copiedKey={copiedKey}
                      jumpDisabled={checkStale}
                      onToggleCollapse={() => handleToggleCollapse(collapseKey)}
                      onJump={() => onJumpToLet(binding)}
                      onCopyColumn={handleCopyColumn}
                    />
                  );
                })}
              </section>
            )}

            {scalarLets.length > 0 && (
              <section aria-label="Scalar bindings">
                <div className="px-3 h-7 flex items-center justify-between border-b border-border-subtle font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary select-none tabular-nums">
                  <span>Scalars</span>
                  <span>{scalarLets.length}</span>
                </div>
                {scalarLets.map((binding) => (
                  <ScalarLetRow
                    key={`${binding.cellIndex}:${binding.name}`}
                    binding={binding}
                    activeTabKind={activeTabKind}
                    activeCellIndex={activeCellIndex}
                    jumpDisabled={checkStale}
                    onJump={() => onJumpToLet(binding)}
                  />
                ))}
              </section>
            )}
          </div>
        )}
      </div>

      {/* 32px pane footer */}
      <div
        data-testid="scope-footer"
        className="h-8 shrink-0 flex items-center justify-between gap-2 px-3 border-t border-border-subtle font-sans text-[11px] leading-4 text-text-tertiary tabular-nums"
      >
        <span className="inline-flex items-center gap-1.5 truncate">
          {!loading && !loadError && checking && (
            <Icon icon={Loader2} size={12} className="ds-spin shrink-0" />
          )}
          <span className="truncate">
            {loading
              ? "Loading…"
              : loadError
                ? "Unavailable"
                : isMarkdownFile
                  ? "Markdown file"
                  : isTextFile
                    ? "Plain text file"
                    : checking
                      ? "Updating scope…"
                      : `Visible in ${contextLabel}`}
          </span>
        </span>
        {!loading && !loadError && !isNonDsFile && !isMarkdownCell && (
          <span className="shrink-0">
            {trimmedFilter.length > 0
              ? `${filteredLets.length} of ${lets.length}`
              : `${lets.length} ${lets.length === 1 ? "binding" : "bindings"}`}
          </span>
        )}
      </div>
    </div>
  );
}
