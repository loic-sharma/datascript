import {
  BarChart3,
  Check,
  Database,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Table,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SchemaColumn, SchemaResponse } from "../../runtime/types.ts";
import { typeGlyphForColumn } from "../results/arrowFormat.ts";
import {
  Banner,
  Button,
  EmptyState,
  ExtLabel,
  Icon,
  TextInput,
  Tooltip,
  TypeGlyph,
} from "../ui/index.ts";
import { copyTextToClipboard } from "./clipboard.ts";

export interface SourceSchemaViewProps {
  /** Workspace-relative file path or attached host table name. */
  sourceLabel: string;
  /** `"file"` for workspace data files; `"table"` for `--table` host tables. */
  sourceKind: "file" | "table";
  /** Formatted `Insert` snippet (`from '<rel>'` or `from <table>`), relative to active notebook. */
  insertSnippet: string;
  /** Formatted `Preview` snippet (`from '<rel>' | take 100`). */
  previewSnippet: string;
  /** Formatted `Describe` snippet (`from '<rel>' | describe`). */
  describeSnippet: string;
  /** Label for the preview action (`"New preview cell"` for notebooks, `"Preview query"` for `.ds` scripts). */
  previewActionLabel?: string;
  /** Disable Insert / Preview / Describe when the active tab is loading or failed to load. */
  actionsDisabled?: boolean;
  /** Formatted byte size string (e.g. `"48.6 KB"`). */
  formattedSize: string;
  /** Loaded schema response (`null` while loading or on error). */
  schema: SchemaResponse | null;
  /** True while `runtime.schemaOf` is in flight. */
  loading: boolean;
  /** Error message when `runtime.schemaOf` failed, else `null`. */
  error: string | null;
  onRetry: () => void;
  onInsert: () => void;
  onPreview: () => void;
  onDescribe: () => void;
}

/**
 * Source Schema inspector view for workspace data files and `--table` attached host tables
 * (`WEB_UI.md §4.3`, `M4-04`).
 */
export function SourceSchemaView({
  sourceLabel,
  sourceKind,
  insertSnippet,
  previewSnippet,
  describeSnippet,
  previewActionLabel = "New preview cell",
  actionsDisabled = false,
  formattedSize,
  schema,
  loading,
  error,
  onRetry,
  onInsert,
  onPreview,
  onDescribe,
}: SourceSchemaViewProps) {
  const [filterQuery, setFilterQuery] = useState("");
  const [copiedColIndex, setCopiedColIndex] = useState<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  // Reset search filter when switching to a different source.
  useEffect(() => {
    setFilterQuery("");
    setCopiedColIndex(null);
  }, [sourceLabel, sourceKind]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyColumn = (col: SchemaColumn, colIndex: number) => {
    void copyTextToClipboard(col.name).then((ok) => {
      if (!ok) {
        return;
      }
      setCopiedColIndex(colIndex);
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedColIndex((cur) => (cur === colIndex ? null : cur));
      }, 1_600);
    });
  };

  const indexedColumns = useMemo(
    () => (schema?.columns ?? []).map((col, idx) => ({ col, idx })),
    [schema?.columns],
  );
  const trimmedFilter = filterQuery.trim();
  const visibleColumns = useMemo(() => {
    if (trimmedFilter.length === 0) {
      return indexedColumns;
    }
    const q = trimmedFilter.toLowerCase();
    return indexedColumns.filter(
      ({ col }) =>
        col.name.toLowerCase().includes(q) ||
        col.type.toLowerCase().includes(q) ||
        (col.arrowType?.toLowerCase().includes(q) ?? false),
    );
  }, [indexedColumns, trimmedFilter]);

  const formatBadge =
    sourceKind === "table"
      ? "TABLE"
      : schema?.format
        ? schema.format.toUpperCase()
        : undefined;

  const isInitialLoading = loading && !schema;
  const isBackgroundRefreshing = loading && schema !== null;

  return (
    <div
      data-testid="inspector-source-schema"
      className="flex-1 min-h-0 flex flex-col"
    >
      {/* Source identity, metadata & quick actions */}
      <div className="px-3 pt-3 pb-3 flex flex-col gap-2 border-b border-border-subtle shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Icon
            icon={sourceKind === "table" ? Database : Table}
            size={16}
            className="text-text-tertiary shrink-0"
          />
          <Tooltip content={sourceLabel} side="left">
            <span
              data-testid="schema-source-path"
              tabIndex={0}
              className="font-mono text-[12px] font-medium leading-4 text-text-primary truncate rounded-sm focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--accent)]"
            >
              {sourceLabel}
            </span>
          </Tooltip>
        </div>

        <div
          data-testid="schema-source-meta"
          className="flex items-center flex-wrap gap-x-2 gap-y-0.5 font-mono text-[11px] leading-4 text-text-tertiary tabular-nums"
        >
          {formatBadge && <ExtLabel>{formatBadge}</ExtLabel>}
          {formattedSize && (
            <>
              {formatBadge && <span aria-hidden="true">·</span>}
              <span>{formattedSize}</span>
            </>
          )}
          {schema && (
            <>
              {(formatBadge || formattedSize) && (
                <span aria-hidden="true">·</span>
              )}
              <span>
                {schema.columns.length.toLocaleString("en-US")}{" "}
                {schema.columns.length === 1 ? "column" : "columns"}
              </span>
            </>
          )}
        </div>

        {/* Quick actions: Insert from '<rel>', New preview cell, Describe */}
        <div className="pt-1 flex flex-col gap-2 min-w-0">
          <Tooltip content={`Insert ${insertSnippet}`} side="bottom">
            <Button
              variant="secondary"
              size="sm"
              disabled={actionsDisabled}
              data-testid="schema-insert-button"
              leadingIcon={<Icon icon={Plus} size={12} />}
              onClick={onInsert}
              className="w-full justify-start"
            >
              <span className="truncate">
                Insert <span className="font-mono">{insertSnippet}</span>
              </span>
            </Button>
          </Tooltip>
          <div className="grid grid-cols-2 gap-2">
            <Tooltip content={`Run: ${previewSnippet}`} side="bottom">
              <Button
                variant="secondary"
                size="sm"
                disabled={actionsDisabled}
                data-testid="schema-preview-button"
                leadingIcon={<Icon icon={Play} size={12} />}
                onClick={onPreview}
                className="w-full justify-center"
              >
                <span className="truncate">{previewActionLabel}</span>
              </Button>
            </Tooltip>
            <Tooltip content={`Run: ${describeSnippet}`} side="bottom">
              <Button
                variant="secondary"
                size="sm"
                disabled={actionsDisabled}
                data-testid="schema-describe-button"
                leadingIcon={<Icon icon={BarChart3} size={12} />}
                onClick={onDescribe}
                className="w-full justify-center"
              >
                <span className="truncate">Describe</span>
              </Button>
            </Tooltip>
          </div>
        </div>
      </div>

      {/* Column filter input (shown when schema has columns) */}
      {schema && schema.columns.length > 0 && (
        <div className="px-3 py-2 border-b border-border-subtle shrink-0">
          <TextInput
            aria-label="Filter schema columns"
            data-testid="schema-filter-input"
            placeholder="Filter columns"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onClear={() => setFilterQuery("")}
            clearLabel="Clear schema filter"
            leadingIcon={<Icon icon={Search} size={16} />}
          />
        </div>
      )}

      {/* Column header row */}
      {schema && schema.columns.length > 0 && (
        <div className="grid grid-cols-[20px_minmax(0,1fr)_auto] gap-x-2 px-3 h-7 items-center font-sans text-[11px] font-medium leading-4 text-text-tertiary border-b border-border-subtle shrink-0 select-none">
          <span aria-hidden="true" />
          <span>Column</span>
          <span className="text-right">Type</span>
        </div>
      )}

      {/* Scrollable schema body */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        {isInitialLoading ? (
          <div
            data-testid="schema-loading"
            className="px-3 py-6 flex items-center justify-center gap-2 font-sans text-[12px] leading-4 text-text-tertiary"
          >
            <Icon icon={Loader2} size={12} className="ds-spin shrink-0" />
            <span>Inspecting schema…</span>
          </div>
        ) : error ? (
          <div data-testid="schema-error" className="p-3">
            <Banner
              severity="error"
              title="Could not inspect schema."
              description={error}
              actions={
                <Button
                  variant="secondary"
                  size="sm"
                  leadingIcon={<Icon icon={RefreshCw} size={12} />}
                  onClick={onRetry}
                >
                  Retry
                </Button>
              }
            />
          </div>
        ) : !schema || schema.columns.length === 0 ? (
          <EmptyState
            icon={Table}
            title="No columns found"
            description="This source did not expose any columns."
          />
        ) : visibleColumns.length === 0 ? (
          <EmptyState
            icon={Search}
            title={`No columns match “${trimmedFilter}”`}
            description="Try a different column name or type, or clear the filter."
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
        ) : (
          visibleColumns.map(({ col, idx }) => {
            const isCopied = copiedColIndex === idx;
            const isProjectionOnly = Boolean(col.arrowType);
            const rowTooltip = isCopied
              ? `Copied "${col.name}"`
              : isProjectionOnly
                ? `${col.name}: projection-only Arrow type (${col.arrowType}, DS2008) — click to copy`
                : `${col.name}: ${col.type} — click to copy`;

            return (
              <Tooltip
                key={`${idx}:${col.name}`}
                content={rowTooltip}
                side="left"
              >
                <button
                  type="button"
                  data-testid={`schema-col-${col.name}`}
                  data-column-index={idx}
                  onClick={() => handleCopyColumn(col, idx)}
                  className="w-full min-h-8 px-3 py-1 grid grid-cols-[20px_minmax(0,1fr)_auto] gap-x-2 items-center text-left border-b border-border-subtle hover:bg-fill-hover active:bg-fill-selected transition-colors duration-100 cursor-pointer focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]"
                >
                  <TypeGlyph glyph={typeGlyphForColumn(col)} />
                  <span className="font-mono text-[12px] font-medium leading-4 text-text-primary truncate">
                    {col.name}
                  </span>
                  {isCopied ? (
                    <span className="inline-flex items-center gap-1 font-sans text-[11px] leading-4 text-success shrink-0">
                      <Icon icon={Check} size={12} />
                      Copied
                    </span>
                  ) : isProjectionOnly ? (
                    <span
                      data-testid={`schema-col-arrow-${col.name}`}
                      className="font-mono text-[11px] leading-4 text-warning truncate max-w-[116px]"
                    >
                      arrow:{col.arrowType}
                    </span>
                  ) : (
                    <span className="font-mono text-[12px] leading-4 text-text-secondary shrink-0">
                      {col.type}
                    </span>
                  )}
                </button>
              </Tooltip>
            );
          })
        )}
      </div>

      {/* 32px pane footer */}
      <div
        data-testid="schema-footer"
        className="h-8 shrink-0 flex items-center justify-between gap-2 px-3 border-t border-border-subtle font-sans text-[11px] leading-4 text-text-tertiary tabular-nums"
      >
        <span className="inline-flex items-center gap-1.5 truncate">
          {isBackgroundRefreshing && (
            <Icon icon={Loader2} size={12} className="ds-spin shrink-0" />
          )}
          <span className="truncate">
            {isBackgroundRefreshing
              ? "Refreshing schema…"
              : sourceKind === "table"
                ? "Attached table"
                : "Workspace file"}
          </span>
        </span>
        {schema && (
          <span className="shrink-0">
            {trimmedFilter.length > 0
              ? `${visibleColumns.length.toLocaleString("en-US")} of ${indexedColumns.length.toLocaleString("en-US")}`
              : `${indexedColumns.length.toLocaleString("en-US")} ${indexedColumns.length === 1 ? "column" : "columns"}`}
          </span>
        )}
      </div>
    </div>
  );
}
