import { ArrowUpDown, Columns3, Loader2, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { WIDE_RESULT_PROFILE_CELLS } from "../../workspace/largeFileGuard.ts";
import type { ArrowResultStore } from "../results/arrowFormat.ts";
import { cn } from "../ui/cn.ts";
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  Icon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TextInput,
  Tooltip,
  TypeGlyph,
} from "../ui/index.ts";
import {
  filterAndSortColumnProfiles,
  formatCompactCount,
  formatNullPct,
  profileArrowStore,
  type ColumnProfile,
  type DistributionSummary,
  type ProfilerSortOrder,
} from "./arrowProfiler.ts";

export interface FocusedProfilerColumn {
  readonly name: string;
  readonly colIndex?: number;
  readonly nonce: number;
}

export interface ResultProfilerViewProps {
  /** Loaded Arrow batches for the active query result. */
  store: ArrowResultStore;
  /** Stable key identifying the active cell/statement result (resets local filter on change). */
  resultKey: string;
  /** True when execution stopped at `rowLimit` with more rows available (`DS4060`, D-066). */
  truncated: boolean;
  /** Actual `rowLimit` enforced by this run (used for `"of first {N} rows"`, D-066). */
  rowLimit: number;
  /** True while batches are still streaming for this result. */
  streaming?: boolean;
  /**
   * Optional externally requested column to select and expand (e.g. when clicking a column's
   * `∅` null indicator or **Inspect column** in the result grid).
   */
  focusedColumn?: FocusedProfilerColumn | null;
  /** Called once an external `focusedColumn` request has been consumed so reopening never replays it. */
  onConsumeFocusedColumn?: () => void;
}

const SHARE_BAR_OPACITIES = [0.8, 0.6, 0.45, 0.3, 0.2] as const;
const SHARE_BAR_SELECTED_OPACITIES = [1, 0.78, 0.58, 0.42, 0.28] as const;

function displayEmptyQuoted(val: string): string {
  return val === "" ? '""' : val;
}

function HistogramSparkbar({
  bins,
  selected,
}: {
  bins: readonly {
    readonly count: number;
    readonly heightRatio: number;
    readonly startLabel: string;
    readonly endLabel: string;
  }[];
  selected: boolean;
}) {
  const n = bins.length;
  if (n === 0) {
    return null;
  }
  const totalWidth = 64;
  const gap = 1;
  const barWidth = Math.max(2, Math.floor((totalWidth - gap * (n - 1)) / n));
  const usedWidth = n * barWidth + (n - 1) * gap;
  const startX = Math.max(0, Math.floor((totalWidth - usedWidth) / 2));

  return (
    <svg
      width="64"
      height="20"
      viewBox="0 0 64 20"
      aria-hidden="true"
      className="block shrink-0"
    >
      {bins.map((bin, idx) => {
        const h =
          bin.count === 0 ? 0 : Math.max(1, Math.round(bin.heightRatio * 18));
        const x = startX + idx * (barWidth + gap);
        const y = 20 - h;
        return (
          <rect
            key={idx}
            x={x}
            y={y}
            width={barWidth}
            height={h}
            fill={selected ? "var(--accent)" : "var(--text-tertiary)"}
            fillOpacity={selected ? 1 : 0.75}
          />
        );
      })}
    </svg>
  );
}

function StackedShareSparkbar({
  segments,
  selected,
}: {
  segments: readonly {
    readonly label: string;
    readonly fullLabel: string;
    readonly count: number;
    readonly shareOfNonNull: number;
    readonly isOthers: boolean;
  }[];
  selected: boolean;
}) {
  const totalWidth = 64;
  const gap = 1;
  const availableWidth = Math.max(
    1,
    totalWidth - gap * Math.max(0, segments.length - 1),
  );
  const opacities = selected
    ? SHARE_BAR_SELECTED_OPACITIES
    : SHARE_BAR_OPACITIES;

  let cursor = 0;
  const rects = segments.map((seg, idx) => {
    const isLast = idx === segments.length - 1;
    const rawW = isLast
      ? Math.max(1, totalWidth - cursor)
      : Math.max(1, Math.round(seg.shareOfNonNull * availableWidth));
    const width = Math.min(rawW, Math.max(0, totalWidth - cursor));
    const x = cursor;
    cursor += width + gap;
    const opacity = seg.isOthers
      ? opacities[opacities.length - 1]!
      : (opacities[Math.min(idx, opacities.length - 1)] ?? 0.2);
    return { seg, x, width, opacity };
  });

  return (
    <svg
      width="64"
      height="20"
      viewBox="0 0 64 20"
      aria-hidden="true"
      className="block shrink-0"
    >
      {rects.map(({ x, width, opacity }, idx) => (
        <rect
          key={idx}
          x={x}
          y={4}
          width={width}
          height={12}
          rx={1}
          fill={selected ? "var(--accent)" : "var(--text-tertiary)"}
          fillOpacity={opacity}
        />
      ))}
    </svg>
  );
}

function DistributionCell({
  distribution,
  selected,
}: {
  distribution: DistributionSummary;
  selected: boolean;
}) {
  switch (distribution.kind) {
    case "histogram":
      return <HistogramSparkbar bins={distribution.bins} selected={selected} />;
    case "stacked_shares":
      return (
        <StackedShareSparkbar
          segments={distribution.segments}
          selected={selected}
        />
      );
    case "approx_unique":
      return (
        <span
          data-dim="true"
          className="font-sans text-[11px] leading-4 text-text-tertiary whitespace-nowrap truncate"
        >
          ≈ unique
        </span>
      );
    case "single_value": {
      const text = distribution.quoted
        ? `all "${distribution.displayValue}"`
        : `all ${distribution.displayValue}`;
      return (
        <span
          data-dim="true"
          className="font-mono text-[11px] leading-4 text-text-tertiary whitespace-nowrap truncate"
        >
          {text}
        </span>
      );
    }
    case "all_null":
      return (
        <span
          data-dim="true"
          className="font-sans text-[11px] leading-4 text-text-tertiary whitespace-nowrap"
        >
          all NULL
        </span>
      );
    case "empty":
      return (
        <span
          data-dim="true"
          className="font-sans text-[11px] leading-4 text-text-tertiary whitespace-nowrap"
        >
          no rows
        </span>
      );
  }
}

function buildRowTooltip(colProfile: ColumnProfile): string {
  const typeText = colProfile.column.arrowType
    ? `${colProfile.column.type} (arrow: ${colProfile.column.arrowType})`
    : colProfile.column.type;
  const parts = [
    `${colProfile.column.name}: ${typeText}`,
    `${colProfile.distinctCount.toLocaleString("en-US")} distinct`,
  ];
  if (colProfile.nullCount > 0) {
    parts.push(
      `${colProfile.nullCount.toLocaleString("en-US")} NULL (${colProfile.nullPct.toFixed(1)}%)`,
    );
  }
  if (colProfile.distribution.kind === "approx_unique") {
    parts.push("≥95% unique");
  } else if (colProfile.distribution.kind === "single_value") {
    const val = colProfile.distribution.quoted
      ? `"${colProfile.distribution.fullValue}"`
      : colProfile.distribution.fullValue;
    parts.push(`all ${val}`);
  }
  return parts.join(" · ");
}

function formatSharePct(pct: number): string {
  if (pct > 0 && pct < 1) {
    return "<1%";
  }
  return `${Math.round(pct)}%`;
}

function ProfilerRowDetail({
  profile,
  selected,
}: {
  profile: ColumnProfile;
  selected: boolean;
}) {
  if (profile.totalCount === 0) {
    return (
      <div
        data-testid={`profiler-detail-${profile.column.name}`}
        className="pl-10 pr-3 pb-3 pt-1 font-sans text-[12px] leading-4 text-text-secondary"
      >
        0 rows loaded
      </div>
    );
  }

  if (profile.nonNullCount === 0) {
    return (
      <div
        data-testid={`profiler-detail-${profile.column.name}`}
        className="pl-10 pr-3 pb-3 pt-1 font-mono text-[12px] leading-4 tabular-nums text-text-secondary"
      >
        {profile.nullCount.toLocaleString("en-US")} NULL (100%)
      </div>
    );
  }

  if (profile.numericStats) {
    const s = profile.numericStats;
    return (
      <div
        data-testid={`profiler-detail-${profile.column.name}`}
        className="pl-10 pr-3 pb-3 pt-1 flex flex-col gap-1"
      >
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-[12px] leading-5 tabular-nums text-text-primary">
          <span data-dim="true" className="font-sans text-text-tertiary">
            min
          </span>
          <span className="truncate" title={s.minFull}>
            {s.minDisplay}
          </span>
          <span data-dim="true" className="font-sans text-text-tertiary">
            max
          </span>
          <span className="truncate" title={s.maxFull}>
            {s.maxDisplay}
          </span>

          <span data-dim="true" className="font-sans text-text-tertiary">
            mean
          </span>
          <span className="truncate" title={s.meanFull}>
            {s.meanDisplay}
          </span>
          <span data-dim="true" className="font-sans text-text-tertiary">
            p50
          </span>
          <span className="truncate" title={s.p50Full}>
            {s.p50Display}
          </span>

          <span data-dim="true" className="font-sans text-text-tertiary">
            sum
          </span>
          <span className="truncate" title={s.sumFull}>
            {s.sumDisplay}
          </span>
          <span data-dim="true" className="font-sans text-text-tertiary">
            σ
          </span>
          <span className="truncate" title={s.stdFull}>
            {s.stdDisplay}
          </span>
        </div>
        {s.nonFiniteCount > 0 && (
          <div
            data-dim="true"
            className="font-sans text-[11px] leading-4 text-text-tertiary tabular-nums"
          >
            Excludes {s.nonFiniteCount.toLocaleString("en-US")} non-finite{" "}
            {s.nonFiniteCount === 1 ? "value" : "values"}
          </div>
        )}
      </div>
    );
  }

  if (profile.temporalStats) {
    const t = profile.temporalStats;
    return (
      <div
        data-testid={`profiler-detail-${profile.column.name}`}
        className="pl-10 pr-3 pb-3 pt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-[12px] leading-5 tabular-nums text-text-primary"
      >
        <span data-dim="true" className="font-sans text-text-tertiary">
          min
        </span>
        <span className="truncate" title={t.minFull}>
          {t.minDisplay}
        </span>
        <span data-dim="true" className="font-sans text-text-tertiary">
          max
        </span>
        <span className="truncate" title={t.maxFull}>
          {t.maxDisplay}
        </span>
        <span data-dim="true" className="font-sans text-text-tertiary">
          p50
        </span>
        <span className="truncate" title={t.p50Full}>
          {t.p50Display}
        </span>
        <span data-dim="true" className="font-sans text-text-tertiary">
          {t.secondaryLabel}
        </span>
        <span className="truncate" title={t.secondaryFull}>
          {t.secondaryDisplay}
        </span>
      </div>
    );
  }

  if (profile.topValues) {
    const { items, othersDistinctCount, othersRowCount, othersPctOfTotal } =
      profile.topValues;
    const nullPctOfTotal = profile.nullPct;
    return (
      <div
        data-testid={`profiler-detail-${profile.column.name}`}
        className="pl-10 pr-3 pb-3 pt-1 flex flex-col gap-1"
      >
        {items.map((item, idx) => {
          const shown = displayEmptyQuoted(item.value);
          const full = displayEmptyQuoted(item.fullValue);
          return (
            <div
              key={`${idx}:${item.fullValue}`}
              className="grid grid-cols-[minmax(0,1fr)_64px_36px] gap-2 items-center font-mono text-[12px] leading-4 text-text-secondary"
            >
              <span
                className="truncate text-text-primary"
                title={`${full} (${item.count.toLocaleString("en-US")} ${item.count === 1 ? "row" : "rows"})`}
              >
                {shown}
              </span>
              <span className="h-1 rounded-[2px] bg-fill-pressed relative overflow-hidden">
                <span
                  className={cn(
                    "absolute inset-y-0 left-0 rounded-[2px]",
                    selected ? "bg-accent" : "bg-text-tertiary",
                  )}
                  style={{
                    width: `${Math.min(100, Math.max(2, item.pctOfTotal))}%`,
                  }}
                />
              </span>
              <span
                className="text-right tabular-nums text-text-primary"
                title={`${item.count.toLocaleString("en-US")} of ${profile.totalCount.toLocaleString("en-US")} rows`}
              >
                {formatSharePct(item.pctOfTotal)}
              </span>
            </div>
          );
        })}
        {othersDistinctCount > 0 && (
          <div className="grid grid-cols-[minmax(0,1fr)_64px_36px] gap-2 items-center font-mono text-[12px] leading-4 text-text-secondary">
            <span
              data-dim="true"
              className="truncate font-sans text-text-tertiary"
              title={`${othersRowCount.toLocaleString("en-US")} rows across ${othersDistinctCount.toLocaleString("en-US")} other values`}
            >
              {othersDistinctCount.toLocaleString("en-US")}{" "}
              {othersDistinctCount === 1 ? "other" : "others"}
            </span>
            <span className="h-1 rounded-[2px] bg-fill-pressed relative overflow-hidden">
              <span
                className="absolute inset-y-0 left-0 rounded-[2px] bg-text-tertiary opacity-60"
                style={{
                  width: `${Math.min(100, Math.max(2, othersPctOfTotal))}%`,
                }}
              />
            </span>
            <span className="text-right tabular-nums">
              {formatSharePct(othersPctOfTotal)}
            </span>
          </div>
        )}
        {profile.nullCount > 0 && (
          <div className="grid grid-cols-[minmax(0,1fr)_64px_36px] gap-2 items-center font-mono text-[12px] leading-4 text-text-secondary">
            <span
              data-dim="true"
              className="truncate italic text-text-tertiary"
              title={`${profile.nullCount.toLocaleString("en-US")} NULL rows`}
            >
              NULL
            </span>
            <span className="h-1 rounded-[2px] bg-fill-pressed relative overflow-hidden">
              <span
                className="absolute inset-y-0 left-0 rounded-[2px] bg-warning opacity-80"
                style={{
                  width: `${Math.min(100, Math.max(2, nullPctOfTotal))}%`,
                }}
              />
            </span>
            <span className="text-right tabular-nums text-warning">
              {formatSharePct(nullPctOfTotal)}
            </span>
          </div>
        )}
      </div>
    );
  }

  return null;
}

/**
 * DuckDB-style client-side live Result Profiler computed directly over loaded Apache Arrow
 * `RecordBatch`es (`WEB_UI.md §4.3`, `DESIGN.md §6`, D-066).
 */
export function ResultProfilerView({
  store,
  resultKey,
  truncated,
  rowLimit,
  streaming = false,
  focusedColumn = null,
  onConsumeFocusedColumn,
}: ResultProfilerViewProps) {
  const [filterQuery, setFilterQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<ProfilerSortOrder>("default");
  const [confirmedWideKey, setConfirmedWideKey] = useState<string | null>(null);
  const [selectedCol, setSelectedCol] = useState<{
    readonly index: number;
    readonly name: string;
  } | null>(null);
  const [pendingScroll, setPendingScroll] = useState<{
    readonly index: number;
    readonly nonce: number;
  } | null>(null);
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const scrollFrameRef = useRef<number | null>(null);
  const prevResultKeyRef = useRef(resultKey);
  const onConsumeRef = useRef(onConsumeFocusedColumn);
  onConsumeRef.current = onConsumeFocusedColumn;

  useEffect(() => {
    return () => {
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = null;
      }
    };
  }, []);

  // Reset search query and stale column selection when switching to a different result.
  // Keep selection only if the column at the same index still has the same name (e.g. re-run).
  useEffect(() => {
    if (prevResultKeyRef.current !== resultKey) {
      prevResultKeyRef.current = resultKey;
      setFilterQuery("");
      setPendingScroll(null);
      setSelectedCol((prev) =>
        prev !== null &&
        prev.index < store.columns.length &&
        store.columns[prev.index]?.name === prev.name
          ? prev
          : null,
      );
    }
  }, [resultKey, store.columns]);

  // Honor external focus requests (e.g. clicking a column's `∅` or "Inspect column" in the grid)
  // and consume the request so closing/reopening the inspector never replays it.
  // Queue the target index in `pendingScroll` so the scroll runs once `profile` has rendered
  // the rows (including when inspect is clicked while batches are still streaming).
  const focusedColName = focusedColumn?.name ?? null;
  const focusedColIndexProp = focusedColumn?.colIndex;
  const focusedColNonce = focusedColumn?.nonce ?? 0;
  useEffect(() => {
    if (!focusedColName && focusedColIndexProp === undefined) {
      return;
    }
    const targetIdx =
      focusedColIndexProp !== undefined &&
      focusedColIndexProp >= 0 &&
      focusedColIndexProp < store.columns.length &&
      (!focusedColName ||
        store.columns[focusedColIndexProp]?.name === focusedColName)
        ? focusedColIndexProp
        : store.columns.findIndex((c) => c.name === focusedColName);
    if (targetIdx < 0) {
      return;
    }
    const targetName = store.columns[targetIdx]!.name;
    setFilterQuery("");
    setSelectedCol({ index: targetIdx, name: targetName });
    setPendingScroll({ index: targetIdx, nonce: focusedColNonce });
    onConsumeRef.current?.();
  }, [focusedColName, focusedColIndexProp, focusedColNonce, store.columns]);

  const needsWideConfirm =
    !streaming &&
    store.columns.length * store.totalRows > WIDE_RESULT_PROFILE_CELLS &&
    confirmedWideKey !== resultKey;

  // Skip full-store profiling while batches are actively streaming or when a very wide result
  // exceeds `WIDE_RESULT_PROFILE_CELLS` (M4-29) so large queries don't freeze the main thread.
  const profile = useMemo(
    () =>
      streaming || needsWideConfirm
        ? null
        : profileArrowStore(store, { truncated, rowLimit }),
    [streaming, needsWideConfirm, store, truncated, rowLimit],
  );

  // Scroll the requested column row into view once the profiler rows are rendered.
  // Keep the rAF in `scrollFrameRef` (cancelled only on unmount or a newer scroll) so clearing
  // `pendingScroll` in the same render turn never cancels `scrollIntoView`.
  useEffect(() => {
    if (!profile || !pendingScroll) {
      return;
    }
    const targetIdx = pendingScroll.index;
    setPendingScroll(null);
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
    }
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      const el = rowRefs.current.get(targetIdx);
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
    });
  }, [profile, pendingScroll]);

  const visibleColumns = useMemo(
    () =>
      profile
        ? filterAndSortColumnProfiles(profile.columns, filterQuery, sortOrder)
        : [],
    [profile, filterQuery, sortOrder],
  );

  const totalRows = profile ? profile.totalRows : store.totalRows;
  const columnCount = profile ? profile.columnCount : store.columns.length;
  const isTruncated = profile
    ? profile.truncated
    : Boolean(truncated && !streaming);
  const trimmedFilter = filterQuery.trim();

  return (
    <div
      data-testid="inspector-result-profile"
      className="flex-1 min-h-0 flex flex-col"
    >
      {/* Summary & controls strip */}
      <div className="px-3 pt-3 pb-2 flex flex-col gap-2 border-b border-border-subtle shrink-0">
        <div
          data-testid="profiler-meta"
          className="flex items-center flex-wrap gap-x-1.5 gap-y-1 font-sans text-[12px] leading-4 text-text-tertiary tabular-nums"
        >
          {profile && isTruncated ? (
            <span
              data-testid="profiler-row-summary"
              className="text-text-primary font-semibold text-[13px] leading-5"
            >
              {profile.rowSummaryLabel}
            </span>
          ) : (
            <span data-testid="profiler-row-summary">
              <strong className="text-text-primary font-semibold text-[13px] leading-5">
                {totalRows.toLocaleString("en-US")}
              </strong>{" "}
              {totalRows === 1 ? "row" : "rows"}
            </span>
          )}
          <span aria-hidden="true">·</span>
          <span>
            <strong className="text-text-primary font-semibold text-[13px] leading-5">
              {columnCount.toLocaleString("en-US")}
            </strong>{" "}
            {columnCount === 1 ? "column" : "columns"}
          </span>
          {(isTruncated || streaming) && (
            <span className="ml-auto flex items-center gap-1">
              {isTruncated && <Badge variant="info">truncated</Badge>}
              {streaming && <Badge variant="accent">streaming</Badge>}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <TextInput
            aria-label="Filter columns"
            data-testid="profiler-filter-input"
            placeholder="Filter columns"
            disabled={streaming || needsWideConfirm}
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onClear={() => setFilterQuery("")}
            clearLabel="Clear column filter"
            leadingIcon={<Icon icon={Search} size={16} />}
            className="flex-1 min-w-0"
          />
          <Select
            value={sortOrder}
            disabled={streaming || needsWideConfirm}
            onValueChange={(v) => setSortOrder(v as ProfilerSortOrder)}
          >
            <SelectTrigger
              aria-label="Sort columns"
              data-testid="profiler-sort-select"
              leadingIcon={<Icon icon={ArrowUpDown} size={12} />}
              className="shrink-0 w-[112px]"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="default">Default</SelectItem>
              <SelectItem value="name">Name</SelectItem>
              <SelectItem value="nullPct">Null %</SelectItem>
              <SelectItem value="distinct">Distinct</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Column header row */}
      {!streaming && !needsWideConfirm && columnCount > 0 && (
        <div className="grid grid-cols-[20px_minmax(0,1fr)_52px_44px_64px] gap-x-2 px-3 h-7 items-center font-sans text-[11px] font-medium leading-4 text-text-tertiary border-b border-border-subtle shrink-0 select-none">
          <span aria-hidden="true" />
          <span>Column</span>
          <span className="text-right">Distinct</span>
          <span className="text-right">Null</span>
          <span>Distribution</span>
        </div>
      )}

      {/* Scrollable column profile list */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        {needsWideConfirm ? (
          <div data-testid="profiler-wide-warning" className="p-3">
            <Banner
              severity="warning"
              title={`Large result (${columnCount.toLocaleString("en-US")} columns × ${totalRows.toLocaleString("en-US")} rows).`}
              description="Profiling all columns at once may briefly pause the tab."
              actions={
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="profiler-wide-confirm"
                  onClick={() => setConfirmedWideKey(resultKey)}
                >
                  Profile anyway
                </Button>
              }
            />
          </div>
        ) : streaming || !profile ? (
          <div
            data-testid="profiler-streaming"
            className="px-3 py-6 flex items-center justify-center gap-2 font-sans text-[12px] leading-4 text-text-tertiary"
          >
            <Icon icon={Loader2} size={12} className="ds-spin shrink-0" />
            <span>Profiling when streaming completes…</span>
          </div>
        ) : columnCount === 0 ? (
          <EmptyState
            icon={Columns3}
            title="No columns in result"
            description="This query returned a schema with zero columns."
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
          visibleColumns.map((colProfile) => {
            const isSelected = selectedCol?.index === colProfile.colIndex;
            const hasNulls = colProfile.nullCount > 0;
            const nullText = formatNullPct(
              colProfile.nullPct,
              colProfile.nullCount,
              colProfile.totalCount,
            );
            const rowTooltip = buildRowTooltip(colProfile);

            return (
              <div
                key={`${colProfile.colIndex}:${colProfile.column.name}`}
                ref={(el) => {
                  if (el) {
                    rowRefs.current.set(colProfile.colIndex, el);
                  } else {
                    rowRefs.current.delete(colProfile.colIndex);
                  }
                }}
                data-testid={`profiler-row-${colProfile.column.name}`}
                data-column-name={colProfile.column.name}
                data-column-index={colProfile.colIndex}
                data-selected={isSelected ? "true" : undefined}
                className={cn(
                  "border-b border-border-subtle transition-colors duration-100",
                  isSelected ? "bg-fill-selected" : "hover:bg-fill-hover",
                )}
              >
                <Tooltip content={rowTooltip} side="left">
                  <button
                    type="button"
                    aria-expanded={isSelected}
                    onClick={() => {
                      setPendingScroll(null);
                      setSelectedCol((prev) =>
                        prev?.index === colProfile.colIndex
                          ? null
                          : {
                              index: colProfile.colIndex,
                              name: colProfile.column.name,
                            },
                      );
                    }}
                    className="w-full min-h-9 px-3 grid grid-cols-[20px_minmax(0,1fr)_52px_44px_64px] gap-x-2 items-center text-left cursor-pointer active:bg-fill-pressed focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]"
                  >
                    <TypeGlyph glyph={colProfile.glyph} />
                    <span className="font-mono text-[12px] font-medium leading-4 text-text-primary truncate">
                      {colProfile.column.name}
                    </span>
                    <span className="text-right font-mono text-[12px] leading-4 tabular-nums text-text-secondary">
                      {formatCompactCount(colProfile.distinctCount)}
                    </span>
                    <span
                      data-dim={hasNulls ? undefined : "true"}
                      className={cn(
                        "justify-self-end font-mono text-[11px] leading-4 tabular-nums",
                        hasNulls ? "text-warning" : "text-text-tertiary",
                      )}
                    >
                      {nullText}
                    </span>
                    <div className="min-w-0 flex items-center">
                      <DistributionCell
                        distribution={colProfile.distribution}
                        selected={isSelected}
                      />
                    </div>
                  </button>
                </Tooltip>

                {isSelected && (
                  <ProfilerRowDetail profile={colProfile} selected={isSelected} />
                )}
              </div>
            );
          })
        )}
      </div>

      {/* 32px pane footer */}
      <div
        data-testid="profiler-footer"
        className="h-8 shrink-0 flex items-center px-3 border-t border-border-subtle font-sans text-[11px] leading-4 text-text-tertiary tabular-nums truncate"
      >
        <span className="truncate">
          {profile ? profile.footerLabel : "Streaming batches…"}
        </span>
      </div>
    </div>
  );
}
