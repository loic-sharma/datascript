import {
  BarChart3,
  Check,
  CircleAlert,
  Copy,
  Database,
  Loader2,
  PanelRight,
  Table,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ResultProfilerView,
  SourceSchemaView,
  copyTextToClipboard,
  formatSchemaAsText,
  type FocusedProfilerColumn,
} from "../components/inspector/index.ts";
import type { StatementResultState } from "../components/results/index.ts";
import { EmptyState, Icon, IconButton, Tooltip } from "../components/ui/index.ts";
import {
  isRuntimeError,
  type Runtime,
  type SchemaResponse,
} from "../runtime/index.ts";
import { formatBytes, formatSourceSnippet } from "./paths.ts";
import { formatShortcutKeys } from "./platform.ts";
import type { SelectedSource, TabKind } from "./types.ts";

export type InspectorMode = "profile" | "source";

export type ProfileEmptyReason =
  | "running"
  | "let_only"
  | "markdown"
  | "error"
  | "cancelled"
  | "no_results"
  | "no_cell";

export interface ActiveProfileContext {
  /** Short context label shown in the 40px header (e.g. `"cell 3"`, `"script"`). */
  readonly label: string;
  /** Stable key identifying the active cell + statement run (`${runId}:${statementIndex}`). */
  readonly resultKey: string;
  /** Active statement result with Arrow batches (`null` when not yet run / let-only / error). */
  readonly result: StatementResultState | null;
  /** Effective `rowLimit` enforced by this run (D-066). */
  readonly rowLimit: number;
  /** True while batches are still streaming. */
  readonly streaming: boolean;
  /** Reason shown when `result` is `null`. */
  readonly emptyReason: ProfileEmptyReason;
}

export interface InspectorPaneProps {
  runtime: Pick<Runtime, "schemaOf">;
  width: number;
  mode: InspectorMode;
  onModeChange: (mode: InspectorMode) => void;
  selectedSource: SelectedSource | null;
  /** Incremented by workspace file-change events to refresh Source Schema automatically. */
  schemaRefreshNonce: number;
  activeProfileContext: ActiveProfileContext | null;
  focusedColumn: FocusedProfilerColumn | null;
  onConsumeFocusedColumn?: () => void;
  activeFilePath: string | null;
  activeTabKind?: TabKind;
  activeTabActionsDisabled?: boolean;
  onClose: () => void;
  onInsertSelectedSource: (source: SelectedSource) => void;
  onPreviewSelectedSource: (source: SelectedSource) => void;
  onDescribeSelectedSource: (source: SelectedSource) => void;
}

interface SchemaFetchState {
  readonly sourceKey: string | null;
  readonly loading: boolean;
  readonly schema: SchemaResponse | null;
  readonly error: string | null;
}

function formatSchemaError(err: unknown): string {
  if (isRuntimeError(err)) {
    const firstDiag = err.diagnostics?.diagnostics?.[0];
    if (firstDiag) {
      const help = firstDiag.help[0]?.message;
      return help
        ? `${firstDiag.code}: ${firstDiag.message}. ${help}`
        : `${firstDiag.code}: ${firstDiag.message}`;
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Collapsible right-hand Contextual Inspector (`WEB_UI.md §4.3`, `DESIGN.md §6`, M4-04):
 * - **Result Profile**: DuckDB-style live client-side Arrow column profiler for the active cell/script
 *   result (distinct counts, null %, histograms/share bars, search, sort, dynamic truncation label).
 * - **Source Schema**: file & `--table` host-table columns & types via `Runtime.schemaOf`, with
 *   notebook-relative **Insert `from '<rel>'`**, **New preview cell**, and **Describe**.
 */
export function InspectorPane({
  runtime,
  width,
  mode,
  onModeChange,
  selectedSource,
  schemaRefreshNonce,
  activeProfileContext,
  focusedColumn,
  onConsumeFocusedColumn,
  activeFilePath,
  activeTabKind = "notebook",
  activeTabActionsDisabled = false,
  onClose,
  onInsertSelectedSource,
  onPreviewSelectedSource,
  onDescribeSelectedSource,
}: InspectorPaneProps) {
  const closeKeys = useMemo(
    () => formatShortcutKeys("B", { mod: true, shift: true }),
    [],
  );

  const [retryCount, setRetryCount] = useState(0);
  const [schemaState, setSchemaState] = useState<SchemaFetchState>({
    sourceKey: null,
    loading: false,
    schema: null,
    error: null,
  });
  const [copiedSchema, setCopiedSchema] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const hasResult = activeProfileContext?.result != null;
  const effectiveMode: InspectorMode =
    mode === "source" && selectedSource !== null ? "source" : "profile";

  const sourceKey = selectedSource
    ? selectedSource.kind === "table"
      ? selectedSource.name
      : selectedSource.entry.path
    : null;

  // Reset copy feedback whenever the inspected view, source, or result changes.
  useEffect(() => {
    setCopiedSchema(false);
    if (copyTimerRef.current !== undefined) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = undefined;
    }
  }, [effectiveMode, sourceKey, activeProfileContext?.resultKey]);

  // Fetch schema via `runtime.schemaOf` whenever Source Schema is active or refreshed.
  useEffect(() => {
    if (effectiveMode !== "source" || !sourceKey) {
      return;
    }
    let active = true;
    setSchemaState((prev) => ({
      sourceKey,
      loading: true,
      // Keep previous columns only when refreshing the exact same source to avoid flicker.
      schema: prev.sourceKey === sourceKey ? prev.schema : null,
      error: null,
    }));

    runtime
      .schemaOf(sourceKey)
      .then((res) => {
        if (!active) {
          return;
        }
        setSchemaState({
          sourceKey,
          loading: false,
          schema: res,
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (!active) {
          return;
        }
        setSchemaState({
          sourceKey,
          loading: false,
          schema: null,
          error: formatSchemaError(err),
        });
      });

    return () => {
      active = false;
    };
  }, [runtime, effectiveMode, sourceKey, schemaRefreshNonce, retryCount]);

  const currentSchema =
    schemaState.sourceKey === sourceKey ? schemaState.schema : null;
  const currentSchemaLoading =
    effectiveMode === "source" &&
    sourceKey !== null &&
    (schemaState.sourceKey !== sourceKey || schemaState.loading);
  const currentSchemaError =
    schemaState.sourceKey === sourceKey ? schemaState.error : null;

  const sourceRef = useMemo(() => {
    if (!selectedSource) {
      return null;
    }
    return selectedSource.kind === "table"
      ? ({ kind: "table", name: selectedSource.name } as const)
      : ({ kind: "file", path: selectedSource.entry.path } as const);
  }, [selectedSource]);

  const insertSnippet = useMemo(
    () =>
      sourceRef
        ? formatSourceSnippet(activeFilePath, sourceRef, "insert")
        : "",
    [activeFilePath, sourceRef],
  );
  const previewSnippet = useMemo(
    () =>
      sourceRef
        ? formatSourceSnippet(activeFilePath, sourceRef, "preview")
        : "",
    [activeFilePath, sourceRef],
  );
  const describeSnippet = useMemo(
    () =>
      sourceRef
        ? formatSourceSnippet(activeFilePath, sourceRef, "describe")
        : "",
    [activeFilePath, sourceRef],
  );

  const copyableColumns =
    effectiveMode === "profile"
      ? (activeProfileContext?.result?.store.columns ?? null)
      : (currentSchema?.columns ?? null);

  const handleCopySchema = () => {
    if (!copyableColumns || copyableColumns.length === 0) {
      return;
    }
    void copyTextToClipboard(formatSchemaAsText(copyableColumns)).then((ok) => {
      if (!ok) {
        return;
      }
      setCopiedSchema(true);
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedSchema(false);
      }, 1_600);
    });
  };

  const canSwitchToProfile = effectiveMode === "source" && hasResult;
  const canSwitchToSource =
    effectiveMode === "profile" && selectedSource !== null;

  const formattedSize = useMemo(() => {
    if (!selectedSource || selectedSource.kind !== "file") {
      return "";
    }
    const bytes = currentSchema?.sizeBytes ?? selectedSource.entry.sizeBytes;
    return formatBytes(bytes);
  }, [selectedSource, currentSchema?.sizeBytes]);

  return (
    <aside
      aria-label="Inspector"
      data-testid="right-pane"
      data-inspector-mode={effectiveMode}
      style={{ width }}
      className="shrink-0 min-w-0 min-h-0 flex flex-col bg-surface-sunken"
    >
      {/* 40px pane header */}
      <div className="h-10 shrink-0 flex items-center gap-1 pl-3 pr-2 border-b border-border-subtle">
        <div
          data-testid="inspector-header-title"
          className="flex-1 min-w-0 flex items-center gap-1.5 font-sans text-[13px] font-semibold leading-5 text-text-primary truncate"
        >
          {effectiveMode === "source" && selectedSource ? (
            <span className="truncate">Source schema</span>
          ) : effectiveMode === "profile" && activeProfileContext?.result ? (
            <>
              <span className="shrink-0">Result profile</span>
              <span className="font-normal text-text-tertiary truncate">
                · {activeProfileContext.label}
              </span>
            </>
          ) : (
            <span className="truncate">Inspector</span>
          )}
        </div>

        {canSwitchToProfile && (
          <Tooltip
            content={`Switch to Result profile (${activeProfileContext?.label ?? "active cell"})`}
            side="bottom"
            align="end"
          >
            <IconButton
              aria-label="Show result profile"
              data-testid="inspector-switch-profile"
              onClick={() => onModeChange("profile")}
            >
              <Icon icon={BarChart3} size={16} />
            </IconButton>
          </Tooltip>
        )}

        {canSwitchToSource && selectedSource && (
          <Tooltip
            content={`Switch to Source schema (${selectedSource.kind === "table" ? selectedSource.name : selectedSource.entry.name})`}
            side="bottom"
            align="end"
          >
            <IconButton
              aria-label="Show source schema"
              data-testid="inspector-switch-schema"
              onClick={() => onModeChange("source")}
            >
              <Icon
                icon={selectedSource.kind === "table" ? Database : Table}
                size={16}
              />
            </IconButton>
          </Tooltip>
        )}

        {copyableColumns && copyableColumns.length > 0 && (
          <Tooltip
            content={copiedSchema ? "Copied schema" : "Copy schema"}
            side="bottom"
            align="end"
          >
            <IconButton
              aria-label="Copy schema"
              data-testid="inspector-copy-schema"
              onClick={handleCopySchema}
            >
              <Icon
                icon={copiedSchema ? Check : Copy}
                size={16}
                className={copiedSchema ? "text-success" : undefined}
              />
            </IconButton>
          </Tooltip>
        )}

        <Tooltip
          content="Close inspector"
          shortcut={closeKeys}
          side="bottom"
          align="end"
        >
          <IconButton
            aria-label="Close inspector"
            data-testid="close-right-pane"
            onClick={onClose}
          >
            <Icon icon={X} size={16} />
          </IconButton>
        </Tooltip>
      </div>

      {/* Body */}
      {effectiveMode === "source" && selectedSource ? (
        <SourceSchemaView
          sourceLabel={
            selectedSource.kind === "table"
              ? selectedSource.name
              : selectedSource.entry.path
          }
          sourceKind={selectedSource.kind}
          insertSnippet={insertSnippet}
          previewSnippet={previewSnippet}
          describeSnippet={describeSnippet}
          previewActionLabel={
            activeTabKind === "script" ? "Preview query" : "New preview cell"
          }
          actionsDisabled={activeTabActionsDisabled}
          formattedSize={formattedSize}
          schema={currentSchema}
          loading={currentSchemaLoading}
          error={currentSchemaError}
          onRetry={() => setRetryCount((n) => n + 1)}
          onInsert={() => onInsertSelectedSource(selectedSource)}
          onPreview={() => onPreviewSelectedSource(selectedSource)}
          onDescribe={() => onDescribeSelectedSource(selectedSource)}
        />
      ) : activeProfileContext?.result ? (
        <ResultProfilerView
          store={activeProfileContext.result.store}
          resultKey={activeProfileContext.resultKey}
          truncated={activeProfileContext.result.truncated}
          rowLimit={activeProfileContext.rowLimit}
          streaming={activeProfileContext.streaming}
          focusedColumn={focusedColumn}
          onConsumeFocusedColumn={onConsumeFocusedColumn}
        />
      ) : (
        <div
          data-testid="inspector-empty-state"
          className="flex-1 min-h-0 overflow-y-auto p-3 flex flex-col justify-center"
        >
          {activeProfileContext?.emptyReason === "running" ? (
            <div className="py-6 flex items-center justify-center gap-2 font-sans text-[12px] leading-4 text-text-tertiary">
              <Icon icon={Loader2} size={12} className="ds-spin shrink-0" />
              <span>Running {activeProfileContext.label}…</span>
            </div>
          ) : activeProfileContext?.emptyReason === "error" ? (
            <EmptyState
              icon={CircleAlert}
              title="Query failed"
              description={`Fix the diagnostics in ${activeProfileContext.label} and re-run to profile its columns.`}
            />
          ) : activeProfileContext?.emptyReason === "cancelled" ? (
            <EmptyState
              icon={PanelRight}
              title="Query cancelled"
              description={`Re-run ${activeProfileContext.label} to profile its columns, or select a data file to view its schema.`}
            />
          ) : activeProfileContext?.emptyReason === "let_only" ? (
            <EmptyState
              icon={PanelRight}
              title="Bindings only"
              description={`Validated let bindings in ${activeProfileContext.label}. Focus a query cell with results to profile columns, or select a data file to view its schema.`}
            />
          ) : activeProfileContext?.emptyReason === "markdown" ? (
            <EmptyState
              icon={PanelRight}
              title="Markdown cell"
              description="Focus a DataScript cell with query results to profile its output, or select a data file in the left tree to inspect its schema."
            />
          ) : activeProfileContext?.emptyReason === "no_results" ? (
            <EmptyState
              icon={PanelRight}
              title="No results yet"
              description={`Run ${activeProfileContext.label} to profile its columns, or select a data file or attached table in the left tree to inspect its schema.`}
            />
          ) : (
            <EmptyState
              icon={PanelRight}
              title="Contextual inspector"
              description="Run a query to profile its columns, or select a data file or attached table in the left tree to inspect its schema."
            />
          )}
        </div>
      )}
    </aside>
  );
}
