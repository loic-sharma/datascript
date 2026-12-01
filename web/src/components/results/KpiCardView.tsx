import { Check, Copy } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../ui/cn.ts";
import { Button, Icon, NullBadge, Tooltip, TypeGlyph } from "../ui/index.ts";
import type { KpiCardItem } from "./chartOptions.ts";

export interface KpiCardViewProps {
  readonly title?: string;
  readonly items: readonly KpiCardItem[];
  readonly totalRows: number;
  readonly fullscreen?: boolean;
  readonly onSwitchToTable?: () => void;
  readonly className?: string;
}

function fallbackCopyText(text: string): boolean {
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
}

/**
 * Custom KPI summary component for `| render card` (LANGUAGE.md §6.2, D-063, M4-03).
 * Displays row 1's values labelled by column name using M4-22 tokens and tabular numerals,
 * with click-to-copy per tile.
 */
export function KpiCardView({
  title,
  items,
  totalRows,
  fullscreen = false,
  onSwitchToTable,
  className,
}: KpiCardViewProps) {
  const [copiedCol, setCopiedCol] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback((item: KpiCardItem) => {
    if (item.isNull) {
      return;
    }
    const text = item.fullText;
    const markCopied = () => {
      setCopiedCol(item.columnName);
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => setCopiedCol(null), 1_500);
    };

    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(markCopied, () => {
        if (fallbackCopyText(text)) {
          markCopied();
        }
      });
    } else if (fallbackCopyText(text)) {
      markCopied();
    }
  }, []);

  return (
    <div
      data-testid="kpi-card-view"
      className={cn(
        "p-4 bg-surface-raised min-w-0",
        fullscreen && "flex-1 min-h-0 overflow-auto",
        className,
      )}
    >
      {title && title.trim().length > 0 && (
        <div
          data-testid="kpi-card-title"
          className="mb-3 font-sans text-[13px] font-semibold leading-5 text-text-primary truncate"
          title={title}
        >
          {title}
        </div>
      )}

      <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
        {items.map((item) => {
          const isCopied = copiedCol === item.columnName;
          return (
            <Tooltip
              key={item.columnName}
              content={
                item.isNull
                  ? `${item.columnName} (${item.columnType}): NULL`
                  : `${item.columnName} (${item.columnType}): ${item.fullText} — click to copy`
              }
              side="top"
            >
              <button
                type="button"
                data-testid="kpi-card-tile"
                data-column-name={item.columnName}
                aria-disabled={item.isNull || undefined}
                onClick={() => handleCopy(item)}
                className={cn(
                  "group/kpi relative min-w-0 rounded-md border border-border-subtle bg-surface-base px-4 py-3 text-left transition-[border-color,background-color] duration-100 ease-ds focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1",
                  item.isNull
                    ? "cursor-default"
                    : "hover:border-border-default hover:bg-fill-hover active:bg-fill-pressed cursor-pointer",
                )}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <TypeGlyph glyph={item.typeGlyph} className="shrink-0" />
                  <span className="flex-1 min-w-0 truncate font-sans text-[12px] font-medium leading-4 text-text-tertiary">
                    {item.columnName}
                  </span>
                  {!item.isNull && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "shrink-0 transition-opacity duration-100",
                        isCopied
                          ? "opacity-100 text-success"
                          : "opacity-0 group-hover/kpi:opacity-100 group-focus-visible/kpi:opacity-100 text-text-tertiary",
                      )}
                    >
                      <Icon icon={isCopied ? Check : Copy} size={12} />
                    </span>
                  )}
                </div>
                <div
                  data-testid="kpi-card-value"
                  className="mt-2 min-w-0 truncate font-mono text-[22px] font-semibold leading-7 tabular-nums text-text-primary"
                >
                  {item.isNull ? <NullBadge /> : item.display}
                </div>
              </button>
            </Tooltip>
          );
        })}
      </div>

      {totalRows > 1 && (
        <div
          data-testid="kpi-card-row-note"
          className="mt-3 flex items-center gap-2 font-mono text-[12px] leading-4 tabular-nums text-text-tertiary"
        >
          <span>
            Showing row 1 of {totalRows.toLocaleString("en-US")} rows
          </span>
          {onSwitchToTable && (
            <Button
              variant="ghost"
              size="sm"
              data-testid="kpi-card-view-all-rows"
              onClick={onSwitchToTable}
              className="font-sans"
            >
              View all rows
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
