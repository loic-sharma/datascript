import { ChevronDown, Download } from "lucide-react";
import { useEffect, useState } from "react";
import {
  Button,
  Icon,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  Tooltip,
} from "../ui/index.ts";

export interface ExportFormatPresentation {
  readonly label: string;
  readonly extension: string;
}

/**
 * Formats a server-advertised export format identifier (from `Runtime.capabilities.exportFormats`)
 * into a human-readable label and file extension badge. Never decides which formats appear — the
 * menu renders strictly the formats supplied by the runtime.
 */
export function formatExportOptionLabel(
  format: string,
): ExportFormatPresentation {
  const normalized = format.trim().toLowerCase();
  switch (normalized) {
    case "csv":
      return { label: "CSV", extension: ".csv" };
    case "ndjson":
      return { label: "NDJSON", extension: ".ndjson" };
    case "json":
      return { label: "JSON", extension: ".json" };
    case "parquet":
      return { label: "Parquet", extension: ".parquet" };
    case "xlsx":
      return { label: "Excel", extension: ".xlsx" };
    default:
      return {
        label: normalized.toUpperCase(),
        extension: `.${normalized}`,
      };
  }
}

export interface ExportResultMenuProps {
  /** Formats advertised by `Runtime.capabilities.exportFormats` (never hard-coded). */
  formats: readonly string[];
  /** True when the result was truncated at `rowLimit` (uses secondary button styling). */
  truncated: boolean;
  /** True when the cell or an upstream `let` has changed since the result ran. */
  isStale?: boolean;
  /** True while `POST /api/export` is in flight for this statement. */
  exporting?: boolean;
  /** True while the query is still streaming batches. */
  disabled?: boolean;
  /** Tooltip side (defaults to `"top"` for grid footers; `"bottom"` for fullscreen headers). */
  tooltipSide?: "top" | "bottom";
  onSelectFormat: (format: string) => void;
}

/**
 * **Export full result** dropdown menu (D-066, WEB_UI.md §3 & §6, M4-14).
 *
 * Lists strictly `formats` from `Runtime.capabilities.exportFormats` and notes that full export
 * re-reads source files from disk.
 */
export function ExportResultMenu({
  formats,
  truncated,
  isStale = false,
  exporting = false,
  disabled = false,
  tooltipSide = "top",
  onSelectFormat,
}: ExportResultMenuProps) {
  const [open, setOpen] = useState(false);
  const blocked = disabled || exporting;

  useEffect(() => {
    if (blocked) {
      setOpen(false);
    }
  }, [blocked]);

  if (formats.length === 0) {
    return null;
  }

  const tooltipText = isStale
    ? "Export full result from this run's snapshot (re-reads source files from disk)"
    : truncated
      ? "Export full uncapped result (re-reads source files from disk)"
      : "Export result (re-reads source files from disk)";

  return (
    <Menu
      open={open && !blocked}
      onOpenChange={(next) => {
        if (!blocked) {
          setOpen(next);
        } else {
          setOpen(false);
        }
      }}
    >
      <Tooltip content={tooltipText} side={tooltipSide}>
        <MenuTrigger asChild>
          <Button
            variant={truncated ? "secondary" : "ghost"}
            size="sm"
            loading={exporting}
            disabled={disabled}
            data-testid="export-result-button"
            aria-label={truncated ? "Export full result" : "Export result"}
            leadingIcon={<Icon icon={Download} size={12} />}
            trailing={
              exporting ? undefined : <Icon icon={ChevronDown} size={12} />
            }
            className={
              !truncated && !disabled && !exporting
                ? "text-text-tertiary hover:text-text-primary"
                : undefined
            }
          >
            {exporting
              ? "Exporting…"
              : truncated
                ? "Export full result"
                : "Export"}
          </Button>
        </MenuTrigger>
      </Tooltip>
      <MenuContent align="end" data-testid="export-result-menu">
        <MenuLabel>
          {truncated ? "Export full result" : "Export result"}
        </MenuLabel>
        {formats.map((format) => {
          const { label, extension } = formatExportOptionLabel(format);
          return (
            <MenuItem
              key={format}
              data-testid={`export-format-${format}`}
              icon={<Icon icon={Download} size={16} />}
              shortcut={extension}
              shortcutAsKbd={false}
              shortcutClassName="font-mono"
              onSelect={() => {
                setOpen(false);
                onSelectFormat(format);
              }}
            >
              {label}
            </MenuItem>
          );
        })}
        <MenuSeparator />
        <div
          data-testid="export-disk-note"
          className="px-2 py-1 font-sans text-[11px] leading-4 text-text-tertiary select-none"
        >
          {isStale
            ? "Exports this run's snapshot · re-reads source files from disk"
            : "Re-reads source files from disk"}
        </div>
      </MenuContent>
    </Menu>
  );
}
