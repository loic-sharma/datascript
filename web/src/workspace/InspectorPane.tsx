import { Columns3, Database, PanelRight, Plus, Table, X } from "lucide-react";
import { useMemo } from "react";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  Tooltip,
} from "../components/ui/index.ts";
import { formatBytes, formatDataFileSnippet } from "./paths.ts";
import { formatShortcutKeys } from "./platform.ts";
import type { SelectedSource } from "./types.ts";

export interface InspectorPaneProps {
  width: number;
  selectedSource: SelectedSource | null;
  inspectedColumn?: string | null;
  activeFilePath: string | null;
  onClose: () => void;
  onInsertSelectedSource: (source: SelectedSource) => void;
}

/**
 * Collapsible right-pane shell (starts collapsed by default; populated with Result Profiler and
 * Source Schema inspector in M4-04; WEB_UI.md §4.3).
 */
export function InspectorPane({
  width,
  selectedSource,
  inspectedColumn = null,
  activeFilePath,
  onClose,
  onInsertSelectedSource,
}: InspectorPaneProps) {
  const closeKeys = useMemo(
    () => formatShortcutKeys("B", { mod: true, shift: true }),
    [],
  );

  const snippet = useMemo(() => {
    if (!selectedSource) {
      return null;
    }
    if (selectedSource.kind === "table") {
      return `from ${selectedSource.name}`;
    }
    return formatDataFileSnippet(activeFilePath, selectedSource.entry.path);
  }, [selectedSource, activeFilePath]);

  return (
    <aside
      aria-label="Inspector"
      data-testid="right-pane"
      style={{ width }}
      className="shrink-0 min-w-0 min-h-0 flex flex-col bg-surface-sunken"
    >
      {/* 40px pane header */}
      <div className="h-10 shrink-0 flex items-center gap-1 pl-3 pr-2 border-b border-border-subtle">
        <div className="flex-1 min-w-0 flex items-center gap-2 font-sans text-[13px] font-semibold leading-5 text-text-primary truncate">
          <span>Inspector</span>
        </div>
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
      <div className="flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-3">
        {inspectedColumn ? (
          <div
            data-testid="inspector-column-card"
            className="flex flex-col gap-3"
          >
            <div className="p-3 rounded-md border border-border-subtle bg-surface-base flex flex-col gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Icon
                  icon={Columns3}
                  size={16}
                  className="text-accent shrink-0"
                />
                <span className="font-mono text-[12px] font-medium leading-4 text-text-primary truncate">
                  {inspectedColumn}
                </span>
              </div>
              <p className="m-0 text-[12px] leading-5 text-text-tertiary">
                Detailed column distribution, distinct counts, and null stats
                arrive in the live Result Profiler (M4-04).
              </p>
            </div>
          </div>
        ) : selectedSource ? (
          <div className="flex flex-col gap-3">
            <div className="p-3 rounded-md border border-border-subtle bg-surface-base flex flex-col gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Icon
                  icon={selectedSource.kind === "table" ? Database : Table}
                  size={16}
                  className="text-text-tertiary"
                />
                <Tooltip
                  content={
                    selectedSource.kind === "table"
                      ? selectedSource.name
                      : selectedSource.entry.path
                  }
                  side="left"
                  align="center"
                >
                  <span className="font-mono text-[12px] font-medium leading-4 text-text-primary truncate">
                    {selectedSource.kind === "table"
                      ? selectedSource.name
                      : selectedSource.entry.path}
                  </span>
                </Tooltip>
              </div>
              {selectedSource.kind === "file" &&
                selectedSource.entry.sizeBytes !== undefined && (
                  <span className="font-mono text-[11px] leading-4 text-text-tertiary tabular-nums">
                    {formatBytes(selectedSource.entry.sizeBytes)}
                  </span>
                )}
              {snippet && (
                <div className="pt-1 min-w-0">
                  <Tooltip content={`Insert ${snippet}`} side="bottom">
                    <Button
                      variant="secondary"
                      size="sm"
                      leadingIcon={<Icon icon={Plus} size={12} />}
                      onClick={() => onInsertSelectedSource(selectedSource)}
                      className="max-w-full justify-start"
                    >
                      <span className="truncate">
                        Insert <span className="font-mono">{snippet}</span>
                      </span>
                    </Button>
                  </Tooltip>
                </div>
              )}
            </div>
            <p className="m-0 px-1 text-[12px] leading-5 text-text-tertiary">
              Column schemas and live result profiling appear here once source
              schema inspection lands in M4-04.
            </p>
          </div>
        ) : (
          <EmptyState
            icon={PanelRight}
            title="Contextual inspector"
            description="Select a data file or attached table in the left tree to inspect its source details, or click a column's null indicator in a result grid."
          />
        )}
      </div>
    </aside>
  );
}
